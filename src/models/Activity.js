import mongoose from 'mongoose';
import { ACTIVITY_TYPES, PRIORITIES } from '../constants/scoring.js';
import { baseSchemaOptions } from './schemaOptions.js';

const activitySchema = new mongoose.Schema(
  {
    activity_type: { type: String, enum: ACTIVITY_TYPES, required: true },
    title: { type: String, required: true, trim: true, maxlength: 160 },
    description: { type: String, default: '', trim: true, maxlength: 1500 },
    lead_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Lead', default: null },
    deal_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Deal', default: null },
    assigned_to: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    due_date: { type: String, required: true, trim: true },
    priority: { type: String, enum: PRIORITIES, default: 'Medium' },
    status: {
      type: String,
      enum: ['Scheduled', 'Completed', 'Overdue', 'Cancelled'],
      default: 'Scheduled',
    },
    outcome: { type: String, default: '', trim: true, maxlength: 500 },
    created_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  baseSchemaOptions
);

activitySchema.index({ assigned_to: 1, status: 1, due_date: 1 });
activitySchema.index({ lead_id: 1 });
activitySchema.index({ deal_id: 1 });

export const Activity =
  mongoose.models.Activity || mongoose.model('Activity', activitySchema);
