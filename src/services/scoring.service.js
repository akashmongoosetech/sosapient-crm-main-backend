import { DEFAULT_SCORING_CONFIG } from '../constants/scoring.js';
import { Activity, CrmSetting, Deal, EmailLog, Lead, LeadScoringRule } from '../models/index.js';
import { calculateEngagementMetricsFromRecords } from './aiLeadScoring.service.js';

function parseJsonSetting(raw, fallback) {
  if (!raw) return { ...fallback };
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return { ...fallback, ...parsed };
    }
  } catch {
    // ignore malformed stored json and fall back cleanly
  }
  return { ...fallback };
}

export async function getScoringConfig() {
  const keys = [
    'scoring_enabled',
    'scoring_urgent_threshold',
    'scoring_hot_threshold',
    'scoring_warm_threshold',
    'scoring_auto_priority',
    'scoring_email_engagement_config',
    'scoring_deal_size_config',
  ];
  const docs = await CrmSetting.find({ key: { $in: keys } }).lean();
  const map = {};
  for (const d of docs) map[d.key] = d.value;

  const hotThreshold = Number(map.scoring_hot_threshold) || DEFAULT_SCORING_CONFIG.hotThreshold;
  const warmThreshold = Number(map.scoring_warm_threshold) || DEFAULT_SCORING_CONFIG.warmThreshold;
  const rawUrgent = Number(map.scoring_urgent_threshold);
  const urgentThreshold =
    !Number.isNaN(rawUrgent) && rawUrgent > hotThreshold
      ? rawUrgent
      : Math.min(100, Math.max(hotThreshold + 5, DEFAULT_SCORING_CONFIG.urgentThreshold));

  return {
    enabled: map.scoring_enabled !== 'false',
    urgentThreshold,
    hotThreshold,
    warmThreshold,
    autoSyncPriority: map.scoring_auto_priority === 'true',
    emailEngagement: parseJsonSetting(
      map.scoring_email_engagement_config,
      DEFAULT_SCORING_CONFIG.emailEngagement
    ),
    dealSize: parseJsonSetting(map.scoring_deal_size_config, DEFAULT_SCORING_CONFIG.dealSize),
  };
}

/**
 * Pure deterministic rule + engagement + deal-size evaluator (unit-testable without a database).
 */
