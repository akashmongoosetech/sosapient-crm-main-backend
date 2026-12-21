import {
  Activity,
  CrmSetting,
  Deal,
  Employee,
  Lead,
  Notification,
  SalesTarget,
  User,
} from '../models/index.js';
import { getTeamUserIds } from '../middleware/auth.middleware.js';
import { serializeNotification } from './audit.service.js';
import { evaluateAndDispatchTargetMilestones } from './targetMilestoneAlert.service.js';
import { DEAL_STAGES, LEAD_STATUSES, STAGE_DEFAULT_PROB } from '../constants/scoring.js';

export function safePct(numerator, denominator) {
  if (!denominator || denominator <= 0) return 0;
  return Number(((numerator / denominator) * 100).toFixed(1));
}

function buildQuarterSummary(label, periodRange, months) {
  const target = months.reduce((s, m) => s + m.milestoneTarget, 0);
  const actualWon = months.reduce((s, m) => s + m.actualWon, 0);
  const previousYearActual = months.reduce((s, m) => s + m.previousYearWon, 0);
  const weightedPipeline = months.reduce((s, m) => s + m.weightedPipeline, 0);
  const unweightedPipeline = months.reduce((s, m) => s + m.unweightedPipeline, 0);
  const projectedTotal = actualWon + weightedPipeline;
  const bestCaseTotal = actualWon + unweightedPipeline;
  const openDealsCount = months.reduce((s, m) => s + m.openDealsCount, 0);
  const attainmentPct = safePct(projectedTotal, target);
  const wonAttainmentPct = safePct(actualWon, target);
  const gap = projectedTotal - target;
  const yoyGrowthPct =
    previousYearActual > 0
      ? Number((((projectedTotal - previousYearActual) / previousYearActual) * 100).toFixed(1))
      : null;

  let status = 'Pipeline Active';
  if (target > 0) {
    if (actualWon >= target) status = 'Achieved';
    else if (projectedTotal >= target) status = 'On Track';
    else if (projectedTotal >= target * 0.7) status = 'Need Attention';
    else status = 'At Risk';
  }

  return {
    quarter: label,
    periodRange,
    target,
    actualWon,
    previousYearActual,
    yoyGrowthPct,
    weightedPipeline,
    projectedTotal,
    bestCaseTotal,
    openDealsCount,
    attainmentPct,
    wonAttainmentPct,
    gap,
    status,
  };
}

export function buildRevenueForecast({ deals = [], targets = [], referenceDate = new Date() }) {
  const year = referenceDate.getFullYear();
  const previousYear = year - 1;
  const currentMonthIdx = referenceDate.getMonth();
  const fallbackOpenMonthIdx =
    currentMonthIdx >= 6 && currentMonthIdx <= 11 ? currentMonthIdx : 11;

  let q3Explicit = 0;
  let q4Explicit = 0;
  let yearlyTarget = 0;
  const monthlyExplicit = new Map();

  for (const t of targets) {
    const amount = Number(t.target_amount || 0);
    if (amount <= 0) continue;
    const label = String(t.period_label || '');
    const startDt = t.start_date ? new Date(t.start_date) : null;
    const startYear = startDt && !Number.isNaN(startDt.getTime()) ? startDt.getFullYear() : year;
    if (startYear !== year && !label.includes(String(year))) continue;

    if (t.period === 'Yearly') {
      yearlyTarget += amount;
    } else if (t.period === 'Quarterly') {
      if (/q3/i.test(label) || (startDt && startDt.getMonth() >= 6 && startDt.getMonth() <= 8)) {
        q3Explicit += amount;
      } else if (
        /q4/i.test(label) ||
        (startDt && startDt.getMonth() >= 9 && startDt.getMonth() <= 11)
      ) {
        q4Explicit += amount;
      }
    } else if (t.period === 'Monthly' && startDt && !Number.isNaN(startDt.getTime())) {
      const mIdx = startDt.getMonth();
      if (mIdx >= 6 && mIdx <= 11) {
        monthlyExplicit.set(mIdx, (monthlyExplicit.get(mIdx) || 0) + amount);
      }
    }
  }

  const q3TargetTotal =
    q3Explicit > 0
      ? q3Explicit
      : yearlyTarget > 0
        ? Math.round(yearlyTarget * 0.25)
        : q4Explicit > 0
          ? Math.round(q4Explicit * 0.85)
          : 0;

  const q4TargetTotal =
    q4Explicit > 0
      ? q4Explicit
      : yearlyTarget > 0
        ? Math.round(yearlyTarget * 0.3)
        : q3Explicit > 0
          ? Math.round(q3Explicit * 1.15)
          : 0;

  const quarterMonthMeta = [
    { monthIdx: 6, month: 'Jul', quarter: 'Q3', weight: 0.3, quarterTotal: q3TargetTotal },
    { monthIdx: 7, month: 'Aug', quarter: 'Q3', weight: 0.33, quarterTotal: q3TargetTotal },
    { monthIdx: 8, month: 'Sep', quarter: 'Q3', weight: 0.37, quarterTotal: q3TargetTotal },
    { monthIdx: 9, month: 'Oct', quarter: 'Q4', weight: 0.3, quarterTotal: q4TargetTotal },
    { monthIdx: 10, month: 'Nov', quarter: 'Q4', weight: 0.33, quarterTotal: q4TargetTotal },
    { monthIdx: 11, month: 'Dec', quarter: 'Q4', weight: 0.37, quarterTotal: q4TargetTotal },
  ];

  const buckets = new Map();
  for (const meta of quarterMonthMeta) {
    const targetSlice =
      monthlyExplicit.get(meta.monthIdx) ?? Math.round(meta.quarterTotal * meta.weight);
    buckets.set(meta.monthIdx, {
      monthIdx: meta.monthIdx,
      month: meta.month,
      label: `${meta.month} ${year}`,
      quarter: meta.quarter,
      milestoneLabel: `${meta.quarter} M${(meta.monthIdx % 3) + 1}`,
      actualWon: 0,
      previousYearWon: 0,
      previousYearWonCount: 0,
      weightedPipeline: 0,
      unweightedPipeline: 0,
      commitPipeline: 0,
      openDealsCount: 0,
      wonDealsCount: 0,
      milestoneTarget: targetSlice,
      probSum: 0,
    });
  }

  let ytdClosedWon = 0;

  for (const d of deals) {
    const val = Math.max(0, Number(d.deal_value || 0));
    if (d.deal_status === 'Won') {
      const ref = new Date(d.closed_at || d.updated_at || d.created_at);
      if (!Number.isNaN(ref.getTime())) {
        const refYear = ref.getFullYear();
        if (refYear === year) {
          ytdClosedWon += val;
        }
        const b = buckets.get(ref.getMonth());
        if (b && refYear === year) {
          b.actualWon += val;
          b.wonDealsCount += 1;
        } else if (b && refYear === previousYear) {
          b.previousYearWon += val;
          b.previousYearWonCount += 1;
        }
      }
    } else if (d.deal_status === 'Open') {
      const parsedProb = Number(d.probability);
      const prob = Number.isFinite(parsedProb)
        ? Math.min(100, Math.max(0, parsedProb))
        : STAGE_DEFAULT_PROB[d.pipeline_stage] ?? 25;

      let targetMonthIdx = fallbackOpenMonthIdx;
      if (d.expected_closing_date) {
        const expDt = new Date(d.expected_closing_date);
        if (!Number.isNaN(expDt.getTime()) && expDt.getFullYear() === year) {
          const m = expDt.getMonth();
          if (m >= 6 && m <= 11) {
            targetMonthIdx = m;
          }
        }
      }

      const b = buckets.get(targetMonthIdx);
      if (b) {
        b.weightedPipeline += Math.round(val * (prob / 100));
        b.unweightedPipeline += val;
        if (prob >= 70 || ['Negotiation', 'Contract Sent'].includes(d.pipeline_stage)) {
          b.commitPipeline += val;
        }
        b.openDealsCount += 1;
        b.probSum += prob;
      }
    }
  }

  let cumWon = 0;
  let cumPrevWon = 0;
  let cumProjected = 0;
  let cumBestCase = 0;
  let cumTarget = 0;

  const monthlyMilestones = quarterMonthMeta.map((meta) => {
    const b = buckets.get(meta.monthIdx);
    const projectedTotal = b.actualWon + b.weightedPipeline;
    const bestCaseTotal = b.actualWon + b.unweightedPipeline;
    const commitTotal = b.actualWon + b.commitPipeline;
    cumWon += b.actualWon;
    cumPrevWon += b.previousYearWon;
    cumProjected += projectedTotal;
    cumBestCase += bestCaseTotal;
    cumTarget += b.milestoneTarget;

    return {
      month: b.month,
      label: b.label,
      quarter: b.quarter,
      milestoneLabel: b.milestoneLabel,
      actualWon: b.actualWon,
      previousYearWon: b.previousYearWon,
      previousYearWonCount: b.previousYearWonCount,
      weightedPipeline: b.weightedPipeline,
      unweightedPipeline: b.unweightedPipeline,
      projectedTotal,
      bestCaseTotal,
      commitTotal,
      milestoneTarget: b.milestoneTarget,
      cumulativeWon: cumWon,
      cumulativePreviousYearWon: cumPrevWon,
      cumulativeProjected: cumProjected,
      cumulativeBestCase: cumBestCase,
      cumulativeTarget: cumTarget,
      openDealsCount: b.openDealsCount,
      wonDealsCount: b.wonDealsCount,
      avgWinProbability:
        b.openDealsCount > 0 ? Math.round(b.probSum / b.openDealsCount) : 0,
    };
  });

  const q3Months = monthlyMilestones.filter((m) => m.quarter === 'Q3');
  const q4Months = monthlyMilestones.filter((m) => m.quarter === 'Q4');
  const q3Summary = buildQuarterSummary('Q3', `Jul – Sep ${year}`, q3Months);
  const q4Summary = buildQuarterSummary('Q4', `Oct – Dec ${year}`, q4Months);
  const combinedSummary = buildQuarterSummary('Q3–Q4', `H2 ${year}`, monthlyMilestones);

  const hasExplicitAnnualTarget = yearlyTarget > 0;
  const h2Benchmark = q3Summary.target + q4Summary.target;
  const annualTarget = hasExplicitAnnualTarget
    ? yearlyTarget
    : h2Benchmark > 0
      ? Math.round(h2Benchmark / 0.55)
      : 0;
  const annualQuota = {
    target: annualTarget,
    hasExplicitAnnualTarget,
    monthlyRunRate: annualTarget > 0 ? Math.round(annualTarget / 12) : 0,
    quarterlyRunRate: annualTarget > 0 ? Math.round(annualTarget / 4) : 0,
    h2Benchmark,
    ytdClosedWon,
    ytdAttainmentPct: safePct(ytdClosedWon, annualTarget),
  };

  return {
    fiscalYear: year,
    previousFiscalYear: previousYear,
    annualQuota,
    monthlyMilestones,
    quarters: {
      q3: q3Summary,
      q4: q4Summary,
      combined: combinedSummary,
    },
  };
}

