import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { deliverOutboundEmail } from '../config/mailer.js';
import { Activity, EmailLog, Lead, User } from '../models/index.js';
import { EmailSequence } from '../models/EmailSequence.js';
import { EmailSequenceEnrollment } from '../models/EmailSequenceEnrollment.js';
import { writeAuditLog } from './audit.service.js';
import { scoreSingleLead } from './scoring.service.js';
import { formatINR } from '../utils/currency.js';

const processingEnrollmentIds = new Set();
let sequenceWorkerInterval = null;

function interpolateSequenceText(text, vars) {
  return String(text || '').replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (_match, key) => {
    const val = vars[String(key).toLowerCase()];
    return val !== undefined ? val : '';
  });
}

function computeNextRunDate(step, fromDate = new Date()) {
  const days = Math.max(0, Number(step?.delay_days) || 0);
  const hours = Math.max(0, Number(step?.delay_hours) || 0);
  return new Date(fromDate.getTime() + days * 86400000 + hours * 3600000);
}

const DEFAULT_STARTER_SEQUENCES = [
  {
    name: 'New Lead 3-Step Welcome & Discovery Cadence',
    description:
      'Automatically greets new leads immediately, follows up 2 days later with value highlights, and sends a Day 5 check-in if no reply is logged.',
    trigger_stage: 'New',
    enabled: false,
    stop_on_stage_change: true,
    stop_on_reply: true,
    steps: [
      {
        step_order: 1,
        delay_days: 0,
        delay_hours: 0,
        subject_template: 'Welcome {{first_name}} — Connecting on {{interested_service}}',
        body_template:
          'Hi {{first_name}},\n\nThank you for reaching out to us regarding {{interested_service}} for {{company_name}}. I would love to learn more about your goals and share a tailored walkthrough.\n\nWould you be available for a brief 15-minute discovery call this week?\n\nBest regards,\n{{sender_name}}\n{{sender_title}}',
      },
      {
        step_order: 2,
        delay_days: 2,
        delay_hours: 0,
        subject_template: 'Quick ideas for {{company_name}} ({{interested_service}})',
        body_template:
          'Hi {{first_name}},\n\nFollowing up on my earlier note — teams like {{company_name}} typically see faster pipeline velocity within the first 30 days of rolling out {{interested_service}}.\n\nHappy to share a short 2-slide overview or jump on a quick call whenever convenient.\n\nWarm regards,\n{{sender_name}}',
      },
      {
        step_order: 3,
        delay_days: 3,
        delay_hours: 0,
        subject_template: 'Should we schedule a quick intro next week, {{first_name}}?',
        body_template:
          'Hi {{first_name}},\n\nI wanted to check in one last time to see if {{interested_service}} is still a priority for {{company_name}} this quarter. Just reply with a preferred slot and I will send a calendar invite.\n\nBest,\n{{sender_name}}',
      },
    ],
  },
  {
    name: 'Proposal Sent 3-Step Decision Follow-Up',
    description:
      'Follows up with prospects entering Proposal Sent after 1 day, addresses ROI on Day 4, and nudges closing readiness on Day 7.',
    trigger_stage: 'Proposal Sent',
    enabled: false,
    stop_on_stage_change: true,
    stop_on_reply: true,
    steps: [
      {
        step_order: 1,
        delay_days: 1,
        delay_hours: 0,
        subject_template: 'Confirming you received the {{company_name}} proposal',
        body_template:
          'Hi {{first_name}},\n\nWanted to make sure the proposal we shared for {{interested_service}} (estimated scope {{estimated_budget}}) came through cleanly and see if your team had any initial questions.\n\nBest regards,\n{{sender_name}}',
      },
      {
        step_order: 2,
        delay_days: 3,
        delay_hours: 0,
        subject_template: 'Walkthrough & rollout timeline for {{company_name}}',
        body_template:
          'Hi {{first_name}},\n\nHappy to walk any stakeholders at {{company_name}} through the implementation milestones, onboarding timeline, and commercial terms in our proposal.\n\nLet me know what time works best.\n\nRegards,\n{{sender_name}}',
      },
      {
        step_order: 3,
        delay_days: 3,
        delay_hours: 0,
        subject_template: 'Next steps on {{company_name}} — target kickoff window',
        body_template:
          'Hi {{first_name}},\n\nChecking in on our proposal review so we can reserve your onboarding slot if you plan to move forward this month.\n\nBest,\n{{sender_name}}',
      },
    ],
  },
];

