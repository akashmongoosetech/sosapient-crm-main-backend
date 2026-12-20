import { z } from 'zod';
import {
  MEETING_MODES,
  MEETING_STATUSES,
  MEETING_TYPES,
  REMINDER_LEAD_MINUTES,
} from '../models/ClientMeeting.js';

function isValidHttpUrl(val) {
  if (!val) return true;
  try {
    const parsed = new URL(val);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

const optionalObjectId = z.string().trim().optional().nullable();

export const createMeetingSchema = z
  .object({
    title: z.string().trim().min(2, 'Meeting title must be at least 2 characters').max(160),
    meeting_type: z.enum(MEETING_TYPES).optional().default('Discovery Call'),
    meeting_mode: z.enum(MEETING_MODES).optional().default('Video Call'),
    location: z.string().trim().max(300).optional().default(''),
    meeting_url: z
      .string()
      .trim()
      .max(500)
      .optional()
      .default('')
      .refine(isValidHttpUrl, { message: 'Meeting link must start with http:// or https://' }),
    agenda: z.string().trim().max(2000).optional().default(''),
    start_at: z.string().datetime({ message: 'Valid ISO start date/time is required' }),
    duration_minutes: z.coerce.number().int().min(10).max(240).optional().default(30),
    timezone: z.string().trim().max(80).optional().default('UTC'),
    host_user_id: optionalObjectId,
    customer_id: optionalObjectId,
    deal_id: optionalObjectId,
    lead_id: optionalObjectId,
    company_name: z.string().trim().max(160).optional().default(''),
    attendee_name: z.string().trim().min(1, 'Client attendee name is required').max(120),
    attendee_email: z.string().trim().email('Valid client email is required').max(160),
    cc_emails: z.array(z.string().trim().email()).max(5).optional().default([]),
    reminder_minutes_before: z.coerce
      .number()
      .int()
      .refine((v) => REMINDER_LEAD_MINUTES.includes(v), {
        message: 'Reminder must be 0, 15, 30, 60, or 1440 minutes before',
      })
      .optional()
      .default(60),
    send_confirmation: z.boolean().optional().default(true),
  })
  .strict();

export const updateMeetingSchema = z
  .object({
    title: z.string().trim().min(2).max(160).optional(),
    meeting_type: z.enum(MEETING_TYPES).optional(),
    meeting_mode: z.enum(MEETING_MODES).optional(),
    location: z.string().trim().max(300).optional(),
    meeting_url: z
      .string()
      .trim()
      .max(500)
      .optional()
      .refine(isValidHttpUrl, { message: 'Meeting link must start with http:// or https://' }),
    agenda: z.string().trim().max(2000).optional(),
    start_at: z.string().datetime().optional(),
    duration_minutes: z.coerce.number().int().min(10).max(240).optional(),
    timezone: z.string().trim().max(80).optional(),
    status: z.enum(MEETING_STATUSES).optional(),
    attendee_name: z.string().trim().min(1).max(120).optional(),
    attendee_email: z.string().trim().email().max(160).optional(),
    cc_emails: z.array(z.string().trim().email()).max(5).optional(),
    reminder_minutes_before: z.coerce
      .number()
      .int()
      .refine((v) => REMINDER_LEAD_MINUTES.includes(v))
      .optional(),
    cancel_reason: z.string().trim().max(400).optional(),
    send_update_email: z.boolean().optional().default(true),
  })
  .strict();
