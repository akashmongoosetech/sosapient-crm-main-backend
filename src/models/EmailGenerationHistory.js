import mongoose from 'mongoose';
import { baseSchemaOptions } from './schemaOptions.js';

const emailGenerationHistorySchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    categoryId: {
      type: String,
      required: true,
      index: true,
    },
    categoryName: {
      type: String,
      required: true,
    },
    tone: {
      type: String,
      required: true,
    },
    subject: {
      type: String,
      required: true,
    },
    body: {
      type: String,
      required: true,
    },
    ctaSuggestion: String,
    recommendedTiming: String,
    keyPointsCovered: [String],
    personalizationTokens: [String],
    estimatedReadTime: String,
    mode: {
      type: String,
      enum: ['live_ai', 'deterministic_fallback', 'error_fallback'],
      required: true,
    },
    provider: String,
    model: String,
    // CRM Context used
    crmContext: {
      lead: {
        id: mongoose.Schema.Types.ObjectId,
        name: String,
        company: String,
        email: String,
        phone: String,
        status: String,
        priority: String,
        industry: String,
        designation: String,
        interestedService: String,
        estimatedBudget: Number,
        leadScore: Number,
      },
      deal: {
        id: mongoose.Schema.Types.ObjectId,
        title: String,
        companyName: String,
        contactPerson: String,
        value: Number,
        stage: String,
        status: String,
        probability: Number,
        productService: String,
        expectedClosingDate: Date,
      },
      account: {
        id: mongoose.Schema.Types.ObjectId,
        name: String,
        companyName: String,
        contactName: String,
        email: String,
        phone: String,
        industry: String,
        tier: String,
        status: String,
        annualRevenue: Number,
      },
    },
    // RAG Context
    ragContext: {
      mode: String,
      sourcesUsed: [
        {
          type: String,
          title: String,
          snippet: String,
        },
      ],
    },
    // Additional metadata
    customContext: String,
    additionalInstructions: String,
    improvementInstruction: String,
    regenerationInstruction: String,
    previousSubject: String,
    previousBody: String,
    newTone: String,
    // Action tracking
    action: {
      type: String,
      enum: ['generate', 'improve', 'regenerate', 'adjust_tone'],
      default: 'generate',
    },
    // Status tracking
    status: {
      type: String,
      enum: ['draft', 'sent', 'archived'],
      default: 'draft',
    },
    // Send tracking
    sentAt: Date,
    sentTo: String,
    sendStatus: {
      type: String,
      enum: ['pending', 'sent', 'failed', 'bounced'],
    },
    // Analytics
    openCount: { type: Number, default: 0 },
    clickCount: { type: Number, default: 0 },
    replyCount: { type: Number, default: 0 },
  },
  baseSchemaOptions
);

// Indexes for common queries
emailGenerationHistorySchema.index({ userId: 1, createdAt: -1 });
emailGenerationHistorySchema.index({ userId: 1, categoryId: 1 });
emailGenerationHistorySchema.index({ 'crmContext.lead.id': 1 });
emailGenerationHistorySchema.index({ 'crmContext.deal.id': 1 });
emailGenerationHistorySchema.index({ 'crmContext.account.id': 1 });
emailGenerationHistorySchema.index({ status: 1 });

export const EmailGenerationHistory = mongoose.model(
  'EmailGenerationHistory',
  emailGenerationHistorySchema
);