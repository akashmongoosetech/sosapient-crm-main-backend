import mongoose from 'mongoose';
import { baseSchemaOptions } from './schemaOptions.js';

const aiUsageLogSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    userRole: { type: String, default: '', trim: true },
    conversationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AIConversation',
      default: null,
    },
    operation: {
      type: String,
      enum: [
        'chat',
        'stream',
        'embedding',
        'reindex',
        'action_confirm',
        'lead_scoring',
        'lead_intelligence',
        'communication',
        'natural_search',
        'analytics_insights',
        'daily_brief',
        'automation',
        'deal_risk',
      ],
      required: true,
      index: true,
    },
    provider: { type: String, default: '' },
    model: { type: String, default: '' },
    intent: { type: String, default: '' },
    toolsInvoked: { type: [String], default: [] },
    retrievedChunksCount: { type: Number, default: 0, min: 0 },
    promptTokens: { type: Number, default: 0, min: 0 },
    completionTokens: { type: Number, default: 0, min: 0 },
    totalTokens: { type: Number, default: 0, min: 0 },
    latencyMs: { type: Number, default: 0, min: 0 },
    status: {
      type: String,
      enum: ['success', 'error', 'denied', 'timeout'],
      default: 'success',
      index: true,
    },
    errorMessage: { type: String, default: '', maxlength: 500 },
  },
  baseSchemaOptions
);

aiUsageLogSchema.index({ created_at: -1, status: 1 });
aiUsageLogSchema.index({ userId: 1, created_at: -1 });

export const AIUsageLog =
  mongoose.models.AIUsageLog || mongoose.model('AIUsageLog', aiUsageLogSchema);
