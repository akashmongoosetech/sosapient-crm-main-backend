import { buildHrDashboardData, buildSalesDashboardData } from '../../dashboard.service.js';

export async function getDashboardOverview(user, args = {}) {
  if (user.role === 'HR') {
    const hrData = await buildHrDashboardData();
    return {
      data: hrData,
      sources: [
        {
          type: 'analytics',
          id: 'hr-dashboard',
          code: 'HR',
          title: 'HR Workforce Dashboard',
          subtitle: `${hrData.kpis.totalEmployees} total • ${hrData.kpis.activeEmployees} active • ${hrData.kpis.onboardingEmployees} onboarding`,
          status: 'Live',
          metric: `${hrData.kpis.activeRate}% Active`,
          route: '/app/dashboard',
          searchQuery: '',
        },
      ],
    };
  }

  const range = ['30d', '90d', '1y', 'all'].includes(args.range) ? args.range : 'all';
  const requestedScope = ['company', 'team', 'personal'].includes(args.scope) ? args.scope : '';
  const salesData = await buildSalesDashboardData(user, requestedScope, range);

  return {
    data: {
      mode: salesData.mode,
      range,
      kpis: salesData.kpis,
      leadsByStatus: salesData.leadsByStatus,
      leadsBySource: salesData.leadsBySource,
      dealsPipeline: salesData.dealsPipeline,
      monthlySeries: salesData.monthlySeries,
      executivePerformance: salesData.executivePerformance.slice(0, 6),
    },
    sources: [
      {
        type: 'analytics',
        id: `sales-dashboard-${salesData.mode}`,
        code: salesData.mode.toUpperCase(),
        title: `Live Sales Analytics (${salesData.mode})`,
        subtitle: `Revenue $${salesData.kpis.totalRevenue.toLocaleString()} • Pipeline $${salesData.kpis.openPipelineValue.toLocaleString()} • ${salesData.kpis.totalLeads} Leads`,
        status: range === 'all' ? 'All Time' : range,
        metric: `${salesData.kpis.targetAchievementPct}% Target`,
        route: '/app/analytics',
        searchQuery: '',
      },
    ],
  };
}

export async function getMonthlySalesComparison(user) {
  if (user.role === 'HR') {
    const err = new Error('Access denied: HR role cannot view sales revenue analytics.');
    err.code = 'RBAC_DENIED';
    err.statusCode = 403;
    throw err;
  }

  const salesData = await buildSalesDashboardData(user, '', 'all');
  const series = salesData.monthlySeries || [];
  return {
    data: {
      scope: salesData.mode,
      currentMonth: series[series.length - 1] || null,
      previousMonth: series[series.length - 2] || null,
      last30DaysRevenue: salesData.kpis.monthlyRevenue,
      previous30DaysRevenue: salesData.kpis.previousMonthlyRevenue,
      revenueGrowthPct: salesData.kpis.revenueGrowthPct,
      rollingSixMonths: series,
    },
    sources: [
      {
        type: 'analytics',
        id: 'monthly-sales-comparison',
        code: 'TREND',
        title: 'Monthly Revenue & Deal Trend',
        subtitle: `30d Growth: ${salesData.kpis.revenueGrowthPct}%`,
        status: 'Live',
        metric: `$${salesData.kpis.monthlyRevenue.toLocaleString()} (30d)`,
        route: '/app/analytics',
        searchQuery: '',
      },
    ],
  };
}
