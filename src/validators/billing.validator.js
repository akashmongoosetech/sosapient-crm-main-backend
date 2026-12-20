import { z } from 'zod';
import { BILLING_CYCLES, CONTRACT_STATUSES } from '../models/ContractRenewal.js';
import { DISCOUNT_TYPES } from '../models/DealQuote.js';
import { PAYMENT_METHODS, PAYMENT_TERMS_OPTIONS } from '../models/Invoice.js';

const billingLineItemSchema = z
  .object({
    name: z.string().trim().min(1, 'Line item name is required').max(160),
    description: z.string().trim().max(500).optional().default(''),
    quantity: z.coerce.number().min(0.01, 'Quantity must be positive').max(100000),
    unit_price: z.coerce.number().min(0, 'Unit price cannot be negative').max(1000000000),
    discount_pct: z.coerce.number().min(0).max(100).optional().default(0),
  })
  .strict();

export const createInvoiceSchema = z
  .object({
    title: z.string().trim().min(2, 'Invoice title must be at least 2 characters').max(160),
    deal_id: z.string().trim().min(1, 'Deal ID is required'),
    customer_id: z.string().trim().optional().nullable(),
    quote_id: z.string().trim().optional().nullable(),
    recipient_name: z.string().trim().min(1, 'Recipient name is required').max(120),
    recipient_email: z.string().trim().email('Valid recipient email is required').max(160),
    currency: z.string().trim().min(2).max(8).optional().default('INR'),
    issue_date: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Issue date must be YYYY-MM-DD')
      .optional(),
    due_date: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Due date must be YYYY-MM-DD')
      .optional(),
    payment_terms: z.enum(PAYMENT_TERMS_OPTIONS).optional().default('Net 15'),
    line_items: z.array(billingLineItemSchema).min(1, 'Add at least one line item').max(50),
    discount_type: z.enum(DISCOUNT_TYPES).optional().default('percent'),
    discount_value: z.coerce.number().min(0).optional().default(0),
    tax_rate_pct: z.coerce.number().min(0).max(100).optional().default(18),
    payment_instructions: z.string().trim().max(2000).optional().default(''),
    notes: z.string().trim().max(2000).optional().default(''),
    send_immediately: z.boolean().optional().default(false),
    custom_message: z.string().trim().max(1500).optional().default(''),
  })
  .strict();

export const convertQuoteToInvoiceSchema = z
  .object({
    title: z.string().trim().min(2).max(160).optional(),
    issue_date: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    due_date: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    payment_terms: z.enum(PAYMENT_TERMS_OPTIONS).optional().default('Net 15'),
    payment_instructions: z.string().trim().max(2000).optional().default(''),
    notes: z.string().trim().max(2000).optional().default(''),
    send_immediately: z.boolean().optional().default(false),
    custom_message: z.string().trim().max(1500).optional().default(''),
  })
  .strict();

export const updateInvoiceSchema = z
  .object({
    title: z.string().trim().min(2).max(160).optional(),
    recipient_name: z.string().trim().min(1).max(120).optional(),
    recipient_email: z.string().trim().email().max(160).optional(),
    currency: z.string().trim().min(2).max(8).optional(),
    issue_date: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    due_date: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    payment_terms: z.enum(PAYMENT_TERMS_OPTIONS).optional(),
    line_items: z.array(billingLineItemSchema).min(1).max(50).optional(),
    discount_type: z.enum(DISCOUNT_TYPES).optional(),
    discount_value: z.coerce.number().min(0).optional(),
    tax_rate_pct: z.coerce.number().min(0).max(100).optional(),
    payment_instructions: z.string().trim().max(2000).optional(),
    notes: z.string().trim().max(2000).optional(),
    share_enabled: z.boolean().optional(),
  })
  .strict();

