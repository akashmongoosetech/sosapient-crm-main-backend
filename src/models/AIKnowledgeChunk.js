import mongoose from 'mongoose';
import { baseSchemaOptions } from './schemaOptions.js';

const aiKnowledgeChunkSchema = new mongoose.Schema(
  {
    documentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AIKnowledgeDocument',
      required: true,
      index: true,
    },
    chunkIndex: { type: Number, required: true, min: 0 },
    sourceType: {
      type: String,
      enum: ['crm_doc', 'faq', 'sop', 'lead_context', 'deal_context', 'activity_context', 'email_context'],
      required: true,
      index: true,
    },
    sourceCollection: { type: String, default: '', trim: true, index: true },
    sourceId: { type: String, default: '', trim: true, index: true },
    title: { type: String, required: true, trim: true, maxlength: 240 },
    text: { type: String, required: true, maxlength: 6000 },
    tokenEstimate: { type: Number, default: 0, min: 0 },
    embedding: { type: [Number], default: [] },
    embeddingModel: { type: String, default: '', trim: true },
    embeddingDimensions: { type: Number, default: 0, min: 0 },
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
    metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
    isActive: { type: Boolean, default: true, index: true },
  },
  baseSchemaOptions
);

aiKnowledgeChunkSchema.index({ isActive: 1, visibility: 1, allowedRoles: 1 });
aiKnowledgeChunkSchema.index({ isActive: 1, ownerId: 1, managerId: 1 });
aiKnowledgeChunkSchema.index({ sourceCollection: 1, sourceId: 1, chunkIndex: 1 });

export const AIKnowledgeChunk =
  mongoose.models.AIKnowledgeChunk ||
  mongoose.model('AIKnowledgeChunk', aiKnowledgeChunkSchema);