function extractYearMonthFromDateInput(input) {
  if (!input) return null;
  if (typeof input === 'string') {
    const isoMatch = input.trim().match(/^(\d{4})-(\d{2})/);
    if (isoMatch) {
      const y = Number(isoMatch[1]);
      const m = Number(isoMatch[2]) - 1;
      if (m >= 0 && m <= 11) return { year: y, monthIdx: m };
    }
  }
  const dt = new Date(input);
  if (Number.isNaN(dt.getTime())) return null;
  return { year: dt.getFullYear(), monthIdx: dt.getMonth() };
}

export function buildMonthlyPipelineForecast({
  deals = [],
  targets = [],
  referenceDate = new Date(),
  monthsAhead = 12,
}) {
  const horizonCount = Math.max(1, Math.min(24, Number(monthsAhead) || 12));
  const startYear = referenceDate.getFullYear();
  const startMonthIdx = referenceDate.getMonth();

  let yearlyTarget = 0;
  const explicitMonthlyTargets = new Map();
  const explicitQuarterlyTargets = new Map();

  for (const t of targets) {
    const amount = Number(t.target_amount || 0);
    if (amount <= 0) continue;
    if (t.period === 'Yearly') {
      yearlyTarget = Math.max(yearlyTarget, amount);
    } else if (t.period === 'Monthly') {
      const ym = extractYearMonthFromDateInput(t.start_date);
      if (ym) {
        const key = `${ym.year}-${String(ym.monthIdx + 1).padStart(2, '0')}`;
        explicitMonthlyTargets.set(key, (explicitMonthlyTargets.get(key) || 0) + amount);
      }
    } else if (t.period === 'Quarterly') {
      const ym = extractYearMonthFromDateInput(t.start_date);
      if (ym) {
        const q = Math.floor(ym.monthIdx / 3) + 1;
        const qKey = `${ym.year}-Q${q}`;
        explicitQuarterlyTargets.set(qKey, (explicitQuarterlyTargets.get(qKey) || 0) + amount);
      }
    }
  }

  const monthlyQuotaPace = yearlyTarget > 0 ? Math.round(yearlyTarget / 12) : 0;

  const buckets = [];
  const bucketMap = new Map();
  for (let i = 0; i < horizonCount; i++) {
    const dt = new Date(startYear, startMonthIdx + i, 1);
    const y = dt.getFullYear();
    const m = dt.getMonth();
    const monthKey = `${y}-${String(m + 1).padStart(2, '0')}`;
    const shortMonth = dt.toLocaleString('en-US', { month: 'short' });
    const shortYear = String(y).slice(-2);
    const quarterNum = Math.floor(m / 3) + 1;
    const qKey = `${y}-Q${quarterNum}`;
    const qTarget = explicitQuarterlyTargets.get(qKey) || 0;
    const targetValue =
      explicitMonthlyTargets.get(monthKey) ??
      (qTarget > 0 ? Math.round(qTarget / 3) : monthlyQuotaPace);

    const bucket = {
      monthKey,
      month: `${shortMonth} '${shortYear}`,
      shortMonth,
      label: dt.toLocaleString('en-US', { month: 'short', year: 'numeric' }),
      quarter: `Q${quarterNum} ${y}`,
      actualWon: 0,
      weightedPipeline: 0,
      unweightedPipeline: 0,
      upsideRemaining: 0,
      commitPipeline: 0,
      projectedRevenue: 0,
      monthlyTarget: targetValue,
      openDealsCount: 0,
      wonDealsCount: 0,
      overdueOrUnscheduledCount: 0,
      probSum: 0,
    };
    buckets.push(bucket);
    bucketMap.set(monthKey, bucket);
  }

  const firstMonthKey = buckets[0].monthKey;
  const lastMonthKey = buckets[buckets.length - 1].monthKey;
  let beyondHorizonPipeline = 0;
  let beyondHorizonCount = 0;

  for (const d of deals) {
    const val = Math.max(0, Number(d.deal_value || 0));
    if (d.deal_status === 'Won') {
      const ym = extractYearMonthFromDateInput(d.closed_at || d.updated_at || d.created_at);
      if (ym) {
        const key = `${ym.year}-${String(ym.monthIdx + 1).padStart(2, '0')}`;
        const bucket = bucketMap.get(key);
        if (bucket) {
          bucket.actualWon += val;
          bucket.wonDealsCount += 1;
        }
      }
    } else if (d.deal_status === 'Open') {
      const parsedProb = Number(d.probability);
      const prob = Number.isFinite(parsedProb)
        ? Math.min(100, Math.max(0, parsedProb))
        : STAGE_DEFAULT_PROB[d.pipeline_stage] ?? 25;

      const ym = extractYearMonthFromDateInput(d.expected_closing_date);
      let targetKey = firstMonthKey;
      let isFallbackCurrent = false;

      if (ym) {
        const candidateKey = `${ym.year}-${String(ym.monthIdx + 1).padStart(2, '0')}`;
        if (bucketMap.has(candidateKey)) {
          targetKey = candidateKey;
        } else if (candidateKey < firstMonthKey) {
          targetKey = firstMonthKey;
          isFallbackCurrent = true;
        } else if (candidateKey > lastMonthKey) {
          beyondHorizonPipeline += val;
          beyondHorizonCount += 1;
          continue;
        }
      } else {
        isFallbackCurrent = true;
      }

      const bucket = bucketMap.get(targetKey);
      if (bucket) {
        bucket.weightedPipeline += Math.round(val * (prob / 100));
        bucket.unweightedPipeline += val;
        if (prob >= 70 || ['Negotiation', 'Contract Sent'].includes(d.pipeline_stage)) {
          bucket.commitPipeline += val;
        }
        bucket.openDealsCount += 1;
        bucket.probSum += prob;
        if (isFallbackCurrent) bucket.overdueOrUnscheduledCount += 1;
      }
    }
  }

  let cumProjected = 0;
  let cumUnweighted = 0;
  let cumCommit = 0;
  let cumWon = 0;
  let cumTarget = 0;

  let totalWeightedPipeline = 0;
  let totalUnweightedPipeline = 0;
  let totalCommitPipeline = 0;
  let totalProjectedRevenue = 0;
  let totalOpenDeals = 0;
  let totalOverdueOrUnscheduled = 0;
  let totalProbWeightedSum = 0;
  let peakMonthLabel = buckets[0]?.label || '';
  let peakMonthValue = 0;

  const months = buckets.map((b) => {
    const upsideRemaining = Math.max(0, b.unweightedPipeline - b.weightedPipeline);
    const projectedRevenue = b.actualWon + b.weightedPipeline;
    const avgWinProbability = b.openDealsCount > 0 ? Math.round(b.probSum / b.openDealsCount) : 0;

    cumProjected += projectedRevenue;
    cumUnweighted += b.actualWon + b.unweightedPipeline;
    cumCommit += b.actualWon + b.commitPipeline;
    cumWon += b.actualWon;
    cumTarget += b.monthlyTarget;

    totalWeightedPipeline += b.weightedPipeline;
    totalUnweightedPipeline += b.unweightedPipeline;
    totalCommitPipeline += b.commitPipeline;
    totalProjectedRevenue += projectedRevenue;
    totalOpenDeals += b.openDealsCount;
    totalOverdueOrUnscheduled += b.overdueOrUnscheduledCount;
    totalProbWeightedSum += b.probSum;

    if (b.weightedPipeline > peakMonthValue) {
      peakMonthValue = b.weightedPipeline;
      peakMonthLabel = b.label;
    }

    return {
      monthKey: b.monthKey,
      month: b.month,
      shortMonth: b.shortMonth,
      label: b.label,
      quarter: b.quarter,
      actualWon: b.actualWon,
      weightedPipeline: b.weightedPipeline,
      unweightedPipeline: b.unweightedPipeline,
      upsideRemaining,
      commitPipeline: b.commitPipeline,
      projectedRevenue,
      monthlyTarget: b.monthlyTarget,
      cumulativeProjected: cumProjected,
      cumulativePipelineCeiling: cumUnweighted,
      cumulativeCommit: cumCommit,
      cumulativeWon: cumWon,
      cumulativeTarget: cumTarget,
      openDealsCount: b.openDealsCount,
      wonDealsCount: b.wonDealsCount,
      overdueOrUnscheduledCount: b.overdueOrUnscheduledCount,
      avgWinProbability,
    };
  });

  return {
    startMonth: buckets[0]?.label || '',
    endMonth: buckets[buckets.length - 1]?.label || '',
    months,
    summary: {
      totalWeightedPipeline,
      totalUnweightedPipeline,
      totalCommitPipeline,
      totalProjectedRevenue,
      totalClosedWonInHorizon: cumWon,
      openDealsCount: totalOpenDeals,
      overdueOrUnscheduledCount: totalOverdueOrUnscheduled,
      beyondHorizonPipeline,
      beyondHorizonCount,
      avgWinProbability: totalOpenDeals > 0 ? Math.round(totalProbWeightedSum / totalOpenDeals) : 0,
      monthlyQuotaPace,
      peakMonthLabel,
      peakMonthValue,
    },
  };
}

