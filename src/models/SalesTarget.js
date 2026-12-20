import mongoose from 'mongoose';
import { baseSchemaOptions } from './schemaOptions.js';

const milestoneDispatchSchema = new mongoose.Schema(
  {
    pct: { type: Number, required: true },
    achieved_amount: { type: Number, default: 0 },
    target_amount: { type: Number, default: 0 },
    reached_at: { type: Date, default: Date.now },
    reached_month_label: { type: String, default: '' },
    notifications_sent: { type: Number, default: 0 },
    emails_sent: { type: Number, default: 0 },
    email_status: { type: String, enum: ['sent', 'logged', 'failed', 'disabled'], default: 'logged' },
    recipient_emails: { type: [String], default: [] },
    triggered_by_name: { type: String, default: '' },
  },
  { _id: false }
);

const salesTargetSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true, maxlength: 140 },
    scope: { type: String, enum: ['Company', 'Team', 'Individual'], required: true },
    period: { type: String, enum: ['Monthly', 'Quarterly', 'Yearly'], required: true },
    period_label: { type: String, required: true, trim: true, maxlength: 40 },
    start_date: { type: String, required: true, trim: true },
    end_date: { type: String, required: true, trim: true },
    target_amount: { type: Number, required: true, min: 1 },
    assigned_user_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    assigned_manager_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    created_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    milestone_alerts_enabled: { type: Boolean, default: true },
    milestone_email_alerts_enabled: { type: Boolean, default: true },
    milestone_thresholds: { type: [Number], default: () => [25, 50, 75, 100] },
    additional_alert_emails: { type: [String], default: () => [] },
    milestone_dispatches: { type: [milestoneDispatchSchema], default: () => [] },
  },
  baseSchemaOptions
);

salesTargetSchema.index({ scope: 1, start_date: -1 });
salesTargetSchema.index({ assigned_user_id: 1 });
salesTargetSchema.index({ assigned_manager_id: 1 });

export const SalesTarget =
  mongoose.models.SalesTarget || mongoose.model('SalesTarget', salesTargetSchema);
