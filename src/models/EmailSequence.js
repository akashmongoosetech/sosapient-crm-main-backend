import mongoose from 'mongoose';
import { LEAD_STATUSES } from '../constants/scoring.js';
import { baseSchemaOptions } from './schemaOptions.js';

const sequenceStepSchema = new mongoose.Schema(
  {
    step_order: { type: Number, required: true, min: 1, max: 20 },
    delay_days: { type: Number, required: true, min: 0, max: 90, default: 0 },
    delay_hours: { type: Number, required: true, min: 0, max: 23, default: 0 },
    template_id: { type: mongoose.Schema.Types.ObjectId, ref: 'EmailTemplate', default: null },
    subject_template: { type: String, required: true, trim: true, maxlength: 240 },
    body_template: { type: String, required: true, trim: true, maxlength: 10000 },
  },
  { _id: false }
);

const emailSequenceSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 140 },
    description: { type: String, default: '', trim: true, maxlength: 400 },
    trigger_stage: {
      type: String,
      enum: LEAD_STATUSES,
      required: true,
      index: true,
    },
    enabled: { type: Boolean, default: true, index: true },
    stop_on_stage_change: { type: Boolean, default: true },
    stop_on_reply: { type: Boolean, default: true },
    steps: {
      type: [sequenceStepSchema],
      validate: {
        validator: (arr) => Array.isArray(arr) && arr.length >= 1 && arr.length <= 12,
        message: 'Email sequence must contain between 1 and 12 steps.',
      },
    },
    enrolled_count: { type: Number, default: 0, min: 0 },
    completed_count: { type: Number, default: 0, min: 0 },
    sent_emails_count: { type: Number, default: 0, min: 0 },
    last_triggered_at: { type: Date, default: null },
    created_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    updated_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  baseSchemaOptions
);

emailSequenceSchema.index({ enabled: 1, trigger_stage: 1 });

export const EmailSequence =
  mongoose.models.EmailSequence || mongoose.model('EmailSequence', emailSequenceSchema);
