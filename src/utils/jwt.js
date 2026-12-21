import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';

const BCRYPT_ROUNDS = 12;

export async function hashPassword(plainPassword) {
  return bcrypt.hash(plainPassword, BCRYPT_ROUNDS);
}

export async function verifyPassword(plainPassword, hashedPassword) {
  if (!plainPassword || !hashedPassword) return false;
  return bcrypt.compare(plainPassword, hashedPassword);
}

export function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

export function signAccessToken(user) {
  return jwt.sign(
    {
      sub: String(user.id || user._id),
      email: user.email,
      role: user.role,
      type: 'access',
    },
    env.jwtAccessSecret,
    { expiresIn: env.jwtAccessExpiresIn }
  );
}

export function signRefreshToken(user) {
  return jwt.sign(
    {
      sub: String(user.id || user._id),
      email: user.email,
      role: user.role,
      type: 'refresh',
      jti: crypto.randomBytes(12).toString('hex'),
    },
    env.jwtRefreshSecret,
    { expiresIn: env.jwtRefreshExpiresIn }
  );
}

export function verifyAccessToken(token) {
  try {
    const decoded = jwt.verify(token, env.jwtAccessSecret);
    if (decoded?.type !== 'access') return null;
    return decoded;
  } catch {
    return null;
  }
}

export function verifyRefreshToken(token) {
  try {
    const decoded = jwt.verify(token, env.jwtRefreshSecret);
    if (decoded?.type !== 'refresh') return null;
    return decoded;
  } catch {
    return null;
  }
}

export function isHttpsRequest(req) {
  return Boolean(req?.secure || String(req?.headers?.['x-forwarded-proto'] || '').includes('https'));
}

export function setRefreshCookie(req, res, token) {
  const secure = isHttpsRequest(req) || env.isProduction;
  res.cookie('Sosapient_refresh', token, {
    httpOnly: true,
    secure,
    sameSite: secure ? 'none' : 'lax',
    partitioned: secure,
    path: '/api/v1/auth',
    maxAge: env.refreshCookieMaxAgeMs,
  });
}

export function clearRefreshCookie(req, res) {
  const secure = isHttpsRequest(req) || env.isProduction;
  res.clearCookie('Sosapient_refresh', {
    httpOnly: true,
    secure,
    sameSite: secure ? 'none' : 'lax',
    partitioned: secure,
    path: '/api/v1/auth',
  });
}
