import mongoose from 'mongoose';
import { baseSchemaOptions } from './schemaOptions.js';

const employeeSchema = new mongoose.Schema(
  {
    employee_code: { type: String, required: true, unique: true, trim: true },
    user_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    first_name: { type: String, required: true, trim: true, maxlength: 80 },
    last_name: { type: String, required: true, trim: true, maxlength: 80 },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    mobile: { type: String, default: '', trim: true, maxlength: 40 },
    department: { type: String, required: true, trim: true, maxlength: 80 },
    designation: { type: String, required: true, trim: true, maxlength: 100 },
    reporting_manager_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', default: null },
    joining_date: { type: String, required: true, trim: true },
    employment_type: {
      type: String,
      enum: ['Full-Time', 'Contract', 'Intern', 'Part-Time'],
      default: 'Full-Time',
    },
    employment_status: {
      type: String,
      enum: ['Active', 'Onboarding', 'On Leave', 'Inactive'],
      default: 'Active',
    },
    assigned_role: { type: String, default: 'None', trim: true },
    address: { type: String, default: '', trim: true, maxlength: 240 },
    emergency_contact: { type: String, default: '', trim: true, maxlength: 160 },
    onboarding_stage: { type: String, default: 'Completed', trim: true, maxlength: 80 },
  },
  baseSchemaOptions
);

employeeSchema.index({ department: 1, employment_status: 1 });

export const Employee =
  mongoose.models.Employee || mongoose.model('Employee', employeeSchema);
