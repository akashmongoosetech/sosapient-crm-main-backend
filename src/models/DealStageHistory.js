import mongoose from 'mongoose';
import { DEAL_STAGES } from '../constants/scoring.js';
import { baseSchemaOptions } from './schemaOptions.js';

const dealStageHistorySchema = new mongoose.Schema(
  {
    deal_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Deal', required: true },
    from_stage: { type: String, enum: [...DEAL_STAGES, null], default: null },
    to_stage: { type: String, enum: DEAL_STAGES, required: true },
    changed_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    changed_at: { type: Date, default: Date.now },
  },
  baseSchemaOptions
);

dealStageHistorySchema.index({ deal_id: 1, changed_at: -1 });

export const DealStageHistory =
  mongoose.models.DealStageHistory ||
  mongoose.model('DealStageHistory', dealStageHistorySchema);
