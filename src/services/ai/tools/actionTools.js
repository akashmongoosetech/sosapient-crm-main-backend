import crypto from 'crypto';
import mongoose from 'mongoose';
import { Activity, Deal, DealStageHistory, Lead } from '../../../models/index.js';
import { canAccessScopedRecord } from '../../../middleware/auth.middleware.js';
import { ACTIVITY_TYPES, DEAL_STAGES, LEAD_STATUSES, PRIORITIES } from '../../../constants/scoring.js';
import { writeAuditLog } from '../../audit.service.js';
import { notifyAdminsCrmActivity } from '../../notification.service.js';
import { syncActivityKnowledge, syncDealKnowledge, syncLeadKnowledge } from '../rag/documentIngestionService.js';
import { getActiveAiConfig } from '../provider/llmProvider.js';
import { buildLeadScopeFilter } from './leadTools.js';
import { buildDealScopeFilter } from './dealTools.js';

function escapeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function resolveLeadForAction(user, identifier) {
  const scope = await buildLeadScopeFilter(user);
  const clean = String(identifier || '').trim();
  const orConds = [];
  if (mongoose.Types.ObjectId.isValid(clean)) orConds.push({ _id: new mongoose.Types.ObjectId(clean) });
  const rx = new RegExp(escapeRegex(clean), 'i');
  orConds.push({ lead_code: rx }, { company_name: rx }, { first_name: rx }, { last_name: rx });
  const tokens = clean.split(/\s+/).filter(Boolean);
  if (tokens.length >= 2) {
    orConds.push({
      $and: [
        { first_name: new RegExp(escapeRegex(tokens[0]), 'i') },
        { last_name: new RegExp(escapeRegex(tokens.slice(1).join(' ')), 'i') },
      ],
    });
  }
  return Lead.find({ $and: [scope, { $or: orConds }] }).limit(4);
}

async function resolveDealForAction(user, identifier) {
  const scope = await buildDealScopeFilter(user);
  const clean = String(identifier || '').trim();
  const orConds = [];
  if (mongoose.Types.ObjectId.isValid(clean)) orConds.push({ _id: new mongoose.Types.ObjectId(clean) });
  const rx = new RegExp(escapeRegex(clean), 'i');
  orConds.push({ deal_code: rx }, { deal_title: rx }, { company_name: rx });
  return Deal.find({ $and: [scope, { $or: orConds }] }).limit(4);
}

