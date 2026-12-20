import { Router } from 'express';
import {
  addCustomerContact,
  addCustomerNote,
  createCustomer,
  createCustomerDeal,
  deleteCustomer,
  exportCustomersCsv,
  getCustomerDetail,
  getCustomerTimeline,
  listCustomers,
  removeCustomerContact,
  sendCustomerEmail,
  updateCustomer,
} from '../controllers/customer.controller.js';
import { requireAnyPermission, requireAuth } from '../middleware/auth.middleware.js';
import { validateRequest } from '../middleware/validate.middleware.js';
import {
  customerContactSchema,
  customerCreateSchema,
  customerDealCreateSchema,
  customerEmailCreateSchema,
  customerNoteSchema,
  customerUpdateSchema,
} from '../validators/customer.validator.js';

export const customerRouter = Router();
customerRouter.use(requireAuth);

customerRouter.get('/', requireAnyPermission('customers:read', 'deals:read'), listCustomers);
customerRouter.get('/export', requireAnyPermission('customers:read', 'deals:export', 'deals:read'), exportCustomersCsv);
customerRouter.get('/:id/timeline', requireAnyPermission('customers:read', 'deals:read'), getCustomerTimeline);
customerRouter.get('/:id', requireAnyPermission('customers:read', 'deals:read'), getCustomerDetail);
customerRouter.post('/', requireAnyPermission('customers:create', 'deals:create'), validateRequest(customerCreateSchema), createCustomer);
customerRouter.patch('/:id', requireAnyPermission('customers:update', 'deals:update'), validateRequest(customerUpdateSchema), updateCustomer);
customerRouter.delete('/:id', requireAnyPermission('customers:delete', 'deals:delete'), deleteCustomer);

customerRouter.post('/:id/notes', requireAnyPermission('customers:update', 'deals:update'), validateRequest(customerNoteSchema), addCustomerNote);
customerRouter.post('/:id/contacts', requireAnyPermission('customers:update', 'deals:update'), validateRequest(customerContactSchema), addCustomerContact);
customerRouter.delete('/:id/contacts/:contactId', requireAnyPermission('customers:update', 'deals:update'), removeCustomerContact);
customerRouter.post('/:id/deals', requireAnyPermission('deals:create', 'customers:update'), validateRequest(customerDealCreateSchema), createCustomerDeal);
customerRouter.post('/:id/emails', requireAnyPermission('customers:update', 'leads:update', 'deals:update'), validateRequest(customerEmailCreateSchema), sendCustomerEmail);
