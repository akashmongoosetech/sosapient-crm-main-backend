import { Type } from '@google/genai';
import { Activity, Deal, Lead } from '../../../models/index.js';
import { getTeamUserIds } from '../../../middleware/auth.middleware.js';
import { buildLeadScopeFilter } from '../../leadAssignment.service.js';
import { AppError } from '../../../utils/AppError.js';
import {
  assertAiModuleEnabled,
  generateStructuredJson,
  logAiUsage,
} from '../provider/llmProvider.js';
import { getNextContactRecommendations } from './leadIntelligenceService.js';

function formatINR(val) {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(Number(val) || 0);
}

async function buildDealAndActivityScope(user) {
  if (user.role === 'Admin') return {};
  if (user.role === 'Manager') {
    const teamIds = await getTeamUserIds(user._id);
    return { assigned_to: { $in: teamIds } };
  }
  return { assigned_to: user._id };
}

function getDateRangeFilter(range) {
  const now = new Date();
  if (range === '30d') return { created_at: { $gte: new Date(now.getTime() - 30 * 86400000) } };
  if (range === '90d') return { created_at: { $gte: new Date(now.getTime() - 90 * 86400000) } };
  if (range === '1y') return { created_at: { $gte: new Date(now.getTime() - 365 * 86400000) } };
  return {};
}

const ANALYTICS_INSIGHTS_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    executiveSummary: { type: Type.STRING },
    keyHighlights: { type: Type.ARRAY, items: { type: Type.STRING } },
    bottlenecksAndRisks: { type: Type.ARRAY, items: { type: Type.STRING } },
    coachingRecommendations: { type: Type.ARRAY, items: { type: Type.STRING } },
    priorityActions: { type: Type.ARRAY, items: { type: Type.STRING } },
  },
  required: [
    'executiveSummary',
    'keyHighlights',
    'bottlenecksAndRisks',
    'coachingRecommendations',
    'priorityActions',
  ],
};

/**
 * Computes 100% deterministic real MongoDB analytics metrics first, then uses AI
 * strictly to explain and turn those verified numbers into executive insights.
 */
