import mongoose from 'mongoose';
import { baseSchemaOptions } from './schemaOptions.js';

const accountNoteSchema = new mongoose.Schema(
  {
    id: { type: String, required: true },
    text: { type: String, required: true, trim: true, maxlength: 2000 },
    author: { type: String, required: true, trim: true },
    author_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    created_at: { type: String, required: true },
  },
  { _id: false }
);

const accountContactSchema = new mongoose.Schema(
  {
    id: { type: String, required: true },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    email: { type: String, required: true, lowercase: true, trim: true },
    phone: { type: String, default: '', trim: true, maxlength: 40 },
    role: { type: String, default: 'Stakeholder', trim: true, maxlength: 80 },
    is_primary: { type: Boolean, default: false },
  },
  { _id: false }
);

const customerSchema = new mongoose.Schema(
  {
    customer_code: { type: String, required: true, unique: true, trim: true },
    company_name: { type: String, required: true, trim: true, maxlength: 140 },
    normalized_company: { type: String, required: true, lowercase: true, trim: true },
    primary_contact_name: { type: String, required: true, trim: true, maxlength: 120 },
    primary_email: { type: String, required: true, lowercase: true, trim: true },
    phone: { type: String, default: '', trim: true },
    industry: { type: String, default: '', trim: true },
    website: { type: String, default: '', trim: true },
    city: { type: String, default: '', trim: true },
    country: { type: String, default: 'United States', trim: true },
    account_tier: {
      type: String,
      enum: ['Enterprise', 'Strategic', 'Mid-Market', 'SMB'],
      default: 'Mid-Market',
    },
    account_status: {
      type: String,
      enum: ['Active', 'Expansion', 'Prospect', 'At Risk', 'Churned'],
      default: 'Active',
    },
    annual_revenue: { type: Number, min: 0, default: 0 },
    employee_count: { type: Number, min: 0, default: 0 },
    owner_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    assigned_manager: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    account_summary: { type: String, default: '', trim: true, maxlength: 2000 },
    contacts: { type: [accountContactSchema], default: () => [] },
    notes: { type: [accountNoteSchema], default: () => [] },
    is_deleted: { type: Boolean, default: false },
    created_from_lead_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Lead', default: null },
  },
  baseSchemaOptions
);

// Compound unique index enforces zero duplicate customer creation on lead conversion
customerSchema.index({ normalized_company: 1, primary_email: 1 }, { unique: true });
customerSchema.index({ is_deleted: 1, owner_id: 1, company_name: 1 });
customerSchema.index({ normalized_company: 1 });

export const Customer =
  mongoose.models.Customer || mongoose.model('Customer', customerSchema);
