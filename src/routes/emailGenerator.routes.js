import { Router } from 'express';
import { requireAuth, requirePermission } from '../middleware/auth.middleware.js';
import { aiRateLimiter } from '../middleware/rateLimit.middleware.js';
import { validateRequest } from '../middleware/validate.middleware.js';
import {
  getCategories,
  getTonesList,
  getCategoryDetails,
  generate,
  improve,
  regenerate,
  adjustToneEndpoint,
  searchCrmRecords,
  getHistory,
  getHistoryById,
  updateHistoryStatus,
  getAnalytics,
} from '../controllers/emailGeneratorController.js';

export const emailGeneratorRouter = Router();

emailGeneratorRouter.use(requireAuth);

// Public endpoints (no specific permission needed beyond auth)
emailGeneratorRouter.get('/categories', getCategories);
emailGeneratorRouter.get('/tones', getTonesList);
emailGeneratorRouter.get('/categories/:categoryId', getCategoryDetails);

// Email generation endpoints - require leads:read permission for CRM context access
emailGeneratorRouter.post(
  '/generate',
  aiRateLimiter,
  requirePermission('leads:read'),
  generate
);

emailGeneratorRouter.post(
  '/improve',
  aiRateLimiter,
  requirePermission('leads:read'),
  improve
);

emailGeneratorRouter.post(
  '/regenerate',
  aiRateLimiter,
  requirePermission('leads:read'),
  regenerate
);

emailGeneratorRouter.post(
  '/adjust-tone',
  aiRateLimiter,
  requirePermission('leads:read'),
  adjustToneEndpoint
);

// CRM record search for record picker
emailGeneratorRouter.get(
  '/search-records',
  requirePermission('leads:read'),
  searchCrmRecords
);

// Generation history endpoints
emailGeneratorRouter.get('/history', getHistory);
emailGeneratorRouter.get('/history/:historyId', getHistoryById);
emailGeneratorRouter.patch('/history/:historyId', updateHistoryStatus);

// Analytics endpoint
emailGeneratorRouter.get('/analytics', getAnalytics);