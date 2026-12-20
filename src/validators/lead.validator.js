import { z } from 'zod';
import { DEAL_STAGES, LEAD_STATUSES, PRIORITIES } from '../constants/scoring.js';

export const LEAD_LABEL_COLOR_VALUES = [
  'indigo',
  'emerald',
  'amber',
  'rose',
  'sky',
  'violet',
  'teal',
  'orange',
  'slate',
];

export const leadLabelItemSchema = z.object({
  name: z.string().trim().min(1, 'Label name is required.').max(40, 'Label name max 40 characters.'),
  color: z.enum(LEAD_LABEL_COLOR_VALUES).optional().default('indigo'),
});

export const leadCreateSchema = z.object({
  first_name: z.string().trim().min(1, 'First name is required.').max(80),
  last_name: z.string().trim().min(1, 'Last name is required.').max(80),
  company_name: z.string().trim().min(1, 'Company name is required.').max(140),
  email: z.string().trim().email('Valid email address is required.'),
  phone: z.string().trim().max(40).optional().default(''),
  alternate_phone: z.string().trim().max(40).optional().default(''),
  website: z.string().trim().max(200).optional().default(''),
  industry: z.string().trim().max(80).optional().default('Technology'),
  designation: z.string().trim().max(100).optional().default(''),
  country: z.string().trim().max(80).optional().default('India'),
  state: z.string().trim().max(80).optional().default(''),
  city: z.string().trim().max(80).optional().default(''),
  address: z.string().trim().max(240).optional().default(''),
  lead_source: z.string().trim().max(60).optional().default('Website'),
  lead_status: z.enum(LEAD_STATUSES).optional().default('New'),
  priority: z.enum(PRIORITIES).optional().default('Medium'),
  assigned_to: z.string().trim().optional().nullable(),
  estimated_budget: z.coerce.number().min(0).optional().default(0),
  currency: z.enum(['INR', 'USD', 'EUR', 'GBP']).optional().default('INR'),
  interested_service: z.string().trim().max(140).optional().default(''),
  expected_closing_date: z.string().trim().max(30).optional().default(''),
  description: z.string().trim().max(2000).optional().default(''),
  next_follow_up_date: z.string().trim().max(30).optional().default(''),
  tags: z.array(z.string().trim().max(40)).max(20).optional().default([]),
  labels: z.array(leadLabelItemSchema).max(20).optional(),
  allowDuplicate: z.boolean().optional(),
});

export const leadUpdateSchema = z.object({
  first_name: z.string().trim().min(1, 'First name is required.').max(80).optional(),
  last_name: z.string().trim().min(1, 'Last name is required.').max(80).optional(),
  company_name: z.string().trim().min(1, 'Company name is required.').max(140).optional(),
  email: z.string().trim().email('Valid email address is required.').optional(),
  phone: z.string().trim().max(40).optional(),
  alternate_phone: z.string().trim().max(40).optional(),
  website: z.string().trim().max(200).optional(),
  industry: z.string().trim().max(80).optional(),
  designation: z.string().trim().max(100).optional(),
  country: z.string().trim().max(80).optional(),
  state: z.string().trim().max(80).optional(),
  city: z.string().trim().max(80).optional(),
  address: z.string().trim().max(240).optional(),
  lead_source: z.string().trim().max(60).optional(),
  lead_status: z.enum(LEAD_STATUSES).optional(),
  priority: z.enum(PRIORITIES).optional(),
  assigned_to: z.string().trim().optional().nullable(),
  estimated_budget: z.coerce.number().min(0).optional(),
  currency: z.enum(['INR', 'USD', 'EUR', 'GBP']).optional(),
  interested_service: z.string().trim().max(140).optional(),
  expected_closing_date: z.string().trim().max(30).optional(),
  description: z.string().trim().max(2000).optional(),
  next_follow_up_date: z.string().trim().max(30).optional(),
  tags: z.array(z.string().trim().max(40)).max(20).optional(),
  labels: z.array(leadLabelItemSchema).max(20).optional(),
  allowDuplicate: z.boolean().optional(),
  reassign_reason: z.string().trim().max(300).optional(),
});

export const leadLabelCreateSchema = z.object({
  name: z.string().trim().min(1, 'Label name is required.').max(40, 'Label name max 40 characters.'),
  color: z.enum(LEAD_LABEL_COLOR_VALUES).default('indigo'),
});

export const leadLabelUpdateSchema = z
  .object({
    name: z.string().trim().min(1, 'Label name is required.').max(40).optional(),
    color: z.enum(LEAD_LABEL_COLOR_VALUES).optional(),
  })
  .refine((val) => val.name !== undefined || val.color !== undefined, {
    message: 'Provide a label name or color to update.',
  });

export const leadTagsUpdateSchema = z.object({
  labels: z.array(leadLabelItemSchema).max(20, 'Maximum 20 tags per lead.'),
  saveToWorkspace: z.boolean().optional().default(true),
});

export const leadNoteSchema = z.object({
  text: z.string().trim().min(1, 'Note text is required.').max(2000),
});

export const leadConvertSchema = z.object({
  deal_title: z.string().trim().min(2).max(160).optional(),
  deal_value: z.coerce.number().min(0).optional(),
  pipeline_stage: z.enum(DEAL_STAGES).optional().default('Qualification'),
  expected_closing_date: z.string().trim().max(30).optional(),
});

export const leadBulkDeleteSchema = z.object({
  ids: z.array(z.string().trim().min(1)).min(1, 'Select at least one lead.').max(200),
});

export const leadBulkAssignSchema = z.object({
  leadIds: z
    .array(z.string().trim().min(1))
    .min(1, 'Select at least one lead to assign.')
    .max(200, 'Maximum 200 leads can be assigned in a single batch.'),
  assignedTo: z.string().trim().min(1, 'Select a target Sales Executive.'),
  reason: z.string().trim().max(300).optional().default(''),
});

export const leadSingleAssignSchema = z.object({
  assignedTo: z.string().trim().min(1, 'Select a target Sales Executive.'),
  reason: z.string().trim().max(300).optional().default(''),
});

export const leadImportSchema = z.object({
  leads: z.array(z.record(z.any())).min(1, 'Provide between 1 and 200 leads.').max(200),
});

export const leadAiBatchPredictSchema = z.object({
  leadIds: z
    .array(z.string().trim().min(1))
    .min(1, 'Select at least one lead to predict.')
    .max(10, 'Maximum 10 leads can be predicted in a single batch.'),
});
