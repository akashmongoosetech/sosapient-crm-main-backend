import { Router } from 'express';
import {
  addInvoicePayment,
  bulkRemindInvoices,
  bulkSpawnRenewals,
  bulkUpdateContractsStatus,
  bulkVoidInvoices,
  convertQuoteToInvoice,
  createContract,
  createInvoice,
  deleteContract,
  exportBillingContractsCsv,
  exportBillingInvoicesCsv,
  getBillingCommandCenter,
  getInvoice,
  listContracts,
  listInvoices,
  remindInvoice,
  runBillingAlertSweep,
  sendInvoice,
  spawnRenewalDeal,
  updateContract,
  updateInvoice,
  voidInvoice,
} from '../controllers/billing.controller.js';
import {
  requireAnyPermission,
  requireAuth,
  requirePermission,
} from '../middleware/auth.middleware.js';
import { validateRequest } from '../middleware/validate.middleware.js';
import {
  bulkRemindInvoicesSchema,
  bulkSpawnRenewalsSchema,
  bulkUpdateContractsStatusSchema,
  bulkVoidInvoicesSchema,
  convertQuoteToInvoiceSchema,
  createContractSchema,
  createInvoiceSchema,
  recordPaymentSchema,
  sendInvoiceSchema,
  updateContractSchema,
  updateInvoiceSchema,
  voidInvoiceSchema,
} from '../validators/billing.validator.js';

export const billingRouter = Router();

// Global Billing, AR Aging & Renewal Command Center
billingRouter.get('/overview', requireAuth, requirePermission('deals:read'), getBillingCommandCenter);
billingRouter.post('/alerts/run', requireAuth, requirePermission('deals:update'), runBillingAlertSweep);

// Invoices & Payments
billingRouter.get('/invoices/export', requireAuth, requirePermission('deals:read'), exportBillingInvoicesCsv);
billingRouter.post(
  '/invoices/bulk-remind',
  requireAuth,
  requirePermission('deals:update'),
  validateRequest(bulkRemindInvoicesSchema),
  bulkRemindInvoices
);
billingRouter.post(
  '/invoices/bulk-void',
  requireAuth,
  requireAnyPermission('deals:delete', 'deals:update'),
  validateRequest(bulkVoidInvoicesSchema),
  bulkVoidInvoices
);
billingRouter.get('/invoices', requireAuth, requirePermission('deals:read'), listInvoices);
billingRouter.get('/invoices/:id', requireAuth, requirePermission('deals:read'), getInvoice);
billingRouter.post(
  '/invoices',
  requireAuth,
  requireAnyPermission('deals:create', 'deals:update'),
  validateRequest(createInvoiceSchema),
  createInvoice
);
billingRouter.post(
  '/invoices/from-quote/:quoteId',
  requireAuth,
  requireAnyPermission('deals:create', 'deals:update'),
  validateRequest(convertQuoteToInvoiceSchema),
  convertQuoteToInvoice
);
billingRouter.patch(
  '/invoices/:id',
  requireAuth,
  requirePermission('deals:update'),
  validateRequest(updateInvoiceSchema),
  updateInvoice
);
billingRouter.post(
  '/invoices/:id/send',
  requireAuth,
  requirePermission('deals:update'),
  validateRequest(sendInvoiceSchema),
  sendInvoice
);
billingRouter.post(
  '/invoices/:id/remind',
  requireAuth,
  requirePermission('deals:update'),
  validateRequest(sendInvoiceSchema),
  remindInvoice
);
billingRouter.post(
  '/invoices/:id/payments',
  requireAuth,
  requirePermission('deals:update'),
  validateRequest(recordPaymentSchema),
  addInvoicePayment
);
billingRouter.post(
  '/invoices/:id/void',
  requireAuth,
  requireAnyPermission('deals:delete', 'deals:update'),
  validateRequest(voidInvoiceSchema),
  voidInvoice
);

// Contract Renewals
billingRouter.get('/contracts/export', requireAuth, requirePermission('deals:read'), exportBillingContractsCsv);
billingRouter.post(
  '/contracts/bulk-spawn-renewals',
  requireAuth,
  requireAnyPermission('deals:create', 'deals:update'),
  validateRequest(bulkSpawnRenewalsSchema),
  bulkSpawnRenewals
);
billingRouter.post(
  '/contracts/bulk-status',
  requireAuth,
  requirePermission('deals:update'),
  validateRequest(bulkUpdateContractsStatusSchema),
  bulkUpdateContractsStatus
);
billingRouter.get('/contracts', requireAuth, requirePermission('deals:read'), listContracts);
billingRouter.post(
  '/contracts',
  requireAuth,
  requireAnyPermission('deals:create', 'deals:update'),
  validateRequest(createContractSchema),
  createContract
);
billingRouter.patch(
  '/contracts/:id',
  requireAuth,
  requirePermission('deals:update'),
  validateRequest(updateContractSchema),
  updateContract
);
billingRouter.post(
  '/contracts/:id/spawn-renewal',
  requireAuth,
  requireAnyPermission('deals:create', 'deals:update'),
  spawnRenewalDeal
);
billingRouter.delete(
  '/contracts/:id',
  requireAuth,
  requireAnyPermission('deals:delete', 'deals:update'),
  deleteContract
);
