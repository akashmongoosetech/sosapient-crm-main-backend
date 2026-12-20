import mongoose from 'mongoose';
import { baseSchemaOptions } from './schemaOptions.js';

const lastRecordRefSchema = new mongoose.Schema(
  {
    type: { type: String, default: '' },
    id: { type: String, default: '' },
    code: { type: String, default: '' },
    label: { type: String, default: '' },
  },
  { _id: false }
);

const aiConversationSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    userRole: { type: String, required: true, trim: true },
    title: { type: String, default: 'New CRM Conversation', trim: true, maxlength: 140 },
    contextPage: { type: String, default: 'dashboard', trim: true, maxlength: 60 },
    lastRecordRef: { type: lastRecordRefSchema, default: () => ({}) },
    messageCount: { type: Number, default: 0, min: 0 },
    lastMessageAt: { type: Date, default: Date.now, index: true },
    isArchived: { type: Boolean, default: false, index: true },
  },
  baseSchemaOptions
);

aiConversationSchema.index({ userId: 1, isArchived: 1, lastMessageAt: -1 });

export const AIConversation =
  mongoose.models.AIConversation ||
  mongoose.model('AIConversation', aiConversationSchema);