export async function ensureDefaultEmailSequences() {
  const count = await EmailSequence.countDocuments();
  if (count > 0) return;
  await EmailSequence.insertMany(DEFAULT_STARTER_SEQUENCES).catch(() => {});
}

export async function enrollLeadInSequence({
  sequence,
  lead,
  actorUser = null,
  executeImmediateFirstStep = true,
}) {
  if (!sequence || !lead || lead.is_deleted || !lead.email) {
    return { enrolled: false, reason: 'Missing sequence, lead, or lead email address.' };
  }
  if (!Array.isArray(sequence.steps) || sequence.steps.length === 0) {
    return { enrolled: false, reason: 'Sequence has no configured steps.' };
  }

  const existingActive = await EmailSequenceEnrollment.findOne({
    sequence_id: sequence._id,
    lead_id: lead._id,
    status: 'Active',
  }).lean();

  if (existingActive) {
    return {
      enrolled: false,
      reason: 'Lead is already actively enrolled in this sequence.',
      enrollment: existingActive,
    };
  }

  const now = new Date();
  const orderedSteps = [...sequence.steps].sort((a, b) => a.step_order - b.step_order);
  const firstStep = orderedSteps[0];
  const initialNextRun = computeNextRunDate(firstStep, now);

  let enrollment;
  try {
    enrollment = await EmailSequenceEnrollment.create({
      sequence_id: sequence._id,
      sequence_name: sequence.name,
      lead_id: lead._id,
      trigger_stage: sequence.trigger_stage,
      status: 'Active',
      current_step_index: 0,
      total_steps: orderedSteps.length,
      next_run_at: initialNextRun,
      enrolled_at: now,
      enrolled_by: actorUser?._id || lead.assigned_to || null,
    });
  } catch (err) {
    if (err?.code === 11000) {
      return { enrolled: false, reason: 'Duplicate active enrollment prevented.' };
    }
    throw err;
  }

  await EmailSequence.findByIdAndUpdate(sequence._id, {
    $inc: { enrolled_count: 1 },
    $set: { last_triggered_at: now },
  }).catch(() => {});

  const isImmediate =
    executeImmediateFirstStep &&
    (Number(firstStep.delay_days) || 0) === 0 &&
    (Number(firstStep.delay_hours) || 0) === 0;

  if (isImmediate) {
    await executeDueStepForEnrollment(enrollment._id, {
      forceImmediate: true,
      triggeredByUser: actorUser,
    }).catch(() => {});
  }

  const refreshed = await EmailSequenceEnrollment.findById(enrollment._id).lean();
  return { enrolled: true, enrollment: refreshed };
}