const REP_TREND_PALETTE = [
  '#635BDB',
  '#10B981',
  '#0EA5E9',
  '#F59E0B',
  '#EC4899',
  '#8B5CF6',
  '#14B8A6',
  '#F97316',
];

export function buildRepWinLossTrends({
  deals = [],
  reps = [],
  referenceDate = new Date(),
  monthsBack = 12,
}) {
  const count = Math.max(1, Math.min(24, Number(monthsBack) || 12));
  const endYear = referenceDate.getFullYear();
  const endMonthIdx = referenceDate.getMonth();

  const normalizedReps = reps.map((rep, idx) => ({
    id: String(rep._id || rep.id),
    name:
      rep.name ||
      `${rep.first_name || ''} ${rep.last_name || ''}`.trim() ||
      'Sales Rep',
    designation: rep.designation || 'Sales Representative',
    color: REP_TREND_PALETTE[idx % REP_TREND_PALETTE.length],
    wonCount: 0,
    lostCount: 0,
    openCount: 0,
    closedCount: 0,
    wonValue: 0,
    lostValue: 0,
    activeWinRates: [],
  }));

  const repMap = new Map(normalizedReps.map((r) => [r.id, r]));

  const buckets = [];
  const bucketMap = new Map();
  for (let i = count - 1; i >= 0; i--) {
    const dt = new Date(endYear, endMonthIdx - i, 1);
    const y = dt.getFullYear();
    const m = dt.getMonth();
    const monthKey = `${y}-${String(m + 1).padStart(2, '0')}`;
    const shortMonth = dt.toLocaleString('en-US', { month: 'short' });
    const shortYear = String(y).slice(-2);
    const perRep = new Map();
    for (const r of normalizedReps) {
      perRep.set(r.id, { won: 0, lost: 0, open: 0, wonValue: 0, lostValue: 0 });
    }
    const bucket = {
      monthKey,
      month: `${shortMonth} '${shortYear}`,
      label: dt.toLocaleString('en-US', { month: 'short', year: 'numeric' }),
      teamWon: 0,
      teamLost: 0,
      teamOpen: 0,
      perRep,
    };
    buckets.push(bucket);
    bucketMap.set(monthKey, bucket);
  }

  for (const d of deals) {
    const repId = d.assigned_to ? String(d.assigned_to) : '';
    const rep = repMap.get(repId);
    if (!rep) continue;

    const val = Math.max(0, Number(d.deal_value || 0));
    const dateSource =
      d.deal_status === 'Open' ? d.created_at : d.closed_at || d.updated_at || d.created_at;
    const ym = extractYearMonthFromDateInput(dateSource);
    if (!ym) continue;

    const key = `${ym.year}-${String(ym.monthIdx + 1).padStart(2, '0')}`;
    const bucket = bucketMap.get(key);
    if (!bucket) continue;

    const repBucket = bucket.perRep.get(repId);
    if (!repBucket) continue;

    if (d.deal_status === 'Won') {
      repBucket.won += 1;
      repBucket.wonValue += val;
      bucket.teamWon += 1;
      rep.wonCount += 1;
      rep.wonValue += val;
    } else if (d.deal_status === 'Lost') {
      repBucket.lost += 1;
      repBucket.lostValue += val;
      bucket.teamLost += 1;
      rep.lostCount += 1;
      rep.lostValue += val;
    } else if (d.deal_status === 'Open') {
      repBucket.open += 1;
      bucket.teamOpen += 1;
      rep.openCount += 1;
    }
  }

  let totalTeamWon = 0;
  let totalTeamLost = 0;

  const months = buckets.map((b) => {
    const teamClosed = b.teamWon + b.teamLost;
    const teamWinRate = teamClosed > 0 ? Number(((b.teamWon / teamClosed) * 100).toFixed(1)) : null;
    totalTeamWon += b.teamWon;
    totalTeamLost += b.teamLost;

    const point = {
      monthKey: b.monthKey,
      month: b.month,
      label: b.label,
      teamWon: b.teamWon,
      teamLost: b.teamLost,
      teamClosed,
      teamWinRate,
    };

    for (const r of normalizedReps) {
      const rb = b.perRep.get(r.id);
      const closed = rb.won + rb.lost;
      const winRate = closed > 0 ? Number(((rb.won / closed) * 100).toFixed(1)) : null;
      if (winRate !== null) {
        r.activeWinRates.push(winRate);
      }
      point[`rep_${r.id}_winRate`] = winRate;
      point[`rep_${r.id}_won`] = rb.won;
      point[`rep_${r.id}_lost`] = rb.lost;
      point[`rep_${r.id}_open`] = rb.open;
      point[`rep_${r.id}_closed`] = closed;
      point[`rep_${r.id}_wonValue`] = rb.wonValue;
    }

    return point;
  });

  const repSummaries = normalizedReps
    .map((r) => {
      const closedCount = r.wonCount + r.lostCount;
      const winRate = closedCount > 0 ? Number(((r.wonCount / closedCount) * 100).toFixed(1)) : 0;
      const len = r.activeWinRates.length;
      const trendDeltaPct =
        len >= 2 ? Number((r.activeWinRates[len - 1] - r.activeWinRates[len - 2]).toFixed(1)) : null;
      return {
        id: r.id,
        name: r.name,
        designation: r.designation,
        color: r.color,
        wonCount: r.wonCount,
        lostCount: r.lostCount,
        openCount: r.openCount,
        closedCount,
        winRate,
        wonValue: r.wonValue,
        lostValue: r.lostValue,
        trendDeltaPct,
      };
    })
    .sort((a, b) => {
      if ((b.closedCount > 0 ? 1 : 0) !== (a.closedCount > 0 ? 1 : 0)) {
        return (b.closedCount > 0 ? 1 : 0) - (a.closedCount > 0 ? 1 : 0);
      }
      if (b.winRate !== a.winRate) return b.winRate - a.winRate;
      return b.wonValue - a.wonValue;
    });

  const totalTeamClosed = totalTeamWon + totalTeamLost;
  const teamWinRate =
    totalTeamClosed > 0 ? Number(((totalTeamWon / totalTeamClosed) * 100).toFixed(1)) : 0;
  const topCloser = repSummaries.find((r) => r.closedCount > 0) || repSummaries[0] || null;

  return {
    months,
    reps: repSummaries,
    summary: {
      totalWon: totalTeamWon,
      totalLost: totalTeamLost,
      totalClosed: totalTeamClosed,
      teamWinRate,
      topCloserName: topCloser ? topCloser.name : null,
      topCloserWinRate: topCloser ? topCloser.winRate : 0,
    },
  };
}

function classifyGoalStatus(attainmentPct, projectedPct, expectedPacePct, targetAmount) {
  if (!targetAmount || targetAmount <= 0) return 'No Target';
  if (attainmentPct >= 100) return 'Achieved';
  if (attainmentPct >= expectedPacePct || projectedPct >= 100) return 'On Track';
  if (attainmentPct >= expectedPacePct * 0.7 || projectedPct >= 75) return 'Need Attention';
  return 'At Risk';
}

