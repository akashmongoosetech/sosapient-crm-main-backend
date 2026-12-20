import { z } from 'zod';
import { DEAL_STAGES, PRIORITIES } from '../constants/scoring.js';

export const dealCreateSchema = z.object({
  deal_title: z.string().trim().min(2, 'Deal title is required.').max(160),
  company_name: z.string().trim().min(1, 'Company name is required.').max(140),
  contact_person: z.string().trim().min(1, 'Contact person is required.').max(120),
  deal_value: z.coerce.number().min(0, 'Deal value must be non-negative.'),
  pipeline_stage: z.enum(DEAL_STAGES).optional().default('Qualification'),
  health_status: z.enum(['On Track', 'Need Attention', 'At Risk']).optional().default('On Track'),
  probability: z.coerce.number().min(0).max(100).optional(),
  expected_closing_date: z.string().trim().max(30).optional().default(''),
  lead_id: z
    .string()
    .trim()
    .regex(/^[a-fA-F0-9]{24}$/, 'Invalid lead ID.')
    .optional()
    .nullable(),
  customer_id: z
    .string()
    .trim()
    .regex(/^[a-fA-F0-9]{24}$/, 'Invalid customer ID.')
    .optional()
    .nullable(),
  assigned_to: z.string().trim().optional().nullable(),
  product_service: z.string().trim().max(140).optional().default(''),
  lead_source: z.string().trim().max(80).optional().default(''),
  priority: z.enum(PRIORITIES).optional().default('Medium'),
  description: z.string().trim().max(2000).optional().default(''),
});

export const dealUpdateSchema = dealCreateSchema.partial();

export const dealStageSchema = z.object({
  pipeline_stage: z.enum(DEAL_STAGES, { errorMap: () => ({ message: 'Invalid pipeline stage.' }) }),
});

export const dealAiRiskBatchSchema = z.object({
  dealIds: z
    .array(z.string().trim().regex(/^[a-fA-F0-9]{24}$/, 'Invalid deal ID.'))
    .min(1, 'Select at least one deal to assess.')
    .max(20, 'Maximum 20 deals per batch scan.'),
});

export const dealNoteSchema = z.object({
  text: z.string().trim().min(2, 'Meeting note text is required.').max(2000),
});
