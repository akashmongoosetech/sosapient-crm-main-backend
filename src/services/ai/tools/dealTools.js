import mongoose from 'mongoose';
import { Deal, DealStageHistory, User } from '../../../models/index.js';
import { getTeamUserIds } from '../../../middleware/auth.middleware.js';
import { DEAL_STAGES } from '../../../constants/scoring.js';
import { safePct } from '../../dashboard.service.js';
import { formatINR } from '../../../utils/currency.js';

function escapeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function buildDealScopeFilter(user) {
  if (user.role === 'HR') {
    const err = new Error('Access denied: HR role does not have permission to access sales deals or revenue.');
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
  return { ...base, $or: [{ assigned_to: user._id }, { created_by: user._id }] };
}

function formatDealSummary(deal) {
  const ownerName = deal.assigned_to
    ? `${deal.assigned_to.first_name || ''} ${deal.assigned_to.last_name || ''}`.trim()
    : 'Unassigned';
  return {
    id: String(deal._id),
    deal_code: deal.deal_code,
    deal_title: deal.deal_title,
    company_name: deal.company_name,
    contact_person: deal.contact_person,
    deal_value: deal.deal_value || 0,
    currency: deal.currency || 'INR',
    pipeline_stage: deal.pipeline_stage,
    deal_status: deal.deal_status,
    health_status: deal.health_status,
    probability: deal.probability || 0,
    expected_closing_date: deal.expected_closing_date || '',
    product_service: deal.product_service || '',
    priority: deal.priority,
    assigned_to: ownerName,
    closed_at: deal.closed_at || null,
    updated_at: deal.updated_at,
  };
}

export function dealToSourceCard(deal) {
  const owner = deal.assigned_to?.first_name
    ? `${deal.assigned_to.first_name} ${deal.assigned_to.last_name}`
    : deal.assigned_to || 'Unassigned';
  return {
    type: 'deal',
    id: String(deal._id || deal.id),
    code: deal.deal_code || '',
    title: `${deal.deal_title} — ${deal.company_name}`,
    subtitle: `${deal.pipeline_stage} • ${owner} • ${deal.health_status || deal.deal_status}`,
    status: deal.deal_status || '',
    metric: formatINR(deal.deal_value || 0),
    route: '/app/deals',
    searchQuery: deal.deal_code || deal.company_name || '',
  };
}

export async function searchDeals(user, args = {}) {
  const scope = await buildDealScopeFilter(user);
  const query = String(args.query || '').trim();
  const limit = Math.min(20, Math.max(1, Number(args.limit) || 10));
  const conditions = [scope];

  if (query) {
    const rx = new RegExp(escapeRegex(query), 'i');
    conditions.push({ $or: [{ deal_code: rx }, { deal_title: rx }, { company_name: rx }, { contact_person: rx }, { product_service: rx }] });
  }
  if (args.stage && DEAL_STAGES.includes(args.stage)) conditions.push({ pipeline_stage: args.stage });
  if (args.status && ['Open', 'Won', 'Lost'].includes(args.status)) conditions.push({ deal_status: args.status });
  if (args.healthStatus && ['On Track', 'Need Attention', 'At Risk'].includes(args.healthStatus)) conditions.push({ health_status: args.healthStatus });
  if (args.assigneeName) {
    const rx = new RegExp(escapeRegex(args.assigneeName), 'i');
    const matchedUsers = await User.find({ $or: [{ first_name: rx }, { last_name: rx }, { email: rx }] }).select('_id').lean();
    conditions.push({ assigned_to: { $in: matchedUsers.map((u) => u._id) } });
  }

  const filter = conditions.length === 1 ? conditions[0] : { $and: conditions };
  const [deals, totalCount] = await Promise.all([
    Deal.find(filter).sort({ deal_value: -1, updated_at: -1 }).limit(limit).populate('assigned_to', 'first_name last_name').lean(),
    Deal.countDocuments(filter),
  ]);

  return {
    data: {
      totalCount,
      returnedCount: deals.length,
      returnedTotalValue: deals.reduce((s, d) => s + Number(d.deal_value || 0), 0),
      deals: deals.map(formatDealSummary),
      ambiguous: Boolean(query && deals.length > 1),
    },
    sources: deals.slice(0, 6).map(dealToSourceCard),
  };
}

export async function getDealDetails(user, args = {}) {
  const scope = await buildDealScopeFilter(user);
  const identifier = String(args.dealId || args.dealCode || args.query || '').trim();
  if (!identifier) return { data: { found: false, reason: 'No deal identifier provided.' }, sources: [] };

  const orConds = [];
  if (mongoose.Types.ObjectId.isValid(identifier)) orConds.push({ _id: new mongoose.Types.ObjectId(identifier) });
  const rx = new RegExp(escapeRegex(identifier), 'i');
  orConds.push({ deal_code: rx }, { deal_title: rx }, { company_name: rx }, { contact_person: rx });

  const matches = await Deal.find({ $and: [scope, { $or: orConds }] })
    .sort({ updated_at: -1 })
    .limit(5)
    .populate('assigned_to', 'first_name last_name email')
    .populate('assigned_manager', 'first_name last_name')
    .lean();

  if (matches.length === 0) return { data: { found: false, identifier, message: 'No matching deal found in your authorized CRM scope.' }, sources: [] };

  if (matches.length > 1) {
    const exact = matches.find(
      (d) =>
        String(d._id) === identifier ||
        d.deal_code.toLowerCase() === identifier.toLowerCase() ||
        d.deal_title.toLowerCase() === identifier.toLowerCase()
    );
    if (!exact) {
      return {
        data: { found: true, ambiguous: true, matchCount: matches.length, candidates: matches.map(formatDealSummary) },
        sources: matches.map(dealToSourceCard),
      };
    }
    matches.splice(0, matches.length, exact);
  }

  const deal = matches[0];
  const stageHistory = await DealStageHistory.find({ deal_id: deal._id }).sort({ created_at: -1 }).limit(8).populate('changed_by', 'first_name last_name').lean();

  return {
    data: {
      found: true,
      ambiguous: false,
      deal: { ...formatDealSummary(deal), description: deal.description || '', notes: (deal.notes || []).slice(-6) },
      stageHistory: stageHistory.map((h) => ({
        from: h.previous_stage,
        to: h.new_stage,
        changedBy: h.changed_by ? `${h.changed_by.first_name} ${h.changed_by.last_name}` : 'System',
        notes: h.notes || '',
        date: h.created_at,
      })),
    },
    sources: [dealToSourceCard(deal)],
  };
}

export async function getUpcomingDeals(user, args = {}) {
  const scope = await buildDealScopeFilter(user);
  const days = Math.min(180, Math.max(7, Number(args.days) || 30));
  const todayIso = new Date().toISOString().slice(0, 10);
  const endIso = new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
  const deals = await Deal.find({ $and: [scope, { deal_status: 'Open' }, { expected_closing_date: { $gte: todayIso, $lte: endIso } }] })
    .sort({ expected_closing_date: 1 })
    .limit(15)
    .populate('assigned_to', 'first_name last_name')
    .lean();
  return {
    data: { window: { from: todayIso, to: endIso, days }, count: deals.length, totalValue: deals.reduce((s, d) => s + Number(d.deal_value || 0), 0), deals: deals.map(formatDealSummary) },
    sources: deals.slice(0, 6).map(dealToSourceCard),
  };
}

export async function getDealPipelineStats(user) {
  const scope = await buildDealScopeFilter(user);
  const deals = await Deal.find(scope).select('deal_status deal_value pipeline_stage health_status probability closed_at created_at').lean();
  const openDeals = deals.filter((d) => d.deal_status === 'Open');
  const wonDeals = deals.filter((d) => d.deal_status === 'Won');
  const lostDeals = deals.filter((d) => d.deal_status === 'Lost');
  const wonRevenue = wonDeals.reduce((s, d) => s + Number(d.deal_value || 0), 0);
  const openPipelineValue = openDeals.reduce((s, d) => s + Number(d.deal_value || 0), 0);
  const weightedForecast = openDeals.reduce((s, d) => s + Number(d.deal_value || 0) * ((Number(d.probability) || 0) / 100), 0);
  const byStage = DEAL_STAGES.map((stage) => {
    const items = deals.filter((d) => d.pipeline_stage === stage);
    return { stage, count: items.length, value: items.reduce((s, d) => s + Number(d.deal_value || 0), 0) };
  });
  return {
    data: {
      totalDeals: deals.length,
      openDeals: openDeals.length,
      wonDeals: wonDeals.length,
      lostDeals: lostDeals.length,
      wonRevenue,
      openPipelineValue,
      weightedForecast: Math.round(weightedForecast),
      winRatePct: safePct(wonDeals.length, wonDeals.length + lostDeals.length),
      atRiskOpenDeals: openDeals.filter((d) => d.health_status === 'At Risk').length,
      byStage,
    },
    sources: [
      {
        type: 'analytics',
        id: 'deal-pipeline',
        code: 'PIPELINE',
        title: 'Live Deal Pipeline Summary',
        subtitle: `${openDeals.length} open • ${wonDeals.length} won • Win rate ${safePct(wonDeals.length, wonDeals.length + lostDeals.length)}%`,
        status: 'Live',
        metric: `$${openPipelineValue.toLocaleString()} Open`,
        route: '/app/deals',
        searchQuery: '',
      },
    ],
  };
}