export function buildTeamTargetProgress({
  targets = [],
  deals = [],
  reps = [],
  teamMemberIdsByManager = {},
  scope = 'company',
  referenceDate = new Date(),
}) {
  const refMs = referenceDate.getTime();
  const repNameById = new Map(
    reps.map((r) => [
      String(r._id || r.id),
      r.name || `${r.first_name || ''} ${r.last_name || ''}`.trim() || 'Sales Rep',
    ])
  );

  const scopeRank =
    scope === 'company'
      ? { Company: 0, Team: 1, Individual: 2 }
      : scope === 'team'
        ? { Team: 0, Individual: 1, Company: 2 }
        : { Individual: 0, Team: 1, Company: 2 };

  const goals = targets
    .map((t) => {
      const targetAmount = Math.max(0, Number(t.target_amount || 0));
      const startStr = String(t.start_date || `${referenceDate.getFullYear()}-01-01`);
      const endStr = String(t.end_date || `${referenceDate.getFullYear()}-12-31`);
      const startMs = new Date(`${startStr}T00:00:00Z`).getTime();
      const endMs = new Date(`${endStr}T23:59:59Z`).getTime();
      const safeStartMs = Number.isFinite(startMs) ? startMs : refMs - 86400000 * 30;
      const safeEndMs = Number.isFinite(endMs) && endMs >= safeStartMs ? endMs : safeStartMs + 86400000 * 30;

      const totalDays = Math.max(1, Math.round((safeEndMs - safeStartMs) / 86400000));
      const elapsedDays = Math.min(totalDays, Math.max(0, Math.round((refMs - safeStartMs) / 86400000)));
      const daysRemaining = Math.max(0, Math.ceil((safeEndMs - refMs) / 86400000));
      const expectedPacePct = Math.round((elapsedDays / totalDays) * 100);

      const ownerUserId = t.assigned_user_id ? String(t.assigned_user_id._id || t.assigned_user_id) : '';
      const ownerManagerId = t.assigned_manager_id
        ? String(t.assigned_manager_id._id || t.assigned_manager_id)
        : '';

      const teamIdsForMgr = ownerManagerId ? teamMemberIdsByManager[ownerManagerId] || [] : [];

      const matchesOwner = (d) => {
        if (t.scope === 'Company') return true;
        if (t.scope === 'Team') {
          if (!ownerManagerId) return true;
          return (
            String(d.assigned_manager || '') === ownerManagerId ||
            teamIdsForMgr.includes(String(d.assigned_to || ''))
          );
        }
        if (t.scope === 'Individual') {
          return ownerUserId ? String(d.assigned_to || '') === ownerUserId : false;
        }
        return true;
      };

      const startYm = extractYearMonthFromDateInput(startStr) || {
        year: referenceDate.getFullYear(),
        monthIdx: 0,
      };
      const endYm = extractYearMonthFromDateInput(endStr) || {
        year: startYm.year,
        monthIdx: 11,
      };
      const rawMonthsCount =
        (endYm.year - startYm.year) * 12 + (endYm.monthIdx - startYm.monthIdx) + 1;
      const totalMonths = Math.max(1, Math.min(24, rawMonthsCount));
      const baseMonthlyTarget = targetAmount > 0 ? Math.floor(targetAmount / totalMonths) : 0;

      const refMonthKey = `${referenceDate.getFullYear()}-${String(
        referenceDate.getMonth() + 1
      ).padStart(2, '0')}`;
      const monthlyBuckets = [];
      const monthlyBucketMap = new Map();
      let allocatedTarget = 0;

      for (let i = 0; i < totalMonths; i += 1) {
        const dt = new Date(startYm.year, startYm.monthIdx + i, 1);
        const y = dt.getFullYear();
        const m = dt.getMonth();
        const monthKey = `${y}-${String(m + 1).padStart(2, '0')}`;
        const shortMonth = dt.toLocaleString('en-US', { month: 'short' });
        const shortYear = String(y).slice(-2);
        const monthTarget =
          i === totalMonths - 1
            ? Math.max(0, targetAmount - allocatedTarget)
            : baseMonthlyTarget;
        allocatedTarget += monthTarget;

        const bucket = {
          monthKey,
          month: `${shortMonth} '${shortYear}`,
          shortMonth,
          label: `${shortMonth} ${y}`,
          quarter: `Q${Math.floor(m / 3) + 1}`,
          monthlyTarget: monthTarget,
          actualWon: 0,
          weightedPipeline: 0,
          unweightedPipeline: 0,
          wonDealsCount: 0,
          openDealsCount: 0,
          isCurrentMonth: monthKey === refMonthKey,
          isFutureMonth: monthKey > refMonthKey,
        };
        monthlyBuckets.push(bucket);
        monthlyBucketMap.set(monthKey, bucket);
      }

      const firstBucketKey = monthlyBuckets[0].monthKey;
      const lastBucketKey = monthlyBuckets[monthlyBuckets.length - 1].monthKey;
      const fallbackOpenKey = monthlyBucketMap.has(refMonthKey)
        ? refMonthKey
        : refMonthKey > lastBucketKey
          ? lastBucketKey
          : firstBucketKey;

      let achievedAmount = 0;
      let wonDealsCount = 0;
      let openPipelineAmount = 0;
      let weightedPipelineAmount = 0;
      let openDealsCount = 0;

      for (const d of deals) {
        if (!matchesOwner(d)) continue;
        const val = Math.max(0, Number(d.deal_value || 0));

        if (d.deal_status === 'Won') {
          const wonDate = d.closed_at || d.updated_at || d.created_at;
          const ts = new Date(wonDate).getTime();
          if (ts >= safeStartMs && ts <= safeEndMs) {
            achievedAmount += val;
            wonDealsCount += 1;

            const wonYm = extractYearMonthFromDateInput(wonDate);
            let targetKey = firstBucketKey;
            if (wonYm) {
              const candidateKey = `${wonYm.year}-${String(wonYm.monthIdx + 1).padStart(2, '0')}`;
              if (monthlyBucketMap.has(candidateKey)) {
                targetKey = candidateKey;
              } else if (candidateKey > lastBucketKey) {
                targetKey = lastBucketKey;
              }
            }
            const bucket = monthlyBucketMap.get(targetKey);
            if (bucket) {
              bucket.actualWon += val;
              bucket.wonDealsCount += 1;
            }
          }
        } else if (d.deal_status === 'Open') {
          const expYm = extractYearMonthFromDateInput(d.expected_closing_date);
          let inWindow = true;
          if (expYm) {
            const expMs = new Date(expYm.year, expYm.monthIdx, 15).getTime();
            inWindow = expMs <= safeEndMs;
          }
          if (inWindow) {
            const parsedProb = Number(d.probability);
            const prob = Number.isFinite(parsedProb)
              ? Math.min(100, Math.max(0, parsedProb))
              : STAGE_DEFAULT_PROB[d.pipeline_stage] ?? 25;
            const weightedVal = Math.round(val * (prob / 100));
            openPipelineAmount += val;
            weightedPipelineAmount += weightedVal;
            openDealsCount += 1;

            let targetKey = fallbackOpenKey;
            if (expYm) {
              const candidateKey = `${expYm.year}-${String(expYm.monthIdx + 1).padStart(2, '0')}`;
              if (monthlyBucketMap.has(candidateKey)) {
                targetKey = candidateKey;
              } else if (candidateKey > lastBucketKey) {
                targetKey = lastBucketKey;
              }
            }
            const bucket = monthlyBucketMap.get(targetKey);
            if (bucket) {
              bucket.weightedPipeline += weightedVal;
              bucket.unweightedPipeline += val;
              bucket.openDealsCount += 1;
            }
          }
        }
      }

      const MILESTONE_PERCENTS = [25, 50, 75, 100];
      const reachedWonMilestones = new Set();
      const reachedProjectedMilestones = new Set();
      const milestoneReachedInfo = new Map();

      let cumulativeWon = 0;
      let cumulativeWeighted = 0;
      let cumulativeTarget = 0;

      const monthlyBreakdown = monthlyBuckets.map((b) => {
        cumulativeWon += b.actualWon;
        cumulativeWeighted += b.weightedPipeline;
        cumulativeTarget += b.monthlyTarget;
        const projectedTotal = b.actualWon + b.weightedPipeline;
        const cumulativeProjected = cumulativeWon + cumulativeWeighted;

        const monthlyAttainmentPct = safePct(b.actualWon, b.monthlyTarget);
        const monthlyProjectedPct = safePct(projectedTotal, b.monthlyTarget);
        const cumulativeAttainmentPct = safePct(cumulativeWon, targetAmount);
        const cumulativeProjectedPct = safePct(cumulativeProjected, targetAmount);
        const monthlyQuotaMet = b.monthlyTarget > 0 && b.actualWon >= b.monthlyTarget;

        const crossedMilestones = [];
        const projectedMilestones = [];
        if (targetAmount > 0) {
          for (const pct of MILESTONE_PERCENTS) {
            if (cumulativeAttainmentPct >= pct && !reachedWonMilestones.has(pct)) {
              reachedWonMilestones.add(pct);
              crossedMilestones.push(pct);
              const existing = milestoneReachedInfo.get(pct) || {};
              milestoneReachedInfo.set(pct, {
                ...existing,
                reachedMonthKey: b.monthKey,
                reachedMonthLabel: b.month,
              });
            }
            if (cumulativeProjectedPct >= pct && !reachedProjectedMilestones.has(pct)) {
              reachedProjectedMilestones.add(pct);
              projectedMilestones.push(pct);
              const existing = milestoneReachedInfo.get(pct) || {};
              milestoneReachedInfo.set(pct, {
                ...existing,
                projectedMonthKey: b.monthKey,
                projectedMonthLabel: b.month,
              });
            }
          }
        }

        return {
          monthKey: b.monthKey,
          month: b.month,
          shortMonth: b.shortMonth,
          label: b.label,
          quarter: b.quarter,
          monthlyTarget: b.monthlyTarget,
          actualWon: b.actualWon,
          weightedPipeline: b.weightedPipeline,
          unweightedPipeline: b.unweightedPipeline,
          projectedTotal,
          cumulativeWon,
          cumulativeProjected,
          cumulativeTarget,
          wonDealsCount: b.wonDealsCount,
          openDealsCount: b.openDealsCount,
          monthlyAttainmentPct,
          monthlyProjectedPct,
          cumulativeAttainmentPct,
          cumulativeProjectedPct,
          monthlyQuotaMet,
          crossedMilestones,
          projectedMilestones,
          isCurrentMonth: b.isCurrentMonth,
          isFutureMonth: b.isFutureMonth,
        };
      });

      const milestones = MILESTONE_PERCENTS.map((pct) => {
        const thresholdAmount = Math.round((targetAmount * pct) / 100);
        const info = milestoneReachedInfo.get(pct) || {};
        return {
          pct,
          label: `${pct}% Milestone`,
          thresholdAmount,
          reached: reachedWonMilestones.has(pct),
          projectedReached: reachedProjectedMilestones.has(pct),
          reachedMonthKey: info.reachedMonthKey || null,
          reachedMonthLabel: info.reachedMonthLabel || null,
          projectedMonthKey: info.projectedMonthKey || null,
          projectedMonthLabel: info.projectedMonthLabel || null,
        };
      });

      // Aggregate monthlyBreakdown into Quarterly and Annual breakdowns
      const quarterBucketsMap = new Map();
      const annualBucketsMap = new Map();

      for (const m of monthlyBreakdown) {
        const [yStr] = String(m.monthKey || '').split('-');
        const y = Number(yStr) || referenceDate.getFullYear();
        const shortYr = String(y).slice(-2);
        const qKey = `${y}-${m.quarter}`;
        const existingQ = quarterBucketsMap.get(qKey) || {
          periodKey: qKey,
          label: `${m.quarter} ${y}`,
          shortLabel: `${m.quarter} '${shortYr}`,
          quarter: m.quarter,
          periodTarget: 0,
          actualWon: 0,
          weightedPipeline: 0,
          unweightedPipeline: 0,
          wonDealsCount: 0,
          openDealsCount: 0,
          cumulativeWon: 0,
          cumulativeProjected: 0,
          cumulativeTarget: 0,
          crossedMilestones: [],
          projectedMilestones: [],
          isCurrentPeriod: false,
          isFuturePeriod: true,
        };
        existingQ.periodTarget += m.monthlyTarget;
        existingQ.actualWon += m.actualWon;
        existingQ.weightedPipeline += m.weightedPipeline;
        existingQ.unweightedPipeline += m.unweightedPipeline;
        existingQ.wonDealsCount += m.wonDealsCount;
        existingQ.openDealsCount += m.openDealsCount;
        existingQ.cumulativeWon = m.cumulativeWon;
        existingQ.cumulativeProjected = m.cumulativeProjected;
        existingQ.cumulativeTarget = m.cumulativeTarget;
        existingQ.crossedMilestones = Array.from(
          new Set([...existingQ.crossedMilestones, ...(m.crossedMilestones || [])])
        ).sort((a, b) => a - b);
        existingQ.projectedMilestones = Array.from(
          new Set([...existingQ.projectedMilestones, ...(m.projectedMilestones || [])])
        ).sort((a, b) => a - b);
        if (m.isCurrentMonth) existingQ.isCurrentPeriod = true;
        if (!m.isFutureMonth) existingQ.isFuturePeriod = false;
        quarterBucketsMap.set(qKey, existingQ);

        const aKey = String(y);
        const existingA = annualBucketsMap.get(aKey) || {
          periodKey: aKey,
          label: `FY ${y}`,
          shortLabel: `FY '${shortYr}`,
          quarter: `FY ${y}`,
          periodTarget: 0,
          actualWon: 0,
          weightedPipeline: 0,
          unweightedPipeline: 0,
          wonDealsCount: 0,
          openDealsCount: 0,
          cumulativeWon: 0,
          cumulativeProjected: 0,
          cumulativeTarget: 0,
          crossedMilestones: [],
          projectedMilestones: [],
          isCurrentPeriod: false,
          isFuturePeriod: true,
        };
        existingA.periodTarget += m.monthlyTarget;
        existingA.actualWon += m.actualWon;
        existingA.weightedPipeline += m.weightedPipeline;
        existingA.unweightedPipeline += m.unweightedPipeline;
        existingA.wonDealsCount += m.wonDealsCount;
        existingA.openDealsCount += m.openDealsCount;
        existingA.cumulativeWon = m.cumulativeWon;
        existingA.cumulativeProjected = m.cumulativeProjected;
        existingA.cumulativeTarget = m.cumulativeTarget;
        existingA.crossedMilestones = Array.from(
          new Set([...existingA.crossedMilestones, ...(m.crossedMilestones || [])])
        ).sort((a, b) => a - b);
        existingA.projectedMilestones = Array.from(
          new Set([...existingA.projectedMilestones, ...(m.projectedMilestones || [])])
        ).sort((a, b) => a - b);
        if (m.isCurrentMonth) existingA.isCurrentPeriod = true;
        if (!m.isFutureMonth) existingA.isFuturePeriod = false;
        annualBucketsMap.set(aKey, existingA);
      }

      const finalizePeriodBuckets = (map) =>
        Array.from(map.values()).map((b) => {
          const projectedTotal = b.actualWon + b.weightedPipeline;
          return {
            ...b,
            projectedTotal,
            periodAttainmentPct: safePct(b.actualWon, b.periodTarget),
            periodProjectedPct: safePct(projectedTotal, b.periodTarget),
            cumulativeAttainmentPct: safePct(b.cumulativeWon, targetAmount),
            cumulativeProjectedPct: safePct(b.cumulativeProjected, targetAmount),
            periodQuotaMet: b.periodTarget > 0 && b.actualWon >= b.periodTarget,
          };
        });

      const quarterlyBreakdown = finalizePeriodBuckets(quarterBucketsMap);
      const annualBreakdown = finalizePeriodBuckets(annualBucketsMap);

      const configuredThresholds =
        Array.isArray(t.milestone_thresholds) && t.milestone_thresholds.length > 0
          ? Array.from(new Set(t.milestone_thresholds.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0))).sort((a, b) => a - b)
          : [25, 50, 75, 100];

      const milestoneDispatches = (Array.isArray(t.milestone_dispatches) ? t.milestone_dispatches : [])
        .map((item) => ({
          pct: Number(item.pct || 0),
          achievedAmount: Number(item.achieved_amount || 0),
          targetAmount: Number(item.target_amount || 0),
          reachedAt: item.reached_at || null,
          reachedMonthLabel: item.reached_month_label || '',
          notificationsSent: Number(item.notifications_sent || 0),
          emailsSent: Number(item.emails_sent || 0),
          emailStatus: item.email_status || 'logged',
          recipientEmails: Array.isArray(item.recipient_emails) ? item.recipient_emails : [],
          triggeredByName: item.triggered_by_name || '',
        }))
        .sort((a, b) => b.pct - a.pct);

      const attainmentPct = safePct(achievedAmount, targetAmount);
      const projectedTotal = achievedAmount + weightedPipelineAmount;
      const projectedPct = safePct(projectedTotal, targetAmount);
      const remainingAmount = Math.max(0, targetAmount - achievedAmount);
      const paceDeltaPct = Number((attainmentPct - expectedPacePct).toFixed(1));

      const ownerName =
        t.scope === 'Company'
          ? 'Organization-Wide'
          : t.scope === 'Team'
            ? (t.assigned_manager_name || repNameById.get(ownerManagerId) || 'Team Quota')
            : (t.assigned_user_name || repNameById.get(ownerUserId) || 'Individual Quota');

      return {
        id: String(t._id || t.id),
        title: t.title || `${t.period_label || ''} ${t.scope || ''} Target`.trim(),
        scope: t.scope || 'Company',
        period: t.period || 'Yearly',
        periodLabel: t.period_label || `FY ${referenceDate.getFullYear()}`,
        startDate: startStr,
        endDate: endStr,
        ownerId: t.scope === 'Team' ? ownerManagerId : ownerUserId,
        ownerName,
        targetAmount,
        achievedAmount,
        openPipelineAmount,
        weightedPipelineAmount,
        projectedTotal,
        remainingAmount,
        attainmentPct,
        projectedPct,
        expectedPacePct,
        paceDeltaPct,
        daysRemaining,
        wonDealsCount,
        openDealsCount,
        status: classifyGoalStatus(attainmentPct, projectedPct, expectedPacePct, targetAmount),
        milestones,
        monthlyBreakdown,
        quarterlyBreakdown,
        annualBreakdown,
        alertConfig: {
          milestoneAlertsEnabled: t.milestone_alerts_enabled !== false,
          milestoneEmailAlertsEnabled: t.milestone_email_alerts_enabled !== false,
          milestoneThresholds: configuredThresholds,
          additionalAlertEmails: Array.isArray(t.additional_alert_emails) ? t.additional_alert_emails : [],
        },
        milestoneDispatches,
      };
    })
    .sort((a, b) => {
      const ra = scopeRank[a.scope] ?? 9;
      const rb = scopeRank[b.scope] ?? 9;
      if (ra !== rb) return ra - rb;
      return b.targetAmount - a.targetAmount;
    });

  const primaryGoal = goals[0] || null;
  const fallbackPacePct = Math.round(((referenceDate.getMonth() + 1) / 12) * 100);
  const effectivePacePct = primaryGoal ? primaryGoal.expectedPacePct : fallbackPacePct;

  const members = reps
    .map((rep) => {
      const repId = String(rep._id || rep.id);
      const repName =
        rep.name || `${rep.first_name || ''} ${rep.last_name || ''}`.trim() || 'Sales Rep';
      const repTargets = targets.filter(
        (t) =>
          t.scope === 'Individual' &&
          String(t.assigned_user_id?._id || t.assigned_user_id || '') === repId
      );
      const targetAmount = repTargets.reduce((s, t) => s + Math.max(0, Number(t.target_amount || 0)), 0);

      let achievedAmount = 0;
      let weightedPipeline = 0;
      let openPipeline = 0;
      let wonDeals = 0;
      let openDeals = 0;

      for (const d of deals) {
        if (String(d.assigned_to || '') !== repId) continue;
        const val = Math.max(0, Number(d.deal_value || 0));
        if (d.deal_status === 'Won') {
          achievedAmount += val;
          wonDeals += 1;
        } else if (d.deal_status === 'Open') {
          const parsedProb = Number(d.probability);
          const prob = Number.isFinite(parsedProb)
            ? Math.min(100, Math.max(0, parsedProb))
            : STAGE_DEFAULT_PROB[d.pipeline_stage] ?? 25;
          openPipeline += val;
          weightedPipeline += Math.round(val * (prob / 100));
          openDeals += 1;
        }
      }

      const attainmentPct = targetAmount > 0 ? safePct(achievedAmount, targetAmount) : 0;
      const projectedPct =
        targetAmount > 0 ? safePct(achievedAmount + weightedPipeline, targetAmount) : 0;
      const gapAmount = targetAmount > 0 ? Math.max(0, targetAmount - achievedAmount) : 0;

      return {
        id: repId,
        name: repName,
        designation: rep.designation || 'Sales Representative',
        avatarColor: rep.avatar_color || '#635BDB',
        targetAmount,
        achievedAmount,
        weightedPipeline,
        openPipeline,
        wonDeals,
        openDeals,
        attainmentPct,
        projectedPct,
        gapAmount,
        status: classifyGoalStatus(attainmentPct, projectedPct, effectivePacePct, targetAmount),
      };
    })
    .sort((a, b) => {
      if ((b.targetAmount > 0 ? 1 : 0) !== (a.targetAmount > 0 ? 1 : 0)) {
        return (b.targetAmount > 0 ? 1 : 0) - (a.targetAmount > 0 ? 1 : 0);
      }
      if (b.attainmentPct !== a.attainmentPct) return b.attainmentPct - a.attainmentPct;
      return b.achievedAmount - a.achievedAmount;
    });

  const membersWithQuota = members.filter((m) => m.targetAmount > 0);
  const onTrackMembersCount = membersWithQuota.filter(
    (m) => m.status === 'Achieved' || m.status === 'On Track'
  ).length;
  const sumMemberTargets = members.reduce((s, m) => s + m.targetAmount, 0);
  const sumMemberAchieved = members.reduce((s, m) => s + m.achievedAmount, 0);
  const sumMemberWeighted = members.reduce((s, m) => s + m.weightedPipeline, 0);

  return {
    goals,
    members,
    summary: {
      primaryGoalId: primaryGoal ? primaryGoal.id : null,
      totalTargetAmount: primaryGoal ? primaryGoal.targetAmount : sumMemberTargets,
      totalAchievedAmount: primaryGoal ? primaryGoal.achievedAmount : sumMemberAchieved,
      totalWeightedPipeline: primaryGoal ? primaryGoal.weightedPipelineAmount : sumMemberWeighted,
      attainmentPct: primaryGoal
        ? primaryGoal.attainmentPct
        : safePct(sumMemberAchieved, sumMemberTargets),
      projectedPct: primaryGoal
        ? primaryGoal.projectedPct
        : safePct(sumMemberAchieved + sumMemberWeighted, sumMemberTargets),
      expectedPacePct: effectivePacePct,
      onTrackMembersCount,
      quotaHoldersCount: membersWithQuota.length,
      totalMembersCount: members.length,
    },
  };
}

