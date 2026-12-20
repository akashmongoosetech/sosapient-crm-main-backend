import mongoose from 'mongoose';
import { baseSchemaOptions } from './schemaOptions.js';

export const CONTRACT_STATUSES = [
  'Active',
  'Upcoming Renewal',
  'Renewal In Progress',
  'Renewed',
  'Churned',
  'Expired',
];

export const BILLING_CYCLES = ['Monthly', 'Quarterly', 'Semi-Annual', 'Annual'];

const contractRenewalSchema = new mongoose.Schema(
  {
    contract_number: { type: String, required: true, unique: true, trim: true },
    title: { type: String, required: true, trim: true, maxlength: 160 },
    customer_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', default: null },
    deal_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Deal', required: true },
    source_quote_id: { type: mongoose.Schema.Types.ObjectId, ref: 'DealQuote', default: null },
    source_invoice_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Invoice', default: null },
    renewal_deal_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Deal', default: null },
    owner_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    assigned_manager: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    company_name: { type: String, default: '', trim: true, maxlength: 160 },
    contact_name: { type: String, default: '', trim: true, maxlength: 120 },
    contact_email: { type: String, default: '', trim: true, lowercase: true, maxlength: 160 },
    currency: { type: String, default: 'INR', trim: true, maxlength: 8 },
    contract_value: { type: Number, required: true, min: 0, default: 0 },
    billing_cycle: { type: String, enum: BILLING_CYCLES, default: 'Annual' },
    start_date: { type: String, required: true, trim: true },
    end_date: { type: String, required: true, trim: true },
    renewal_date: { type: String, required: true, trim: true },
    auto_renew: { type: Boolean, default: true },
    notice_days: { type: Number, min: 1, max: 180, default: 30 },
    status: { type: String, enum: CONTRACT_STATUSES, default: 'Active' },
    reminder_stage: {
      type: String,
      enum: ['none', '60d', '30d', '14d', '7d', 'overdue'],
      default: 'none',
    },
    last_reminder_sent_at: { type: Date, default: null },
    notes: { type: String, default: '', trim: true, maxlength: 2000 },
    is_deleted: { type: Boolean, default: false },
    created_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    updated_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  baseSchemaOptions
);

contractRenewalSchema.index({ customer_id: 1, is_deleted: 1, renewal_date: 1 });
contractRenewalSchema.index({ deal_id: 1, is_deleted: 1, renewal_date: 1 });
contractRenewalSchema.index({ owner_id: 1, status: 1, renewal_date: 1, is_deleted: 1 });
contractRenewalSchema.index({ status: 1, renewal_date: 1, is_deleted: 1 });

export const ContractRenewal =
  mongoose.models.ContractRenewal ||
  mongoose.model('ContractRenewal', contractRenewalSchema);
