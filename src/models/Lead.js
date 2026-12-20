import mongoose from 'mongoose';
import { LEAD_STATUSES, PRIORITIES } from '../constants/scoring.js';
import { baseSchemaOptions } from './schemaOptions.js';

const LEAD_LABEL_COLORS = [
  'indigo',
  'emerald',
  'amber',
  'rose',
  'sky',
  'violet',
  'teal',
  'orange',
  'slate',
];

const leadLabelSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 40 },
    color: { type: String, enum: LEAD_LABEL_COLORS, default: 'indigo' },
  },
  { _id: false }
);

const leadNoteSchema = new mongoose.Schema(
  {
    id: { type: String, required: true },
    text: { type: String, required: true, trim: true },
    author: { type: String, required: true },
    created_at: { type: String, required: true },
  },
  { _id: false }
);

const scoreBreakdownSchema = new mongoose.Schema(
  {
    rule_id: { type: String, required: true },
    rule_name: { type: String, required: true },
    category: { type: String, required: true },
    points: { type: Number, required: true },
    matched_reason: { type: String, default: '' },
  },
  { _id: false }
);

const aiPredictionFactorSchema = new mongoose.Schema(
  {
    factor: { type: String, required: true, trim: true },
    impact: { type: String, enum: ['high', 'medium', 'low'], default: 'medium' },
    evidence: { type: String, default: '', trim: true },
  },
  { _id: false }
);

const aiPredictionSchema = new mongoose.Schema(
  {
    conversion_probability: { type: Number, min: 0, max: 100, default: null },
    confidence: { type: String, enum: ['High', 'Medium', 'Low'], default: 'Medium' },
    predicted_days_to_close: { type: Number, min: 0, default: null },
    summary: { type: String, default: '', trim: true },
    positive_factors: { type: [aiPredictionFactorSchema], default: [] },
    risk_factors: { type: [aiPredictionFactorSchema], default: [] },
    next_best_action: { type: String, default: '', trim: true },
    model: { type: String, default: '' },
    provider: { type: String, default: '' },
    predicted_at: { type: Date, default: null },
    engagement_snapshot: {
      total_emails: { type: Number, default: 0 },
      inbound_emails: { type: Number, default: 0 },
      outbound_emails: { type: Number, default: 0 },
      email_reply_rate: { type: Number, default: 0 },
      total_activities: { type: Number, default: 0 },
      completed_activities: { type: Number, default: 0 },
      overdue_activities: { type: Number, default: 0 },
      high_intent_activities: { type: Number, default: 0 },
      notes_count: { type: Number, default: 0 },
      days_since_last_touch: { type: Number, default: null },
      lead_age_days: { type: Number, default: 0 },
      engagement_score: { type: Number, default: 0 },
    },
  },
  { _id: false }
);

const leadSchema = new mongoose.Schema(
  {
    lead_code: { type: String, required: true, unique: true, trim: true },
    first_name: { type: String, required: true, trim: true, maxlength: 80 },
    last_name: { type: String, default: '', trim: true, maxlength: 80 },
    company_name: { type: String, required: true, trim: true, maxlength: 140 },
    email: { type: String, default: '', lowercase: true, trim: true },
    phone: { type: String, default: '', trim: true, maxlength: 40 },
    alternate_phone: { type: String, default: '', trim: true, maxlength: 40 },
    website: { type: String, default: '', trim: true, maxlength: 200 },
    industry: { type: String, default: 'Technology', trim: true, maxlength: 80 },
    designation: { type: String, default: '', trim: true, maxlength: 100 },
    country: { type: String, default: 'India', trim: true, maxlength: 80 },
    state: { type: String, default: '', trim: true, maxlength: 80 },
    city: { type: String, default: '', trim: true, maxlength: 80 },
    address: { type: String, default: '', trim: true, maxlength: 240 },
    lead_source: { type: String, default: 'Website', trim: true, maxlength: 60 },
    lead_status: { type: String, enum: LEAD_STATUSES, default: 'New' },
    priority: { type: String, enum: PRIORITIES, default: 'Medium' },
    lead_score: { type: Number, default: 0, min: 0, max: 100 },
    score_tier: { type: String, enum: ['Hot', 'Warm', 'Cold'], default: 'Cold' },
    score_breakdown: { type: [scoreBreakdownSchema], default: [] },
    last_scored_at: { type: Date, default: null },
    engagement_score: { type: Number, default: 0, min: 0, max: 100 },
    conversion_probability: { type: Number, default: null, min: 0, max: 100 },
    ai_prediction: { type: aiPredictionSchema, default: null },
    assigned_to: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    assigned_manager: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    assigned_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    assigned_at: { type: Date, default: null },
    assignment_status: {
      type: String,
      enum: ['UNASSIGNED', 'ASSIGNED', 'REASSIGNED'],
      default: 'UNASSIGNED',
    },
    estimated_budget: { type: Number, default: 0, min: 0 },
    currency: { type: String, default: 'INR', trim: true },
    interested_service: { type: String, default: '', trim: true, maxlength: 140 },
    expected_closing_date: { type: String, default: '', trim: true },
    description: { type: String, default: '', trim: true, maxlength: 2000 },
    tags: { type: [String], default: [] },
    labels: { type: [leadLabelSchema], default: [] },
    notes: { type: [leadNoteSchema], default: [] },
    next_follow_up_date: { type: String, default: '', trim: true },
    customer_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', default: null },
    converted_deal_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Deal', default: null },
    converted_at: { type: Date, default: null },
    is_deleted: { type: Boolean, default: false },
    created_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    updated_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  baseSchemaOptions
);

leadSchema.index({ is_deleted: 1, assigned_to: 1, lead_score: -1 });
leadSchema.index({ is_deleted: 1, assigned_to: 1, lead_status: 1 });
leadSchema.index({ is_deleted: 1, assigned_manager: 1, lead_status: 1 });
leadSchema.index({ is_deleted: 1, assignment_status: 1, assigned_at: -1 });
leadSchema.index({ is_deleted: 1, converted_deal_id: 1 });
leadSchema.index({ is_deleted: 1, score_tier: 1 });
leadSchema.index({ is_deleted: 1, conversion_probability: -1 });
leadSchema.index({ is_deleted: 1, tags: 1 });
leadSchema.index({ is_deleted: 1, phone: 1 });
leadSchema.index({ email: 1, company_name: 1 });

export { LEAD_LABEL_COLORS };
export const Lead = mongoose.models.Lead || mongoose.model('Lead', leadSchema);