export async function prepareCrmAction(user, args = {}) {
  const config = await getActiveAiConfig();
  if (!config.allowWriteActions) {
    return { data: { ready: false, error: 'AI write actions are disabled by the CRM Administrator.' }, pendingAction: null, sources: [] };
  }
  if (user.role === 'HR') {
    return { data: { ready: false, error: 'HR role does not have permission to perform commercial CRM updates.' }, pendingAction: null, sources: [] };
  }

  const actionType = args.actionType;

  if (actionType === 'update_lead_status') {
    if (!user.permissions?.includes('leads:update')) {
      return { data: { ready: false, error: 'You do not have leads:update permission.' }, pendingAction: null, sources: [] };
    }
    const newStatus = LEAD_STATUSES.find((s) => s.toLowerCase() === String(args.newStatus || '').trim().toLowerCase());
    if (!newStatus) {
      return { data: { ready: false, error: `Invalid lead status. Allowed values: ${LEAD_STATUSES.join(', ')}` }, pendingAction: null, sources: [] };
    }
    const matches = await resolveLeadForAction(user, args.targetQuery);
    if (matches.length !== 1) {
      return {
        data: {
          ready: false,
          ambiguous: matches.length > 1,
          error: matches.length === 0 ? `No authorized lead matched "${args.targetQuery}".` : `Multiple leads matched "${args.targetQuery}". Specify the exact lead code.`,
          candidates: matches.map((l) => ({ lead_code: l.lead_code, name: `${l.first_name} ${l.last_name}`, company: l.company_name })),
        },
        pendingAction: null,
        sources: [],
      };
    }
    const lead = matches[0];
    return {
      data: { ready: true, requiresConfirmation: true },
      pendingAction: {
        actionId: crypto.randomUUID(),
        actionType: 'update_lead_status',
        summary: `Change lead ${lead.lead_code} (${lead.first_name} ${lead.last_name} — ${lead.company_name}) status from "${lead.lead_status}" to "${newStatus}".`,
        targetType: 'lead',
        targetId: String(lead._id),
        targetLabel: `${lead.lead_code} — ${lead.first_name} ${lead.last_name}`,
        payload: { leadId: String(lead._id), newStatus, previousStatus: lead.lead_status },
        status: 'pending',
      },
      sources: [],
    };
  }

  if (actionType === 'add_lead_note') {
    if (!user.permissions?.includes('leads:update')) {
      return { data: { ready: false, error: 'You do not have leads:update permission.' }, pendingAction: null, sources: [] };
    }
    const noteText = String(args.noteText || '').trim().slice(0, 1000);
    if (!noteText) return { data: { ready: false, error: 'Note text is required.' }, pendingAction: null, sources: [] };
    const matches = await resolveLeadForAction(user, args.targetQuery);
    if (matches.length !== 1) {
      return { data: { ready: false, error: 'Could not uniquely identify the lead. Please specify the lead code.' }, pendingAction: null, sources: [] };
    }
    const lead = matches[0];
    return {
      data: { ready: true, requiresConfirmation: true },
      pendingAction: {
        actionId: crypto.randomUUID(),
        actionType: 'add_lead_note',
        summary: `Add note to lead ${lead.lead_code} (${lead.first_name} ${lead.last_name}): "${noteText}"`,
        targetType: 'lead',
        targetId: String(lead._id),
        targetLabel: `${lead.lead_code} — ${lead.first_name} ${lead.last_name}`,
        payload: { leadId: String(lead._id), noteText },
        status: 'pending',
      },
      sources: [],
    };
  }

  if (actionType === 'create_follow_up') {
    if (!user.permissions?.includes('activities:create')) {
      return { data: { ready: false, error: 'You do not have activities:create permission.' }, pendingAction: null, sources: [] };
    }
    const title = String(args.title || 'Follow-up Call').trim().slice(0, 160);
    const dueDate = String(args.dueDate || '').trim() || new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    const normalizedType = args.activityType === 'Call' ? 'Phone Call' : args.activityType;
    const activityType = ACTIVITY_TYPES.includes(normalizedType) ? normalizedType : 'Follow-up';
    const priority = PRIORITIES.includes(args.priority) ? args.priority : 'Medium';

    let lead = null;
    if (args.targetQuery) {
      const matches = await resolveLeadForAction(user, args.targetQuery);
      if (matches.length === 1) lead = matches[0];
    }

    return {
      data: { ready: true, requiresConfirmation: true },
      pendingAction: {
        actionId: crypto.randomUUID(),
        actionType: 'create_follow_up',
        summary: `Schedule ${activityType} "${title}" due ${dueDate}${lead ? ` for ${lead.lead_code} (${lead.company_name})` : ''}.`,
        targetType: lead ? 'lead' : 'activity',
        targetId: lead ? String(lead._id) : '',
        targetLabel: lead ? `${lead.lead_code} — ${lead.company_name}` : title,
        payload: { title, activityType, dueDate, priority, description: String(args.description || '').trim().slice(0, 500), leadId: lead ? String(lead._id) : null },
        status: 'pending',
      },
      sources: [],
    };
  }

  if (actionType === 'update_deal_stage') {
    if (!user.permissions?.includes('deals:stage') && !user.permissions?.includes('deals:update')) {
      return { data: { ready: false, error: 'You do not have deals:stage permission.' }, pendingAction: null, sources: [] };
    }
    const newStage = DEAL_STAGES.find((s) => s.toLowerCase() === String(args.newStage || '').trim().toLowerCase());
    if (!newStage) {
      return { data: { ready: false, error: `Invalid deal stage. Allowed values: ${DEAL_STAGES.join(', ')}` }, pendingAction: null, sources: [] };
    }
    const matches = await resolveDealForAction(user, args.targetQuery);
    if (matches.length !== 1) {
      return { data: { ready: false, error: 'Could not uniquely identify the deal. Please specify the deal code.' }, pendingAction: null, sources: [] };
    }
    const deal = matches[0];
    return {
      data: { ready: true, requiresConfirmation: true },
      pendingAction: {
        actionId: crypto.randomUUID(),
        actionType: 'update_deal_stage',
        summary: `Move deal ${deal.deal_code} (${deal.deal_title}) from "${deal.pipeline_stage}" to "${newStage}".`,
        targetType: 'deal',
        targetId: String(deal._id),
        targetLabel: `${deal.deal_code} — ${deal.deal_title}`,
        payload: { dealId: String(deal._id), newStage, previousStage: deal.pipeline_stage },
        status: 'pending',
      },
      sources: [],
    };
  }

  return { data: { ready: false, error: 'Unsupported AI action type.' }, pendingAction: null, sources: [] };
}

