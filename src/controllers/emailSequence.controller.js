import mongoose from 'mongoose';
import { Lead } from '../models/index.js';
import { EmailSequence } from '../models/EmailSequence.js';
import { EmailSequenceEnrollment } from '../models/EmailSequenceEnrollment.js';
import { canAccessLeadRecord } from '../middleware/auth.middleware.js';
import { buildLeadScopeFilter } from '../services/leadAssignment.service.js';
import { writeAuditLog } from '../services/audit.service.js';
import {
  enrollLeadInSequence,
  ensureDefaultEmailSequences,
  executeDueStepForEnrollment,
  processDueSequenceSteps,
} from '../services/emailSequence.service.js';
import { sendSuccess } from '../utils/apiResponse.js';
import { AppError } from '../utils/AppError.js';
import { asyncHandler } from '../utils/asyncHandler.js';

function assertSequenceManagerRole(user) {
  if (!['Admin', 'Manager'].includes(user.role)) {
    throw new AppError(
      'Only Admins and Managers can create, edit, or delete automated email sequences.',
      403
    );
  }
}

function normalizeSteps(steps = []) {
  return steps.map((step, idx) => ({
    step_order: idx + 1,
    delay_days: Math.max(0, Number(step.delay_days) || 0),
    delay_hours: Math.max(0, Number(step.delay_hours) || 0),
    template_id:
      step.template_id && mongoose.isValidObjectId(step.template_id) ? step.template_id : null,
    subject_template: String(step.subject_template || '').trim(),
    body_template: String(step.body_template || '').trim(),
  }));
}

export const listSequences = asyncHandler(async (_req, res) => {
  await ensureDefaultEmailSequences();
  const [sequences, activeCounts] = await Promise.all([
    EmailSequence.find()
      .sort({ enabled: -1, updated_at: -1 })
      .populate('created_by', 'first_name last_name')
      .lean(),
    EmailSequenceEnrollment.aggregate([
      { $match: { status: 'Active' } },
      { $group: { _id: '$sequence_id', active_count: { $sum: 1 } } },
    ]),
  ]);

  const activeMap = new Map(activeCounts.map((c) => [String(c._id), c.active_count]));

  return sendSuccess(res, {
    items: sequences.map((seq) => ({
      ...seq,
      id: String(seq._id),
      _id: undefined,
      active_enrollments: activeMap.get(String(seq._id)) || 0,
      created_by: seq.created_by ? String(seq.created_by._id || seq.created_by) : null,
      author_name: seq.created_by?.first_name
        ? `${seq.created_by.first_name} ${seq.created_by.last_name}`
        : 'System',
    })),
  });
});

export const createSequence = asyncHandler(async (req, res) => {
  assertSequenceManagerRole(req.user);
  const d = req.body;
  const created = await EmailSequence.create({
    name: d.name,
    description: d.description || '',
    trigger_stage: d.trigger_stage,
    enabled: d.enabled !== false,
    stop_on_stage_change: d.stop_on_stage_change !== false,
    stop_on_reply: d.stop_on_reply !== false,
    steps: normalizeSteps(d.steps),
    created_by: req.user._id,
    updated_by: req.user._id,
  });

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'CREATE_EMAIL_SEQUENCE',
    module: 'Email Sequences',
    recordId: created._id,
    newValue: {
      name: created.name,
      trigger_stage: created.trigger_stage,
      step_count: created.steps.length,
      enabled: created.enabled,
    },
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, { ...created.toJSON(), active_enrollments: 0 }, { statusCode: 201 });
});

