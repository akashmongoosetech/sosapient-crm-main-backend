import { Router } from 'express';
import {
  exportAnalyticsCsv,
  getDashboardLayout,
  getDashboardOverview,
  getTvOverview,
  resetDashboardLayout,
  saveDashboardLayout,
} from '../controllers/analytics.controller.js';
import { requireAuth, requirePermission } from '../middleware/auth.middleware.js';
import { validateRequest } from '../middleware/validate.middleware.js';
import { dashboardLayoutSchema } from '../validators/admin.validator.js';

export const analyticsRouter = Router();
analyticsRouter.use(requireAuth);

analyticsRouter.get('/overview', getDashboardOverview);
analyticsRouter.get('/export', exportAnalyticsCsv);
analyticsRouter.get('/tv-overview', requirePermission('dashboard:tv'), getTvOverview);
analyticsRouter.get('/layout', getDashboardLayout);
analyticsRouter.put('/layout', validateRequest(dashboardLayoutSchema), saveDashboardLayout);
analyticsRouter.delete('/layout', resetDashboardLayout);
