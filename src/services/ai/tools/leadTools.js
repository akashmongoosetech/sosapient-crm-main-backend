import mongoose from 'mongoose';
import { Activity, EmailLog, Lead, LeadAssignmentHistory, User } from '../../../models/index.js';
import { getTeamUserIds } from '../../../middleware/auth.middleware.js';
import { LEAD_STATUSES, PRIORITIES } from '../../../constants/scoring.js';
import { safePct } from '../../dashboard.service.js';
import { formatINR } from '../../../utils/currency.js';

function escapeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function buildLeadScopeFilter(user) {
  if (user.role === 'HR') {
    const err = new Error('Access denied: HR role does not have permission to access sales leads.');
    err.code = 'RBAC_DENIED';
    err.statusCode = 403;
    throw err;
  }
  const base = { is_deleted: false };
  if (user.role === 'Admin') return base;
  if (user.role === 'Manager') {
    const teamIds = await getTeamUserIds(user.id);
    return {
      ...base,
      $or: [
        { assigned_manager: user._id },
        { assigned_to: { $in: teamIds } },
        { created_by: { $in: teamIds } },
      ],
    };
  }
  return { ...base, assigned_to: user._id };
}

function formatLeadSummary(lead) {
  const ownerName = lead.assigned_to
    ? `${lead.assigned_to.first_name || ''} ${lead.assigned_to.last_name || ''}`.trim()
    : 'Unassigned';
  const managerName = lead.assigned_manager
    ? `${lead.assigned_manager.first_name || ''} ${lead.assigned_manager.last_name || ''}`.trim()
    : '';
  return {
    id: String(lead._id),
    lead_code: lead.lead_code,
    full_name: `${lead.first_name || ''} ${lead.last_name || ''}`.trim(),
    company_name: lead.company_name,
    email: lead.email,
    phone: lead.phone || '',
    lead_status: lead.lead_status,
    lead_source: lead.lead_source,
    priority: lead.priority,
    lead_score: lead.lead_score,
    score_tier: lead.score_tier,
    engagement_score: lead.engagement_score ?? 0,
    conversion_probability: lead.conversion_probability ?? null,
    ai_confidence: lead.ai_prediction?.confidence || null,
    ai_next_best_action: lead.ai_prediction?.next_best_action || null,
    estimated_budget: lead.estimated_budget || 0,
    interested_service: lead.interested_service || '',
    next_follow_up_date: lead.next_follow_up_date || '',
    expected_closing_date: lead.expected_closing_date || '',
    assigned_to: ownerName,
    assigned_manager: managerName,
    created_at: lead.created_at,
    updated_at: lead.updated_at,
  };
}

export function leadToSourceCard(lead) {
  return {
    type: 'lead',
    id: String(lead._id || lead.id),
    code: lead.lead_code || '',
    title: `${lead.first_name ? `${lead.first_name} ${lead.last_name}` : lead.full_name} — ${lead.company_name}`,
    subtitle: `${lead.assigned_to?.first_name ? `${lead.assigned_to.first_name} ${lead.assigned_to.last_name}` : lead.assigned_to || 'Unassigned'} • Score ${lead.lead_score ?? 0} (${lead.score_tier || 'Cold'})`,
    status: lead.lead_status || '',
    metric: lead.estimated_budget ? formatINR(lead.estimated_budget) : lead.priority || '',
    route: '/app/leads',
    searchQuery: lead.lead_code || lead.company_name || '',
  };
}