export async function generateSalesAnalyticsInsights({ user, range = 'all' }) {
  const startedAt = Date.now();
  if (user.role === 'HR') {
    throw new AppError(
      'Commercial sales analytics insights are restricted to Admin, Manager, and Sales Executive roles.',
      403
    );
  }

  const { config, activeConfigured } = await assertAiModuleEnabled('analyticsInsights');
  const leadScope = await buildLeadScopeFilter(user);
  const dealScope = await buildDealAndActivityScope(user);
  const dateFilter = getDateRangeFilter(range);
  const todayIso = new Date().toISOString().slice(0, 10);
  const coldThreshold = new Date(Date.now() - 14 * 86400000);

  const [leads, deals, overdueActivities] = await Promise.all([
    Lead.find({ $and: [leadScope, { is_deleted: false }, dateFilter] })
      .populate('assigned_to', 'first_name last_name')
      .select(
        'lead_status lead_source score_tier estimated_budget next_follow_up_date assigned_to updated_at created_at'
      )
      .lean(),
    Deal.find({ ...dealScope, is_deleted: false, ...dateFilter })
      .populate('assigned_to', 'first_name last_name')
      .select('deal_title deal_value pipeline_stage deal_status health_status product_service assigned_to expected_closing_date')
      .lean(),
    Activity.countDocuments({
      ...(user.role === 'Admin' ? {} : dealScope),
      $or: [
        { status: 'Overdue' },
        { status: 'Scheduled', due_date: { $ne: '', $lt: todayIso } },
      ],
    }),
  ]);

  // Deterministic KPI computation
  const totalLeads = leads.length;
  const convertedLeads = leads.filter((l) => l.lead_status === 'Converted').length;
  const lostLeads = leads.filter((l) => l.lead_status === 'Lost').length;
  const openLeads = leads.filter((l) => !['Converted', 'Lost'].includes(l.lead_status)).length;
  const conversionRatePct = totalLeads > 0 ? Math.round((convertedLeads / totalLeads) * 100) : 0;
  const overdueLeadFollowUps = leads.filter(
    (l) =>
      !['Converted', 'Lost'].includes(l.lead_status) &&
      l.next_follow_up_date &&
      String(l.next_follow_up_date) < todayIso
  ).length;
  const inactiveLeads14d = leads.filter(
    (l) =>
      !['Converted', 'Lost'].includes(l.lead_status) &&
      new Date(l.updated_at || l.created_at) < coldThreshold
  ).length;

  // Source quality breakdown
  const sourceMap = new Map();
  for (const l of leads) {
    const src = l.lead_source || 'Unknown';
    if (!sourceMap.has(src)) sourceMap.set(src, { source: src, total: 0, converted: 0, hot: 0, budget: 0 });
    const entry = sourceMap.get(src);
    entry.total += 1;
    if (l.lead_status === 'Converted') entry.converted += 1;
    if (l.score_tier === 'Hot') entry.hot += 1;
    entry.budget += Number(l.estimated_budget) || 0;
  }
  const leadSources = Array.from(sourceMap.values())
    .map((s) => ({
      ...s,
      conversionRatePct: s.total > 0 ? Math.round((s.converted / s.total) * 100) : 0,
    }))
    .sort((a, b) => b.converted - a.converted || b.total - a.total);

  // Deal metrics
  const openDeals = deals.filter((d) => d.deal_status === 'Open');
  const wonDeals = deals.filter((d) => d.deal_status === 'Won');
  const lostDeals = deals.filter((d) => d.deal_status === 'Lost');
  const openPipelineValue = openDeals.reduce((sum, d) => sum + (Number(d.deal_value) || 0), 0);
  const wonRevenue = wonDeals.reduce((sum, d) => sum + (Number(d.deal_value) || 0), 0);
  const winRatePct =
    wonDeals.length + lostDeals.length > 0
      ? Math.round((wonDeals.length / (wonDeals.length + lostDeals.length)) * 100)
      : 0;
  const atRiskDeals = openDeals.filter((d) => d.health_status === 'At Risk');

  const stageCounts = {};
  for (const d of openDeals) {
    const st = d.pipeline_stage || 'Unknown';
    if (!stageCounts[st]) stageCounts[st] = { stage: st, count: 0, value: 0 };
    stageCounts[st].count += 1;
    stageCounts[st].value += Number(d.deal_value) || 0;
  }

  const lostReasonCounts = {};
  for (const d of lostDeals) {
    const r = String(d.product_service || 'General Pipeline').trim() || 'General Pipeline';
    lostReasonCounts[r] = (lostReasonCounts[r] || 0) + 1;
  }

  // Rep performance summary (Admin & Manager only)
  const repPerformance = [];
  if (user.role === 'Admin' || user.role === 'Manager') {
    const repMap = new Map();
    for (const l of leads) {
      const name = l.assigned_to
        ? `${l.assigned_to.first_name} ${l.assigned_to.last_name}`.trim()
        : 'Unassigned';
      if (!repMap.has(name)) {
        repMap.set(name, { name, totalLeads: 0, convertedLeads: 0, overdueFollowUps: 0, wonRevenue: 0 });
      }
      const r = repMap.get(name);
      r.totalLeads += 1;
      if (l.lead_status === 'Converted') r.convertedLeads += 1;
      if (
        !['Converted', 'Lost'].includes(l.lead_status) &&
        l.next_follow_up_date &&
        String(l.next_follow_up_date) < todayIso
      ) {
        r.overdueFollowUps += 1;
      }
    }
    for (const d of wonDeals) {
      const name = d.assigned_to
        ? `${d.assigned_to.first_name} ${d.assigned_to.last_name}`.trim()
        : 'Unassigned';
      if (!repMap.has(name)) {
        repMap.set(name, { name, totalLeads: 0, convertedLeads: 0, overdueFollowUps: 0, wonRevenue: 0 });
      }
      repMap.get(name).wonRevenue += Number(d.deal_value) || 0;
    }
    repPerformance.push(
      ...Array.from(repMap.values())
        .map((r) => ({
          ...r,
          conversionRatePct: r.totalLeads > 0 ? Math.round((r.convertedLeads / r.totalLeads) * 100) : 0,
        }))
        .sort((a, b) => b.wonRevenue - a.wonRevenue || b.convertedLeads - a.convertedLeads)
        .slice(0, 8)
    );
  }

  const verifiedMetrics = {
    scope: user.role === 'Admin' ? 'company' : user.role === 'Manager' ? 'team' : 'personal',
    range,
    currency: 'INR',
    totalLeads,
    openLeads,
    convertedLeads,
    lostLeads,
    conversionRatePct,
    overdueLeadFollowUps,
    overdueActivities,
    inactiveLeads14d,
    openDealsCount: openDeals.length,
    openPipelineValue,
    wonDealsCount: wonDeals.length,
    lostDealsCount: lostDeals.length,
    wonRevenue,
    winRatePct,
    atRiskDealsCount: atRiskDeals.length,
    atRiskPipelineValue: atRiskDeals.reduce((s, d) => s + (Number(d.deal_value) || 0), 0),
    topSources: leadSources.slice(0, 5),
    pipelineByStage: Object.values(stageCounts),
    lostReasons: Object.entries(lostReasonCounts)
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 5),
    repPerformance,
  };

  const buildDeterministicNarrative = () => {
    const bestSource = leadSources[0];
    const highlights = [
      `Won revenue stands at ${formatINR(wonRevenue)} across ${wonDeals.length} won deal(s) (${winRatePct}% win rate).`,
      `Active pipeline holds ${formatINR(openPipelineValue)} across ${openDeals.length} open deal(s).`,
      bestSource
        ? `Top lead source is "${bestSource.source}" with ${bestSource.total} leads and ${bestSource.conversionRatePct}% conversion.`
        : `Lead conversion rate is ${conversionRatePct}% across ${totalLeads} leads.`,
    ];
    const risks = [];
    if (overdueLeadFollowUps + overdueActivities > 0) {
      risks.push(
        `${overdueLeadFollowUps} lead follow-up(s) and ${overdueActivities} scheduled activity(ies) are overdue.`
      );
    }
    if (atRiskDeals.length > 0) {
      risks.push(
        `${atRiskDeals.length} open deal(s) worth ${formatINR(verifiedMetrics.atRiskPipelineValue)} are marked At Risk.`
      );
    }
    if (inactiveLeads14d > 0) {
      risks.push(`${inactiveLeads14d} open lead(s) have had no activity in over 14 days.`);
    }
    if (risks.length === 0) {
      risks.push('No major overdue follow-up or at-risk deal spikes detected in the selected window.');
    }

    const coaching = [];
    if (repPerformance.length > 0) {
      const mostOverdue = [...repPerformance].sort((a, b) => b.overdueFollowUps - a.overdueFollowUps)[0];
      if (mostOverdue && mostOverdue.overdueFollowUps > 0) {
        coaching.push(
          `Review overdue queue with ${mostOverdue.name} (${mostOverdue.overdueFollowUps} overdue follow-ups).`
        );
      }
      const topRep = repPerformance[0];
      if (topRep && topRep.name !== 'Unassigned') {
        coaching.push(
          `Replicate ${topRep.name}'s playbook (${formatINR(topRep.wonRevenue)} won, ${topRep.conversionRatePct}% lead conversion).`
        );
      }
    }
    if (coaching.length === 0) {
      coaching.push('Prioritize daily follow-up hygiene on Qualified and Proposal Sent leads to lift close velocity.');
    }

    return {
      executiveSummary: `In this ${verifiedMetrics.scope} view (${range}), Sosapient CRM tracks ${totalLeads} leads (${conversionRatePct}% converted) and ${formatINR(openPipelineValue)} in active INR pipeline alongside ${formatINR(wonRevenue)} closed-won revenue.`,
      keyHighlights: highlights,
      bottlenecksAndRisks: risks,
      coachingRecommendations: coaching,
      priorityActions: [
        overdueLeadFollowUps > 0
          ? `Clear the ${overdueLeadFollowUps} overdue lead follow-up(s) today before adding cold outreach.`
          : 'Maintain 24-hour SLA on newly assigned leads.',
        atRiskDeals.length > 0
          ? `Run an executive deal review on the ${atRiskDeals.length} At-Risk deal(s).`
          : 'Advance highest-value open deals through Proposal and Negotiation stages.',
        inactiveLeads14d > 0
          ? `Launch a targeted WhatsApp/email re-engagement sprint for ${inactiveLeads14d} inactive lead(s).`
          : 'Double down on top-converting lead sources.',
      ],
    };
  };

  if (!activeConfigured) {
    const narrative = buildDeterministicNarrative();
    await logAiUsage({
      user,
      operation: 'analytics_insights',
      intent: `analytics:${range}`,
      provider: 'deterministic',
      model: 'crm-analytics-v1',
      latencyMs: Date.now() - startedAt,
      status: 'success',
    });
    return {
      mode: 'deterministic',
      provider: 'deterministic',
      model: 'crm-analytics-v1',
      generatedAt: new Date().toISOString(),
      verifiedMetrics,
      ...narrative,
    };
  }

  const systemInstruction = [
    'You are Sosapient CRM Revenue & Sales Operations Analyst.',
    'Explain ONLY the exact deterministic CRM metrics provided in JSON below.',
    'STRICT ACCURACY: Never invent or alter any number, percentage, currency value, or rep name.',
    'Always display currency in Indian Rupees (₹ / INR). Keep insights crisp, specific, and actionable for Indian sales managers and executives.',
  ].join('\n');

  try {
    const aiRes = await generateStructuredJson({
      systemInstruction,
      prompt: `Generate executive analytics insights from these verified MongoDB metrics:\n<verified_crm_metrics>\n${JSON.stringify(verifiedMetrics, null, 2)}\n</verified_crm_metrics>`,
      responseSchema: ANALYTICS_INSIGHTS_SCHEMA,
      moduleKey: 'analyticsInsights',
    });

    await logAiUsage({
      user,
      operation: 'analytics_insights',
      intent: `analytics:${range}`,
      provider: aiRes.provider,
      model: aiRes.model,
      usage: aiRes.usage,
      latencyMs: Date.now() - startedAt,
      status: 'success',
    });

    const fallback = buildDeterministicNarrative();
    const d = aiRes.data || {};
    return {
      mode: 'live_ai',
      provider: aiRes.provider || config.provider,
      model: aiRes.model || config.model,
      generatedAt: new Date().toISOString(),
      verifiedMetrics,
      executiveSummary: d.executiveSummary || fallback.executiveSummary,
      keyHighlights: Array.isArray(d.keyHighlights) && d.keyHighlights.length > 0 ? d.keyHighlights : fallback.keyHighlights,
      bottlenecksAndRisks: Array.isArray(d.bottlenecksAndRisks) && d.bottlenecksAndRisks.length > 0 ? d.bottlenecksAndRisks : fallback.bottlenecksAndRisks,
      coachingRecommendations: Array.isArray(d.coachingRecommendations) && d.coachingRecommendations.length > 0 ? d.coachingRecommendations : fallback.coachingRecommendations,
      priorityActions: Array.isArray(d.priorityActions) && d.priorityActions.length > 0 ? d.priorityActions : fallback.priorityActions,
    };
  } catch (error) {
    await logAiUsage({
      user,
      operation: 'analytics_insights',
      intent: `analytics:${range}`,
      provider: config.provider,
      model: config.model,
      latencyMs: Date.now() - startedAt,
      status: error?.code === 'AI_TIMEOUT' ? 'timeout' : 'error',
      errorMessage: error?.message || 'Analytics insights failed',
    });
    // Fall back to deterministic narrative when AI provider is unavailable (e.g., 503 high demand)
    const fallback = buildDeterministicNarrative();
    return {
      mode: 'deterministic_fallback',
      provider: 'deterministic',
      model: 'nl-parser-v1',
      generatedAt: new Date().toISOString(),
      verifiedMetrics,
      executiveSummary: fallback.executiveSummary,
      keyHighlights: fallback.keyHighlights,
      bottlenecksAndRisks: fallback.bottlenecksAndRisks,
      coachingRecommendations: fallback.coachingRecommendations,
      priorityActions: fallback.priorityActions,
    };
  }
}

