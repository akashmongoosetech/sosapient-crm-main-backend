import mongoose from 'mongoose';
import { LEAD_STATUSES } from '../constants/scoring.js';
import { baseSchemaOptions } from './schemaOptions.js';

export const SEQUENCE_ENROLLMENT_STATUSES = ['Active', 'Paused', 'Completed', 'Cancelled'];

const stepExecutionLogSchema = new mongoose.Schema(
  {
    step_order: { type: Number, required: true },
    subject: { type: String, default: '' },
    status: {
      type: String,
      enum: ['Sent', 'Logged', 'Failed', 'Skipped'],
      required: true,
    },
    delivery_mode: { type: String, default: '' },
    email_log_id: { type: mongoose.Schema.Types.ObjectId, ref: 'EmailLog', default: null },
    executed_at: { type: Date, default: Date.now },
    error: { type: String, default: '' },
  },
  { _id: false }
);

const emailSequenceEnrollmentSchema = new mongoose.Schema(
  {
    sequence_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'EmailSequence',
      required: true,
      index: true,
    },
    sequence_name: { type: String, required: true, trim: true },
    lead_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Lead',
      required: true,
      index: true,
    },
    trigger_stage: {
      type: String,
      enum: LEAD_STATUSES,
      required: true,
    },
    status: {
      type: String,
      enum: SEQUENCE_ENROLLMENT_STATUSES,
      default: 'Active',
      index: true,
    },
    current_step_index: { type: Number, default: 0, min: 0 },
    total_steps: { type: Number, required: true, min: 1 },
    next_run_at: { type: Date, default: null, index: true },
    enrolled_at: { type: Date, default: Date.now },
    completed_at: { type: Date, default: null },
    cancelled_at: { type: Date, default: null },
    cancel_reason: { type: String, default: '', trim: true, maxlength: 240 },
    enrolled_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    step_history: { type: [stepExecutionLogSchema], default: [] },
  },
  baseSchemaOptions
);

emailSequenceEnrollmentSchema.index(
  { sequence_id: 1, lead_id: 1 },
  {
    unique: true,
    partialFilterExpression: { status: 'Active' },
  }
);
emailSequenceEnrollmentSchema.index({ status: 1, next_run_at: 1 });

export const EmailSequenceEnrollment =
  mongoose.models.EmailSequenceEnrollment ||
  mongoose.model('EmailSequenceEnrollment', emailSequenceEnrollmentSchema);