export function evaluateLeadAgainstRules(lead, signals = {}, rules = [], config = {}) {
  const breakdown = [];
  let rulePoints = 0;
  let emailModelPoints = 0;
  let dealModelPoints = 0;

  const outboundEmailCount = Number(
    signals.outboundEmailCount ??
      Math.max(0, Number(signals.emailCount || 0) - Number(signals.inboundEmailCount || 0))
  );
  const inboundEmailCount = Number(signals.inboundEmailCount || 0);
  const emailReplyRate = Number(
    signals.emailReplyRate ??
      (outboundEmailCount > 0
        ? Math.min(100, Math.round((inboundEmailCount / outboundEmailCount) * 100))
        : inboundEmailCount > 0
          ? 100
          : 0)
  );
  const leadBudget = Number(lead.estimated_budget || 0);
  const linkedDealValue = Number(signals.linkedDealValue || 0);
  const effectiveDealSize =
    config.dealSize?.useLinkedDealValue === false
      ? leadBudget
      : Math.max(leadBudget, linkedDealValue);

  if (config.enabled) {
    for (const rule of rules) {
      if (!rule.is_active) continue;

      let actual = '';
      switch (rule.field) {
        case 'estimated_budget':
          actual = leadBudget;
          break;
        case 'designation':
          actual = String(lead.designation || '');
          break;
        case 'lead_source':
          actual = String(lead.lead_source || '');
          break;
        case 'lead_status':
          actual = String(lead.lead_status || '');
          break;
        case 'industry':
          actual = String(lead.industry || '');
          break;
        case 'priority':
          actual = String(lead.priority || '');
          break;
        case 'inbound_email_count':
          actual = inboundEmailCount;
          break;
        case 'outbound_email_count':
          actual = outboundEmailCount;
          break;
        case 'email_reply_rate':
          actual = emailReplyRate;
          break;
        case 'email_count':
          actual = Number(signals.emailCount || 0);
          break;
        case 'activity_count':
          actual = Number(signals.activityCount || 0);
          break;
        case 'has_phone':
          actual = String(lead.phone || '').trim();
          break;
        case 'has_follow_up':
          actual = String(lead.next_follow_up_date || '').trim();
          break;
        default:
          actual = '';
      }

      const target = String(rule.value || '').trim();
      let matched = false;
      let reason = '';

      if (rule.operator === 'is_not_empty') {
        matched = Boolean(String(actual).trim());
        reason = matched ? `${rule.field} is provided` : '';
      } else if (rule.operator === 'is_empty') {
        matched = !String(actual).trim();
        reason = matched ? `${rule.field} is missing` : '';
      } else if (['gte', 'gt', 'lte', 'lt'].includes(rule.operator)) {
        const numActual = Number(actual);
        const numTarget = Number(target);
        if (!Number.isNaN(numActual) && !Number.isNaN(numTarget)) {
          if (rule.operator === 'gte') matched = numActual >= numTarget;
          if (rule.operator === 'gt') matched = numActual > numTarget;
          if (rule.operator === 'lte') matched = numActual <= numTarget;
          if (rule.operator === 'lt') matched = numActual < numTarget;
          if (matched) reason = `${rule.field} (${numActual}) ${rule.operator} ${numTarget}`;
        }
      } else {
        const normActual = String(actual).trim().toLowerCase();
        const tokens = target
          .split(',')
          .map((t) => t.trim().toLowerCase())
          .filter(Boolean);

        if (rule.operator === 'equals') {
          matched = normActual === target.toLowerCase();
        } else if (rule.operator === 'not_equals') {
          matched = normActual !== target.toLowerCase();
        } else if (rule.operator === 'contains') {
          matched = tokens.some((tok) => normActual.includes(tok));
        } else if (rule.operator === 'in') {
          matched = tokens.includes(normActual);
        }
        if (matched) reason = `${rule.field} matched "${actual}"`;
      }

      if (matched) {
        const pts = Number(rule.points || 0);
        rulePoints += pts;
        breakdown.push({
          rule_id: String(rule._id || rule.id || rule.name),
          rule_name: rule.name,
          category: rule.category,
          points: pts,
          matched_reason: reason,
        });
      }
    }

    // Weighted Email Engagement Model (when configured & enabled)
    const ee = config.emailEngagement;
    if (ee?.enabled) {
      const outboundPts = outboundEmailCount * Number(ee.outboundEmailPoints || 0);
      const inboundPts = inboundEmailCount * Number(ee.inboundReplyPoints || 0);
      const hasEmailTouch = outboundEmailCount > 0 || inboundEmailCount > 0;
      const bonusPts =
        hasEmailTouch && emailReplyRate >= Number(ee.replyRateBonusThresholdPct || 0)
          ? Number(ee.replyRateBonusPoints || 0)
          : 0;
      emailModelPoints = Math.min(
        Number(ee.maxEmailPoints || 0),
        Math.max(0, Math.round(outboundPts + inboundPts + bonusPts))
      );

      if (emailModelPoints > 0) {
        breakdown.push({
          rule_id: 'model_email_engagement',
          rule_name: 'Email Engagement Matrix',
          category: 'Engagement',
          points: emailModelPoints,
          matched_reason: `${outboundEmailCount} outbound, ${inboundEmailCount} inbound replies (${emailReplyRate}% reply rate${bonusPts > 0 ? ', reply bonus' : ''})`,
        });
      }
    }

    // Tiered Deal Size Model (when configured & enabled)
    const ds = config.dealSize;
    if (ds?.enabled && effectiveDealSize > 0) {
      let tierLabel = '';
      let rawDealPts = 0;

      if (effectiveDealSize >= Number(ds.strategicThreshold || 0)) {
        tierLabel = 'Strategic';
        rawDealPts = Number(ds.strategicPoints || 0);
      } else if (effectiveDealSize >= Number(ds.enterpriseThreshold || 0)) {
        tierLabel = 'Enterprise';
        rawDealPts = Number(ds.enterprisePoints || 0);
      } else if (effectiveDealSize >= Number(ds.midThreshold || 0)) {
        tierLabel = 'Mid-Market';
        rawDealPts = Number(ds.midPoints || 0);
      } else if (effectiveDealSize >= Number(ds.smallThreshold || 0)) {
        tierLabel = 'Small Business';
        rawDealPts = Number(ds.smallPoints || 0);
      }

      dealModelPoints = Math.min(Number(ds.maxDealPoints || 0), Math.max(0, Math.round(rawDealPts)));
      if (dealModelPoints > 0) {
        const sourceLabel =
          ds.useLinkedDealValue !== false && linkedDealValue > leadBudget
            ? 'linked deal value'
            : 'estimated budget';
        breakdown.push({
          rule_id: 'model_deal_size',
          rule_name: `Deal Size Tier (${tierLabel})`,
          category: 'Intent',
          points: dealModelPoints,
          matched_reason: `₹${effectiveDealSize.toLocaleString('en-IN')} via ${sourceLabel}`,
        });
      }
    }
  }

  const rawScore = rulePoints + emailModelPoints + dealModelPoints;
  const score = Math.max(0, Math.min(100, Math.round(rawScore)));
  const hotThreshold = Number(config.hotThreshold ?? 70);
  const warmThreshold = Number(config.warmThreshold ?? 40);
  const urgentThreshold = Number(config.urgentThreshold ?? Math.min(100, Math.max(hotThreshold + 5, 85)));

  const tier = score >= hotThreshold ? 'Hot' : score >= warmThreshold ? 'Warm' : 'Cold';
  const recommendedPriority =
    score >= urgentThreshold
      ? 'Urgent'
      : score >= hotThreshold
        ? 'High'
        : score >= warmThreshold
          ? 'Medium'
          : 'Low';

  return {
    score,
    tier,
    recommendedPriority,
    breakdown,
    signalPoints: {
      emailEngagement: emailModelPoints,
      dealSize: dealModelPoints,
      rules: rulePoints,
      effectiveDealSize,
    },
  };
}

