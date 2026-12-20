import { sanitizeCsvCell } from './csv.js';

function encodeCsvRow(cells) {
  return cells.map(sanitizeCsvCell).join(',');
}

function appendSection(lines, title, headers, rows) {
  if (lines.length > 0) {
    lines.push('');
  }
  lines.push(encodeCsvRow([title]));
  lines.push(encodeCsvRow(headers));
  if (!rows || rows.length === 0) {
    lines.push(encodeCsvRow(['No data available']));
    return;
  }
  for (const row of rows) {
    lines.push(encodeCsvRow(row));
  }
}

export function buildSalesAnalyticsCsv(
  data,
  { rangeLabel = 'All Time', generatedAt = new Date().toISOString() } = {}
) {
  const lines = [];

  if (data?.mode === 'hr') {
    const k = data.kpis || {};
    appendSection(
      lines,
      'HR Analytics Report Summary',
      ['Field', 'Value'],
      [
        ['Scope', 'hr'],
        ['Date Range', rangeLabel],
        ['Generated At', generatedAt],
      ]
    );
    appendSection(
      lines,
      'Workforce KPIs',
      ['Metric', 'Value'],
      [
        ['Total Employees', k.totalEmployees ?? 0],
        ['Active Employees', k.activeEmployees ?? 0],
        ['Onboarding Employees', k.onboardingEmployees ?? 0],
        ['On Leave Employees', k.onLeaveEmployees ?? 0],
        ['Inactive Employees', k.inactiveEmployees ?? 0],
        ['Active Rate (%)', k.activeRate ?? 0],
      ]
    );
    appendSection(
      lines,
      'Headcount by Department',
      ['Department', 'Employees'],
      (data.departments || []).map((d) => [d.name, d.count ?? 0])
    );
    appendSection(
      lines,
      'Employment Type Split',
      ['Employment Type', 'Employees'],
      (data.employmentTypes || []).map((t) => [t.name, t.count ?? 0])
    );
    return lines.join('\n');
  }

  const k = data?.kpis || {};
  const scopeLabel =
    data?.mode === 'company'
      ? 'Company-Wide'
      : data?.mode === 'team'
        ? 'Team'
        : 'Personal';

  appendSection(
    lines,
    'Sales Analytics Report Summary',
    ['Field', 'Value'],
    [
      ['Report Scope', scopeLabel],
      ['Date Range', rangeLabel],
      ['Generated At', generatedAt],
    ]
  );

  appendSection(
    lines,
    'Key Performance Metrics',
    ['Metric', 'Value', 'Notes'],
    [
      ['Total Closed Won Revenue (INR)', k.totalRevenue ?? 0, `${k.wonDeals ?? 0} won deals`],
      ['Active Open Pipeline Value (INR)', k.openPipelineValue ?? 0, `${k.openDeals ?? 0} open deals`],
      ['Average Deal Value (INR)', k.avgDealValue ?? 0, 'Won revenue / won count'],
      ['Monthly Revenue Last 30d (INR)', k.monthlyRevenue ?? 0, 'Closed won in last 30 days'],
      ['Previous 30d Revenue (INR)', k.previousMonthlyRevenue ?? 0, 'Prior 30-day window'],
      ['30-Day Revenue Growth (%)', k.revenueGrowthPct ?? 0, 'Period-over-period growth'],
      ['Deal Win Rate (%)', k.winRate ?? 0, `${k.wonDeals ?? 0} won / ${(k.wonDeals ?? 0) + (k.lostDeals ?? 0)} closed`],
      ['Won Deals', k.wonDeals ?? 0, 'Closed Won'],
      ['Lost Deals', k.lostDeals ?? 0, 'Closed Lost'],
      ['Open Deals', k.openDeals ?? 0, 'In active pipeline'],
      ['Total Deals', k.totalDeals ?? 0, 'All pipeline deals'],
      ['Total Leads', k.totalLeads ?? 0, 'Scoped lead records'],
      ['Qualified Leads', k.qualifiedLeads ?? 0, 'Status = Qualified'],
      ['Converted Leads', k.convertedLeads ?? 0, 'Status = Converted'],
      ['Lead Conversion Rate (%)', k.conversionRate ?? 0, 'Converted leads / total leads'],
      ['Sales Target Amount (INR)', k.targetAmount ?? 0, 'Scoped quota target'],
      ['Target Attainment (%)', k.targetAchievementPct ?? 0, 'Won revenue vs target'],
    ]
  );

  appendSection(
    lines,
    'Monthly Revenue & Pipeline Comparison',
    ['Month', 'Closed Won Revenue (INR)', 'Total Pipeline (INR)', 'Deals Closed'],
    (data?.monthlySeries || []).map((m) => [
      m.month,
      m.revenue ?? 0,
      m.pipeline ?? 0,
      m.dealsClosed ?? 0,
    ])
  );

  const forecastMonths = data?.pipelineForecast?.months || [];
  if (forecastMonths.length > 0) {
    appendSection(
      lines,
      'Predictive Pipeline Revenue Forecast',
      [
        'Month',
        'Actual Won (INR)',
        'Weighted Forecast (INR)',
        'Commit Pipeline (INR)',
        'Projected Revenue (INR)',
        'Unweighted Ceiling (INR)',
        'Monthly Target (INR)',
        'Open Deals',
        'Avg Win Probability (%)',
      ],
      forecastMonths.map((m) => [
        m.label || m.month,
        m.actualWon ?? 0,
        m.weightedPipeline ?? 0,
        m.commitPipeline ?? 0,
        m.projectedRevenue ?? 0,
        m.unweightedPipeline ?? 0,
        m.monthlyTarget ?? 0,
        m.openDealsCount ?? 0,
        m.avgWinProbability ?? 0,
      ])
    );
  }

  appendSection(
    lines,
    'Lead Source Performance',
    ['Source Channel', 'Lead Count', 'Share (%)'],
    (data?.leadsBySource || []).map((s) => [s.source, s.count ?? 0, s.percentage ?? 0])
  );

  appendSection(
    lines,
    'Pipeline Stage Summary',
    ['Pipeline Stage', 'Deal Count', 'Total Value (INR)'],
    (data?.dealsPipeline || []).map((st) => [st.stage, st.count ?? 0, st.value ?? 0])
  );

  const execMap = new Map((data?.executivePerformance || []).map((e) => [String(e.id), e]));
  const trendReps = data?.repWinLossTrends?.reps || [];
  const mergedReps = [];
  const seenRepIds = new Set();

  for (const r of trendReps) {
    const id = String(r.id);
    seenRepIds.add(id);
    const exec = execMap.get(id);
    mergedReps.push({
      name: r.name || exec?.name || 'Sales Rep',
      designation: r.designation || exec?.designation || 'Sales Representative',
      leadsAssigned: exec?.leadsAssigned ?? '',
      leadsConverted: exec?.leadsConverted ?? '',
      leadConversionRate: exec?.conversionRate ?? '',
      wonDeals: r.wonCount ?? exec?.dealsClosed ?? 0,
      lostDeals: r.lostCount ?? 0,
      openDeals: r.openCount ?? 0,
      winRate: r.winRate ?? 0,
      trendDeltaPct: r.trendDeltaPct ?? '',
      wonRevenue: r.wonValue ?? exec?.revenue ?? 0,
      target: exec?.target ?? '',
      targetAchievement: exec?.targetAchievement ?? '',
    });
  }

  for (const exec of data?.executivePerformance || []) {
    const id = String(exec.id);
    if (seenRepIds.has(id)) continue;
    mergedReps.push({
      name: exec.name || 'Sales Rep',
      designation: exec.designation || 'Sales Representative',
      leadsAssigned: exec.leadsAssigned ?? 0,
      leadsConverted: exec.leadsConverted ?? 0,
      leadConversionRate: exec.conversionRate ?? 0,
      wonDeals: exec.dealsClosed ?? 0,
      lostDeals: 0,
      openDeals: 0,
      winRate: '',
      trendDeltaPct: '',
      wonRevenue: exec.revenue ?? 0,
      target: exec.target ?? 0,
      targetAchievement: exec.targetAchievement ?? 0,
    });
  }

  appendSection(
    lines,
    'Sales Representative Performance & Win/Loss Metrics',
    [
      'Sales Representative',
      'Designation',
      'Leads Assigned',
      'Leads Converted',
      'Lead Conversion Rate (%)',
      'Won Deals',
      'Lost Deals',
      'Open Deals',
      'Deal Win Rate (%)',
      'MoM Win Rate Delta (%)',
      'Closed Won Revenue (INR)',
      'Target (INR)',
      'Target Attainment (%)',
    ],
    mergedReps.map((rep) => [
      rep.name,
      rep.designation,
      rep.leadsAssigned,
      rep.leadsConverted,
      rep.leadConversionRate,
      rep.wonDeals,
      rep.lostDeals,
      rep.openDeals,
      rep.winRate,
      rep.trendDeltaPct,
      rep.wonRevenue,
      rep.target,
      rep.targetAchievement,
    ])
  );

  const trendMonths = data?.repWinLossTrends?.months || [];
  if (trendMonths.length > 0) {
    appendSection(
      lines,
      'Monthly Team Win / Loss Conversion History',
      ['Month', 'Won Deals', 'Lost Deals', 'Closed Deals', 'Team Win Rate (%)'],
      trendMonths.map((m) => [
        m.label || m.month,
        m.teamWon ?? 0,
        m.teamLost ?? 0,
        m.teamClosed ?? 0,
        m.teamWinRate ?? '',
      ])
    );
  }

  return lines.join('\n');
}
