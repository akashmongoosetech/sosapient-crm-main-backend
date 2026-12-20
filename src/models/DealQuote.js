import mongoose from 'mongoose';
import { baseSchemaOptions } from './schemaOptions.js';

export const QUOTE_STATUSES = [
  'Draft',
  'Sent',
  'Viewed',
  'Approved',
  'Declined',
  'Expired',
];

export const DISCOUNT_TYPES = ['percent', 'flat'];

const quoteLineItemSchema = new mongoose.Schema(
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

const dealQuoteSchema = new mongoose.Schema(
  {
    quote_number: { type: String, required: true, unique: true, trim: true },
    title: { type: String, required: true, trim: true, maxlength: 160 },
    deal_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Deal', required: true },
    customer_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', default: null },
    lead_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Lead', default: null },
    owner_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    assigned_manager: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    company_name: { type: String, default: '', trim: true, maxlength: 160 },
    recipient_name: { type: String, required: true, trim: true, maxlength: 120 },
    recipient_email: { type: String, required: true, trim: true, lowercase: true, maxlength: 160 },
    currency: { type: String, default: 'INR', trim: true, maxlength: 8 },
    valid_until: { type: String, default: '', trim: true },
    status: { type: String, enum: QUOTE_STATUSES, default: 'Draft' },
    line_items: { type: [quoteLineItemSchema], default: [] },
    discount_type: { type: String, enum: DISCOUNT_TYPES, default: 'percent' },
    discount_value: { type: Number, min: 0, default: 0 },
    tax_rate_pct: { type: Number, min: 0, max: 100, default: 18 },
    subtotal_amount: { type: Number, min: 0, default: 0 },
    discount_amount: { type: Number, min: 0, default: 0 },
    tax_amount: { type: Number, min: 0, default: 0 },
    total_amount: { type: Number, min: 0, default: 0 },
    executive_summary: { type: String, default: '', trim: true, maxlength: 3000 },
    terms_and_conditions: { type: String, default: '', trim: true, maxlength: 3000 },
    share_token: { type: String, required: true, unique: true, trim: true },
    share_enabled: { type: Boolean, default: true },
    sync_deal_value: { type: Boolean, default: true },
    sent_at: { type: Date, default: null },
    first_viewed_at: { type: Date, default: null },
    last_viewed_at: { type: Date, default: null },
    view_count: { type: Number, min: 0, default: 0 },
    approved_at: { type: Date, default: null },
    approved_by_name: { type: String, default: '', trim: true, maxlength: 120 },
    approved_by_email: { type: String, default: '', trim: true, lowercase: true, maxlength: 160 },
    approval_signature: { type: String, default: '', trim: true, maxlength: 160 },
    approval_note: { type: String, default: '', trim: true, maxlength: 1000 },
    declined_at: { type: Date, default: null },
    decline_reason: { type: String, default: '', trim: true, maxlength: 1000 },
    is_deleted: { type: Boolean, default: false },
    created_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    updated_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  baseSchemaOptions
);

dealQuoteSchema.index({ deal_id: 1, is_deleted: 1, created_at: -1 });
dealQuoteSchema.index({ customer_id: 1, is_deleted: 1, created_at: -1 });
dealQuoteSchema.index({ owner_id: 1, status: 1, is_deleted: 1 });

export const DealQuote =
  mongoose.models.DealQuote || mongoose.model('DealQuote', dealQuoteSchema);
