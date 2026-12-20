import { z } from 'zod';
import { DISCOUNT_TYPES } from '../models/DealQuote.js';

const lineItemSchema = z
  .object({
    name: z.string().trim().min(1, 'Line item name is required').max(160),
    description: z.string().trim().max(500).optional().default(''),
    quantity: z.coerce.number().min(0.01, 'Quantity must be positive').max(100000),
    unit_price: z.coerce.number().min(0, 'Unit price cannot be negative').max(1000000000),
    discount_pct: z.coerce.number().min(0).max(100).optional().default(0),
  })
  .strict();

export const createQuoteSchema = z
  .object({
    title: z.string().trim().min(2, 'Proposal title must be at least 2 characters').max(160),
    deal_id: z.string().trim().min(1, 'Deal ID is required'),
    customer_id: z.string().trim().optional().nullable(),
    recipient_name: z.string().trim().min(1, 'Recipient name is required').max(120),
    recipient_email: z.string().trim().email('Valid recipient email is required').max(160),
    currency: z.string().trim().min(2).max(8).optional().default('INR'),
    valid_until: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Validity date must be YYYY-MM-DD')
      .optional()
      .or(z.literal('')),
    line_items: z.array(lineItemSchema).min(1, 'Add at least one line item').max(50),
    discount_type: z.enum(DISCOUNT_TYPES).optional().default('percent'),
    discount_value: z.coerce.number().min(0).optional().default(0),
    tax_rate_pct: z.coerce.number().min(0).max(100).optional().default(18),
    executive_summary: z.string().trim().max(3000).optional().default(''),
    terms_and_conditions: z.string().trim().max(3000).optional().default(''),
    sync_deal_value: z.boolean().optional().default(true),
    send_immediately: z.boolean().optional().default(false),
    custom_message: z.string().trim().max(1500).optional().default(''),
  })
  .strict();

export const updateQuoteSchema = z
  .object({
    title: z.string().trim().min(2).max(160).optional(),
    recipient_name: z.string().trim().min(1).max(120).optional(),
    recipient_email: z.string().trim().email().max(160).optional(),
    currency: z.string().trim().min(2).max(8).optional(),
    valid_until: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional()
      .or(z.literal('')),
    line_items: z.array(lineItemSchema).min(1).max(50).optional(),
    discount_type: z.enum(DISCOUNT_TYPES).optional(),
    discount_value: z.coerce.number().min(0).optional(),
    tax_rate_pct: z.coerce.number().min(0).max(100).optional(),
    executive_summary: z.string().trim().max(3000).optional(),
    terms_and_conditions: z.string().trim().max(3000).optional(),
    sync_deal_value: z.boolean().optional(),
    share_enabled: z.boolean().optional(),
  })
  .strict();

export const sendQuoteSchema = z
  .object({
    custom_message: z.string().trim().max(1500).optional().default(''),
    recipient_email: z.string().trim().email().max(160).optional(),
    recipient_name: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

export const publicProposalDecisionSchema = z
  .object({
    decision: z.enum(['approve', 'decline']),
    signer_name: z.string().trim().min(2, 'Please enter your full name').max(120),
    signer_email: z.string().trim().email('Please enter a valid email address').max(160),
    note: z.string().trim().max(1000).optional().default(''),
  })
  .strict();
