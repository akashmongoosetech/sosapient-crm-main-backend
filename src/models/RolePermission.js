import mongoose from 'mongoose';
import { USER_ROLES } from '../constants/rbac.js';
import { baseSchemaOptions } from './schemaOptions.js';

const rolePermissionSchema = new mongoose.Schema(
  {
    role: { type: String, enum: USER_ROLES, required: true, unique: true },
    permissions: { type: [String], default: [] },
    updated_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  baseSchemaOptions
);

export const RolePermission =
  mongoose.models.RolePermission || mongoose.model('RolePermission', rolePermissionSchema);