export const sendInvoiceSchema = z
  .object({
    custom_message: z.string().trim().max(1500).optional().default(''),
    recipient_email: z.string().trim().email().max(160).optional(),
    recipient_name: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

export const recordPaymentSchema = z
  .object({
    amount: z.coerce.number().positive('Payment amount must be greater than zero').max(1000000000),
    paid_at: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Payment date must be YYYY-MM-DD')
      .optional(),
    method: z.enum(PAYMENT_METHODS).optional().default('Bank Transfer'),
    reference: z.string().trim().max(120).optional().default(''),
    notes: z.string().trim().max(500).optional().default(''),
    send_receipt: z.boolean().optional().default(true),
    create_renewal: z.boolean().optional().default(false),
    billing_cycle: z.enum(BILLING_CYCLES).optional().default('Annual'),
    contract_start_date: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    auto_renew: z.boolean().optional().default(true),
  })
  .strict();

export const voidInvoiceSchema = z
  .object({
    reason: z.string().trim().max(500).optional().default('Voided by finance/sales team'),
  })
  .strict();

export const createContractSchema = z
  .object({
    title: z.string().trim().min(2, 'Contract title is required').max(160),
    deal_id: z.string().trim().min(1, 'Deal ID is required'),
    customer_id: z.string().trim().optional().nullable(),
    source_invoice_id: z.string().trim().optional().nullable(),
    source_quote_id: z.string().trim().optional().nullable(),
    contact_name: z.string().trim().max(120).optional().default(''),
    contact_email: z.string().trim().email().max(160).optional().or(z.literal('')),
    currency: z.string().trim().min(2).max(8).optional().default('INR'),
    contract_value: z.coerce.number().min(0, 'Contract value cannot be negative').max(1000000000),
    billing_cycle: z.enum(BILLING_CYCLES).optional().default('Annual'),
    start_date: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'Start date must be YYYY-MM-DD'),
    end_date: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'End date must be YYYY-MM-DD').optional(),
    renewal_date: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'Renewal date must be YYYY-MM-DD').optional(),
    auto_renew: z.boolean().optional().default(true),
    notice_days: z.coerce.number().int().min(1).max(180).optional().default(30),
    notes: z.string().trim().max(2000).optional().default(''),
  })
  .strict();

export const updateContractSchema = z
  .object({
    title: z.string().trim().min(2).max(160).optional(),
    contact_name: z.string().trim().max(120).optional(),
    contact_email: z.string().trim().email().max(160).optional().or(z.literal('')),
    currency: z.string().trim().min(2).max(8).optional(),
    contract_value: z.coerce.number().min(0).max(1000000000).optional(),
    billing_cycle: z.enum(BILLING_CYCLES).optional(),
    start_date: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    end_date: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    renewal_date: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    auto_renew: z.boolean().optional(),
    notice_days: z.coerce.number().int().min(1).max(180).optional(),
    status: z.enum(CONTRACT_STATUSES).optional(),
    notes: z.string().trim().max(2000).optional(),
  })
  .strict();

export const bulkRemindInvoicesSchema = z
  .object({
    invoice_ids: z.array(z.string().trim().min(1)).min(1, 'Select at least one invoice').max(50),
    custom_message: z.string().trim().max(1500).optional().default(''),
  })
  .strict();

export const bulkVoidInvoicesSchema = z
  .object({
    invoice_ids: z.array(z.string().trim().min(1)).min(1, 'Select at least one invoice').max(50),
    reason: z.string().trim().max(500).optional().default('Voided in bulk from Billing Command Center'),
  })
  .strict();

export const bulkSpawnRenewalsSchema = z
  .object({
    contract_ids: z.array(z.string().trim().min(1)).min(1, 'Select at least one contract').max(50),
  })
  .strict();

export const bulkUpdateContractsStatusSchema = z
  .object({
    contract_ids: z.array(z.string().trim().min(1)).min(1, 'Select at least one contract').max(50),
    status: z.enum(CONTRACT_STATUSES),
  })
  .strict();