export async function buildHrDashboardData() {
  const [employees, departmentsRaw, empTypesRaw, statusRaw, recentJoiners] = await Promise.all([
    Employee.find().select('employment_status').lean(),
    Employee.aggregate([
      { $group: { _id: '$department', count: { $sum: 1 } } },
      { $project: { _id: 0, name: '$_id', count: 1 } },
      { $sort: { count: -1 } },
    ]),
    Employee.aggregate([
      { $group: { _id: '$employment_type', count: { $sum: 1 } } },
      { $project: { _id: 0, name: '$_id', count: 1 } },
      { $sort: { count: -1 } },
    ]),
    Employee.aggregate([
      { $group: { _id: '$employment_status', count: { $sum: 1 } } },
      { $project: { _id: 0, name: '$_id', count: 1 } },
    ]),
    Employee.find()
      .sort({ joining_date: -1 })
      .limit(6)
      .select('employee_code first_name last_name department designation joining_date employment_status onboarding_stage')
      .lean(),
  ]);

  const total = employees.length;
  const active = employees.filter((e) => e.employment_status === 'Active').length;
  const onboarding = employees.filter((e) => e.employment_status === 'Onboarding').length;
  const onLeave = employees.filter((e) => e.employment_status === 'On Leave').length;
  const inactive = employees.filter((e) => e.employment_status === 'Inactive').length;

  return {
    mode: 'hr',
    kpis: {
      totalEmployees: total,
      activeEmployees: active,
      onboardingEmployees: onboarding,
      onLeaveEmployees: onLeave,
      inactiveEmployees: inactive,
      activeRate: safePct(active, total),
    },
    departments: departmentsRaw,
    employmentTypes: empTypesRaw,
    statusBreakdown: statusRaw,
    recentJoiners: recentJoiners.map((j) => ({ ...j, id: String(j._id), _id: undefined })),
  };
}

