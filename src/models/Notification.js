import mongoose from 'mongoose';
import { baseSchemaOptions } from './schemaOptions.js';

export const NOTIFICATION_EVENT_TYPES = [
  'SYSTEM',
  'USER_CREATED',
  'LEAD_STATUS_CHANGED',
  'LEAD_CONVERTED',
  'LEAD_ASSIGNED',
  'LEAD_REASSIGNED',
  'LEAD_LOST',
  'LEAD_DELETED',
  'LEAD_UPDATED',
  'TARGET_MILESTONE_REACHED',
  'MEETING_SCHEDULED',
  'MEETING_REMINDER_SENT',
  'PROPOSAL_VIEWED',
  'PROPOSAL_APPROVED',
  'PROPOSAL_DECLINED',
  'INVOICE_SENT',
  'INVOICE_VIEWED',
  'INVOICE_PAYMENT_RECORDED',
  'INVOICE_PAID',
  'INVOICE_OVERDUE_REMINDER',
  'CONTRACT_RENEWAL_DUE',
  'CONTRACT_RENEWAL_CREATED',
];

const notificationSchema = new mongoose.Schema(
  {
    user_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    recipient_role: { type: String, default: '', trim: true },
    actor_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    actor_name: { type: String, default: '', trim: true, maxlength: 120 },
    event_type: {
      type: String,
      enum: NOTIFICATION_EVENT_TYPES,
      default: 'SYSTEM',
    },
    priority: { type: String, enum: ['normal', 'high'], default: 'normal' },
    title: { type: String, required: true, trim: true, maxlength: 160 },
    message: { type: String, required: true, trim: true, maxlength: 600 },
    type: { type: String, enum: ['info', 'success', 'warning', 'alert'], default: 'info' },
    entity_type: { type: String, default: '', trim: true },
    entity_id: { type: String, default: '', trim: true },
    metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
    dedupe_key: { type: String, default: '', trim: true },
    is_read: { type: Number, enum: [0, 1], default: 0 },
    read_at: { type: Date, default: null },
  },
  baseSchemaOptions
);

notificationSchema.index({ user_id: 1, is_read: 1, created_at: -1 });
notificationSchema.index({ user_id: 1, event_type: 1, created_at: -1 });
notificationSchema.index(
  { user_id: 1, dedupe_key: 1 },
  { unique: true, partialFilterExpression: { dedupe_key: { $gt: '' } } }
);

export const Notification =
  mongoose.models.Notification || mongoose.model('Notification', notificationSchema);
