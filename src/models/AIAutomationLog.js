import mongoose from 'mongoose';
import { baseSchemaOptions } from './schemaOptions.js';

const aiAutomationLogSchema = new mongoose.Schema(
  {
    ruleId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AIAutomationRule',
      required: true,
      index: true,
    },
    ruleName: { type: String, required: true, trim: true },
    trigger: { type: String, required: true, trim: true },
    action: { type: String, required: true, trim: true },
    targetType: { type: String, enum: ['lead', 'deal', 'workspace'], default: 'lead' },
    targetId: { type: String, default: '' },
    targetLabel: { type: String, default: '' },
    triggeredBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    mode: { type: String, enum: ['automatic', 'manual_test'], default: 'automatic' },
    status: { type: String, enum: ['success', 'skipped', 'error'], default: 'success' },
    summary: { type: String, default: '', maxlength: 1000 },
    output: { type: mongoose.Schema.Types.Mixed, default: null },
    errorMessage: { type: String, default: '', maxlength: 500 },
    latencyMs: { type: Number, default: 0, min: 0 },
  },
  baseSchemaOptions
);

aiAutomationLogSchema.index({ created_at: -1 });
aiAutomationLogSchema.index({ ruleId: 1, created_at: -1 });

export const AIAutomationLog =
  mongoose.models.AIAutomationLog ||
  mongoose.model('AIAutomationLog', aiAutomationLogSchema);
