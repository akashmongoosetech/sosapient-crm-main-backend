import mongoose from 'mongoose';
import { baseSchemaOptions } from './schemaOptions.js';

export const MEETING_TYPES = [
  'Discovery Call',
  'Product Demo',
  'Proposal Review',
  'Executive Check-in',
  'Onboarding',
];

export const MEETING_MODES = ['Video Call', 'Phone Call', 'In-Person'];
export const MEETING_STATUSES = ['Confirmed', 'Completed', 'Cancelled'];
export const REMINDER_LEAD_MINUTES = [0, 15, 30, 60, 1440];

const clientMeetingSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true, maxlength: 160 },
    meeting_type: { type: String, enum: MEETING_TYPES, default: 'Discovery Call' },
    meeting_mode: { type: String, enum: MEETING_MODES, default: 'Video Call' },
    location: { type: String, default: '', trim: true, maxlength: 300 },
    meeting_url: { type: String, default: '', trim: true, maxlength: 500 },
    agenda: { type: String, default: '', trim: true, maxlength: 2000 },
    start_at: { type: Date, required: true },
    end_at: { type: Date, required: true },
    duration_minutes: { type: Number, required: true, min: 10, max: 240, default: 30 },
    timezone: { type: String, default: 'UTC', trim: true, maxlength: 80 },
    status: { type: String, enum: MEETING_STATUSES, default: 'Confirmed' },
    host_user_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    created_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    customer_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', default: null },
    deal_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Deal', default: null },
    lead_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Lead', default: null },
    company_name: { type: String, default: '', trim: true, maxlength: 160 },
    attendee_name: { type: String, required: true, trim: true, maxlength: 120 },
    attendee_email: { type: String, required: true, trim: true, lowercase: true, maxlength: 160 },
    cc_emails: { type: [String], default: [] },
    reminder_minutes_before: {
      type: Number,
      enum: REMINDER_LEAD_MINUTES,
      default: 60,
    },
    reminder_due_at: { type: Date, default: null },
    reminder_sent_at: { type: Date, default: null },
    confirmation_sent_at: { type: Date, default: null },
    confirmation_delivery_mode: { type: String, default: '' },
    reminder_delivery_mode: { type: String, default: '' },
    calendar_sync_provider: { type: String, default: 'ics_calendar_sync' },
    ics_uid: { type: String, required: true, unique: true, trim: true },
    ics_sequence: { type: Number, default: 0, min: 0 },
    last_synced_at: { type: Date, default: Date.now },
    activity_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Activity', default: null },
    confirmation_email_log_id: { type: mongoose.Schema.Types.ObjectId, ref: 'EmailLog', default: null },
    reminder_email_log_id: { type: mongoose.Schema.Types.ObjectId, ref: 'EmailLog', default: null },
    cancelled_at: { type: Date, default: null },
    cancel_reason: { type: String, default: '', trim: true, maxlength: 400 },
  },
  baseSchemaOptions
);

clientMeetingSchema.index({ host_user_id: 1, start_at: 1, end_at: 1, status: 1 });
clientMeetingSchema.index({ status: 1, reminder_sent_at: 1, reminder_due_at: 1 });
clientMeetingSchema.index({ customer_id: 1, start_at: -1 });
clientMeetingSchema.index({ deal_id: 1, start_at: -1 });
clientMeetingSchema.index({ lead_id: 1, start_at: -1 });

export const ClientMeeting =
  mongoose.models.ClientMeeting || mongoose.model('ClientMeeting', clientMeetingSchema);