export async function searchLeads(user, args = {}) {
  const scope = await buildLeadScopeFilter(user);
  const query = String(args.query || '').trim();
  const limit = Math.min(20, Math.max(1, Number(args.limit) || 10));
  const conditions = [scope];

  if (query) {
    const rx = new RegExp(escapeRegex(query), 'i');
    const tokens = query.split(/\s+/).filter(Boolean);
    const orList = [
      { lead_code: rx },
      { first_name: rx },
      { last_name: rx },
      { company_name: rx },
      { email: rx },
      { phone: rx },
      { interested_service: rx },
      { lead_source: rx },
    ];
    if (tokens.length >= 2) {
      orList.push({
        $and: [
          { first_name: new RegExp(escapeRegex(tokens[0]), 'i') },
          { last_name: new RegExp(escapeRegex(tokens.slice(1).join(' ')), 'i') },
        ],
      });
    }
    conditions.push({ $or: orList });
  }

  if (args.status && LEAD_STATUSES.includes(args.status)) conditions.push({ lead_status: args.status });
  if (args.priority && PRIORITIES.includes(args.priority)) conditions.push({ priority: args.priority });
  if (args.scoreTier && ['Hot', 'Warm', 'Cold'].includes(args.scoreTier)) conditions.push({ score_tier: args.scoreTier });
  if (args.source) conditions.push({ lead_source: new RegExp(escapeRegex(args.source), 'i') });

  const finalFilter = conditions.length === 1 ? conditions[0] : { $and: conditions };
  const [leads, totalCount] = await Promise.all([
    Lead.find(finalFilter)
      .sort({ lead_score: -1, updated_at: -1 })
      .limit(limit)
      .populate('assigned_to', 'first_name last_name email')
      .populate('assigned_manager', 'first_name last_name')
      .lean(),
    Lead.countDocuments(finalFilter),
  ]);

  return {
    data: { totalCount, returnedCount: leads.length, leads: leads.map(formatLeadSummary), ambiguous: Boolean(query && leads.length > 1) },
    sources: leads.slice(0, 6).map(leadToSourceCard),
  };
}

export async function getLeadDetails(user, args = {}) {
  const scope = await buildLeadScopeFilter(user);
  const identifier = String(args.leadId || args.leadCode || args.query || '').trim();
  if (!identifier) return { data: { found: false, reason: 'No lead identifier provided.' }, sources: [] };

  const matchCond = [];
  if (mongoose.Types.ObjectId.isValid(identifier)) matchCond.push({ _id: new mongoose.Types.ObjectId(identifier) });
  const rx = new RegExp(escapeRegex(identifier), 'i');
  matchCond.push({ lead_code: rx }, { company_name: rx }, { email: rx }, { first_name: rx }, { last_name: rx });
  const tokens = identifier.split(/\s+/).filter(Boolean);
  if (tokens.length >= 2) {
    matchCond.push({
      $and: [
        { first_name: new RegExp(escapeRegex(tokens[0]), 'i') },
        { last_name: new RegExp(escapeRegex(tokens.slice(1).join(' ')), 'i') },
      ],
    });
  }

  const matches = await Lead.find({ $and: [scope, { $or: matchCond }] })
    .sort({ updated_at: -1 })
    .limit(5)
    .populate('assigned_to', 'first_name last_name email')
    .populate('assigned_manager', 'first_name last_name')
    .lean();

  if (matches.length === 0) {
    return { data: { found: false, identifier, message: 'No matching lead found within your authorized CRM scope.' }, sources: [] };
  }

  if (matches.length > 1) {
    const exact = matches.find(
      (m) =>
        String(m._id) === identifier ||
        m.lead_code.toLowerCase() === identifier.toLowerCase() ||
        `${m.first_name} ${m.last_name}`.toLowerCase() === identifier.toLowerCase() ||
        m.company_name.toLowerCase() === identifier.toLowerCase()
    );
    if (!exact) {
      return {
        data: { found: true, ambiguous: true, matchCount: matches.length, candidates: matches.map(formatLeadSummary) },
        sources: matches.map(leadToSourceCard),
      };
    }
    matches.splice(0, matches.length, exact);
  }

  const lead = matches[0];
  const [activities, assignments, emails] = await Promise.all([
    Activity.find({ lead_id: lead._id }).sort({ due_date: -1 }).limit(8).populate('assigned_to', 'first_name last_name').lean(),
    LeadAssignmentHistory.find({ lead_id: lead._id }).sort({ created_at: -1 }).limit(5).populate('previous_owner', 'first_name last_name').populate('new_owner', 'first_name last_name').lean(),
    EmailLog.find({ lead_id: lead._id }).sort({ sent_at: -1 }).limit(5).select('subject direction status sent_at recipient_email').lean(),
  ]);

  return {
    data: {
      found: true,
      ambiguous: false,
      lead: {
        ...formatLeadSummary(lead),
        industry: lead.industry,
        designation: lead.designation,
        city: lead.city,
        country: lead.country,
        description: lead.description || '',
        tags: lead.tags || [],
        notes: (lead.notes || []).slice(-6),
        converted_deal_id: lead.converted_deal_id ? String(lead.converted_deal_id) : null,
      },
      activities: activities.map((a) => ({
        id: String(a._id),
        type: a.activity_type,
        title: a.title,
        status: a.status,
        priority: a.priority,
        due_date: a.due_date,
        outcome: a.outcome || '',
        assigned_to: a.assigned_to ? `${a.assigned_to.first_name} ${a.assigned_to.last_name}` : '',
      })),
      assignmentHistory: assignments.map((h) => ({
        from: h.previous_owner ? `${h.previous_owner.first_name} ${h.previous_owner.last_name}` : 'Unassigned',
        to: h.new_owner ? `${h.new_owner.first_name} ${h.new_owner.last_name}` : 'Unassigned',
        reason: h.reason || '',
        date: h.created_at,
      })),
      recentEmails: emails.map((e) => ({ subject: e.subject, direction: e.direction, status: e.status, sent_at: e.sent_at })),
    },
    sources: [leadToSourceCard(lead)],
  };
}

