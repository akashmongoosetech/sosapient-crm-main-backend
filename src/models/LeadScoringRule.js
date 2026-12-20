import mongoose from 'mongoose';
import { SCORING_CATEGORIES, SCORING_FIELDS, SCORING_OPERATORS } from '../constants/scoring.js';
import { baseSchemaOptions } from './schemaOptions.js';

const leadScoringRuleSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 120 },
    category: { type: String, enum: SCORING_CATEGORIES, default: 'Intent' },
    field: { type: String, enum: SCORING_FIELDS, required: true },
    operator: { type: String, enum: SCORING_OPERATORS, required: true },
    value: { type: String, default: '', trim: true, maxlength: 240 },
    points: { type: Number, required: true, min: -100, max: 100 },
    is_active: { type: Boolean, default: true },
    description: { type: String, default: '', trim: true, maxlength: 300 },
    created_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  baseSchemaOptions
);

leadScoringRuleSchema.index({ is_active: 1, points: -1 });

export const LeadScoringRule =
  mongoose.models.LeadScoringRule || mongoose.model('LeadScoringRule', leadScoringRuleSchema);
