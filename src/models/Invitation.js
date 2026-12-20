import mongoose from 'mongoose';
import { USER_ROLES } from '../constants/rbac.js';
import { baseSchemaOptions } from './schemaOptions.js';

const invitationSchema = new mongoose.Schema(
  {
    token: { type: String, required: true, unique: true, trim: true },
    email: { type: String, required: true, lowercase: true, trim: true },
    role: { type: String, enum: USER_ROLES, required: true },
    department: { type: String, default: 'Sales', trim: true },
    designation: { type: String, default: 'Sales Executive', trim: true },
    manager_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    invited_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    expires_at: { type: Date, required: true },
    used_at: { type: Date, default: null },
  },
  baseSchemaOptions
);

invitationSchema.index({ email: 1, used_at: 1 });

export const Invitation =
  mongoose.models.Invitation || mongoose.model('Invitation', invitationSchema);