export async function buildSalesDashboardData(user, requestedScope = '', range = 'all') {
  let effectiveScope = 'personal';
  if (user.role === 'Admin') {
    effectiveScope =
      requestedScope === 'personal' ? 'personal' : requestedScope === 'team' ? 'team' : 'company';
  } else if (user.role === 'Manager') {
    effectiveScope = requestedScope === 'personal' ? 'personal' : 'team';
  }

  const leadFilter = { is_deleted: false };
  const dealFilter = { is_deleted: false };
  const actFilter = {};

  if (effectiveScope === 'team') {
    const teamIds = await getTeamUserIds(user.id);
    leadFilter.$or = [{ assigned_manager: user._id }, { assigned_to: { $in: teamIds } }];
    dealFilter.$or = [{ assigned_manager: user._id }, { assigned_to: { $in: teamIds } }];
    actFilter.assigned_to = { $in: teamIds };
  } else if (effectiveScope === 'personal') {
    leadFilter.assigned_to = user._id;
    dealFilter.assigned_to = user._id;
    actFilter.assigned_to = user._id;
  }

  if (range === '30d' || range === '90d' || range === '1y') {
    const days = range === '30d' ? 30 : range === '90d' ? 90 : 365;
    const cutoff = new Date(Date.now() - days * 86400000);
    leadFilter.created_at = { $gte: cutoff };
    dealFilter.created_at = { $gte: cutoff };
  }

  const scopeDealFilter = { is_deleted: false };
  if (effectiveScope === 'team') {
    const teamIds = await getTeamUserIds(user.id);
    scopeDealFilter.$or = [{ assigned_manager: user._id }, { assigned_to: { $in: teamIds } }];
  } else if (effectiveScope === 'personal') {
    scopeDealFilter.assigned_to = user._id;
  }

  let scopeTargetQuery = { scope: 'Company' };
  if (effectiveScope === 'team') {
    scopeTargetQuery = { scope: 'Team', assigned_manager_id: user._id };
  } else if (effectiveScope === 'personal') {
    scopeTargetQuery = { scope: 'Individual', assigned_user_id: user._id };
  }

  const [leads, deals, recentLeadsDocs, upcomingActsDocs, forecastDeals, forecastTargets] =
    await Promise.all([
      Lead.find(leadFilter)
        .select('lead_status lead_source assigned_to created_at')
        .lean(),
      Deal.find(dealFilter)
        .select('deal_status deal_value pipeline_stage assigned_to closed_at updated_at created_at')
        .lean(),
      Lead.find(leadFilter)
        .sort({ created_at: -1 })
        .limit(6)
        .populate('assigned_to', 'first_name last_name')
        .lean(),
      Activity.find({ ...actFilter, status: { $in: ['Scheduled', 'Overdue'] } })
        .sort({ due_date: 1 })
        .limit(6)
        .populate('assigned_to', 'first_name last_name')
        .lean(),
      Deal.find(scopeDealFilter)
        .select(
          'deal_status deal_value pipeline_stage probability assigned_to assigned_manager expected_closing_date closed_at updated_at created_at'
        )
        .lean(),
      SalesTarget.find(scopeTargetQuery).lean(),
    ]);

  const nowMs = Date.now();
  const d30 = nowMs - 30 * 86400000;
  const d60 = nowMs - 60 * 86400000;

  const totalLeads = leads.length;
  const newLeads = leads.filter((l) => l.lead_status === 'New').length;
  const activeLeads = leads.filter((l) =>
    ['Contacted', 'Qualified', 'Proposal Sent', 'Negotiation'].includes(l.lead_status)
  ).length;
  const qualifiedLeads = leads.filter((l) => l.lead_status === 'Qualified').length;
  const convertedLeads = leads.filter((l) => l.lead_status === 'Converted').length;
  const lostLeads = leads.filter((l) => l.lead_status === 'Lost').length;

  const totalDeals = deals.length;
  const openDeals = deals.filter((d) => d.deal_status === 'Open').length;
  const wonDealsList = deals.filter((d) => d.deal_status === 'Won');
  const wonDeals = wonDealsList.length;
  const lostDeals = deals.filter((d) => d.deal_status === 'Lost').length;
  const totalRevenue = wonDealsList.reduce((acc, d) => acc + Number(d.deal_value || 0), 0);
  const openPipelineValue = deals
    .filter((d) => d.deal_status === 'Open')
    .reduce((acc, d) => acc + Number(d.deal_value || 0), 0);

  let current30dRevenue = 0;
  let prev30dRevenue = 0;
  for (const d of wonDealsList) {
    const ts = new Date(d.closed_at || d.updated_at || d.created_at).getTime();
    if (ts >= d30) current30dRevenue += Number(d.deal_value || 0);
    else if (ts >= d60 && ts < d30) prev30dRevenue += Number(d.deal_value || 0);
  }

  const avgDealValue = wonDeals > 0 ? Math.round(totalRevenue / wonDeals) : 0;
  const conversionRate = safePct(convertedLeads, totalLeads);
  const winRate = safePct(wonDeals, wonDeals + lostDeals);
  const revenueGrowthPct =
    prev30dRevenue > 0
      ? Number((((current30dRevenue - prev30dRevenue) / prev30dRevenue) * 100).toFixed(1))
      : current30dRevenue > 0
        ? 100
        : 0;

  let targetAmount = 0;
  if (effectiveScope === 'company') {
    const t = await SalesTarget.findOne({ scope: 'Company', period: 'Yearly' })
      .sort({ start_date: -1 })
      .lean();
    targetAmount = t?.target_amount || 0;
  } else if (effectiveScope === 'team') {
    const tDocs = await SalesTarget.find({ scope: 'Team', assigned_manager_id: user._id }).lean();
    targetAmount = tDocs.reduce((s, t) => s + Number(t.target_amount || 0), 0);
  } else {
    const tDocs = await SalesTarget.find({ scope: 'Individual', assigned_user_id: user._id }).lean();
    targetAmount = tDocs.reduce((s, t) => s + Number(t.target_amount || 0), 0);
  }

  const leadsByStatus = LEAD_STATUSES.map((status) => ({
    status,
    count: leads.filter((l) => l.lead_status === status).length,
  }));

  const sourceMap = new Map();
  for (const l of leads) {
    const src = l.lead_source || 'Website';
    sourceMap.set(src, (sourceMap.get(src) || 0) + 1);
  }
  const leadsBySource = Array.from(sourceMap.entries())
    .map(([source, count]) => ({ source, count, percentage: safePct(count, totalLeads) }))
    .sort((a, b) => b.count - a.count);

  const dealsPipeline = DEAL_STAGES.map((stage) => {
    const matching = deals.filter((d) => d.pipeline_stage === stage);
    return {
      stage,
      count: matching.length,
      value: matching.reduce((s, d) => s + Number(d.deal_value || 0), 0),
    };
  });

  // Last 6 months rolling series
  const now = new Date();
  const monthlySeries = [];
  for (let i = 5; i >= 0; i--) {
    const dt = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const y = dt.getFullYear();
    const m = dt.getMonth();
    const label = dt.toLocaleString('en-US', { month: 'short' });

    let rev = 0;
    let pipe = 0;
    let closed = 0;
    for (const d of deals) {
      const refDate = new Date(d.closed_at || d.created_at);
      if (refDate.getFullYear() === y && refDate.getMonth() === m) {
        pipe += Number(d.deal_value || 0);
        if (d.deal_status === 'Won') {
          rev += Number(d.deal_value || 0);
          closed += 1;
        }
      }
    }
    monthlySeries.push({ month: label, revenue: rev, pipeline: pipe, dealsClosed: closed });
  }

  let executivePerformance = [];
  if (effectiveScope === 'company' || effectiveScope === 'team') {
    const repQuery =
      effectiveScope === 'company'
        ? { role: 'Sales Executive', status: 'active' }
        : { manager_id: user._id, status: 'active' };
    const reps = await User.find(repQuery)
      .select('first_name last_name designation avatar_color')
      .lean();

    executivePerformance = await Promise.all(
      reps.map(async (rep) => {
        const [assigned, converted, wonRepDeals, targets] = await Promise.all([
          Lead.countDocuments({ is_deleted: false, assigned_to: rep._id }),
          Lead.countDocuments({ is_deleted: false, assigned_to: rep._id, lead_status: 'Converted' }),
          Deal.find({ is_deleted: false, assigned_to: rep._id, deal_status: 'Won' })
            .select('deal_value')
            .lean(),
          SalesTarget.find({ scope: 'Individual', assigned_user_id: rep._id })
            .select('target_amount')
            .lean(),
        ]);

        const revenue = wonRepDeals.reduce((s, d) => s + Number(d.deal_value || 0), 0);
        const target = targets.reduce((s, t) => s + Number(t.target_amount || 0), 0);

        return {
          id: String(rep._id),
          name: `${rep.first_name} ${rep.last_name}`,
          designation: rep.designation,
          avatar_color: rep.avatar_color,
          leadsAssigned: assigned,
          leadsConverted: converted,
          conversionRate: safePct(converted, assigned),
          dealsClosed: wonRepDeals.length,
          revenue,
          target,
          targetAchievement: safePct(revenue, target),
        };
      })
    );
    executivePerformance.sort((a, b) => b.revenue - a.revenue);
  }

  const revenueForecast = buildRevenueForecast({
    deals: forecastDeals,
    targets: forecastTargets,
  });

  const pipelineForecast = buildMonthlyPipelineForecast({
    deals: forecastDeals,
    targets: forecastTargets,
  });

  let trendReps = [];
  if (effectiveScope === 'company' || effectiveScope === 'team') {
    const repQuery =
      effectiveScope === 'company'
        ? { role: 'Sales Executive', status: 'active' }
        : { manager_id: user._id, status: 'active' };
    const scopedReps = await User.find(repQuery)
      .select('first_name last_name designation')
      .lean();
    const scopedIds = new Set(scopedReps.map((r) => String(r._id)));
    const extraOwnerIds = Array.from(
      new Set(
        deals
          .map((d) => (d.assigned_to ? String(d.assigned_to) : ''))
          .filter((id) => id && !scopedIds.has(id))
      )
    );
    const extraReps =
      extraOwnerIds.length > 0
        ? await User.find({ _id: { $in: extraOwnerIds } })
            .select('first_name last_name designation')
            .lean()
        : [];
    trendReps = [...scopedReps, ...extraReps];
  } else {
    trendReps = [
      {
        _id: user._id,
        first_name: user.first_name,
        last_name: user.last_name,
        designation: user.designation,
      },
    ];
  }

  const repWinLossTrends = buildRepWinLossTrends({
    deals,
    reps: trendReps,
    monthsBack: 12,
  });

  let targetProgressTargets = forecastTargets;
  const teamMemberIdsByManager = {};
  if (effectiveScope === 'company') {
    targetProgressTargets = await SalesTarget.find()
      .populate('assigned_user_id', 'first_name last_name')
      .populate('assigned_manager_id', 'first_name last_name')
      .lean();
    const managers = await User.find({ role: 'Manager', status: 'active' }).select('_id').lean();
    await Promise.all(
      managers.map(async (m) => {
        teamMemberIdsByManager[String(m._id)] = await getTeamUserIds(String(m._id));
      })
    );
  } else if (effectiveScope === 'team') {
    const teamIds = await getTeamUserIds(user.id);
    teamMemberIdsByManager[String(user._id)] = teamIds;
    targetProgressTargets = await SalesTarget.find({
      $or: [
        { scope: 'Team', assigned_manager_id: user._id },
        { scope: 'Individual', assigned_user_id: { $in: teamIds } },
      ],
    })
      .populate('assigned_user_id', 'first_name last_name')
      .populate('assigned_manager_id', 'first_name last_name')
      .lean();
  }

  const progressReps =
    trendReps.length > 0
      ? await User.find({
          _id: { $in: trendReps.map((r) => r._id).filter(Boolean) },
        })
          .select('first_name last_name designation avatar_color')
          .lean()
      : [];

  const teamTargetProgress = buildTeamTargetProgress({
    targets: targetProgressTargets,
    deals: forecastDeals,
    reps: progressReps.length > 0 ? progressReps : trendReps,
    teamMemberIdsByManager,
    scope: effectiveScope,
  });

  // Auto-evaluate any goals that crossed milestone thresholds without a recorded dispatch yet
  const pendingAlertTargetIds = teamTargetProgress.goals
    .filter((g) => {
      if (!g.alertConfig?.milestoneAlertsEnabled || g.targetAmount <= 0) return false;
      const dispatchedSet = new Set((g.milestoneDispatches || []).map((d) => d.pct));
      return (g.alertConfig.milestoneThresholds || [25, 50, 75, 100]).some(
        (pct) => g.attainmentPct >= pct && !dispatchedSet.has(pct)
      );
    })
    .map((g) => g.id);

  if (pendingAlertTargetIds.length > 0) {
    const syncRes = await evaluateAndDispatchTargetMilestones({
      targetIds: pendingAlertTargetIds,
      actor: user,
      triggerSource: 'dashboard_sync',
    }).catch(() => ({ dispatches: [] }));

    if (syncRes?.dispatches?.length > 0) {
      const updatedTargets = await SalesTarget.find({ _id: { $in: pendingAlertTargetIds } })
        .select('milestone_dispatches')
        .lean();
      const dispatchesById = new Map(
        updatedTargets.map((ut) => [
          String(ut._id),
          (ut.milestone_dispatches || [])
            .map((item) => ({
              pct: Number(item.pct || 0),
              achievedAmount: Number(item.achieved_amount || 0),
              targetAmount: Number(item.target_amount || 0),
              reachedAt: item.reached_at || null,
              reachedMonthLabel: item.reached_month_label || '',
              notificationsSent: Number(item.notifications_sent || 0),
              emailsSent: Number(item.emails_sent || 0),
              emailStatus: item.email_status || 'logged',
              recipientEmails: Array.isArray(item.recipient_emails) ? item.recipient_emails : [],
              triggeredByName: item.triggered_by_name || '',
            }))
            .sort((a, b) => b.pct - a.pct),
        ])
      );
      for (const g of teamTargetProgress.goals) {
        if (dispatchesById.has(g.id)) {
          g.milestoneDispatches = dispatchesById.get(g.id);
        }
      }
    }
  }

  let recentCrmActivities = [];
  if (user.role === 'Admin') {
    const notifDocs = await Notification.find({
      user_id: user._id,
      event_type: { $ne: 'SYSTEM' },
    })
      .sort({ created_at: -1 })
      .limit(10)
      .lean();
    recentCrmActivities = notifDocs.map(serializeNotification);
  }

  return {
    mode: effectiveScope,
    allowedScopes:
      user.role === 'Admin'
        ? ['company', 'team', 'personal', 'hr']
        : user.role === 'Manager'
          ? ['team', 'personal']
          : ['personal'],
    kpis: {
      totalLeads,
      newLeads,
      activeLeads,
      qualifiedLeads,
      convertedLeads,
      lostLeads,
      totalDeals,
      openDeals,
      wonDeals,
      lostDeals,
      totalRevenue,
      openPipelineValue,
      monthlyRevenue: current30dRevenue,
      previousMonthlyRevenue: prev30dRevenue,
      revenueGrowthPct,
      conversionRate,
      winRate,
      avgDealValue,
      targetAmount,
      targetAchievementPct: safePct(totalRevenue, targetAmount),
    },
    monthlySeries,
    revenueForecast,
    pipelineForecast,
    repWinLossTrends,
    teamTargetProgress,
    leadsByStatus,
    leadsBySource,
    dealsPipeline,
    winLoss: [
      { name: 'Won', value: wonDeals },
      { name: 'Open', value: openDeals },
      { name: 'Lost', value: lostDeals },
    ],
    executivePerformance,
    recentLeads: recentLeadsDocs.map((l) => ({
      id: String(l._id),
      lead_code: l.lead_code,
      first_name: l.first_name,
      last_name: l.last_name,
      company_name: l.company_name,
      lead_status: l.lead_status,
      estimated_budget: l.estimated_budget,
      created_at: l.created_at,
      owner_name: l.assigned_to ? `${l.assigned_to.first_name} ${l.assigned_to.last_name}` : 'Unassigned',
    })),
    upcomingActivities: upcomingActsDocs.map((a) => ({
      id: String(a._id),
      activity_type: a.activity_type,
      title: a.title,
      due_date: a.due_date,
      status: a.status,
      priority: a.priority,
      owner_name: a.assigned_to ? `${a.assigned_to.first_name} ${a.assigned_to.last_name}` : 'Unassigned',
    })),
    recentCrmActivities,
  };
}

