import mongoose from 'mongoose';
import { EMAIL_TEMPLATE_CATEGORIES } from '../constants/scoring.js';
import { baseSchemaOptions } from './schemaOptions.js';

const emailTemplateSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 120 },
    category: { type: String, enum: EMAIL_TEMPLATE_CATEGORIES, default: 'Follow-up' },
    subject: { type: String, required: true, trim: true, maxlength: 240 },
    body: { type: String, required: true, trim: true, maxlength: 8000 },
    is_shared: { type: Boolean, default: true },
    created_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  },
  baseSchemaOptions
);

emailTemplateSchema.index({ is_shared: 1, category: 1, updated_at: -1 });
emailTemplateSchema.index({ created_by: 1 });

export const EmailTemplate =
  mongoose.models.EmailTemplate || mongoose.model('EmailTemplate', emailTemplateSchema);