export async function executeDueStepForEnrollment(
  enrollmentId,
  { forceImmediate = false, triggeredByUser = null } = {}
) {
  const key = String(enrollmentId);
  if (processingEnrollmentIds.has(key)) {
    return { status: 'skipped', reason: 'Step already processing.' };
  }
  processingEnrollmentIds.add(key);

  try {
    const enrollment = await EmailSequenceEnrollment.findById(enrollmentId);
    if (!enrollment || enrollment.status !== 'Active') {
      return { status: 'skipped', reason: 'Enrollment is not active.' };
    }

    if (!forceImmediate && enrollment.next_run_at && enrollment.next_run_at.getTime() > Date.now()) {
      return { status: 'skipped', reason: 'Step is not due yet.' };
    }

    const [sequence, lead] = await Promise.all([
      EmailSequence.findById(enrollment.sequence_id).lean(),
      Lead.findOne({ _id: enrollment.lead_id, is_deleted: false }),
    ]);

    if (!sequence) {
      enrollment.status = 'Cancelled';
      enrollment.cancelled_at = new Date();
      enrollment.cancel_reason = 'Parent sequence was deleted.';
      enrollment.next_run_at = null;
      await enrollment.save();
      return { status: 'cancelled', reason: enrollment.cancel_reason };
    }

    if (!lead || !lead.email) {
      enrollment.status = 'Cancelled';
      enrollment.cancelled_at = new Date();
      enrollment.cancel_reason = 'Lead record deleted or missing email address.';
      enrollment.next_run_at = null;
      await enrollment.save();
      return { status: 'cancelled', reason: enrollment.cancel_reason };
    }

    if (lead.lead_status === 'Converted' || lead.lead_status === 'Lost') {
      enrollment.status = 'Cancelled';
      enrollment.cancelled_at = new Date();
      enrollment.cancel_reason = `Stopped automatically — lead status is ${lead.lead_status}.`;
      enrollment.next_run_at = null;
      await enrollment.save();
      return { status: 'cancelled', reason: enrollment.cancel_reason };
    }

    if (sequence.stop_on_stage_change && lead.lead_status !== enrollment.trigger_stage) {
      enrollment.status = 'Cancelled';
      enrollment.cancelled_at = new Date();
      enrollment.cancel_reason = `Lead moved from ${enrollment.trigger_stage} to ${lead.lead_status}.`;
      enrollment.next_run_at = null;
      await enrollment.save();
      return { status: 'cancelled', reason: enrollment.cancel_reason };
    }

    if (sequence.stop_on_reply) {
      const inboundReply = await EmailLog.findOne({
        lead_id: lead._id,
        direction: 'Inbound',
        sent_at: { $gte: enrollment.enrolled_at },
      })
        .select('_id')
        .lean();

      if (inboundReply) {
        enrollment.status = 'Cancelled';
        enrollment.cancelled_at = new Date();
        enrollment.cancel_reason = 'Stopped automatically — prospect replied via email.';
        enrollment.next_run_at = null;
        await enrollment.save();
        return { status: 'cancelled', reason: enrollment.cancel_reason };
      }
    }

    const orderedSteps = [...(sequence.steps || [])].sort((a, b) => a.step_order - b.step_order);
    const stepIndex = enrollment.current_step_index;
    const step = orderedSteps[stepIndex];

    if (!step) {
      enrollment.status = 'Completed';
      enrollment.completed_at = new Date();
      enrollment.next_run_at = null;
      await enrollment.save();
      return { status: 'completed' };
    }

    let senderUser = triggeredByUser;
    if (!senderUser && lead.assigned_to) {
      senderUser = await User.findById(lead.assigned_to)
        .select('first_name last_name email designation role')
        .lean();
    }
    if (!senderUser && enrollment.enrolled_by) {
      senderUser = await User.findById(enrollment.enrolled_by)
        .select('first_name last_name email designation role')
        .lean();
    }

    const senderName = senderUser
      ? `${senderUser.first_name || ''} ${senderUser.last_name || ''}`.trim()
      : 'Sales Team';
    const senderTitle = senderUser?.designation || senderUser?.role || 'Account Executive';

    const mergeVars = {
      first_name: lead.first_name || '',
      last_name: lead.last_name || '',
      company_name: lead.company_name || '',
      interested_service: lead.interested_service || 'our enterprise solution',
      estimated_budget: lead.estimated_budget ? formatINR(lead.estimated_budget) : 'TBD',
      lead_status: lead.lead_status || '',
      sender_name: senderName,
      sender_title: senderTitle,
    };

    const resolvedSubject = interpolateSequenceText(step.subject_template, mergeVars);
    const resolvedBody = interpolateSequenceText(step.body_template, mergeVars);
    const recipientEmail = String(lead.email).trim().toLowerCase();

    // Convert plain text to simple HTML for Brevo API (which requires htmlContent)
    const htmlBody = resolvedBody.split('\n').map(line => line || '<br>').join('<br>');

    const delivery = await deliverOutboundEmail({
      to: recipientEmail,
      replyTo: senderUser?.email || undefined,
      subject: resolvedSubject,
      text: resolvedBody,
      html: htmlBody,
    });

    // Determine email status based on actual delivery result
    let emailStatus;
    if (delivery.delivered) {
      emailStatus = 'Sent';
    } else if (delivery.mode === 'logged_only') {
      emailStatus = 'Logged';
    } else {
      emailStatus = 'Failed';
    }
    const now = new Date();
    const sentById = senderUser?._id || lead.assigned_to || enrollment.enrolled_by || null;

    const emailLog = await EmailLog.create({
      lead_id: lead._id,
      customer_id: lead.customer_id || null,
      contact_name: `${lead.first_name || ''} ${lead.last_name || ''}`.trim() || lead.company_name,
      company_name: lead.company_name,
      recipient_email: recipientEmail,
      subject: resolvedSubject,
      body: resolvedBody,
      template_id: step.template_id || null,
      template_name: `[Sequence] ${sequence.name} · Step ${step.step_order}`,
      direction: 'Outbound',
      status: emailStatus,
      message_id: delivery.messageId || '',
      error_message: delivery.error || '',
      sent_by: sentById,
      sent_at: now,
    });

    await Activity.create({
      activity_type: 'Email',
      title: `[Automated Step ${step.step_order}/${orderedSteps.length}] ${resolvedSubject.slice(0, 100)}`,
      description: resolvedBody.slice(0, 400),
      lead_id: lead._id,
      deal_id: lead.converted_deal_id || null,
      assigned_to: sentById,
      due_date: now.toISOString().slice(0, 10),
      status: 'Completed',
      priority: 'Medium',
      outcome: `Sequence "${sequence.name}" · ${emailStatus}`,
      created_by: sentById,
    }).catch(() => {});

    await scoreSingleLead(lead._id).catch(() => {});

    enrollment.step_history.push({
      step_order: step.step_order,
      subject: resolvedSubject,
      status: emailStatus,
      delivery_mode: delivery.mode || 'logged_only',
      email_log_id: emailLog._id,
      executed_at: now,
      error: delivery.delivered ? '' : delivery.error || '',
    });

    const nextIndex = stepIndex + 1;
    enrollment.current_step_index = nextIndex;

    const seqInc = { sent_emails_count: 1 };
    if (nextIndex >= orderedSteps.length) {
      enrollment.status = 'Completed';
      enrollment.completed_at = now;
      enrollment.next_run_at = null;
      seqInc.completed_count = 1;
    } else {
      const nextStep = orderedSteps[nextIndex];
      enrollment.next_run_at = computeNextRunDate(nextStep, now);
    }

    await enrollment.save();
    await EmailSequence.findByIdAndUpdate(sequence._id, {
      $inc: seqInc,
      $set: { last_triggered_at: now },
    }).catch(() => {});

    if (sentById) {
      await writeAuditLog({
        userId: sentById,
        userName: senderName,
        userRole: senderUser?.role || 'System',
        action: 'EXECUTE_EMAIL_SEQUENCE_STEP',
        module: 'Email Sequences',
        recordId: enrollment._id,
        newValue: {
          sequence_name: sequence.name,
          lead_id: String(lead._id),
          step_order: step.step_order,
          status: emailStatus,
          delivery_mode: delivery.mode,
        },
      }).catch(() => {});
    }

    return {
      status: 'executed',
      step_order: step.step_order,
      email_log_id: String(emailLog._id),
      delivery,
      enrollment: enrollment.toJSON(),
    };
  } finally {
    processingEnrollmentIds.delete(key);
  }
}