export const updateSequence = asyncHandler(async (req, res) => {
  assertSequenceManagerRole(req.user);
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid sequence ID.', 400);
  }
  const existing = await EmailSequence.findById(req.params.id);
  if (!existing) throw new AppError('Email sequence not found.', 404);

  const d = req.body;
  const prevState = {
    name: existing.name,
    trigger_stage: existing.trigger_stage,
    enabled: existing.enabled,
  };

  if (d.name !== undefined) existing.name = d.name;
  if (d.description !== undefined) existing.description = d.description;
  if (d.trigger_stage !== undefined) existing.trigger_stage = d.trigger_stage;
  if (d.enabled !== undefined) existing.enabled = d.enabled;
  if (d.stop_on_stage_change !== undefined) existing.stop_on_stage_change = d.stop_on_stage_change;
  if (d.stop_on_reply !== undefined) existing.stop_on_reply = d.stop_on_reply;
  if (Array.isArray(d.steps)) existing.steps = normalizeSteps(d.steps);
  existing.updated_by = req.user._id;
  await existing.save();

  const activeCount = await EmailSequenceEnrollment.countDocuments({
    sequence_id: existing._id,
    status: 'Active',
  });

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'UPDATE_EMAIL_SEQUENCE',
    module: 'Email Sequences',
    recordId: existing._id,
    previousValue: prevState,
    newValue: {
      name: existing.name,
      trigger_stage: existing.trigger_stage,
      enabled: existing.enabled,
      step_count: existing.steps.length,
    },
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, { ...existing.toJSON(), active_enrollments: activeCount });
});

export const deleteSequence = asyncHandler(async (req, res) => {
  assertSequenceManagerRole(req.user);
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid sequence ID.', 400);
  }
  const existing = await EmailSequence.findById(req.params.id);
  if (!existing) throw new AppError('Email sequence not found.', 404);

  await EmailSequenceEnrollment.updateMany(
    { sequence_id: existing._id, status: { $in: ['Active', 'Paused'] } },
    {
      $set: {
        status: 'Cancelled',
        cancelled_at: new Date(),
        cancel_reason: 'Parent email sequence was deleted.',
        next_run_at: null,
      },
    }
  );
  await existing.deleteOne();

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'DELETE_EMAIL_SEQUENCE',
    module: 'Email Sequences',
    recordId: existing._id,
    previousValue: { name: existing.name, trigger_stage: existing.trigger_stage },
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, { deleted: true });
});

export const listSequenceEnrollments = asyncHandler(async (req, res) => {
  const leadId = String(req.query.lead_id || '').trim();
  const sequenceId = String(req.query.sequence_id || '').trim();
  const status = String(req.query.status || '').trim();

  const query = {};
  if (leadId) {
    if (!mongoose.isValidObjectId(leadId)) throw new AppError('Invalid lead ID.', 400);
    const lead = await Lead.findOne({ _id: leadId, is_deleted: false }).lean();
    if (!lead) throw new AppError('Lead not found.', 404);
    if (!(await canAccessLeadRecord(req.user, lead))) {
      throw new AppError('You do not have permission to view sequences for this lead.', 403);
    }
    query.lead_id = lead._id;
  } else if (req.user.role !== 'Admin') {
    const scopeFilter = await buildLeadScopeFilter(req.user);
    const scopedLeads = await Lead.find(scopeFilter).select('_id').lean();
    query.lead_id = { $in: scopedLeads.map((l) => l._id) };
  }

  if (sequenceId) {
    if (!mongoose.isValidObjectId(sequenceId)) throw new AppError('Invalid sequence ID.', 400);
    query.sequence_id = sequenceId;
  }
  if (status && status !== 'All') query.status = status;

  const docs = await EmailSequenceEnrollment.find(query)
    .sort({ updated_at: -1 })
    .limit(100)
    .populate('lead_id', 'lead_code first_name last_name company_name email lead_status')
    .lean();

  return sendSuccess(res, {
    items: docs.map((enr) => {
      const leadObj = enr.lead_id && typeof enr.lead_id === 'object' ? enr.lead_id : null;
      return {
        ...enr,
        id: String(enr._id),
        _id: undefined,
        sequence_id: String(enr.sequence_id),
        lead_id: leadObj ? String(leadObj._id) : String(enr.lead_id),
        lead_code: leadObj?.lead_code || '',
        lead_name: leadObj ? `${leadObj.first_name} ${leadObj.last_name}`.trim() : 'Unknown Lead',
        company_name: leadObj?.company_name || '',
        lead_email: leadObj?.email || '',
        lead_status: leadObj?.lead_status || '',
      };
    }),
  });
});

