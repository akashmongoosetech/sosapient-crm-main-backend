import { Router } from 'express';
import {
  createQuote,
  deleteQuote,
  getQuote,
  listQuotes,
  sendQuoteProposal,
  updateQuote,
} from '../controllers/quote.controller.js';
import {
  requireAnyPermission,
  requireAuth,
  requirePermission,
} from '../middleware/auth.middleware.js';
import { validateRequest } from '../middleware/validate.middleware.js';
import {
  createQuoteSchema,
  sendQuoteSchema,
  updateQuoteSchema,
} from '../validators/quote.validator.js';

export const quoteRouter = Router();

quoteRouter.get('/', requireAuth, requirePermission('deals:read'), listQuotes);
quoteRouter.get('/:id', requireAuth, requirePermission('deals:read'), getQuote);
quoteRouter.post(
  '/',
  requireAuth,
  requireAnyPermission('deals:create', 'deals:update'),
  validateRequest(createQuoteSchema),
  createQuote
);
quoteRouter.patch(
  '/:id',
  requireAuth,
  requirePermission('deals:update'),
  validateRequest(updateQuoteSchema),
  updateQuote
);
quoteRouter.post(
  '/:id/send',
  requireAuth,
  requirePermission('deals:update'),
  validateRequest(sendQuoteSchema),
  sendQuoteProposal
);
quoteRouter.delete(
  '/:id',
  requireAuth,
  requireAnyPermission('deals:delete', 'deals:update'),
  deleteQuote
);