export async function handleLeadStageSequenceTransition({
  lead,
  previousStage = null,
  nextStage,
  actorUser = null,
}) {
  try {
    if (!lead || !lead._id || !nextStage) return { cancelledCount: 0, enrolledCount: 0 };

    let cancelledCount = 0;
    const activeEnrollments = await EmailSequenceEnrollment.find({
      lead_id: lead._id,
      status: 'Active',
    });

    if (activeEnrollments.length > 0) {
      const seqIds = activeEnrollments.map((e) => e.sequence_id);
      const seqDocs = await EmailSequence.find({ _id: { $in: seqIds } })
        .select('stop_on_stage_change')
        .lean();
      const seqMap = new Map(seqDocs.map((s) => [String(s._id), s]));

      const forceStop = nextStage === 'Converted' || nextStage === 'Lost' || lead.is_deleted;
      const now = new Date();
      for (const enr of activeEnrollments) {
        const seq = seqMap.get(String(enr.sequence_id));
        const shouldStop = forceStop || (seq ? seq.stop_on_stage_change !== false : true);
        if (shouldStop && enr.trigger_stage !== nextStage) {
          enr.status = 'Cancelled';
          enr.cancelled_at = now;
          enr.cancel_reason = `Lead moved from ${previousStage || enr.trigger_stage} to ${nextStage}.`;
          enr.next_run_at = null;
          await enr.save();
          cancelledCount += 1;
        }
      }
    }

    if (lead.is_deleted || !lead.email || nextStage === 'Converted' || nextStage === 'Lost') {
      return { cancelledCount, enrolledCount: 0 };
    }

    const matchingSequences = await EmailSequence.find({
      enabled: true,
      trigger_stage: nextStage,
    }).lean();

    let enrolledCount = 0;
    for (const seq of matchingSequences) {
      const res = await enrollLeadInSequence({
        sequence: seq,
        lead,
        actorUser,
        executeImmediateFirstStep: true,
      });
      if (res.enrolled) enrolledCount += 1;
    }

    return { cancelledCount, enrolledCount };
  } catch (err) {
    console.error('[EmailSequence] Transition hook error:', err?.message || err);
    return { cancelledCount: 0, enrolledCount: 0 };
  }
}