export const enrollLeadManually = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid sequence ID.', 400);
  }
  const [sequence, lead] = await Promise.all([
    EmailSequence.findById(req.params.id).lean(),
    Lead.findOne({ _id: req.body.lead_id, is_deleted: false }),
  ]);
  if (!sequence) throw new AppError('Email sequence not found.', 404);
  if (!lead) throw new AppError('Lead not found.', 404);
  if (!(await canAccessLeadRecord(req.user, lead))) {
    throw new AppError('You do not have permission to enroll this lead.', 403);
  }
  if (!lead.email) {
    throw new AppError('This lead does not have an email address.', 400);
  }

  const result = await enrollLeadInSequence({
    sequence,
    lead,
    actorUser: req.user,
    executeImmediateFirstStep: true,
  });

  if (!result.enrolled) {
    throw new AppError(result.reason || 'Unable to enroll lead in sequence.', 409);
  }

  return sendSuccess(res, result.enrollment, { statusCode: 201 });
});

export const advanceEnrollmentStep = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.enrollmentId)) {
    throw new AppError('Invalid enrollment ID.', 400);
  }
  const enrollment = await EmailSequenceEnrollment.findById(req.params.enrollmentId).lean();
  if (!enrollment) throw new AppError('Sequence enrollment not found.', 404);

  const lead = await Lead.findOne({ _id: enrollment.lead_id, is_deleted: false }).lean();
  if (!lead) throw new AppError('Associated lead not found.', 404);
  if (!(await canAccessLeadRecord(req.user, lead))) {
    throw new AppError('You do not have permission to manage this enrollment.', 403);
  }

  const result = await executeDueStepForEnrollment(enrollment._id, {
    forceImmediate: true,
    triggeredByUser: req.user,
  });
  return sendSuccess(res, result);
});

export const updateEnrollmentStatus = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.enrollmentId)) {
    throw new AppError('Invalid enrollment ID.', 400);
  }
  const enrollment = await EmailSequenceEnrollment.findById(req.params.enrollmentId);
  if (!enrollment) throw new AppError('Sequence enrollment not found.', 404);

  const lead = await Lead.findOne({ _id: enrollment.lead_id, is_deleted: false }).lean();
  if (!lead) throw new AppError('Associated lead not found.', 404);
  if (!(await canAccessLeadRecord(req.user, lead))) {
    throw new AppError('You do not have permission to update this enrollment.', 403);
  }

  if (enrollment.status === 'Completed' || enrollment.status === 'Cancelled') {
    throw new AppError(`Cannot modify an enrollment that is already ${enrollment.status}.`, 409);
  }

  const nextStatus = req.body.status;
  if (nextStatus === 'Cancelled') {
    enrollment.status = 'Cancelled';
    enrollment.cancelled_at = new Date();
    enrollment.cancel_reason = req.body.reason || 'Cancelled manually from CRM.';
    enrollment.next_run_at = null;
  } else if (nextStatus === 'Paused') {
    enrollment.status = 'Paused';
    enrollment.next_run_at = null;
  } else if (nextStatus === 'Active') {
    const seq = await EmailSequence.findById(enrollment.sequence_id).lean();
    const step = seq?.steps?.[enrollment.current_step_index];
    enrollment.status = 'Active';
    enrollment.next_run_at = step
      ? new Date(
          Date.now() +
            (Number(step.delay_days) || 0) * 86400000 +
            (Number(step.delay_hours) || 0) * 3600000
        )
      : new Date();
  }

  await enrollment.save();
  return sendSuccess(res, enrollment.toJSON());
});

export const runDueSequenceStepsNow = asyncHandler(async (req, res) => {
  assertSequenceManagerRole(req.user);
  const summary = await processDueSequenceSteps({ limit: 50 });
  return sendSuccess(res, summary);
});
