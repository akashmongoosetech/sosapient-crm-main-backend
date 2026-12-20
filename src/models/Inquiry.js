import mongoose from 'mongoose';
import { baseSchemaOptions } from './schemaOptions.js';

export const INQUIRY_TOPICS = [
  'Workspace Setup',
  'Sales Team Demo',
  'MongoDB Deployment',
  'Security & RBAC',
  'General Inquiry',
];

const inquirySchema = new mongoose.Schema(
  {
    full_name: { type: String, required: true, trim: true, maxlength: 100 },
    email: { type: String, required: true, lowercase: true, trim: true, maxlength: 160 },
    company_name: { type: String, default: '', trim: true, maxlength: 120 },
    team_size: {
      type: String,
      enum: ['1-10', '11-50', '51-200', '200+', ''],
      default: '',
    },
    topic: { type: String, enum: INQUIRY_TOPICS, default: 'General Inquiry' },
    message: { type: String, required: true, trim: true, maxlength: 2000 },
    source_path: { type: String, default: '/contact', trim: true, maxlength: 120 },
    ip_address: { type: String, default: '', trim: true, maxlength: 80 },
    user_agent: { type: String, default: '', trim: true, maxlength: 240 },
    status: {
      type: String,
      enum: ['new', 'reviewed', 'archived'],
      default: 'new',
    },
  },
  baseSchemaOptions
);

inquirySchema.index({ created_at: -1 });
inquirySchema.index({ email: 1, created_at: -1 });

export const Inquiry =
  mongoose.models.Inquiry || mongoose.model('Inquiry', inquirySchema);
