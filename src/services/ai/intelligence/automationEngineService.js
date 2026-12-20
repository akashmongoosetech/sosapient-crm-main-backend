import crypto from 'crypto';
import mongoose from 'mongoose';
import {
  Activity,
  AIAutomationLog,
  AIAutomationRule,
  Deal,
  Lead,
} from '../../../models/index.js';
import { createNotification } from '../../audit.service.js';
import { getActiveAiConfig, logAiUsage } from '../provider/llmProvider.js';
import { AppError } from '../../../utils/AppError.js';

const activeLoopGuard = new Set();

const DEFAULT_AUTOMATION_RULES = [
  {
    name: 'New High-Value Lead AI Briefing',
    description:
      'When a new lead is created with budget ≥ ₹2,00,000, add a structured AI triage note and alert the owner.',
    trigger: 'lead_created',
    action: 'generate_lead_summary',
    conditions: { min_budget: 200000 },
    enabled: false,
  },
  {
    name: 'Assigned Lead Follow-Up Draft',
    description:
      'When a lead is assigned to a Sales Executive, prepare an AI follow-up activity reminder.',
    trigger: 'lead_assigned',
    action: 'create_followup_task_draft',
    conditions: {},
    enabled: false,
  },
  {
    name: 'Qualified Lead Priority Check',
    description:
      'When a lead moves to Qualified status, evaluate priority signals and notify the assigned rep.',
    trigger: 'lead_status_changed',
    action: 'notify_assigned_rep',
    conditions: { lead_status: 'Qualified' },
    enabled: false,
  },
];

export async function ensureDefaultAutomationRules() {
  const existingCount = await AIAutomationRule.countDocuments();
  if (existingCount > 0) return;
  await AIAutomationRule.insertMany(DEFAULT_AUTOMATION_RULES).catch(() => {});
}

function matchesConditions(rule, targetType, record) {
  const cond = rule.conditions || {};
  if (targetType === 'lead') {
    if (cond.lead_status && String(record.lead_status || '') !== cond.lead_status) return false;
    if (cond.score_tier && String(record.score_tier || '') !== cond.score_tier) return false;
    if (cond.min_budget && Number(record.estimated_budget || 0) < Number(cond.min_budget)) return false;
    if (
      cond.industry &&
      !String(record.industry || '').toLowerCase().includes(String(cond.industry).toLowerCase())
    ) {
      return false;
    }
  } else if (targetType === 'deal') {
    if (cond.deal_stage && String(record.pipeline_stage || '') !== cond.deal_stage) return false;
    if (cond.min_budget && Number(record.deal_value || 0) < Number(cond.min_budget)) return false;
  }
  return true;
}

function formatINR(val) {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(Number(val) || 0);
}

/**
 * Executes a single safe, non-destructive AI automation action with audit logging.
 * Never sends external messages or deletes/merges records.
 */
