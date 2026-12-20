import mongoose from 'mongoose';
import { baseSchemaOptions } from './schemaOptions.js';

const crmSettingSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, trim: true },
    value: { type: String, required: true, default: '' },
    updated_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  baseSchemaOptions
);

export const CrmSetting =
  mongoose.models.CrmSetting || mongoose.model('CrmSetting', crmSettingSchema);
