import mongoose from 'mongoose';
import { baseSchemaOptions } from './schemaOptions.js';

const leadAssignmentHistorySchema = new mongoose.Schema(
  {
    lead_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Lead', required: true },
    previous_owner_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    new_owner_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    reassigned_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    reason: { type: String, default: 'Owner reassigned', trim: true, maxlength: 300 },
    action_type: {
      type: String,
      enum: ['ASSIGNED', 'REASSIGNED', 'UNASSIGNED'],
      default: 'ASSIGNED',
    },
    assignment_status: {
      type: String,
      enum: ['ASSIGNED', 'REASSIGNED', 'UNASSIGNED'],
      default: 'ASSIGNED',
    },
    batch_id: { type: String, default: null, trim: true },
    reassigned_at: { type: Date, default: Date.now },
  },
  baseSchemaOptions
);

leadAssignmentHistorySchema.index({ lead_id: 1, reassigned_at: -1 });
leadAssignmentHistorySchema.index({ new_owner_id: 1, reassigned_at: -1 });
leadAssignmentHistorySchema.index({ previous_owner_id: 1, reassigned_at: -1 });
leadAssignmentHistorySchema.index({ reassigned_by: 1, reassigned_at: -1 });

export const LeadAssignmentHistory =
  mongoose.models.LeadAssignmentHistory ||
  mongoose.model('LeadAssignmentHistory', leadAssignmentHistorySchema);