export async function getLeadsByAssignee(user, args = {}) {
  const scope = await buildLeadScopeFilter(user);
  const assigneeQuery = String(args.assigneeName || '').trim();
  let assigneeUsers = [];
  if (assigneeQuery) {
    const rx = new RegExp(escapeRegex(assigneeQuery), 'i');
    assigneeUsers = await User.find({ $or: [{ first_name: rx }, { last_name: rx }, { email: rx }] })
      .select('first_name last_name email role')
      .lean();
  } else {
    assigneeUsers = [{ _id: user._id, first_name: user.first_name, last_name: user.last_name }];
  }
  if (assigneeUsers.length === 0) {
    return { data: { totalCount: 0, leads: [], message: `No user matched "${assigneeQuery}".` }, sources: [] };
  }
  const filter = { $and: [scope, { assigned_to: { $in: assigneeUsers.map((u) => u._id) } }] };
  const [leads, totalCount] = await Promise.all([
    Lead.find(filter).sort({ lead_score: -1, updated_at: -1 }).limit(15).populate('assigned_to', 'first_name last_name').lean(),
    Lead.countDocuments(filter),
  ]);
  return {
    data: { assigneeMatched: assigneeUsers.map((u) => `${u.first_name} ${u.last_name}`), totalCount, leads: leads.map(formatLeadSummary) },
    sources: leads.slice(0, 6).map(leadToSourceCard),
  };
}

export async function getOverdueLeads(user) {
  const scope = await buildLeadScopeFilter(user);
  const todayIso = new Date().toISOString().slice(0, 10);
  const filter = { $and: [scope, { lead_status: { $nin: ['Converted', 'Lost'] } }, { next_follow_up_date: { $ne: '', $lt: todayIso } }] };
  const leads = await Lead.find(filter).sort({ next_follow_up_date: 1 }).limit(15).populate('assigned_to', 'first_name last_name').lean();
  return {
    data: { asOfDate: todayIso, overdueCount: leads.length, leads: leads.map(formatLeadSummary) },
    sources: leads.slice(0, 6).map(leadToSourceCard),
  };
}

export async function getLeadConversionStats(user) {
  const scope = await buildLeadScopeFilter(user);
  const leads = await Lead.find(scope).select('lead_status lead_source score_tier estimated_budget').lean();
  const total = leads.length;
  const converted = leads.filter((l) => l.lead_status === 'Converted').length;
  const lost = leads.filter((l) => l.lead_status === 'Lost').length;
  const qualified = leads.filter((l) => l.lead_status === 'Qualified').length;
  const byStatus = LEAD_STATUSES.map((status) => ({ status, count: leads.filter((l) => l.lead_status === status).length }));
  const sourceCounts = new Map();
  for (const l of leads) {
    const src = l.lead_source || 'Website';
    const curr = sourceCounts.get(src) || { total: 0, converted: 0 };
    curr.total += 1;
    if (l.lead_status === 'Converted') curr.converted += 1;
    sourceCounts.set(src, curr);
  }
  return {
    data: {
      totalLeads: total,
      qualifiedLeads: qualified,
      convertedLeads: converted,
      lostLeads: lost,
      conversionRatePct: safePct(converted, total),
      byStatus,
      bySource: Array.from(sourceCounts.entries())
        .map(([source, v]) => ({ source, total: v.total, converted: v.converted, conversionRatePct: safePct(v.converted, v.total) }))
        .sort((a, b) => b.total - a.total),
    },
    sources: [
      {
        type: 'analytics',
        id: 'lead-conversion',
        code: 'LEADS',
        title: 'Lead Conversion Overview',
        subtitle: `${converted}/${total} converted (${safePct(converted, total)}%)`,
        status: 'Live',
        metric: `${total} Leads`,
        route: '/app/leads',
        searchQuery: '',
      },
    ],
  };
}
