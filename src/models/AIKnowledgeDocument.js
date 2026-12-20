import mongoose from 'mongoose';
import { baseSchemaOptions } from './schemaOptions.js';

const aiKnowledgeDocumentSchema = new mongoose.Schema(
  {
    sourceType: {
      type: String,
      enum: ['crm_doc', 'faq', 'sop', 'lead_context', 'deal_context', 'activity_context', 'email_context'],
      required: true,
      index: true,
    },
    sourceCollection: { type: String, default: '', trim: true, index: true },
    sourceId: { type: String, default: '', trim: true, index: true },
    title: { type: String, required: true, trim: true, maxlength: 240 },
    content: { type: String, required: true, maxlength: 50000 },
    contentHash: { type: String, required: true, trim: true, index: true },
    visibility: {
      type: String,
      enum: ['public_crm', 'role_scoped', 'owner_scoped'],
      default: 'role_scoped',
      index: true,
    },
    allowedRoles: {
      type: [String],
      default: ['Admin', 'Manager', 'Sales Executive'],
    },
    ownerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    managerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    tags: { type: [String], default: [] },
    metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
    chunkCount: { type: Number, default: 0, min: 0 },
    status: {
      type: String,
      enum: ['pending', 'indexed', 'failed'],
      default: 'pending',
      index: true,
    },
    lastError: { type: String, default: '' },
    lastIndexedAt: { type: Date, default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    isActive: { type: Boolean, default: true, index: true },
  },
  baseSchemaOptions
);

aiKnowledgeDocumentSchema.index({ sourceCollection: 1, sourceId: 1 });
aiKnowledgeDocumentSchema.index({ isActive: 1, sourceType: 1, visibility: 1 });

export const AIKnowledgeDocument =
  mongoose.models.AIKnowledgeDocument ||
  mongoose.model('AIKnowledgeDocument', aiKnowledgeDocumentSchema);
