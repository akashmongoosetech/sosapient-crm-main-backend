import { Router } from 'express';
import {
  bulkUpdateScoringRules,
  createAdminUser,
  createInvitation,
  createScoringRule,
  deleteScoringRule,
  duplicateScoringRule,
  exportCrmSettings,
  exportScoringRules,
  getCrmSettings,
  getRolesMatrix,
  importCrmSettings,
  importScoringRules,
  listAdminUsers,
  listAuditLogs,
  listScoringRules,
  resetCrmSettings,
  resendWelcomeEmail,
  triggerScoringRecalculation,
  updateAdminUser,
  updateCrmSettings,
  updateRolePermissions,
  updateScoringConfig,
  updateScoringRule,
} from '../controllers/admin.controller.js';
import { requireAuth, requirePermission } from '../middleware/auth.middleware.js';
import { validateRequest } from '../middleware/validate.middleware.js';
import {
  createUserSchema,
  inviteUserSchema,
  scoringConfigSchema,
  scoringRuleSchema,
  scoringRuleUpdateSchema,
  updateRolePermissionsSchema,
  updateUserSchema,
} from '../validators/admin.validator.js';

export const adminRouter = Router();
adminRouter.use(requireAuth);

// Users & Invitations
adminRouter.get('/users', requirePermission('users:manage'), listAdminUsers);
adminRouter.post('/users', requirePermission('users:manage'), validateRequest(createUserSchema), createAdminUser);
adminRouter.post('/users/:id/resend-welcome', requirePermission('users:manage'), resendWelcomeEmail);
adminRouter.patch('/users/:id', requirePermission('users:manage'), validateRequest(updateUserSchema), updateAdminUser);
adminRouter.post('/invitations', requirePermission('users:manage'), validateRequest(inviteUserSchema), createInvitation);

// Roles & Permissions
adminRouter.get('/roles', requirePermission('roles:manage'), getRolesMatrix);
adminRouter.patch('/roles/:role', requirePermission('roles:manage'), validateRequest(updateRolePermissionsSchema), updateRolePermissions);

// Audit Logs
adminRouter.get('/audit-logs', requirePermission('audit:read'), listAuditLogs);

// CRM Settings
adminRouter.get('/settings', requirePermission('settings:manage'), getCrmSettings);
adminRouter.patch('/settings', requirePermission('settings:manage'), updateCrmSettings);
adminRouter.get('/settings/export', requirePermission('settings:manage'), exportCrmSettings);
adminRouter.post('/settings/import', requirePermission('settings:manage'), importCrmSettings);
adminRouter.post('/settings/reset', requirePermission('settings:manage'), resetCrmSettings);

// Automated Lead Scoring Rules
adminRouter.get('/scoring-rules', requirePermission('settings:manage'), listScoringRules);
adminRouter.post('/scoring-rules', requirePermission('settings:manage'), validateRequest(scoringRuleSchema), createScoringRule);
adminRouter.patch('/scoring-rules/:id', requirePermission('settings:manage'), validateRequest(scoringRuleUpdateSchema), updateScoringRule);
adminRouter.delete('/scoring-rules/:id', requirePermission('settings:manage'), deleteScoringRule);
adminRouter.patch('/scoring-config', requirePermission('settings:manage'), validateRequest(scoringConfigSchema), updateScoringConfig);
adminRouter.post('/scoring-rules/recalculate', requirePermission('settings:manage'), triggerScoringRecalculation);

// Lead Scoring Import/Export/Bulk
adminRouter.get('/scoring-rules/export', requirePermission('settings:manage'), exportScoringRules);
adminRouter.post('/scoring-rules/import', requirePermission('settings:manage'), importScoringRules);
adminRouter.patch('/scoring-rules/bulk', requirePermission('settings:manage'), bulkUpdateScoringRules);
adminRouter.post('/scoring-rules/:id/duplicate', requirePermission('settings:manage'), duplicateScoringRule);
