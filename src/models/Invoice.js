import mongoose from 'mongoose';
import { DISCOUNT_TYPES } from './DealQuote.js';
import { baseSchemaOptions } from './schemaOptions.js';

export const INVOICE_STATUSES = [
  'Draft',
  'Sent',
  'Viewed',
  'Partially Paid',
  'Paid',
  'Overdue',
  'Void',
];

export const PAYMENT_METHODS = [
  'Bank Transfer',
  'UPI',
  'Wire',
  'Credit Card',
  'Cheque',
  'Other',
];

export const PAYMENT_TERMS_OPTIONS = [
  'Due on Receipt',
  'Net 7',
  'Net 15',
  'Net 30',
  'Net 45',
  'Net 60',
  'Custom',
];

const invoiceLineItemSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 160 },
    description: { type: String, default: '', trim: true, maxlength: 500 },
    quantity: { type: Number, required: true, min: 0.01, default: 1 },
    unit_price: { type: Number, required: true, min: 0, default: 0 },
    discount_pct: { type: Number, min: 0, max: 100, default: 0 },
    line_total: { type: Number, required: true, min: 0, default: 0 },
  },
  { _id: false }
);

const invoicePaymentSchema = new mongoose.Schema(
  {
    id: { type: String, required: true, trim: true },
    amount: { type: Number, required: true, min: 0.01 },
    paid_at: { type: String, required: true, trim: true },
    method: { type: String, enum: PAYMENT_METHODS, default: 'Bank Transfer' },
    reference: { type: String, default: '', trim: true, maxlength: 120 },
    notes: { type: String, default: '', trim: true, maxlength: 500 },
    recorded_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    recorded_by_name: { type: String, default: '', trim: true, maxlength: 120 },
    created_at: { type: Date, default: Date.now },
  },
  { _id: false }
);

const invoiceSchema = new mongoose.Schema(
  {
    invoice_number: { type: String, required: true, unique: true, trim: true },
    title: { type: String, required: true, trim: true, maxlength: 160 },
    quote_id: { type: mongoose.Schema.Types.ObjectId, ref: 'DealQuote', default: null },
    deal_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Deal', required: true },
    customer_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', default: null },
    lead_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Lead', default: null },
    contract_id: { type: mongoose.Schema.Types.ObjectId, ref: 'ContractRenewal', default: null },
    owner_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    assigned_manager: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    company_name: { type: String, default: '', trim: true, maxlength: 160 },
    recipient_name: { type: String, required: true, trim: true, maxlength: 120 },
    recipient_email: { type: String, required: true, trim: true, lowercase: true, maxlength: 160 },
    currency: { type: String, default: 'INR', trim: true, maxlength: 8 },
    issue_date: { type: String, required: true, trim: true },
    due_date: { type: String, required: true, trim: true },
    payment_terms: { type: String, enum: PAYMENT_TERMS_OPTIONS, default: 'Net 15' },
    status: { type: String, enum: INVOICE_STATUSES, default: 'Draft' },
    line_items: { type: [invoiceLineItemSchema], default: [] },
    discount_type: { type: String, enum: DISCOUNT_TYPES, default: 'percent' },
    discount_value: { type: Number, min: 0, default: 0 },
    tax_rate_pct: { type: Number, min: 0, max: 100, default: 18 },
    subtotal_amount: { type: Number, min: 0, default: 0 },
    discount_amount: { type: Number, min: 0, default: 0 },
    tax_amount: { type: Number, min: 0, default: 0 },
    total_amount: { type: Number, min: 0, default: 0 },
    payments: { type: [invoicePaymentSchema], default: [] },
    amount_paid: { type: Number, min: 0, default: 0 },
    balance_due: { type: Number, min: 0, default: 0 },
    payment_instructions: { type: String, default: '', trim: true, maxlength: 2000 },
    notes: { type: String, default: '', trim: true, maxlength: 2000 },
    share_token: { type: String, required: true, unique: true, trim: true },
    share_enabled: { type: Boolean, default: true },
    sent_at: { type: Date, default: null },
    first_viewed_at: { type: Date, default: null },
    last_viewed_at: { type: Date, default: null },
    view_count: { type: Number, min: 0, default: 0 },
    paid_at: { type: Date, default: null },
    voided_at: { type: Date, default: null },
    void_reason: { type: String, default: '', trim: true, maxlength: 500 },
    reminder_count: { type: Number, min: 0, default: 0 },
    last_reminder_sent_at: { type: Date, default: null },
    auto_overdue_notified_at: { type: Date, default: null },
    is_deleted: { type: Boolean, default: false },
    created_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    updated_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  baseSchemaOptions
);

invoiceSchema.index({ deal_id: 1, is_deleted: 1, created_at: -1 });
invoiceSchema.index({ customer_id: 1, is_deleted: 1, created_at: -1 });
invoiceSchema.index({ owner_id: 1, status: 1, due_date: 1, is_deleted: 1 });
invoiceSchema.index({ status: 1, due_date: 1, is_deleted: 1 });
invoiceSchema.index(
  { quote_id: 1 },
  {
    partialFilterExpression: { quote_id: { $type: 'objectId' }, is_deleted: false },
  }
);

export const Invoice = mongoose.models.Invoice || mongoose.model('Invoice', invoiceSchema);
