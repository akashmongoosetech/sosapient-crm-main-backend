import { Server as SocketIOServer } from 'socket.io';
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { Notification } from '../models/Notification.js';
import { User } from '../models/User.js';
import { verifyAccessToken } from '../utils/jwt.js';

let ioInstance = null;

function extractHandshakeToken(socket) {
  const authToken = socket.handshake?.auth?.token;
  if (typeof authToken === 'string' && authToken.trim()) {
    return authToken.replace(/^Bearer\s+/i, '').trim();
  }
  const header = socket.handshake?.headers?.authorization || '';
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    return header.slice(7).trim();
  }
  return '';
}

function getAllowedSocketOrigins() {
  const list = [...(env.corsOrigins || [])];
  if (env.company?.frontendUrl) list.push(env.company.frontendUrl);
  if (process.env.SITE_URL) list.push(process.env.SITE_URL.trim().replace(/\/+$/, ''));
  return new Set(list.filter(Boolean));
}

export function initSocketServer(httpServer) {
  if (ioInstance) {
    return ioInstance;
  }

  const allowedOrigins = getAllowedSocketOrigins();

  const io = new SocketIOServer(httpServer, {
    path: '/socket.io',
    cors: {
      origin: (origin, callback) => {
        if (!origin) return callback(null, true);
        if (allowedOrigins.has(origin) || env.nodeEnv !== 'production') {
          return callback(null, true);
        }
        return callback(new Error('Origin not allowed for Socket.IO'));
      },
      credentials: true,
    },
    transports: ['websocket', 'polling'],
    pingInterval: 25000,
    pingTimeout: 20000,
  });

  io.use(async (socket, next) => {
    try {
      const token = extractHandshakeToken(socket);
      if (!token) {
        return next(new Error('Authentication required for real-time updates.'));
      }

      const decoded = verifyAccessToken(token);
      if (!decoded?.sub || !mongoose.isValidObjectId(decoded.sub)) {
        return next(new Error('Invalid or expired session token.'));
      }

      const user = await User.findById(decoded.sub)
        .select('_id first_name last_name role status must_change_password password_changed_at')
        .lean();

      if (!user || user.status !== 'active') {
        return next(new Error('User account is inactive or unavailable.'));
      }

      if (user.must_change_password) {
        return next(new Error('Password change required before connecting to CRM socket.'));
      }

      if (user.password_changed_at && typeof decoded.iat === 'number') {
        const changedMs = new Date(user.password_changed_at).getTime();
        // Reject tokens issued strictly before password change (1s skew tolerance)
        if (decoded.iat * 1000 < changedMs - 1000) {
          return next(new Error('Session invalidated after password update. Please sign in again.'));
        }
      }

      socket.data.user = {
        id: String(user._id),
        role: user.role,
        fullName: `${user.first_name} ${user.last_name}`.trim(),
      };
      return next();
    } catch {
      return next(new Error('Socket authentication failed.'));
    }
  });

  io.on('connection', async (socket) => {
    const authUser = socket.data?.user;
    if (!authUser?.id) {
      socket.disconnect(true);
      return;
    }

    socket.join(`user:${authUser.id}`);
    if (authUser.role) {
      socket.join(`role:${authUser.role}`);
    }

    const sendUnreadSync = async () => {
      let unreadCount = 0;
      try {
        unreadCount = await Notification.countDocuments({ user_id: authUser.id, is_read: 0 });
      } catch {
        unreadCount = 0;
      }
      return unreadCount;
    };

    const unreadCount = await sendUnreadSync();
    socket.emit('socket:ready', {
      userId: authUser.id,
      role: authUser.role,
      unreadCount,
      connectedAt: new Date().toISOString(),
    });
    socket.emit('notification:sync', { unreadCount });

    socket.on('notification:refresh', async () => {
      const latestUnread = await sendUnreadSync();
      socket.emit('notification:sync', { unreadCount: latestUnread });
    });
  });

  ioInstance = io;
  return ioInstance;
}

export function getSocketServer() {
  return ioInstance;
}

export function emitToUser(userId, event, payload) {
  if (!ioInstance || !userId) return;
  ioInstance.to(`user:${String(userId)}`).emit(event, payload);
}

export function emitToRole(role, event, payload) {
  if (!ioInstance || !role) return;
  ioInstance.to(`role:${role}`).emit(event, payload);
}

export function disconnectUserSockets(userId) {
  if (!ioInstance || !userId) return;
  ioInstance.in(`user:${String(userId)}`).disconnectSockets(true);
}

export async function syncUserSocketRole(userId, previousRole, nextRole) {
  if (!ioInstance || !userId) return;
  const userRoom = `user:${String(userId)}`;
  try {
    const sockets = await ioInstance.in(userRoom).fetchSockets();
    for (const sock of sockets) {
      if (previousRole && previousRole !== nextRole) {
        sock.leave(`role:${previousRole}`);
      }
      if (nextRole) {
        sock.join(`role:${nextRole}`);
      }
      if (sock.data?.user) {
        sock.data.user.role = nextRole;
      }
    }
  } catch {
    // ignore socket room sync errors
  }
}

export async function closeSocketServer() {
  if (!ioInstance) return;
  const current = ioInstance;
  ioInstance = null;
  await new Promise((resolve) => {
    current.close(() => resolve());
  });
}
