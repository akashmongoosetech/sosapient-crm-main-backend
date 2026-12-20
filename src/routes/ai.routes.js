import { Router } from 'express';
import { requireAuth, requirePermission } from '../middleware/auth.middleware.js';
import { aiRateLimiter } from '../middleware/rateLimit.middleware.js';
import { validateRequest } from '../middleware/validate.middleware.js';
import {
  aiAdminConfigSchema,
  aiAnalyticsInsightsSchema,
  aiAutomationRuleCreateSchema,
  aiAutomationRuleUpdateSchema,
  aiAutomationRunSchema,
  aiChatSchema,
  aiCommunicationSchema,
  aiConfirmActionSchema,
  aiCreateConversationSchema,
  aiFeedbackSchema,
  aiKnowledgeCreateSchema,
  aiNaturalSearchSchema,
} from '../validators/ai.validator.js';
import {
  confirmAiAction,
  createAiAutomation,
  createConversation,
  createKnowledgeSource,
  deleteAiAutomation,
  deleteConversation,
  getAdminAiConfig,
  getAdminAiMetrics,
  getAiHealth,
  getAiSuggestions,
  getConversationMessages,
  getLeadRecommendations,
  getWorkspaceDailyBrief,
  listAiAutomationLogs,
  listAiAutomations,
  listConversations,
  listKnowledgeSources,
  patchAdminAiConfig,
  postAiChat,
  postAiChatStream,
  postAnalyticsInsights,
  postLeadCommunication,
  postLeadIntelligence,
  postNaturalLeadSearch,
  removeKnowledgeSource,
  runAiAutomation,
  submitAiFeedback,
  triggerKnowledgeReindex,
  updateAiAutomation,
} from '../controllers/ai.controller.js';

export const aiRouter = Router();

aiRouter.use(requireAuth);

// Conversational Copilot & Action Confirmation
aiRouter.post('/chat', aiRateLimiter, validateRequest(aiChatSchema), postAiChat);
aiRouter.post('/chat/stream', aiRateLimiter, validateRequest(aiChatSchema), postAiChatStream);
aiRouter.post('/actions/confirm', aiRateLimiter, validateRequest(aiConfirmActionSchema), confirmAiAction);

aiRouter.get('/conversations', listConversations);
aiRouter.post('/conversations', validateRequest(aiCreateConversationSchema), createConversation);
aiRouter.get('/conversations/:id', getConversationMessages);
aiRouter.get('/conversations/:id/messages', getConversationMessages);
aiRouter.delete('/conversations/:id', deleteConversation);

aiRouter.post('/feedback', validateRequest(aiFeedbackSchema), submitAiFeedback);
aiRouter.get('/suggestions', getAiSuggestions);
aiRouter.get('/health', getAiHealth);

// AI Lead Intelligence, Recommendations, Communication & Natural Search
aiRouter.get('/leads/recommendations', requirePermission('leads:read'), getLeadRecommendations);
aiRouter.post('/leads/:id/intelligence', aiRateLimiter, requirePermission('leads:read'), postLeadIntelligence);
aiRouter.post(
  '/leads/:id/communicate',
  aiRateLimiter,
  requirePermission('leads:read'),
  validateRequest(aiCommunicationSchema),
  postLeadCommunication
);
aiRouter.post(
  '/search/leads',
  aiRateLimiter,
  requirePermission('leads:read'),
  validateRequest(aiNaturalSearchSchema),
  postNaturalLeadSearch
);

// AI Analytics Insights & Daily Work Brief
aiRouter.post(
  '/analytics/insights',
  aiRateLimiter,
  validateRequest(aiAnalyticsInsightsSchema),
  postAnalyticsInsights
);
aiRouter.get('/workspace/daily-brief', getWorkspaceDailyBrief);

// AI Workflow Automations (Admin)
aiRouter.get('/automations', requirePermission('settings:manage'), listAiAutomations);
aiRouter.post(
  '/automations',
  requirePermission('settings:manage'),
  validateRequest(aiAutomationRuleCreateSchema),
  createAiAutomation
);
aiRouter.patch(
  '/automations/:id',
  requirePermission('settings:manage'),
  validateRequest(aiAutomationRuleUpdateSchema),
  updateAiAutomation
);
aiRouter.delete('/automations/:id', requirePermission('settings:manage'), deleteAiAutomation);
aiRouter.post(
  '/automations/:id/run',
  aiRateLimiter,
  requirePermission('settings:manage'),
  validateRequest(aiAutomationRunSchema),
  runAiAutomation
);
aiRouter.get('/automations/logs', requirePermission('settings:manage'), listAiAutomationLogs);

// Knowledge Base & Admin AI Config
aiRouter.get('/knowledge/sources', requirePermission('settings:manage'), listKnowledgeSources);
aiRouter.post(
  '/knowledge/sources',
  requirePermission('settings:manage'),
  validateRequest(aiKnowledgeCreateSchema),
  createKnowledgeSource
);
aiRouter.delete('/knowledge/sources/:id', requirePermission('settings:manage'), removeKnowledgeSource);
aiRouter.post('/knowledge/reindex', requirePermission('settings:manage'), triggerKnowledgeReindex);

aiRouter.get('/admin/config', requirePermission('settings:manage'), getAdminAiConfig);
aiRouter.patch(
  '/admin/config',
  requirePermission('settings:manage'),
  validateRequest(aiAdminConfigSchema),
  patchAdminAiConfig
);
aiRouter.get('/admin/metrics', requirePermission('settings:manage'), getAdminAiMetrics);
