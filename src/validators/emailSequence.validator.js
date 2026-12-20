import { z } from 'zod';
import { LEAD_STATUSES } from '../constants/scoring.js';

const objectIdRegex = /^[a-fA-F0-9]{24}$/;

const sequenceStepSchema = z.object({
  step_order: z.coerce.number().int().min(1).max(20).optional(),
  delay_days: z.coerce.number().int().min(0).max(90).default(0),
  delay_hours: z.coerce.number().int().min(0).max(23).default(0),
  template_id: z
    .string()
    .trim()
    .regex(objectIdRegex, 'Invalid template ID.')
    .optional()
    .nullable()
    .or(z.literal('')),
  subject_template: z.string().trim().min(2, 'Step subject is required.').max(240),
  body_template: z.string().trim().min(5, 'Step email body is required.').max(10000),
});

export const emailSequenceCreateSchema = z.object({
  name: z.string().trim().min(2, 'Sequence name is required.').max(140),
  description: z.string().trim().max(400).optional().default(''),
  trigger_stage: z.enum(LEAD_STATUSES),
  enabled: z.boolean().optional().default(true),
  stop_on_stage_change: z.boolean().optional().default(true),
  stop_on_reply: z.boolean().optional().default(true),
  steps: z
    .array(sequenceStepSchema)
    .min(1, 'Add at least one follow-up step.')
    .max(12, 'A sequence can have up to 12 steps.'),
});

export const emailSequenceUpdateSchema = emailSequenceCreateSchema.partial();

export const enrollLeadInSequenceSchema = z.object({
  lead_id: z.string().trim().regex(objectIdRegex, 'Valid lead ID is required.'),
});

export const updateEnrollmentStatusSchema = z.object({
  status: z.enum(['Active', 'Paused', 'Cancelled']),
  reason: z.string().trim().max(240).optional().default(''),
});
