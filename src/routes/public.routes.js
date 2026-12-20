import { Router } from 'express';
import {
  decidePublicProposal,
  getPublicInvoice,
  getPublicProposal,
  submitPublicInquiry,
  trackEmailClick,
  trackEmailOpen,
} from '../controllers/public.controller.js';
import { publicFormRateLimiter } from '../middleware/rateLimit.middleware.js';
import { validateRequest } from '../middleware/validate.middleware.js';
import { publicInquirySchema } from '../validators/public.validator.js';
import { publicProposalDecisionSchema } from '../validators/quote.validator.js';

export const publicRouter = Router();

publicRouter.post(
  '/inquiries',
  publicFormRateLimiter,
  validateRequest(publicInquirySchema),
  submitPublicInquiry
);

publicRouter.get('/email-track/open/:token.gif', trackEmailOpen);
publicRouter.get('/email-track/click/:token', trackEmailClick);

publicRouter.get('/proposals/:token', publicFormRateLimiter, getPublicProposal);
publicRouter.post(
  '/proposals/:token/decision',
  publicFormRateLimiter,
  validateRequest(publicProposalDecisionSchema),
  decidePublicProposal
);
publicRouter.get('/invoices/:token', publicFormRateLimiter, getPublicInvoice);
