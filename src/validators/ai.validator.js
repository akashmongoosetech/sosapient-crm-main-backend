import { z } from 'zod';
import { AI_AUTOMATION_ACTIONS, AI_AUTOMATION_TRIGGERS } from '../models/AIAutomationRule.js';

const objectIdRegex = /^[a-fA-F0-9]{24}$/;

export const aiChatSchema = z.object({
  message: z
    .string()
    .trim()
    .min(1, 'Message cannot be empty.')
    .max(2000, 'Message must be 2000 characters or fewer.'),
  conversationId: z
    .string()
    .trim()
    .regex(objectIdRegex, 'Invalid conversationId.')
    .optional()
    .nullable(),
  contextPage: z.string().trim().max(60).optional().default('dashboard'),
  contextEntity: z
    .object({
      type: z.enum(['lead', 'deal']),
      id: z.string().trim().regex(objectIdRegex, 'Invalid contextEntity id.'),
    })
    .optional()
    .nullable(),
});

export const aiCreateConversationSchema = z.object({
  title: z.string().trim().max(140).optional().default('New CRM Conversation'),
  contextPage: z.string().trim().max(60).optional().default('dashboard'),
});

export const aiFeedbackSchema = z.object({
  messageId: z.string().trim().regex(objectIdRegex, 'Invalid messageId.'),
  rating: z.enum(['up', 'down']),
  comment: z.string().trim().max(500).optional().default(''),
});

export const aiConfirmActionSchema = z.object({
  messageId: z.string().trim().regex(objectIdRegex, 'Invalid messageId.'),
  actionId: z.string().trim().min(4).max(120),
  decision: z.enum(['confirm', 'cancel']),
});

export const aiKnowledgeCreateSchema = z.object({
  title: z.string().trim().min(3, 'Title must be at least 3 characters.').max(240),
  sourceType: z.enum(['crm_doc', 'faq', 'sop']).default('sop'),
  content: z.string().trim().min(20, 'Content must be at least 20 characters.').max(50000),
  visibility: z.enum(['public_crm', 'role_scoped']).default('public_crm'),
  allowedRoles: z
    .array(z.enum(['Admin', 'Manager', 'Sales Executive', 'HR']))
    .min(1)
    .default(['Admin', 'Manager', 'Sales Executive', 'HR']),
  tags: z.array(z.string().trim().max(40)).max(12).optional().default([]),
});

export const aiAdminConfigSchema = z.object({
  enabled: z.boolean().optional(),
  provider: z.enum(['gemini', 'openai']).optional(),
  model: z.string().trim().min(2).max(80).optional(),
  openaiModel: z.string().trim().min(2).max(80).optional(),
  embeddingModel: z.string().trim().min(2).max(80).optional(),
  openaiEmbeddingModel: z.string().trim().min(2).max(80).optional(),
  vectorProvider: z.enum(['mongodb', 'mongodb_atlas']).optional(),
  maxResults: z.number().int().min(3).max(25).optional(),
  maxHistoryMessages: z.number().int().min(2).max(20).optional(),
  allowWriteActions: z.boolean().optional(),
  dailyRequestLimit: z.number().int().min(20).max(10000).optional(),
  modules: z
    .object({
      assistant: z.boolean().optional(),
      leadIntelligence: z.boolean().optional(),
      communications: z.boolean().optional(),
      naturalSearch: z.boolean().optional(),
      analyticsInsights: z.boolean().optional(),
      dailyBrief: z.boolean().optional(),
      automations: z.boolean().optional(),
    })
    .optional(),
});

export const aiCommunicationSchema = z.object({
  channel: z.enum(['whatsapp', 'email', 'call_script', 'call_summary']),
  style: z
    .enum(['Professional', 'Friendly', 'Short', 'Sales-oriented', 'Follow-up reminder'])
    .optional()
    .default('Professional'),
  scenario: z
    .enum([
      'initial_outreach',
      'service_introduction',
      'proposal',
      'follow_up',
      'meeting_scheduling',
      'requirement_collection',
      're_engagement',
      'thank_you',
    ])
    .optional()
    .default('follow_up'),
  customInstruction: z.string().trim().max(400).optional().default(''),
  callNotes: z.string().trim().max(4000).optional().default(''),
});

export const aiNaturalSearchSchema = z.object({
  query: z.string().trim().min(2, 'Please enter a search query.').max(300),
  limit: z.number().int().min(1).max(50).optional().default(25),
});

export const aiAnalyticsInsightsSchema = z.object({
  range: z.enum(['all', '30d', '90d', '1y']).optional().default('all'),
});

const automationConditionsSchema = z
  .object({
    lead_status: z.string().trim().max(40).optional().default(''),
    score_tier: z.string().trim().max(20).optional().default(''),
    min_budget: z.number().min(0).max(1e12).optional().default(0),
    industry: z.string().trim().max(60).optional().default(''),
    deal_stage: z.string().trim().max(40).optional().default(''),
  })
  .optional()
  .default({});

export const aiAutomationRuleCreateSchema = z.object({
  name: z.string().trim().min(3).max(140),
  description: z.string().trim().max(400).optional().default(''),
  trigger: z.enum(AI_AUTOMATION_TRIGGERS),
  action: z.enum(AI_AUTOMATION_ACTIONS),
  conditions: automationConditionsSchema,
  enabled: z.boolean().optional().default(true),
});

export const aiAutomationRuleUpdateSchema = z.object({
  name: z.string().trim().min(3).max(140).optional(),
  description: z.string().trim().max(400).optional(),
  trigger: z.enum(AI_AUTOMATION_TRIGGERS).optional(),
  action: z.enum(AI_AUTOMATION_ACTIONS).optional(),
  conditions: automationConditionsSchema.optional(),
  enabled: z.boolean().optional(),
});

export const aiAutomationRunSchema = z.object({
  targetId: z.string().trim().regex(objectIdRegex, 'Invalid targetId.').optional().nullable(),
});
