import { AuditLog, Notification } from '../models/index.js';
import { emitToUser } from '../realtime/socket.js';

export function serializeNotification(doc) {
  const plain = doc?.toObject ? doc.toObject() : doc;
  return {
    id: String(plain._id || plain.id),
    user_id: plain.user_id ? String(plain.user_id) : '',
    recipient_role: plain.recipient_role || '',
    actor_id: plain.actor_id ? String(plain.actor_id) : null,
    actor_name: plain.actor_name || '',
    event_type: plain.event_type || 'SYSTEM',
    priority: plain.priority || 'normal',
    title: plain.title,
    message: plain.message,
    type: plain.type || 'info',
    entity_type: plain.entity_type || '',
    entity_id: plain.entity_id || '',
    metadata: plain.metadata || {},
    is_read: Number(plain.is_read) === 1 ? 1 : 0,
    read_at: plain.read_at || null,
    created_at: plain.created_at,
    updated_at: plain.updated_at,
  };
}

export async function writeAuditLog({
  userId = null,
  userName,
  userRole,
  action,
  module,
  recordId = '',
  previousValue = null,
  newValue = null,
  ipAddress = '',
}) {
  try {
    await AuditLog.create({
      user_id: userId || null,
      user_name: userName,
      user_role: userRole,
      action,
      module,
      record_id: recordId ? String(recordId) : '',
      previous_value: previousValue ? JSON.stringify(previousValue) : null,
      new_value: newValue ? JSON.stringify(newValue) : null,
      ip_address: ipAddress,
    });
  } catch (err) {
    console.error('[AuditLog Write Error]', err.message);
  }
}

export async function createNotification({
  userId,
  recipientRole = '',
  actorId = null,
  actorName = '',
  eventType = 'SYSTEM',
  priority = 'normal',
  title,
  message,
  type = 'info',
  entityType = '',
  entityId = '',
  metadata = {},
  dedupeKey = '',
}) {
  if (!userId) return null;
  try {
    const created = await Notification.create({
      user_id: userId,
      recipient_role: recipientRole,
      actor_id: actorId || null,
      actor_name: actorName,
      event_type: eventType,
      priority,
      title,
      message,
      type,
      entity_type: entityType,
      entity_id: entityId ? String(entityId) : '',
      metadata,
      dedupe_key: dedupeKey || '',
      is_read: 0,
    });

    const unreadCount = await Notification.countDocuments({ user_id: userId, is_read: 0 });
    const serialized = serializeNotification(created);
    emitToUser(userId, 'notification:new', {
      notification: serialized,
      unreadCount,
    });

    return created;
  } catch (err) {
    if (err?.code === 11000) {
      return null;
    }
    console.error('[Notification Create Error]', err.message);
    return null;
  }
}
