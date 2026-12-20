import mongoose from 'mongoose';
import { baseSchemaOptions } from './schemaOptions.js';

const aiSourceCardSchema = new mongoose.Schema(
  {
    type: {
      type: String,
      enum: ['lead', 'deal', 'activity', 'employee', 'customer', 'analytics', 'knowledge'],
      required: true,
    },
    id: { type: String, default: '' },
    code: { type: String, default: '' },
    title: { type: String, required: true },
    subtitle: { type: String, default: '' },
    status: { type: String, default: '' },
    metric: { type: String, default: '' },
    route: { type: String, default: '' },
    searchQuery: { type: String, default: '' },
  },
  { _id: false }
);

const aiPendingActionSchema = new mongoose.Schema(
  {
    actionId: { type: String, default: '' },
    actionType: {
      type: String,
      enum: ['', 'update_lead_status', 'create_follow_up', 'add_lead_note', 'update_deal_stage'],
      default: '',
    },
    summary: { type: String, default: '' },
    targetType: { type: String, default: '' },
    targetId: { type: String, default: '' },
    targetLabel: { type: String, default: '' },
    payload: { type: mongoose.Schema.Types.Mixed, default: {} },
    status: {
      type: String,
      enum: ['none', 'pending', 'confirmed', 'cancelled', 'executed', 'failed'],
      default: 'none',
    },
  },
  { _id: false }
);

const aiFeedbackSchema = new mongoose.Schema(
  {
    rating: { type: String, enum: ['up', 'down', ''], default: '' },
    comment: { type: String, default: '', maxlength: 500 },
    submittedAt: { type: Date, default: null },
  },
  { _id: false }
);

const aiMessageSchema = new mongoose.Schema(
  {
    conversationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AIConversation',
      required: true,
      index: true,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    role: { type: String, enum: ['user', 'assistant'], required: true },
    content: { type: String, required: true, maxlength: 20000 },
    intent: { type: String, default: '', trim: true },
    language: { type: String, default: 'en', trim: true },
    toolsUsed: { type: [String], default: [] },
    sources: { type: [aiSourceCardSchema], default: [] },
    pendingAction: { type: aiPendingActionSchema, default: () => ({ status: 'none' }) },
    feedback: { type: aiFeedbackSchema, default: () => ({ rating: '' }) },
    provider: { type: String, default: '' },
    model: { type: String, default: '' },
    latencyMs: { type: Number, default: 0, min: 0 },
    tokenUsage: {
      promptTokens: { type: Number, default: 0 },
      completionTokens: { type: Number, default: 0 },
      totalTokens: { type: Number, default: 0 },
    },
  },
  baseSchemaOptions
);

aiMessageSchema.index({ conversationId: 1, created_at: 1 });
aiMessageSchema.index({ userId: 1, created_at: -1 });

export const AIMessage =
  mongoose.models.AIMessage || mongoose.model('AIMessage', aiMessageSchema);