export async function executeAutomationRule({
  rule,
  targetType = 'lead',
  targetRecord,
  user = null,
  mode = 'automatic',
}) {
  const startedAt = Date.now();
  const targetId = String(targetRecord?._id || targetRecord?.id || '');
  const targetLabel =
    targetType === 'deal'
      ? `${targetRecord?.deal_code || ''} ${targetRecord?.deal_title || ''}`.trim()
      : `${targetRecord?.lead_code || ''} ${targetRecord?.first_name || ''} ${targetRecord?.last_name || ''} (${targetRecord?.company_name || ''})`.trim();

  const guardKey = `${String(rule._id)}:${targetId}`;
  if (activeLoopGuard.has(guardKey)) {
    return { status: 'skipped', summary: 'Prevented recursive automation loop.' };
  }
  activeLoopGuard.add(guardKey);

  try {
    if (mode === 'automatic' && !matchesConditions(rule, targetType, targetRecord)) {
      return { status: 'skipped', summary: 'Rule conditions did not match record.' };
    }

    let summary = '';
    let output = null;

    if (rule.action === 'generate_lead_summary' && targetType === 'lead') {
      const budget = formatINR(targetRecord.estimated_budget || 0);
      const text = `[AI Auto-Brief] ${targetRecord.company_name} (${targetRecord.industry || 'General'}${targetRecord.city ? `, ${targetRecord.city}` : ''}) · Status: ${targetRecord.lead_status} · Budget: ${budget} · Service: ${targetRecord.interested_service || 'TBD'} · Recommended next step: Confirm timeline and discovery call within 24h.`;
      await Lead.findByIdAndUpdate(targetRecord._id, {
        $push: {
          notes: {
            id: `ai_note_${crypto.randomBytes(5).toString('hex')}`,
            text,
            author: 'Sosapient AI Automation',
            created_at: new Date().toISOString(),
          },
        },
      });
      summary = 'Added AI triage summary note to lead record.';
      output = { noteText: text };
    } else if (rule.action === 'suggest_priority' && targetType === 'lead') {
      const budget = Number(targetRecord.estimated_budget || 0);
      const suggestedPriority =
        budget >= 500000 || targetRecord.score_tier === 'Hot'
          ? 'High'
          : budget >= 150000 || targetRecord.score_tier === 'Warm'
            ? 'Medium'
            : 'Low';
      const text = `[AI Priority Suggestion] Suggested priority: ${suggestedPriority} (current: ${targetRecord.priority || 'Medium'}, budget: ${formatINR(budget)}, score: ${targetRecord.lead_score || 0}/100).`;
      await Lead.findByIdAndUpdate(targetRecord._id, {
        $push: {
          notes: {
            id: `ai_pri_${crypto.randomBytes(5).toString('hex')}`,
            text,
            author: 'Sosapient AI Automation',
            created_at: new Date().toISOString(),
          },
        },
      });
      summary = `Logged AI priority suggestion (${suggestedPriority}) without overriding existing field.`;
      output = { suggestedPriority };
    } else if (rule.action === 'draft_followup_message' && targetType === 'lead') {
      const draft = `Hi ${targetRecord.first_name || 'there'}, following up from Sosapient regarding ${targetRecord.interested_service || 'your inquiry'} for ${targetRecord.company_name}. Let me know a good time for a quick 10-min call this week.`;
      await Lead.findByIdAndUpdate(targetRecord._id, {
        $push: {
          notes: {
            id: `ai_msg_${crypto.randomBytes(5).toString('hex')}`,
            text: `[AI Draft Follow-up Message — Review Before Sending] ${draft}`,
            author: 'Sosapient AI Automation',
            created_at: new Date().toISOString(),
          },
        },
      });
      summary = 'Saved AI follow-up message draft to lead notes (not sent externally).';
      output = { draftMessage: draft };
    } else if (rule.action === 'notify_assigned_rep') {
      const recipientId =
        targetType === 'deal' ? targetRecord.assigned_to : targetRecord.assigned_to || user?._id;
      if (recipientId) {
        await createNotification({
          userId: recipientId,
          type: 'info',
          title: `AI Workflow: ${rule.name}`,
          message: `Action suggested for ${targetLabel} (trigger: ${rule.trigger.replace(/_/g, ' ')}).`,
          entityType: targetType === 'deal' ? 'deal' : 'lead',
          entityId: targetId,
        });
        summary = 'Sent in-app AI workflow notification to assigned owner.';
        output = { recipientId: String(recipientId) };
      } else {
        summary = 'Skipped notification — no assigned owner on record.';
      }
    } else if (rule.action === 'create_followup_task_draft' && targetType === 'lead') {
      const dueDate = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
      const ownerId = targetRecord.assigned_to || user?._id || null;
      if (ownerId) {
        const createdAct = await Activity.create({
          activity_type: 'Follow-up',
          title: `[AI Draft] Follow up with ${targetRecord.first_name || ''} (${targetRecord.company_name || 'Lead'})`.trim(),
          description: `Created by AI Workflow Rule "${rule.name}" (${rule.trigger}). Review and adjust timing as needed.`,
          lead_id: targetRecord._id,
          assigned_to: ownerId,
          status: 'Scheduled',
          priority: targetRecord.priority === 'High' ? 'High' : 'Medium',
          due_date: dueDate,
          created_by: user?._id || ownerId,
        });
        summary = `Created scheduled follow-up task draft due ${dueDate}.`;
        output = { activityId: String(createdAct._id), due_date: dueDate };
      } else {
        summary = 'Skipped task draft — lead has no assigned executive yet.';
      }
    } else {
      summary = `Processed rule "${rule.name}" for ${targetLabel}.`;
    }

    const latencyMs = Date.now() - startedAt;
    await AIAutomationRule.findByIdAndUpdate(rule._id, {
      $inc: { runCount: 1 },
      $set: { lastRunAt: new Date() },
    });

    const logEntry = await AIAutomationLog.create({
      ruleId: rule._id,
      ruleName: rule.name,
      trigger: rule.trigger,
      action: rule.action,
      targetType,
      targetId,
      targetLabel,
      triggeredBy: user?._id || null,
      mode,
      status: 'success',
      summary,
      output,
      latencyMs,
    });

    await logAiUsage({
      user,
      operation: 'automation',
      intent: `${rule.trigger}:${rule.action}`,
      provider: 'automation-engine',
      model: 'crm-rules-v1',
      latencyMs,
      status: 'success',
    });

    return { status: 'success', summary, output, logId: String(logEntry._id) };
  } catch (error) {
    const latencyMs = Date.now() - startedAt;
    await AIAutomationLog.create({
      ruleId: rule._id,
      ruleName: rule.name,
      trigger: rule.trigger,
      action: rule.action,
      targetType,
      targetId,
      targetLabel,
      triggeredBy: user?._id || null,
      mode,
      status: 'error',
      summary: 'Automation execution failed.',
      errorMessage: String(error?.message || 'Unknown error').slice(0, 500),
      latencyMs,
    }).catch(() => {});
    return { status: 'error', summary: error?.message || 'Execution failed' };
  } finally {
    setTimeout(() => activeLoopGuard.delete(guardKey), 5000);
  }
}

