import mongoose from 'mongoose';
import { baseSchemaOptions } from './schemaOptions.js';

const crmSettingSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, trim: true, maxlength: 80 },
    value: { type: String, required: true, default: '' },
    group: { type: String, default: 'general', trim: true, index: true },
    type: {
      type: String,
      enum: ['string', 'number', 'boolean', 'json', 'select', 'multiselect', 'color', 'date', 'password'],
      default: 'string',
    },
    label: { type: String, trim: true, maxlength: 120 },
    description: { type: String, trim: true, maxlength: 500 },
    default_value: { type: String, default: '' },
    validation: {
      min: { type: mongoose.Schema.Types.Mixed },
      max: { type: mongoose.Schema.Types.Mixed },
      pattern: { type: String, trim: true },
      enum: [{ type: String, trim: true }],
      required: { type: Boolean, default: false },
    },
    options: [{ type: String, trim: true }],
    sort_order: { type: Number, default: 0 },
    requires_restart: { type: Boolean, default: false },
    read_only: { type: Boolean, default: false },
    updated_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  baseSchemaOptions
);

crmSettingSchema.index({ group: 1, sort_order: 1, key: 1 });

export const CrmSetting =
  mongoose.models.CrmSetting || mongoose.model('CrmSetting', crmSettingSchema);
