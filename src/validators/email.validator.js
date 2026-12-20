import { z } from 'zod';
import { EMAIL_TEMPLATE_CATEGORIES } from '../constants/scoring.js';

export const emailTemplateSchema = z.object({
  name: z.string().trim().min(2, 'Template name is required.').max(120),
  category: z.enum(EMAIL_TEMPLATE_CATEGORIES).default('Follow-up'),
  subject: z.string().trim().min(2, 'Subject is required.').max(240),
  body: z.string().trim().min(5, 'Template body is required.').max(8000),
  is_shared: z.boolean().optional().default(true),
});

export const emailTemplateUpdateSchema = emailTemplateSchema.partial();

export const sendEmailSchema = z.object({
  lead_id: z.string().trim().min(1, 'Lead ID is required.'),
  recipient_email: z.string().trim().email('Valid recipient email is required.').optional(),
  subject: z.string().trim().min(1, 'Subject is required.').max(240),
  body: z.string().trim().min(1, 'Message body is required.').max(10000),
  template_id: z.string().trim().optional().nullable(),
  direction: z.enum(['Outbound', 'Inbound']).optional().default('Outbound'),
  status: z.enum(['Sent', 'Logged', 'Replied', 'Draft']).optional(),
  save_as_template: z.boolean().optional().default(false),
  new_template_name: z.string().trim().max(120).optional(),
  new_template_category: z.enum(EMAIL_TEMPLATE_CATEGORIES).optional(),
});