/**
 * Safe async event dispatcher hooked into CRM controllers.
 * Never throws into caller requests.
 */
export async function fireAiAutomationEvent({ trigger, targetType = 'lead', targetRecord, user = null }) {
  try {
    const config = await getActiveAiConfig();
    if (!config.enabled || config.modules?.automations === false) return [];

    const rules = await AIAutomationRule.find({ enabled: true, trigger }).lean();
    if (rules.length === 0) return [];

    const results = [];
    for (const rule of rules.slice(0, 5)) {
      const res = await executeAutomationRule({
        rule,
        targetType,
        targetRecord,
        user,
        mode: 'automatic',
      });
      results.push({ ruleId: String(rule._id), ...res });
    }
    return results;
  } catch {
    return [];
  }
}

export async function runAutomationRuleManually({ ruleId, targetId = null, user }) {
  if (!mongoose.isValidObjectId(ruleId)) throw new AppError('Invalid automation rule ID.', 400);
  const rule = await AIAutomationRule.findById(ruleId).lean();
  if (!rule) throw new AppError('Automation rule not found.', 404);

  const isDealTrigger = rule.trigger === 'deal_stage_changed';
  let targetRecord = null;
  if (isDealTrigger) {
    targetRecord = targetId && mongoose.isValidObjectId(targetId)
      ? await Deal.findOne({ _id: targetId, is_deleted: false }).lean()
      : await Deal.findOne({ is_deleted: false }).sort({ updated_at: -1 }).lean();
  } else {
    targetRecord = targetId && mongoose.isValidObjectId(targetId)
      ? await Lead.findOne({ _id: targetId, is_deleted: false }).lean()
      : await Lead.findOne({ is_deleted: false }).sort({ updated_at: -1 }).lean();
  }

  if (!targetRecord) {
    throw new AppError(
      `No active ${isDealTrigger ? 'deal' : 'lead'} record available to test this rule.`,
      404
    );
  }

  return executeAutomationRule({
    rule,
    targetType: isDealTrigger ? 'deal' : 'lead',
    targetRecord,
    user,
    mode: 'manual_test',
  });
}
