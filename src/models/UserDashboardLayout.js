import mongoose from 'mongoose';
import { baseSchemaOptions } from './schemaOptions.js';

const userDashboardLayoutSchema = new mongoose.Schema(
  {
    user_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    scope: { type: String, enum: ['sales', 'hr'], required: true },
    kpiOrder: { type: [String], default: [] },
    hiddenKpis: { type: [String], default: [] },
    widgetOrder: { type: [String], default: [] },
    hiddenWidgets: { type: [String], default: [] },
    widgetSpans: { type: Map, of: String, default: () => new Map() },
  },
  baseSchemaOptions
);

userDashboardLayoutSchema.index({ user_id: 1, scope: 1 }, { unique: true });

export const UserDashboardLayout =
  mongoose.models.UserDashboardLayout ||
  mongoose.model('UserDashboardLayout', userDashboardLayoutSchema);
