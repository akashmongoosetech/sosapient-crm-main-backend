import { UserDashboardLayout } from '../models/index.js';
import {
  buildHrDashboardData,
  buildSalesDashboardData,
  buildTvOverviewData,
} from '../services/dashboard.service.js';
import { sendSuccess } from '../utils/apiResponse.js';
import { AppError } from '../utils/AppError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { buildSalesAnalyticsCsv } from '../utils/analyticsCsv.js';

const SALES_KPI_IDS = [
  'kpi_total_leads',
  'kpi_won_revenue',
  'kpi_conversion_rate',
  'kpi_target_achievement',
  'kpi_open_pipeline',
  'kpi_open_deals',
  'kpi_monthly_revenue',
  'kpi_active_quota',
];

const SALES_WIDGET_IDS = [
  'w_target_progress',
  'w_pipeline_forecast',
  'w_revenue_forecast',
  'w_revenue_trend',
  'w_leads_status',
  'w_lead_sources',
  'w_deals_pipeline',
  'w_exec_perf',
  'w_recent_leads',
  'w_follow_ups',
  'w_recent_crm_activity',
];

const HR_KPI_IDS = ['hr_kpi_total', 'hr_kpi_active', 'hr_kpi_onboarding', 'hr_kpi_leave'];
const HR_WIDGET_IDS = ['hr_w_departments', 'hr_w_status', 'hr_w_joiners'];
const ALLOWED_SPANS = ['5', '6', '7', '12'];

export function sanitizeLayoutForScope(scope, raw = {}) {
  const allowedKpis = scope === 'hr' ? HR_KPI_IDS : SALES_KPI_IDS;
  const allowedWidgets = scope === 'hr' ? HR_WIDGET_IDS : SALES_WIDGET_IDS;

  const dedupeAndFill = (incoming, allowed) => {
    const valid = [];
    const seen = new Set();
    for (const id of incoming || []) {
      if (allowed.includes(id) && !seen.has(id)) {
        seen.add(id);
        valid.push(id);
      }
    }
    for (const id of allowed) {
      if (!seen.has(id)) valid.push(id);
    }
    return valid;
  };

  const widgetSpans = {};
  const rawSpans =
    raw.widgetSpans instanceof Map
      ? Object.fromEntries(raw.widgetSpans.entries())
      : raw.widgetSpans || {};

  for (const [k, v] of Object.entries(rawSpans)) {
    if (allowedWidgets.includes(k) && ALLOWED_SPANS.includes(String(v))) {
      widgetSpans[k] = String(v);
    }
  }

  return {
    kpiOrder: dedupeAndFill(raw.kpiOrder, allowedKpis),
    hiddenKpis: Array.from(new Set((raw.hiddenKpis || []).filter((id) => allowedKpis.includes(id)))),
    widgetOrder: dedupeAndFill(raw.widgetOrder, allowedWidgets),
    hiddenWidgets: Array.from(
      new Set((raw.hiddenWidgets || []).filter((id) => allowedWidgets.includes(id)))
    ),
    widgetSpans,
  };
}

export const getDashboardOverview = asyncHandler(async (req, res) => {
  const user = req.user;
  const requestedScope = String(req.query.scope || '').toLowerCase();
  const range = String(req.query.range || 'all');

  if (user.role === 'HR' || (requestedScope === 'hr' && user.role === 'Admin')) {
    const data = await buildHrDashboardData();
    return sendSuccess(res, data);
  }

  const data = await buildSalesDashboardData(user, requestedScope, range);
  return sendSuccess(res, data);
});

const ALLOWED_EXPORT_RANGES = {
  all: 'All Time',
  '30d': 'Last 30 Days',
  '90d': 'Last 90 Days',
  '1y': 'Last 12 Months',
};
const ALLOWED_EXPORT_SCOPES = new Set(['', 'company', 'team', 'personal', 'hr']);

export const exportAnalyticsCsv = asyncHandler(async (req, res) => {
  const user = req.user;
  const requestedScope = String(req.query.scope || '').toLowerCase();
  const range = String(req.query.range || 'all').toLowerCase();

  if (!ALLOWED_EXPORT_SCOPES.has(requestedScope)) {
    throw new AppError('Invalid analytics export scope.', 400);
  }
  if (!Object.prototype.hasOwnProperty.call(ALLOWED_EXPORT_RANGES, range)) {
    throw new AppError('Invalid analytics export range.', 400);
  }

  let data;
  if (user.role === 'HR' || (requestedScope === 'hr' && user.role === 'Admin')) {
    data = await buildHrDashboardData();
  } else {
    data = await buildSalesDashboardData(user, requestedScope, range);
  }

  const csvBody = buildSalesAnalyticsCsv(data, {
    rangeLabel: ALLOWED_EXPORT_RANGES[range],
  });
  const safeScope = String(data.mode || 'sales').replace(/[^a-z0-9_-]/gi, '');
  const safeRange = String(range).replace(/[^a-z0-9_-]/gi, '');

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="Sosapient_analytics_report_${safeScope}_${safeRange}.csv"`
  );
  res.setHeader('Cache-Control', 'no-store');
  return res.send(csvBody);
});

export const getTvOverview = asyncHandler(async (_req, res) => {
  const data = await buildTvOverviewData();
  return sendSuccess(res, data);
});

export const getDashboardLayout = asyncHandler(async (req, res) => {
  const user = req.user;
  const requested = String(req.query.scope || 'sales').toLowerCase();
  const effectiveScope =
    user.role === 'HR' ? 'hr' : requested === 'hr' && user.role === 'Admin' ? 'hr' : 'sales';

  const doc = await UserDashboardLayout.findOne({
    user_id: user._id,
    scope: effectiveScope,
  }).lean();

  if (!doc) {
    return sendSuccess(res, {
      scope: effectiveScope,
      isCustom: false,
      layout: sanitizeLayoutForScope(effectiveScope, {}),
    });
  }

  return sendSuccess(res, {
    scope: effectiveScope,
    isCustom: true,
    updatedAt: doc.updated_at,
    layout: sanitizeLayoutForScope(effectiveScope, doc),
  });
});

export const saveDashboardLayout = asyncHandler(async (req, res) => {
  const user = req.user;
  const { scope } = req.body;

  if (user.role === 'HR' && scope !== 'hr') {
    throw new AppError('HR users can only customize the HR dashboard layout.', 403);
  }
  if (scope === 'hr' && user.role !== 'HR' && user.role !== 'Admin') {
    throw new AppError('You do not have access to the HR dashboard layout.', 403);
  }

  const clean = sanitizeLayoutForScope(scope, req.body);

  await UserDashboardLayout.findOneAndUpdate(
    { user_id: user._id, scope },
    { $set: { ...clean, user_id: user._id, scope } },
    { upsert: true, new: true }
  );

  return sendSuccess(res, { scope, isCustom: true, layout: clean });
});

export const resetDashboardLayout = asyncHandler(async (req, res) => {
  const user = req.user;
  const requested = String(req.query.scope || 'sales').toLowerCase();
  const effectiveScope =
    user.role === 'HR' ? 'hr' : requested === 'hr' && user.role === 'Admin' ? 'hr' : 'sales';

  await UserDashboardLayout.deleteOne({ user_id: user._id, scope: effectiveScope });
  return sendSuccess(res, {
    scope: effectiveScope,
    isCustom: false,
    layout: sanitizeLayoutForScope(effectiveScope, {}),
  });
});
