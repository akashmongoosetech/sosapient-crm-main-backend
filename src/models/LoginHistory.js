import mongoose from 'mongoose';
import { baseSchemaOptions } from './schemaOptions.js';

const loginHistorySchema = new mongoose.Schema(
  {
    user_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    email: { type: String, required: true, lowercase: true, trim: true },
    status: { type: String, enum: ['success', 'failed'], required: true },
    ip_address: { type: String, default: '' },
    user_agent: { type: String, default: '' },
  },
  baseSchemaOptions
);

loginHistorySchema.index({ created_at: -1 });
loginHistorySchema.index({ user_id: 1, created_at: -1 });

export const LoginHistory =
  mongoose.models.LoginHistory || mongoose.model('LoginHistory', loginHistorySchema);