export async function executeConfirmedAction(user, pendingAction, ipAddress = '') {
  const config = await getActiveAiConfig();
  if (!config.allowWriteActions) {
    const err = new Error('AI write actions are disabled by the CRM Administrator.');
    err.statusCode = 403;
    throw err;
  }

  const { actionType, payload = {} } = pendingAction || {};

  if (actionType === 'update_lead_status') {
    if (!user.permissions?.includes('leads:update')) {
      const err = new Error('Missing permission: leads:update');
      err.statusCode = 403;
      throw err;
    }
    const lead = await Lead.findOne({ _id: payload.leadId, is_deleted: false });
    if (!lead || !(await canAccessScopedRecord(user, lead))) {
      const err = new Error('Lead not found or access denied.');
      err.statusCode = 403;
      throw err;
    }
    if (!LEAD_STATUSES.includes(payload.newStatus)) {
      const err = new Error('Invalid lead status.');
      err.statusCode = 400;
      throw err;
    }
    const prev = lead.lead_status;
    lead.lead_status = payload.newStatus;
    lead.updated_by = user._id;
    await lead.save();

    if (prev !== lead.lead_status) {
      const actorFullName = `${user.first_name} ${user.last_name}`.trim();
      const leadFullName = `${lead.first_name} ${lead.last_name}`.trim();
      const isLost = lead.lead_status === 'Lost';
      const isConverted = lead.lead_status === 'Converted';
      await notifyAdminsCrmActivity({
        actor: user,
        excludeActor: user.role === 'Admin',
        eventType: isLost
          ? 'LEAD_LOST'
          : isConverted
            ? 'LEAD_CONVERTED'
            : 'LEAD_STATUS_CHANGED',
        priority: isLost || isConverted || ['Qualified', 'Negotiation'].includes(lead.lead_status) ? 'high' : 'normal',
        type: isLost ? 'alert' : isConverted ? 'success' : 'info',
        title: isLost
          ? `Lead Marked Lost · ${leadFullName}`
          : isConverted
            ? `Lead Converted · ${leadFullName}`
            : `Lead Status Updated · ${leadFullName}`,
        message: `${actorFullName} (${user.role}) updated ${leadFullName} (${lead.company_name}) from ${prev} to ${lead.lead_status}.`,
        entityType: 'lead',
        entityId: lead._id,
        dedupeKeyPrefix: isConverted ? `lead_converted:${lead._id}` : '',
        metadata: {
          leadId: String(lead._id),
          leadCode: lead.lead_code,
          leadName: leadFullName,
          companyName: lead.company_name,
          previousStatus: prev,
          newStatus: lead.lead_status,
          action: isLost ? 'Lead Marked Lost' : isConverted ? 'Lead Converted' : 'Status Updated',
          timestamp: new Date().toISOString(),
        },
      });
    }

    await writeAuditLog({
      userId: user._id,
      userName: `${user.first_name} ${user.last_name}`,
      userRole: user.role,
      action: 'AI_UPDATE_LEAD_STATUS',
      module: 'Leads',
      recordId: String(lead._id),
      previousValue: { lead_status: prev },
      newValue: { lead_status: lead.lead_status },
      ipAddress,
    });
    syncLeadKnowledge(lead).catch(() => {});
    return {
      success: true,
      message: `Updated ${lead.lead_code} (${lead.first_name} ${lead.last_name}) status to ${lead.lead_status}.`,
      record: { type: 'lead', id: String(lead._id), code: lead.lead_code, status: lead.lead_status },
    };
  }

  if (actionType === 'add_lead_note') {
    if (!user.permissions?.includes('leads:update')) {
      const err = new Error('Missing permission: leads:update');
      err.statusCode = 403;
      throw err;
    }
    const lead = await Lead.findOne({ _id: payload.leadId, is_deleted: false });
    if (!lead || !(await canAccessScopedRecord(user, lead))) {
      const err = new Error('Lead not found or access denied.');
      err.statusCode = 403;
      throw err;
    }
    const note = {
      id: `note-${Date.now()}`,
      text: String(payload.noteText || '').trim().slice(0, 1000),
      author: `${user.first_name} ${user.last_name}`,
      created_at: new Date().toISOString().slice(0, 10),
    };
    lead.notes.push(note);
    lead.updated_by = user._id;
    await lead.save();

    await writeAuditLog({
      userId: user._id,
      userName: `${user.first_name} ${user.last_name}`,
      userRole: user.role,
      action: 'AI_ADD_LEAD_NOTE',
      module: 'Leads',
      recordId: String(lead._id),
      newValue: note,
      ipAddress,
    });
    syncLeadKnowledge(lead).catch(() => {});
    return { success: true, message: `Added note to ${lead.lead_code} (${lead.first_name} ${lead.last_name}).`, record: { type: 'lead', id: String(lead._id), code: lead.lead_code } };
  }

  if (actionType === 'create_follow_up') {
    if (!user.permissions?.includes('activities:create')) {
      const err = new Error('Missing permission: activities:create');
      err.statusCode = 403;
      throw err;
    }
    let linkedLeadId = null;
    if (payload.leadId) {
      const lead = await Lead.findOne({ _id: payload.leadId, is_deleted: false });
      if (!lead || !(await canAccessScopedRecord(user, lead))) {
        const err = new Error('Linked lead not found or access denied.');
        err.statusCode = 403;
        throw err;
      }
      linkedLeadId = lead._id;
      lead.next_follow_up_date = payload.dueDate;
      await lead.save();
    }
    const activity = await Activity.create({
      activity_type: ACTIVITY_TYPES.includes(payload.activityType) ? payload.activityType : 'Follow-up',
      title: String(payload.title || 'Follow-up').slice(0, 160),
      description: String(payload.description || '').slice(0, 1500),
      lead_id: linkedLeadId,
      assigned_to: user._id,
      due_date: String(payload.dueDate || new Date().toISOString().slice(0, 10)),
      priority: PRIORITIES.includes(payload.priority) ? payload.priority : 'Medium',
      status: 'Scheduled',
      created_by: user._id,
    });

    await writeAuditLog({
      userId: user._id,
      userName: `${user.first_name} ${user.last_name}`,
      userRole: user.role,
      action: 'AI_CREATE_FOLLOW_UP',
      module: 'Activities',
      recordId: String(activity._id),
      newValue: { title: activity.title, due_date: activity.due_date },
      ipAddress,
    });
    syncActivityKnowledge(activity).catch(() => {});
    return { success: true, message: `Scheduled ${activity.activity_type} "${activity.title}" for ${activity.due_date}.`, record: { type: 'activity', id: String(activity._id), title: activity.title } };
  }

  if (actionType === 'update_deal_stage') {
    if (!user.permissions?.includes('deals:stage') && !user.permissions?.includes('deals:update')) {
      const err = new Error('Missing permission: deals:stage');
      err.statusCode = 403;
      throw err;
    }
    const deal = await Deal.findOne({ _id: payload.dealId, is_deleted: false });
    if (!deal || !(await canAccessScopedRecord(user, deal))) {
      const err = new Error('Deal not found or access denied.');
      err.statusCode = 403;
      throw err;
    }
    if (!DEAL_STAGES.includes(payload.newStage)) {
      const err = new Error('Invalid deal stage.');
      err.statusCode = 400;
      throw err;
    }
    const prevStage = deal.pipeline_stage;
    deal.pipeline_stage = payload.newStage;
    if (payload.newStage === 'Closed Won') {
      deal.deal_status = 'Won';
      deal.closed_at = new Date();
      deal.probability = 100;
    } else if (payload.newStage === 'Closed Lost') {
      deal.deal_status = 'Lost';
      deal.closed_at = new Date();
      deal.probability = 0;
    } else {
      deal.deal_status = 'Open';
    }
    deal.updated_by = user._id;
    await deal.save();

    await DealStageHistory.create({
      deal_id: deal._id,
      previous_stage: prevStage,
      new_stage: deal.pipeline_stage,
      changed_by: user._id,
      notes: 'Updated via AI CRM Assistant (user confirmed)',
    });

    await writeAuditLog({
      userId: user._id,
      userName: `${user.first_name} ${user.last_name}`,
      userRole: user.role,
      action: 'AI_UPDATE_DEAL_STAGE',
      module: 'Deals',
      recordId: String(deal._id),
      previousValue: { pipeline_stage: prevStage },
      newValue: { pipeline_stage: deal.pipeline_stage, deal_status: deal.deal_status },
      ipAddress,
    });
    syncDealKnowledge(deal).catch(() => {});
    return { success: true, message: `Moved deal ${deal.deal_code} (${deal.deal_title}) to ${deal.pipeline_stage}.`, record: { type: 'deal', id: String(deal._id), code: deal.deal_code, stage: deal.pipeline_stage } };
  }

  const err = new Error('Unknown confirmed action type.');
  err.statusCode = 400;
  throw err;
}
