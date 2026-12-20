import mongoose from 'mongoose';
import { baseSchemaOptions } from './schemaOptions.js';

export const AI_AUTOMATION_TRIGGERS = [
  'lead_created',
  'lead_assigned',
  'lead_status_changed',
  'followup_overdue',
  'deal_stage_changed',
];

export const AI_AUTOMATION_ACTIONS = [
  'generate_lead_summary',
  'suggest_priority',
  'draft_followup_message',
  'notify_assigned_rep',
  'create_followup_task_draft',
];

const conditionSchema = new mongoose.Schema(
  {
    lead_status: { type: String, default: '', trim: true },
    score_tier: { type: String, default: '', trim: true },
    min_budget: { type: Number, default: 0, min: 0 },
    industry: { type: String, default: '', trim: true },
    deal_stage: { type: String, default: '', trim: true },
  },
  { _id: false }
);

const aiAutomationRuleSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 140 },
    description: { type: String, default: '', trim: true, maxlength: 400 },
    trigger: {
      type: String,
      enum: AI_AUTOMATION_TRIGGERS,
      required: true,
      index: true,
    },
    action: {
      type: String,
      enum: AI_AUTOMATION_ACTIONS,
      required: true,
    },
    conditions: { type: conditionSchema, default: () => ({}) },
    enabled: { type: Boolean, default: true, index: true },
    runCount: { type: Number, default: 0, min: 0 },
    lastRunAt: { type: Date, default: null },
    created_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    updated_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  baseSchemaOptions
);

aiAutomationRuleSchema.index({ enabled: 1, trigger: 1 });

export const AIAutomationRule =
  mongoose.models.AIAutomationRule ||
  mongoose.model('AIAutomationRule', aiAutomationRuleSchema);