/**
 * Daily Work & Follow-Up Intelligence Assistant (role-scoped).
 * Surfacing today's tasks, overdue follow-ups, going-cold leads, priority contacts,
 * and suggested follow-up task drafts (explicit user approval required to create tasks).
 */
export async function getDailyWorkBrief({ user }) {
  const startedAt = Date.now();
  await assertAiModuleEnabled('dailyBrief');

  if (user.role === 'HR') {
    return {
      mode: 'hr_scope',
      greeting: `Good day, ${user.first_name}.`,
      summary: 'Your HR workspace is isolated from commercial sales pipelines.',
      stats: {
        dueTodayActivities: 0,
        overdueActivities: 0,
        overdueLeadFollowUps: 0,
        goingColdLeads: 0,
        closingSoonDeals: 0,
      },
      todaysActivities: [],
      overdueActivities: [],
      priorityContacts: [],
      goingColdLeads: [],
      closingSoonDeals: [],
      suggestedTaskDrafts: [],
      generatedAt: new Date().toISOString(),
    };
  }

  const now = new Date();
  const todayIso = now.toISOString().slice(0, 10);
  const in14DaysIso = new Date(now.getTime() + 14 * 86400000).toISOString().slice(0, 10);
  const dealScope = await buildDealAndActivityScope(user);

  const [recommendations, todaysActivities, overdueActivities, closingSoonDeals] = await Promise.all([
    getNextContactRecommendations({ user, limit: 6 }),
    Activity.find({
      ...(user.role === 'Admin' ? {} : dealScope),
      status: 'Scheduled',
      due_date: todayIso,
    })
      .sort({ priority: 1, created_at: -1 })
      .limit(10)
      .lean(),
    Activity.find({
      ...(user.role === 'Admin' ? {} : dealScope),
      $or: [
        { status: 'Overdue' },
        { status: 'Scheduled', due_date: { $ne: '', $lt: todayIso } },
      ],
    })
      .sort({ due_date: 1 })
      .limit(10)
      .lean(),
    Deal.find({
      ...dealScope,
      is_deleted: false,
      deal_status: 'Open',
      expected_closing_date: { $gte: todayIso, $lte: in14DaysIso },
    })
      .sort({ expected_closing_date: 1 })
      .limit(6)
      .lean(),
  ]);

  // Build suggested follow-up task drafts for top urgent leads (not auto-created!)
  const tomorrowIso = new Date(now.getTime() + 86400000).toISOString().slice(0, 10);
  const suggestedTaskDrafts = recommendations.recommendedContacts.slice(0, 4).map((lead) => ({
    leadId: lead.id,
    leadName: lead.full_name,
    companyName: lead.company_name,
    activity_type: lead.phone ? 'Phone Call' : 'Email',
    title: lead.followUpOverdue
      ? `Overdue follow-up with ${lead.full_name} (${lead.company_name})`
      : `Follow-up check-in with ${lead.full_name} (${lead.company_name})`,
    priority: lead.urgencyLevel === 'Critical' ? 'High' : 'Medium',
    due_date: lead.followUpOverdue ? todayIso : tomorrowIso,
    reason: lead.reasons[0] || 'High-priority open prospect',
  }));

  const hour = now.getHours();
  const salutation = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
  const summaryParts = [];
  if (overdueActivities.length > 0 || recommendations.overdueCount > 0) {
    summaryParts.push(
      `${overdueActivities.length} overdue activity(ies) and ${recommendations.overdueCount} lead(s) with overdue follow-ups need attention first`
    );
  }
  if (todaysActivities.length > 0) {
    summaryParts.push(`${todaysActivities.length} activity(ies) scheduled for today`);
  }
  if (recommendations.goingColdCount > 0) {
    summaryParts.push(`${recommendations.goingColdCount} open lead(s) going cold (7+ days untouched)`);
  }
  if (closingSoonDeals.length > 0) {
    summaryParts.push(`${closingSoonDeals.length} deal(s) closing within 14 days`);
  }

  await logAiUsage({
    user,
    operation: 'daily_brief',
    intent: 'workspace_daily_brief',
    provider: 'deterministic',
    model: 'crm-brief-v1',
    latencyMs: Date.now() - startedAt,
    status: 'success',
  });

  return {
    mode: 'sales_scope',
    greeting: `${salutation}, ${user.first_name}`,
    summary:
      summaryParts.length > 0
        ? `${summaryParts.join(' · ')}.`
        : 'All caught up! No overdue follow-ups today — focus on qualifying your newest leads.',
    stats: {
      dueTodayActivities: todaysActivities.length,
      overdueActivities: overdueActivities.length,
      overdueLeadFollowUps: recommendations.overdueCount,
      goingColdLeads: recommendations.goingColdCount,
      closingSoonDeals: closingSoonDeals.length,
    },
    todaysActivities: todaysActivities.map((a) => ({
      id: String(a._id),
      title: a.title,
      activity_type: a.activity_type,
      priority: a.priority,
      due_date: a.due_date,
      status: a.status,
    })),
    overdueActivities: overdueActivities.map((a) => ({
      id: String(a._id),
      title: a.title,
      activity_type: a.activity_type,
      priority: a.priority,
      due_date: a.due_date,
      status: a.status,
    })),
    priorityContacts: recommendations.recommendedContacts,
    goingColdLeads: recommendations.goingColdLeads,
    closingSoonDeals: closingSoonDeals.map((d) => ({
      id: String(d._id),
      deal_code: d.deal_code,
      deal_title: d.deal_title,
      deal_value: Number(d.deal_value) || 0,
      pipeline_stage: d.pipeline_stage,
      health_status: d.health_status,
      expected_closing_date: d.expected_closing_date,
    })),
    suggestedTaskDrafts,
    generatedAt: now.toISOString(),
  };
}
