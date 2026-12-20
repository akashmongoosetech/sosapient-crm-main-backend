import { Router } from 'express';
import {
  createTemplate,
  deleteTemplate,
  listEmailLogs,
  listTemplates,
  sendOrLogEmail,
  updateTemplate,
} from '../controllers/email.controller.js';
import {
  advanceEnrollmentStep,
  createSequence,
  deleteSequence,
  enrollLeadManually,
  listSequenceEnrollments,
  listSequences,
  runDueSequenceStepsNow,
  updateEnrollmentStatus,
  updateSequence,
} from '../controllers/emailSequence.controller.js';
import { requireAnyPermission, requireAuth, requirePermission } from '../middleware/auth.middleware.js';
import { validateRequest } from '../middleware/validate.middleware.js';
import {
  emailTemplateSchema,
  emailTemplateUpdateSchema,
  sendEmailSchema,
} from '../validators/email.validator.js';
import {
  emailSequenceCreateSchema,
  emailSequenceUpdateSchema,
  enrollLeadInSequenceSchema,
  updateEnrollmentStatusSchema,
} from '../validators/emailSequence.validator.js';

export const emailRouter = Router();
emailRouter.use(requireAuth);

emailRouter.get('/templates', requireAnyPermission('leads:read', 'customers:read', 'deals:read'), listTemplates);
emailRouter.post('/templates', requireAnyPermission('leads:read', 'customers:read', 'deals:read'), validateRequest(emailTemplateSchema), createTemplate);
emailRouter.patch('/templates/:id', requireAnyPermission('leads:read', 'customers:read', 'deals:read'), validateRequest(emailTemplateUpdateSchema), updateTemplate);
emailRouter.delete('/templates/:id', requireAnyPermission('leads:read', 'customers:read', 'deals:read'), deleteTemplate);

emailRouter.get('/logs', requirePermission('leads:read'), listEmailLogs);
emailRouter.post('/send', requirePermission('leads:update'), validateRequest(sendEmailSchema), sendOrLogEmail);

// Multi-step automated email follow-up sequences
emailRouter.get('/sequences', requirePermission('leads:read'), listSequences);
emailRouter.post(
  '/sequences',
  requirePermission('leads:update'),
  validateRequest(emailSequenceCreateSchema),
  createSequence
);
emailRouter.post('/sequences/process-due', requirePermission('leads:update'), runDueSequenceStepsNow);
emailRouter.get('/sequences/enrollments', requirePermission('leads:read'), listSequenceEnrollments);
emailRouter.post(
  '/sequences/enrollments/:enrollmentId/advance',
  requirePermission('leads:update'),
  advanceEnrollmentStep
);
emailRouter.patch(
  '/sequences/enrollments/:enrollmentId/status',
  requirePermission('leads:update'),
  validateRequest(updateEnrollmentStatusSchema),
  updateEnrollmentStatus
);
emailRouter.patch(
  '/sequences/:id',
  requirePermission('leads:update'),
  validateRequest(emailSequenceUpdateSchema),
  updateSequence
);
emailRouter.delete('/sequences/:id', requirePermission('leads:update'), deleteSequence);
emailRouter.post(
  '/sequences/:id/enroll',
  requirePermission('leads:update'),
  validateRequest(enrollLeadInSequenceSchema),
  enrollLeadManually
);