export async function scoreSingleLead(leadId) {
  const lead = await Lead.findOne({ _id: leadId, is_deleted: false });
  if (!lead) return null;

  const [rules, config, emailLogs, activities, linkedDeals] = await Promise.all([
    LeadScoringRule.find({ is_active: true }).lean(),
    getScoringConfig(),
    EmailLog.find({ lead_id: lead._id }).select('direction status sent_at created_at').lean(),
    Activity.find({ lead_id: lead._id })
      .select('activity_type status due_date created_at updated_at')
      .lean(),
    Deal.find({ lead_id: lead._id, is_deleted: false }).select('deal_value').lean(),
  ]);

  const emailCount = emailLogs.length;
  const engagementMetrics = calculateEngagementMetricsFromRecords(lead, emailLogs, activities);
  const linkedDealValue = linkedDeals.reduce(
    (max, deal) => Math.max(max, Number(deal.deal_value || 0)),
    0
  );

  const evaluation = evaluateLeadAgainstRules(
    lead,
    {
      emailCount,
      inboundEmailCount: engagementMetrics.inbound_emails,
      outboundEmailCount: engagementMetrics.outbound_emails,
      emailReplyRate: engagementMetrics.email_reply_rate,
      activityCount: activities.length,
      linkedDealValue,
    },
    rules,
    config
  );

  lead.lead_score = evaluation.score;
  lead.score_tier = evaluation.tier;
  lead.score_breakdown = evaluation.breakdown;
  lead.engagement_score = engagementMetrics.engagement_score;
  lead.last_scored_at = new Date();

  if (config.autoSyncPriority) {
    lead.priority = evaluation.recommendedPriority;
  }

  await lead.save();
  return { ...evaluation, engagementMetrics, config, lead };
}

export async function recalculateAllLeads() {
  const leads = await Lead.find({ is_deleted: false }).select('_id').lean();
  let updatedCount = 0;
  for (const item of leads) {
    const res = await scoreSingleLead(item._id);
    if (res) updatedCount += 1;
  }
  return { updatedCount };
}

export async function getScoringSummary() {
  const [tierAgg, priorityAgg] = await Promise.all([
    Lead.aggregate([
      { $match: { is_deleted: false } },
      {
        $group: {
          _id: '$score_tier',
          count: { $sum: 1 },
          totalScore: { $sum: '$lead_score' },
        },
      },
    ]),
    Lead.aggregate([
      { $match: { is_deleted: false } },
      {
        $group: {
          _id: '$priority',
          count: { $sum: 1 },
        },
      },
    ]),
  ]);

  const distribution = { Hot: 0, Warm: 0, Cold: 0 };
  let totalLeads = 0;
  let scoreSum = 0;

  for (const row of tierAgg) {
    if (row._id === 'Hot' || row._id === 'Warm' || row._id === 'Cold') {
      distribution[row._id] = row.count;
    }
    totalLeads += row.count;
    scoreSum += row.totalScore || 0;
  }

  const priorityDistribution = { Urgent: 0, High: 0, Medium: 0, Low: 0 };
  for (const row of priorityAgg) {
    if (
      row._id === 'Urgent' ||
      row._id === 'High' ||
      row._id === 'Medium' ||
      row._id === 'Low'
    ) {
      priorityDistribution[row._id] = row.count;
    }
  }

  return {
    totalLeads,
    avgScore: totalLeads > 0 ? Math.round(scoreSum / totalLeads) : 0,
    distribution,
    priorityDistribution,
  };
}
