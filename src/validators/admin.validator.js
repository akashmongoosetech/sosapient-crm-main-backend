import { z } from 'zod';
import { USER_ROLES } from '../constants/rbac.js';
import { SCORING_CATEGORIES, SCORING_FIELDS, SCORING_OPERATORS } from '../constants/scoring.js';

export const createUserSchema = z.object({
  first_name: z.string().trim().min(1).max(60),
  last_name: z.string().trim().min(1).max(60),
  username: z
    .string()
    .trim()
    .toLowerCase()
    .max(60)
    .regex(/^[a-z0-9._-]*$/, 'Username can only contain letters, numbers, dots, underscores, and hyphens.')
    .optional()
    .default(''),
  email: z.string().trim().email(),
  mobile: z.string().trim().max(30).optional().default(''),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters.')
    .max(100)
    .optional()
    .or(z.literal('')),
  role: z.enum(USER_ROLES),
  department: z.string().trim().max(80).optional().default('Sales'),
  designation: z.string().trim().max(100).optional().default('Executive'),
  manager_id: z.string().trim().optional().nullable(),
  send_welcome_email: z.boolean().optional().default(true),
});

export const updateUserSchema = z.object({
  role: z.enum(USER_ROLES).optional(),
  status: z.enum(['active', 'inactive', 'pending']).optional(),
  manager_id: z.string().trim().optional().nullable(),
  department: z.string().trim().max(80).optional(),
  designation: z.string().trim().max(100).optional(),
});

export const inviteUserSchema = z.object({
  email: z.string().trim().email(),
  role: z.enum(USER_ROLES),
  department: z.string().trim().max(80).optional().default('Sales'),
  designation: z.string().trim().max(100).optional().default('Sales Executive'),
  manager_id: z.string().trim().optional().nullable(),
});

export const updateRolePermissionsSchema = z.object({
  permissions: z.array(z.string().trim().max(50)),
});

export const scoringRuleSchema = z.object({
  name: z.string().trim().min(2).max(120),
  category: z.enum(SCORING_CATEGORIES).default('Intent'),
  field: z.enum(SCORING_FIELDS),
  operator: z.enum(SCORING_OPERATORS),
  value: z.string().trim().max(240).optional().default(''),
  points: z.coerce.number().int().min(-100).max(100),
  is_active: z.boolean().optional().default(true),
  description: z.string().trim().max(300).optional().default(''),
});

export const scoringRuleUpdateSchema = scoringRuleSchema.partial();

const emailEngagementConfigSchema = z.object({
  enabled: z.boolean(),
  outboundEmailPoints: z.coerce.number().int().min(0).max(50),
  inboundReplyPoints: z.coerce.number().int().min(0).max(100),
  replyRateBonusThresholdPct: z.coerce.number().int().min(0).max(100),
  replyRateBonusPoints: z.coerce.number().int().min(0).max(50),
  maxEmailPoints: z.coerce.number().int().min(0).max(100),
});

const dealSizeConfigSchema = z
  .object({
    enabled: z.boolean(),
    useLinkedDealValue: z.boolean(),
    smallThreshold: z.coerce.number().min(0).max(100000000),
    smallPoints: z.coerce.number().int().min(0).max(100),
    midThreshold: z.coerce.number().min(0).max(100000000),
    midPoints: z.coerce.number().int().min(0).max(100),
    enterpriseThreshold: z.coerce.number().min(0).max(100000000),
    enterprisePoints: z.coerce.number().int().min(0).max(100),
    strategicThreshold: z.coerce.number().min(0).max(100000000),
    strategicPoints: z.coerce.number().int().min(0).max(100),
    maxDealPoints: z.coerce.number().int().min(0).max(100),
  })
  .refine(
    (ds) =>
      ds.smallThreshold <= ds.midThreshold &&
      ds.midThreshold <= ds.enterpriseThreshold &&
      ds.enterpriseThreshold <= ds.strategicThreshold,
    {
      message: 'Deal size thresholds must increase from Small to Mid-Market, Enterprise, and Strategic.',
    }
  );

export const scoringConfigSchema = z
  .object({
    enabled: z.boolean(),
    urgentThreshold: z.coerce.number().int().min(30).max(100).optional().default(85),
    hotThreshold: z.coerce.number().int().min(20).max(99),
    warmThreshold: z.coerce.number().int().min(5).max(95),
    autoSyncPriority: z.boolean(),
    emailEngagement: emailEngagementConfigSchema.optional(),
    dealSize: dealSizeConfigSchema.optional(),
  })
  .refine((d) => d.urgentThreshold > d.hotThreshold && d.hotThreshold > d.warmThreshold, {
    message: 'Thresholds must follow Urgent > Hot > Warm order.',
  });

export const dashboardLayoutSchema = z.object({
  scope: z.enum(['sales', 'hr']),
  kpiOrder: z.array(z.string().max(40)).max(20),
  hiddenKpis: z.array(z.string().max(40)).max(20),
  widgetOrder: z.array(z.string().max(40)).max(20),
  hiddenWidgets: z.array(z.string().max(40)).max(20),
  widgetSpans: z.record(z.string().max(40), z.enum(['5', '6', '7', '12'])).optional().default({}),
});
