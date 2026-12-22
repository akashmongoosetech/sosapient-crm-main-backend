import mongoose from 'mongoose';
import { USER_ROLES } from '../constants/rbac.js';
import { baseSchemaOptions } from './schemaOptions.js';

const userSchema = new mongoose.Schema(
  {
    first_name: { type: String, required: true, trim: true, maxlength: 60 },
    last_name: { type: String, required: true, trim: true, maxlength: 60 },
    username: { type: String, default: '', trim: true, lowercase: true, maxlength: 60 },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    mobile: { type: String, default: '', trim: true, maxlength: 30 },
    password_hash: { type: String, required: true, select: false },
    role: { type: String, enum: USER_ROLES, required: true, default: 'Sales Executive' },
    status: { type: String, enum: ['active', 'inactive', 'pending'], default: 'pending' },
    must_change_password: { type: Boolean, default: false },
    password_changed_at: { type: Date, default: null },
    // Password-reset token: only the SHA-256 hash is ever stored. Cleared on
    // successful use, which makes every token single-use.
    password_reset_token_hash: { type: String, default: '', select: false },
    password_reset_expires_at: { type: Date, default: null, select: false },
    welcome_email_status: {
      type: String,
      enum: ['not_sent', 'sent', 'pending_smtp', 'failed'],
      default: 'not_sent',
    },
    welcome_email_sent_at: { type: Date, default: null },
    welcome_email_message_id: { type: String, default: '' },
    welcome_email_error: { type: String, default: '' },
    welcome_email_attempts: { type: Number, default: 0 },
    manager_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    department: { type: String, default: 'Sales', trim: true, maxlength: 80 },
    designation: { type: String, default: 'Sales Executive', trim: true, maxlength: 100 },
    avatar_color: { type: String, default: '#635BDB' },
    avatar_url: { type: String, default: '', trim: true, maxlength: 1000 },
    last_login_at: { type: Date, default: null },
  },
  baseSchemaOptions
);

userSchema.index({ manager_id: 1, status: 1 });
userSchema.index({ role: 1, status: 1 });
userSchema.index(
  { username: 1 },
  { unique: true, partialFilterExpression: { username: { $gt: '' } } }
);

export const User = mongoose.models.User || mongoose.model('User', userSchema);
