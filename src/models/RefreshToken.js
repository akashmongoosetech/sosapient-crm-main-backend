import mongoose from 'mongoose';
import { baseSchemaOptions } from './schemaOptions.js';

const refreshTokenSchema = new mongoose.Schema(
  {
    user_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    token_hash: { type: String, required: true, unique: true },
    // Hash of the successor token this token was rotated into (blank when the
    // token was revoked by logout/password change instead of rotation).
    replaced_by_hash: { type: String, default: '' },
    expires_at: { type: Date, required: true },
    revoked_at: { type: Date, default: null },
    user_agent: { type: String, default: '' },
  },
  baseSchemaOptions
);

refreshTokenSchema.index({ user_id: 1, revoked_at: 1 });
refreshTokenSchema.index({ expires_at: 1 }, { expireAfterSeconds: 0 });

export const RefreshToken =
  mongoose.models.RefreshToken || mongoose.model('RefreshToken', refreshTokenSchema);
