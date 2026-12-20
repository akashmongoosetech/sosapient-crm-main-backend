import mongoose from 'mongoose';
import { baseSchemaOptions } from './schemaOptions.js';

const auditLogSchema = new mongoose.Schema(
  {
    user_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    user_name: { type: String, required: true, trim: true },
    user_role: { type: String, required: true, trim: true },
    action: { type: String, required: true, trim: true },
    module: { type: String, required: true, trim: true },
    record_id: { type: String, default: '' },
    previous_value: { type: String, default: null },
    new_value: { type: String, default: null },
    ip_address: { type: String, default: '' },
  },
  baseSchemaOptions
);

auditLogSchema.index({ created_at: -1 });
auditLogSchema.index({ module: 1, created_at: -1 });
auditLogSchema.index({ user_id: 1 });

export const AuditLog =
  mongoose.models.AuditLog || mongoose.model('AuditLog', auditLogSchema);
