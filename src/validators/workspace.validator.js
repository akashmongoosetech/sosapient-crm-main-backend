import { z } from 'zod';
import { ACTIVITY_TYPES, PRIORITIES } from '../constants/scoring.js';

export const employeeCreateSchema = z.object({
  first_name: z.string().trim().min(1).max(80),
  last_name: z.string().trim().min(1).max(80),
  email: z.string().trim().email(),
  mobile: z.string().trim().max(40).optional().default(''),
  department: z.string().trim().min(1).max(80),
  designation: z.string().trim().min(1).max(100),
  reporting_manager_id: z.string().trim().optional().nullable(),
  joining_date: z.string().trim().min(4).max(30),
  employment_type: z.enum(['Full-Time', 'Contract', 'Intern', 'Part-Time']).optional().default('Full-Time'),
  employment_status: z.enum(['Active', 'Onboarding', 'On Leave', 'Inactive']).optional().default('Active'),
  assigned_role: z.string().trim().max(40).optional().default('None'),
  address: z.string().trim().max(240).optional().default(''),
  emergency_contact: z.string().trim().max(160).optional().default(''),
  onboarding_stage: z.string().trim().max(80).optional().default('Completed'),
});

export const employeeUpdateSchema = employeeCreateSchema.partial();

export const activityCreateSchema = z.object({
  activity_type: z.enum(ACTIVITY_TYPES),
  title: z.string().trim().min(2).max(160),
  description: z.string().trim().max(1500).optional().default(''),
  lead_id: z.string().trim().optional().nullable(),
  deal_id: z.string().trim().optional().nullable(),
  assigned_to: z.string().trim().optional().nullable(),
  due_date: z.string().trim().min(4).max(30),
  priority: z.enum(PRIORITIES).optional().default('Medium'),
  status: z.enum(['Scheduled', 'Completed', 'Overdue', 'Cancelled']).optional().default('Scheduled'),
  outcome: z.string().trim().max(500).optional().default(''),
});

export const activityUpdateSchema = activityCreateSchema.partial();

export const targetCreateSchema = z.object({
  title: z.string().trim().min(2).max(140),
  scope: z.enum(['Company', 'Team', 'Individual']),
  period: z.enum(['Monthly', 'Quarterly', 'Yearly']),
  period_label: z.string().trim().min(2).max(40),
  start_date: z.string().trim().min(8).max(20),
  end_date: z.string().trim().min(8).max(20),
  target_amount: z.coerce.number().positive(),
  assigned_user_id: z.string().trim().optional().nullable(),
  assigned_manager_id: z.string().trim().optional().nullable(),
  milestone_alerts_enabled: z.boolean().optional(),
  milestone_email_alerts_enabled: z.boolean().optional(),
  milestone_thresholds: z
    .array(z.coerce.number().int().min(1).max(200))
    .min(1)
    .max(8)
    .optional(),
  additional_alert_emails: z.array(z.string().trim().email()).max(20).optional(),
});

export const targetUpdateSchema = targetCreateSchema.partial().refine(
  (val) => Object.keys(val).length > 0,
  { message: 'At least one target field must be provided for update.' }
);