export async function buildTvOverviewData() {
  const [settingsDocs, deals, leads, companyTarget, reps] = await Promise.all([
    CrmSetting.find().lean(),
    Deal.find({ is_deleted: false })
      .select('deal_status deal_value pipeline_stage assigned_to closed_at updated_at created_at')
      .lean(),
    Lead.find({ is_deleted: false }).select('lead_status').lean(),
    SalesTarget.findOne({ scope: 'Company', period: 'Yearly' }).sort({ start_date: -1 }).lean(),
    User.find({ role: 'Sales Executive', status: 'active' })
      .select('first_name last_name department')
      .lean(),
  ]);

  const settings = {};
  for (const s of settingsDocs) settings[s.key] = s.value;

  const d30 = Date.now() - 30 * 86400000;
  const wonDeals = deals.filter((d) => d.deal_status === 'Won');
  const openDeals = deals.filter((d) => d.deal_status === 'Open');
  const lostDeals = deals.filter((d) => d.deal_status === 'Lost');

  const totalRevenue = wonDeals.reduce((s, d) => s + Number(d.deal_value || 0), 0);
  const activePipeline = openDeals.reduce((s, d) => s + Number(d.deal_value || 0), 0);
  const monthRevenue = wonDeals
    .filter((d) => new Date(d.closed_at || d.updated_at || d.created_at).getTime() >= d30)
    .reduce((s, d) => s + Number(d.deal_value || 0), 0);

  const stageOrder = DEAL_STAGES.filter((s) => s !== 'Closed Lost');
  const pipeline = stageOrder.map((stage) => {
    const matching = deals.filter((d) => d.pipeline_stage === stage);
    return {
      stage,
      count: matching.length,
      value: matching.reduce((s, d) => s + Number(d.deal_value || 0), 0),
    };
  });

  const now = new Date();
  const revenueTrend = [];
  for (let i = 5; i >= 0; i--) {
    const dt = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const matching = wonDeals.filter((d) => {
      const ref = new Date(d.closed_at || d.created_at);
      return ref.getFullYear() === dt.getFullYear() && ref.getMonth() === dt.getMonth();
    });
    revenueTrend.push({
      month: dt.toLocaleString('en-US', { month: 'short' }),
      revenue: matching.reduce((s, d) => s + Number(d.deal_value || 0), 0),
      deals: matching.length,
    });
  }

  // Privacy hardened: first name + last initial only (no emails, phones, or customer PII)
  const teamMomentum = (
    await Promise.all(
      reps.map(async (r) => {
        const repWon = wonDeals.filter((d) => String(d.assigned_to) === String(r._id));
        const revenue = repWon.reduce((s, d) => s + Number(d.deal_value || 0), 0);
        const targets = await SalesTarget.find({ scope: 'Individual', assigned_user_id: r._id })
          .select('target_amount')
          .lean();
        const targetSum = targets.reduce((s, t) => s + Number(t.target_amount || 0), 0);
        const lastInitial = r.last_name ? `${r.last_name[0]}.` : '';
        return {
          label: `${r.first_name} ${lastInitial}`.trim(),
          department: r.department || 'Sales',
          wonCount: repWon.length,
          revenue,
          attainmentPct: safePct(revenue, targetSum),
        };
      })
    )
  ).sort((a, b) => b.revenue - a.revenue);

  const targetAmt = companyTarget?.target_amount || 850000;
  const convertedLeads = leads.filter((l) => l.lead_status === 'Converted').length;

  return {
    title: settings.tv_display_title || 'Sosapient Live Sales Floor Overview',
    companyName: settings.company_name || 'Sosapient Technologies Inc.',
    refreshSeconds: Number(settings.tv_refresh_seconds) || 30,
    updatedAt: new Date().toISOString(),
    periodLabel: companyTarget?.period_label || `FY ${now.getFullYear()}`,
    metrics: {
      totalRevenue,
      monthRevenue,
      activePipeline,
      targetAmount: targetAmt,
      targetAchievementPct: safePct(totalRevenue, targetAmt),
      wonDeals: wonDeals.length,
      openDeals: openDeals.length,
      winRate: safePct(wonDeals.length, wonDeals.length + lostDeals.length),
      conversionRate: safePct(convertedLeads, leads.length),
      totalLeads: leads.length,
    },
    pipeline,
    revenueTrend,
    teamMomentum,
  };
}
