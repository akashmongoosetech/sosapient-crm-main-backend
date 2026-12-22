import { Router } from 'express';
import { getDatabaseHealth } from '../config/db.js';
import { sendSuccess } from '../utils/apiResponse.js';
import { adminRouter } from './admin.routes.js';
import { aiRouter } from './ai.routes.js';
import { emailGeneratorRouter } from './emailGenerator.routes.js';
import { analyticsRouter } from './analytics.routes.js';
import { authRouter } from './auth.routes.js';
import { billingRouter } from './billing.routes.js';
import { customerRouter } from './customer.routes.js';
import { dealRouter } from './deal.routes.js';
import { emailRouter } from './email.routes.js';
import { leadRouter } from './lead.routes.js';
import { meetingRouter } from './meeting.routes.js';
import { profileRouter } from './profile.routes.js';
import { publicRouter } from './public.routes.js';
import { quoteRouter } from './quote.routes.js';
import { workspaceRouter } from './workspace.routes.js';

export const apiV1Router = Router();

apiV1Router.get('/health', (_req, res) => {
  return sendSuccess(res, {
    status: 'ok',
    service: 'Sosapient-crm-backend',
    database: getDatabaseHealth(),
    timestamp: new Date().toISOString(),
  });
});

apiV1Router.use('/public', publicRouter);
apiV1Router.use('/auth', authRouter);
apiV1Router.use('/profile', profileRouter);
apiV1Router.use('/leads', leadRouter);
apiV1Router.use('/deals', dealRouter);
apiV1Router.use('/customers', customerRouter);
apiV1Router.use('/emails', emailRouter);
apiV1Router.use('/meetings', meetingRouter);
apiV1Router.use('/quotes', quoteRouter);
apiV1Router.use('/billing', billingRouter);
apiV1Router.use('/dashboard', analyticsRouter);
apiV1Router.use('/admin', adminRouter);
apiV1Router.use('/ai', aiRouter);
apiV1Router.use('/email-generator', emailGeneratorRouter);
apiV1Router.use('/', workspaceRouter);

