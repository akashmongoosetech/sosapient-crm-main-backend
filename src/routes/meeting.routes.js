import { Router } from 'express';
import {
  createMeeting,
  downloadMeetingIcs,
  getMeetingAvailability,
  getSchedulerOptions,
  listMeetings,
  processDueRemindersEndpoint,
  sendMeetingReminderNow,
  updateMeeting,
} from '../controllers/meeting.controller.js';
import { requireAuth, requirePermission } from '../middleware/auth.middleware.js';
import { validateRequest } from '../middleware/validate.middleware.js';
import { createMeetingSchema, updateMeetingSchema } from '../validators/meeting.validator.js';

export const meetingRouter = Router();

meetingRouter.get('/', requireAuth, requirePermission('activities:read'), listMeetings);
meetingRouter.get('/availability', requireAuth, requirePermission('activities:read'), getMeetingAvailability);
meetingRouter.get('/scheduler-options', requireAuth, requirePermission('activities:read'), getSchedulerOptions);
meetingRouter.post('/process-reminders', requireAuth, requirePermission('activities:update'), processDueRemindersEndpoint);
meetingRouter.post('/', requireAuth, requirePermission('activities:create'), validateRequest(createMeetingSchema), createMeeting);
meetingRouter.patch('/:id', requireAuth, requirePermission('activities:update'), validateRequest(updateMeetingSchema), updateMeeting);
meetingRouter.post('/:id/remind', requireAuth, requirePermission('activities:update'), sendMeetingReminderNow);
meetingRouter.get('/:id/ics', requireAuth, requirePermission('activities:read'), downloadMeetingIcs);
