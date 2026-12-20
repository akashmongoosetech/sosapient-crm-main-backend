import { Notification, User } from '../models/index.js';
import { emitToRole, emitToUser } from '../realtime/socket.js';
import { createNotification, serializeNotification } from './audit.service.js';

/**
 * Persists a notification for every active Admin user and broadcasts
 * real-time Socket.IO updates after a successful CRM database mutation.
 */
export async function notifyAdminsCrmActivity({
  actor = null,
  eventType,
  title,
  message,
  type = 'info',
  priority = 'normal',
  entityType = 'lead',
  entityId = '',
  metadata = {},
  dedupeKeyPrefix = '',
  excludeActor = false,
}) {
  try {
    const admins = await User.find({ role: 'Admin', status: 'active' }).select('_id').lean();
    if (!admins || admins.length === 0) return [];

    const actorId = actor?._id || actor?.id || null;
    const actorName = actor
      ? `${actor.first_name || ''} ${actor.last_name || ''}`.trim() || actor.email || 'CRM User'
      : 'System';

    const recipients = admins.filter(
      (admin) => !(excludeActor && actorId && String(admin._id) === String(actorId))
    );
    if (recipients.length === 0) return [];

    const createdList = [];
    for (const admin of recipients) {
      const dedupeKey = dedupeKeyPrefix ? `${dedupeKeyPrefix}:${String(admin._id)}` : '';
      const created = await createNotification({
        userId: admin._id,
        recipientRole: 'Admin',
        actorId,
        actorName,
        eventType,
        priority,
        title,
        message,
        type,
        entityType,
        entityId,
        metadata: {
          ...metadata,
          actorId: actorId ? String(actorId) : null,
          actorName,
        },
        dedupeKey,
      });
      if (created) createdList.push(serializeNotification(created));
    }

    if (createdList.length > 0) {
      emitToRole('Admin', 'crm:activity', {
        eventType,
        entityType,
        entityId: entityId ? String(entityId) : '',
        actorName,
        title,
        message,
        priority,
        timestamp: createdList[0].created_at || new Date().toISOString(),
        metadata,
      });
    }

    return createdList;
  } catch (err) {
    console.error('[Admin Activity Notification Error]', err.message);
    return [];
  }
}

export async function emitUnreadSyncToUser(userId, extra = {}) {
  if (!userId) return;
  try {
    const unreadCount = await Notification.countDocuments({ user_id: userId, is_read: 0 });
    emitToUser(userId, 'notification:sync', { unreadCount, ...extra });
  } catch {
    // ignore socket sync error
  }
}