export async function cancelSequencesOnLeadReply(leadId) {
  if (!mongoose.isValidObjectId(leadId)) return 0;
  const active = await EmailSequenceEnrollment.find({ lead_id: leadId, status: 'Active' });
  if (active.length === 0) return 0;

  const seqDocs = await EmailSequence.find({
    _id: { $in: active.map((e) => e.sequence_id) },
    stop_on_reply: true,
  })
    .select('_id')
    .lean();
  const stopSeqIds = new Set(seqDocs.map((s) => String(s._id)));

  let stopped = 0;
  const now = new Date();
  for (const enr of active) {
    if (stopSeqIds.has(String(enr.sequence_id))) {
      enr.status = 'Cancelled';
      enr.cancelled_at = now;
      enr.cancel_reason = 'Stopped automatically — prospect replied via email.';
      enr.next_run_at = null;
      await enr.save();
      stopped += 1;
    }
  }
  return stopped;
}

export async function processDueSequenceSteps({ limit = 25 } = {}) {
  const now = new Date();
  const dueEnrollments = await EmailSequenceEnrollment.find({
    status: 'Active',
    next_run_at: { $ne: null, $lte: now },
  })
    .sort({ next_run_at: 1 })
    .limit(Math.max(1, Math.min(100, Number(limit) || 25)))
    .select('_id')
    .lean();

  let executed = 0;
  let cancelled = 0;
  let skipped = 0;

  for (const item of dueEnrollments) {
    const res = await executeDueStepForEnrollment(item._id, { forceImmediate: false }).catch(
      () => ({ status: 'skipped' })
    );
    if (res?.status === 'executed') executed += 1;
    else if (res?.status === 'cancelled') cancelled += 1;
    else skipped += 1;
  }

  return {
    scanned: dueEnrollments.length,
    processed: dueEnrollments.length,
    executed,
    sent: executed,
    cancelled,
    skipped,
  };
}

export function startEmailSequenceWorker(intervalMs = 60_000) {
  if (env.isTest || sequenceWorkerInterval) return;
  sequenceWorkerInterval = setInterval(() => {
    if (mongoose.connection.readyState !== 1) return;
    processDueSequenceSteps({ limit: 25 }).catch((err) => {
      console.error('[EmailSequence] Background worker error:', err?.message || err);
    });
  }, intervalMs);
  if (typeof sequenceWorkerInterval.unref === 'function') {
    sequenceWorkerInterval.unref();
  }
}

export function stopEmailSequenceWorker() {
  if (sequenceWorkerInterval) {
    clearInterval(sequenceWorkerInterval);
    sequenceWorkerInterval = null;
  }
}
