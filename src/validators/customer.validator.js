import { z } from 'zod';
import { DEAL_STAGES, EMAIL_TEMPLATE_CATEGORIES, PRIORITIES } from '../constants/scoring.js';

export const ACCOUNT_TIERS = ['Enterprise', 'Strategic', 'Mid-Market', 'SMB'];
export const ACCOUNT_STATUSES = ['Active', 'Expansion', 'Prospect', 'At Risk', 'Churned'];

export const customerCreateSchema = z.object({
  company_name: z.string().trim().min(2).max(140),
  primary_contact_name: z.string().trim().min(2).max(120),
  primary_email: z.string().trim().email(),
  phone: z.string().trim().max(40).optional().default(''),
  industry: z.string().trim().max(80).optional().default(''),
  website: z.string().trim().max(200).optional().default(''),
  city: z.string().trim().max(80).optional().default(''),
  country: z.string().trim().max(80).optional().default('United States'),
  account_tier: z.enum(ACCOUNT_TIERS).optional().default('Mid-Market'),
  account_status: z.enum(ACCOUNT_STATUSES).optional().default('Active'),
  annual_revenue: z.coerce.number().min(0).optional().default(0),
  employee_count: z.coerce.number().int().min(0).optional().default(0),
  owner_id: z.string().trim().optional().nullable(),
  account_summary: z.string().trim().max(2000).optional().default(''),
});

export const customerUpdateSchema = customerCreateSchema
  .partial()
  .refine((val) => Object.keys(val).length > 0, {
    message: 'At least one account field must be provided for update.',
  });

export const customerNoteSchema = z.object({
  text: z.string().trim().min(2).max(2000),
});

export const customerContactSchema = z.object({
  name: z.string().trim().min(2).max(120),
  email: z.string().trim().email(),
  phone: z.string().trim().max(40).optional().default(''),
  role: z.string().trim().min(2).max(80).optional().default('Stakeholder'),
  is_primary: z.boolean().optional().default(false),
});

export const customerDealCreateSchema = z.object({
  deal_title: z.string().trim().min(2).max(160),
  contact_person: z.string().trim().min(2).max(120).optional(),
  deal_value: z.coerce.number().min(0),
  pipeline_stage: z.enum(DEAL_STAGES).optional().default('Qualification'),
  probability: z.coerce.number().min(0).max(100).optional(),
  expected_closing_date: z.string().trim().max(20).optional().default(''),
  product_service: z.string().trim().max(140).optional().default(''),
  priority: z.enum(PRIORITIES).optional().default('Medium'),
  description: z.string().trim().max(2000).optional().default(''),
});

export const customerEmailCreateSchema = z.object({
  recipient_email: z.string().trim().email(),
  contact_name: z.string().trim().min(1).max(120).optional(),
  subject: z.string().trim().min(2).max(240),
  body: z.string().trim().min(2).max(20000),
  template_id: z.string().trim().optional().nullable(),
  tracking_enabled: z.boolean().optional().default(true),
  cta_url: z
    .string()
    .trim()
    .max(500)
    .optional()
    .default('')
    .refine(
      (val) => !val || /^https?:\/\/.+/i.test(val),
      'Tracked link URL must start with http:// or https://'
    ),
  cta_label: z.string().trim().max(120).optional().default(''),
  save_as_template: z.boolean().optional().default(false),
  new_template_name: z.string().trim().max(120).optional(),
  new_template_category: z.enum(EMAIL_TEMPLATE_CATEGORIES).optional(),
});
