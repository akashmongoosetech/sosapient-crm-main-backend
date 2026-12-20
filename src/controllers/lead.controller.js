import crypto from 'crypto';
import mongoose from 'mongoose';
import {
  Activity,
  CrmSetting,
  Customer,
  Deal,
  DealStageHistory,
  EmailLog,
  Lead,
  LeadAssignmentHistory,
  User,
} from '../models/index.js';
import { canAccessLeadRecord, getTeamUserIds } from '../middleware/auth.middleware.js';
import { createNotification, writeAuditLog } from '../services/audit.service.js';
import { notifyAdminsCrmActivity } from '../services/notification.service.js';
import { formatINR } from '../utils/currency.js';
import {
  calculateEngagementMetricsFromRecords,
  predictLeadConversionWithAi,
} from '../services/aiLeadScoring.service.js';
import { fireAiAutomationEvent } from '../services/ai/intelligence/automationEngineService.js';
import { handleLeadStageSequenceTransition } from '../services/emailSequence.service.js';
import {
  assignLeadsToExecutive,
  buildLeadScopeFilter,
  getAssignmentDashboard,
  getAssignmentReports,
  getAssignmentSummaryByExecutive,
  getEmployeeAssignedLeads,
  listAssignableExecutives,
  resolveEligibleSalesExecutive,
} from '../services/leadAssignment.service.js';
import { getScoringConfig, scoreSingleLead } from '../services/scoring.service.js';
import {
  evaluateImportRecords,
  executeLeadImport,
  parseRawLeadRecords,
  parseUploadedLeadFile,
} from '../services/leadImport.service.js';
import { sendSuccess } from '../utils/apiResponse.js';
import { AppError } from '../utils/AppError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { buildCsvDocument, escapeRegex } from '../utils/csv.js';
import { LEAD_LABEL_COLOR_VALUES, leadCreateSchema } from '../validators/lead.validator.js';

const LEAD_LABELS_SETTING_KEY = 'lead_labels';

const DEFAULT_LEAD_LABELS = [
  { id: 'lbl_vip', name: 'VIP', color: 'violet' },
  { id: 'lbl_enterprise', name: 'Enterprise', color: 'indigo' },
  { id: 'lbl_decision_maker', name: 'Decision Maker', color: 'emerald' },
  { id: 'lbl_fast_track', name: 'Fast Track', color: 'amber' },
  { id: 'lbl_follow_up', name: 'Follow-up Needed', color: 'rose' },
  { id: 'lbl_referral', name: 'Referral', color: 'sky' },
];

function sanitizeLabelColor(color) {
  return LEAD_LABEL_COLOR_VALUES.includes(color) ? color : 'indigo';
}

async function getWorkspaceLeadLabels() {
  const setting = await CrmSetting.findOne({ key: LEAD_LABELS_SETTING_KEY }).lean();
  if (!setting || !setting.value) {
    await CrmSetting.findOneAndUpdate(
      { key: LEAD_LABELS_SETTING_KEY },
      { $setOnInsert: { key: LEAD_LABELS_SETTING_KEY, value: JSON.stringify(DEFAULT_LEAD_LABELS) } },
      { upsert: true, new: true }
    );
    return DEFAULT_LEAD_LABELS.map((l) => ({ ...l }));
  }

  try {
    const parsed = JSON.parse(setting.value);
    if (!Array.isArray(parsed)) return DEFAULT_LEAD_LABELS.map((l) => ({ ...l }));
    return parsed
      .filter((item) => item && typeof item.name === 'string' && item.name.trim())
      .map((item) => ({
        id: String(item.id || `lbl_${crypto.randomBytes(4).toString('hex')}`),
        name: item.name.trim().slice(0, 40),
        color: sanitizeLabelColor(item.color),
      }));
  } catch {
    return DEFAULT_LEAD_LABELS.map((l) => ({ ...l }));
  }
}

async function saveWorkspaceLeadLabels(labels, userId = null) {
  const cleaned = labels.map((item) => ({
    id: String(item.id || `lbl_${crypto.randomBytes(4).toString('hex')}`),
    name: String(item.name || '').trim().slice(0, 40),
    color: sanitizeLabelColor(item.color),
  }));
  await CrmSetting.findOneAndUpdate(
    { key: LEAD_LABELS_SETTING_KEY },
    {
      $set: {
        value: JSON.stringify(cleaned),
        updated_by: userId || null,
      },
    },
    { upsert: true, new: true }
  );
  return cleaned;
}

function buildWorkspaceColorMap(workspaceLabels = []) {
  const map = new Map();
  for (const lbl of workspaceLabels) {
    if (lbl?.name) {
      map.set(lbl.name.toLowerCase(), sanitizeLabelColor(lbl.color));
    }
  }
  return map;
}

function normalizeLeadLabelsInput(rawLabels, rawTags, workspaceColorMap = new Map()) {
  const dedup = new Map();

  if (Array.isArray(rawLabels) && rawLabels.length > 0) {
    for (const item of rawLabels) {
      const name = String(typeof item === 'string' ? item : item?.name || '').trim().slice(0, 40);
      if (!name) continue;
      const key = name.toLowerCase();
      if (dedup.has(key)) continue;
      const color =
        typeof item === 'object' && item?.color
          ? sanitizeLabelColor(item.color)
          : workspaceColorMap.get(key) || 'indigo';
      dedup.set(key, { name, color });
    }
  } else if (Array.isArray(rawTags) && rawTags.length > 0) {
    for (const tag of rawTags) {
      const name = String(tag || '').trim().slice(0, 40);
      if (!name) continue;
      const key = name.toLowerCase();
      if (dedup.has(key)) continue;
      dedup.set(key, { name, color: workspaceColorMap.get(key) || 'indigo' });
    }
  }

  const labels = Array.from(dedup.values()).slice(0, 20);
  const tags = labels.map((l) => l.name);
  return { labels, tags };
}

function formatLeadItem(doc, workspaceColorMap = new Map()) {
  const owner = doc.assigned_to && typeof doc.assigned_to === 'object' ? doc.assigned_to : null;
  const manager =
    doc.assigned_manager && typeof doc.assigned_manager === 'object' ? doc.assigned_manager : null;
  const assignedBy =
    doc.assigned_by && typeof doc.assigned_by === 'object' ? doc.assigned_by : null;

  const assignedToId = owner
    ? String(owner._id)
    : doc.assigned_to
      ? String(doc.assigned_to)
      : null;

  const { labels, tags } = normalizeLeadLabelsInput(doc.labels, doc.tags, workspaceColorMap);

  return {
    ...doc,
    id: String(doc._id || doc.id),
    _id: undefined,
    currency: doc.currency || 'INR',
    tags,
    labels,
    assigned_to: assignedToId,
    assigned_manager: manager
      ? String(manager._id)
      : doc.assigned_manager
        ? String(doc.assigned_manager)
        : null,
    assigned_by: assignedBy
      ? String(assignedBy._id)
      : doc.assigned_by
        ? String(doc.assigned_by)
        : null,
    assigned_by_name: assignedBy ? `${assignedBy.first_name} ${assignedBy.last_name}` : null,
    assigned_at: doc.assigned_at || (assignedToId ? doc.created_at : null),
    assignment_status: doc.assignment_status || (assignedToId ? 'ASSIGNED' : 'UNASSIGNED'),
    owner_name: owner ? `${owner.first_name} ${owner.last_name}` : 'Unassigned',
    owner_color: owner?.avatar_color || '#635BDB',
    manager_name: manager ? `${manager.first_name} ${manager.last_name}` : null,
  };
}

const ALLOWED_LEAD_SORTS = [
  'created_at',
  'assigned_at',
  'lead_score',
  'conversion_probability',
  'engagement_score',
  'estimated_budget',
  'company_name',
  'first_name',
  'lead_status',
];

function resolveLeadSort(req) {
  const sortField = ALLOWED_LEAD_SORTS.includes(String(req.query.sortBy))
    ? String(req.query.sortBy)
    : 'lead_score';
  const sortDir = String(req.query.sortDir || 'desc').toLowerCase() === 'asc' ? 1 : -1;
  return { sortField, sortDir };
}

async function buildLeadFilterQuery(req) {
  const scopeFilter = await buildLeadScopeFilter(req.user);
  const query = { ...scopeFilter };
  const andConditions = [...(query.$and || [])];

  const search = String(req.query.search || '').trim();
  const status = String(req.query.status || '').trim();
  const source = String(req.query.source || '').trim();
  const priority = String(req.query.priority || '').trim();
  const tier = String(req.query.tier || '').trim();
  const tag = String(req.query.tag || '').trim();
  const assignedTo = String(req.query.assigned_to || '').trim();
  const assignmentStatus = String(req.query.assignment_status || '').trim();

  let hasFilters = false;

  if (search) {
    hasFilters = true;
    const regex = new RegExp(escapeRegex(search), 'i');
    andConditions.push({
      $or: [
        { first_name: regex },
        { last_name: regex },
        { company_name: regex },
        { email: regex },
        { lead_code: regex },
        { tags: regex },
      ],
    });
  }
  if (status && status !== 'All') {
    hasFilters = true;
    query.lead_status = status;
  }
  if (source && source !== 'All') {
    hasFilters = true;
    query.lead_source = source;
  }
  if (priority && priority !== 'All') {
    hasFilters = true;
    query.priority = priority;
  }
  if (tier && ['Hot', 'Warm', 'Cold'].includes(tier)) {
    hasFilters = true;
    query.score_tier = tier;
  }
  if (tag && tag !== 'All') {
    hasFilters = true;
    const exactTagRegex = new RegExp(`^${escapeRegex(tag)}$`, 'i');
    andConditions.push({
      $or: [{ tags: exactTagRegex }, { 'labels.name': exactTagRegex }],
    });
  }

  // Sales Executives cannot filter by other owners or unassigned queues
  if (req.user.role !== 'Sales Executive') {
    if (assignedTo === 'unassigned') {
      hasFilters = true;
      andConditions.push({ assigned_to: null });
    } else if (assignedTo && assignedTo !== 'All' && mongoose.isValidObjectId(assignedTo)) {
      hasFilters = true;
      andConditions.push({ assigned_to: new mongoose.Types.ObjectId(assignedTo) });
    }

    if (assignmentStatus === 'UNASSIGNED') {
      hasFilters = true;
      andConditions.push({ assigned_to: null });
    } else if (assignmentStatus === 'ASSIGNED') {
      hasFilters = true;
      andConditions.push({ assigned_to: { $ne: null } });
    } else if (assignmentStatus === 'REASSIGNED') {
      hasFilters = true;
      andConditions.push({ assignment_status: 'REASSIGNED' });
    }
  }

  if (andConditions.length > 0) {
    query.$and = andConditions;
  }

  return { scopeFilter, query, hasFilters };
}

export const listLeads = asyncHandler(async (req, res) => {
  const { scopeFilter, query } = await buildLeadFilterQuery(req);
  const { sortField, sortDir } = resolveLeadSort(req);

  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(5, Number(req.query.limit) || 12));
  const skip = (page - 1) * limit;

  const [total, docs, statusAgg, workspaceLabels] = await Promise.all([
    Lead.countDocuments(query),
    Lead.find(query)
      .sort({ [sortField]: sortDir, created_at: -1 })
      .skip(skip)
      .limit(limit)
      .populate('assigned_to', 'first_name last_name avatar_color')
      .populate('assigned_manager', 'first_name last_name')
      .populate('assigned_by', 'first_name last_name')
      .lean(),
    Lead.aggregate([
      { $match: scopeFilter },
      { $group: { _id: '$lead_status', count: { $sum: 1 } } },
    ]),
    getWorkspaceLeadLabels(),
  ]);

  const workspaceColorMap = buildWorkspaceColorMap(workspaceLabels);
  const statusCounts = { All: 0 };
  for (const row of statusAgg) {
    statusCounts[row._id] = row.count;
    statusCounts.All += row.count;
  }

  const totalPages = Math.max(1, Math.ceil(total / limit));
  return sendSuccess(
    res,
    {
      items: docs.map((d) => formatLeadItem(d, workspaceColorMap)),
      total,
      page,
      limit,
      totalPages,
      statusCounts,
    },
    { pagination: { total, page, limit, totalPages } }
  );
});

export const listAssignedToMe = asyncHandler(async (req, res) => {
  const baseQuery = { is_deleted: false, assigned_to: req.user._id };
  const query = { ...baseQuery };

  const search = String(req.query.search || '').trim();
  const status = String(req.query.status || '').trim();
  if (search) {
    const regex = new RegExp(escapeRegex(search), 'i');
    query.$or = [
      { first_name: regex },
      { last_name: regex },
      { company_name: regex },
      { email: regex },
      { lead_code: regex },
    ];
  }
  if (status && status !== 'All') query.lead_status = status;

  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(5, Number(req.query.limit) || 15));
  const skip = (page - 1) * limit;

  const [total, docs, statusAgg] = await Promise.all([
    Lead.countDocuments(query),
    Lead.find(query)
      .sort({ assigned_at: -1, created_at: -1 })
      .skip(skip)
      .limit(limit)
      .populate('assigned_to', 'first_name last_name avatar_color')
      .populate('assigned_manager', 'first_name last_name')
      .populate('assigned_by', 'first_name last_name')
      .lean(),
    Lead.aggregate([
      { $match: baseQuery },
      { $group: { _id: '$lead_status', count: { $sum: 1 } } },
    ]),
  ]);

  const statusCounts = { All: 0 };
  for (const row of statusAgg) {
    statusCounts[row._id] = row.count;
    statusCounts.All += row.count;
  }

  const totalPages = Math.max(1, Math.ceil(total / limit));
  return sendSuccess(
    res,
    {
      items: docs.map(formatLeadItem),
      total,
      page,
      limit,
      totalPages,
      statusCounts,
    },
    { pagination: { total, page, limit, totalPages } }
  );
});

export const getAssignableExecutives = asyncHandler(async (req, res) => {
  const items = await listAssignableExecutives(req.user);
  return sendSuccess(res, { items, total: items.length });
});

export const bulkAssignLeads = asyncHandler(async (req, res) => {
  const result = await assignLeadsToExecutive({
    requester: req.user,
    leadIds: req.body.leadIds,
    assignedTo: req.body.assignedTo,
    reason: req.body.reason || '',
    ipAddress: req.ip || '',
  });
  return sendSuccess(res, result);
});

export const assignSingleLead = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid lead ID.', 400);
  }
  const result = await assignLeadsToExecutive({
    requester: req.user,
    leadIds: [req.params.id],
    assignedTo: req.body.assignedTo,
    reason: req.body.reason || '',
    ipAddress: req.ip || '',
  });

  if (result.failedCount > 0 && result.assignedCount === 0 && result.skippedSameOwnerCount === 0) {
    const reason = result.failedAssignments[0]?.reason || 'Unable to assign lead.';
    throw new AppError(reason, /Access denied/i.test(reason) ? 403 : 404);
  }

  return sendSuccess(res, result);
});

export const getLeadAssignmentDashboard = asyncHandler(async (req, res) => {
  const data = await getAssignmentDashboard(req.user, {
    source: req.query.source,
    status: req.query.status,
    assignmentStatus: req.query.assignmentStatus,
    converted: req.query.converted,
    dateFrom: req.query.dateFrom,
    dateTo: req.query.dateTo,
  });
  return sendSuccess(res, data);
});

export const getLeadAssignmentSummary = asyncHandler(async (req, res) => {
  const data = await getAssignmentSummaryByExecutive(req.user, {
    source: req.query.source,
    status: req.query.status,
    assignmentStatus: req.query.assignmentStatus,
    converted: req.query.converted,
    dateFrom: req.query.dateFrom,
    dateTo: req.query.dateTo,
  });
  return sendSuccess(res, data);
});

export const getEmployeeLeads = asyncHandler(async (req, res) => {
  const data = await getEmployeeAssignedLeads(req.user, req.params.employeeId, req.query);
  return sendSuccess(res, data, {
    pagination: {
      total: data.total,
      page: data.page,
      limit: data.limit,
      totalPages: data.totalPages,
    },
  });
});

export const exportEmployeeLeadsCsv = asyncHandler(async (req, res) => {
  const data = await getEmployeeAssignedLeads(req.user, req.params.employeeId, {
    ...req.query,
    page: 1,
    limit: 100,
  });

  const headers = [
    'Lead ID',
    'Lead Name',
    'Company',
    'Email',
    'Phone',
    'Source',
    'Lead Value (INR)',
    'Status',
    'Assignment Status',
    'Assigned Date',
    'Next Follow-up',
    'Converted',
    'Deal Code',
  ];

  const rows = data.items.map((l) => [
    l.lead_code,
    l.full_name,
    l.company_name,
    l.email,
    l.phone,
    l.lead_source,
    l.estimated_budget,
    l.lead_status,
    l.assignment_status,
    l.assigned_at ? new Date(l.assigned_at).toISOString() : '',
    l.next_follow_up_date || '',
    l.is_converted ? 'Yes' : 'No',
    l.converted_deal?.deal_code || '',
  ]);

  const safeCode = String(data.executive.employee_code || 'executive').replace(/[^a-zA-Z0-9_-]/g, '');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="sosapient_leads_${safeCode}.csv"`);
  return res.send(buildCsvDocument(headers, rows));
});

export const getLeadAssignmentHistory = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid lead ID.', 400);
  }
  const lead = await Lead.findOne({ _id: req.params.id, is_deleted: false }).lean();
  if (!lead) throw new AppError('Lead not found.', 404);
  if (!(await canAccessLeadRecord(req.user, lead))) {
    throw new AppError('You do not have permission to view assignment history for this lead.', 403);
  }

  const historyDocs = await LeadAssignmentHistory.find({ lead_id: lead._id })
    .sort({ reassigned_at: -1 })
    .populate('previous_owner_id', 'first_name last_name role')
    .populate('new_owner_id', 'first_name last_name role')
    .populate('reassigned_by', 'first_name last_name role')
    .lean();

  return sendSuccess(res, {
    lead_id: String(lead._id),
    lead_code: lead.lead_code,
    company_name: lead.company_name,
    assignment_status: lead.assignment_status || (lead.assigned_to ? 'ASSIGNED' : 'UNASSIGNED'),
    items: historyDocs.map((h) => ({
      id: String(h._id),
      lead_id: String(h.lead_id),
      previous_owner_id: h.previous_owner_id ? String(h.previous_owner_id._id) : null,
      previous_owner_name: h.previous_owner_id
        ? `${h.previous_owner_id.first_name} ${h.previous_owner_id.last_name}`
        : null,
      new_owner_id: h.new_owner_id ? String(h.new_owner_id._id) : null,
      new_owner_name: h.new_owner_id
        ? `${h.new_owner_id.first_name} ${h.new_owner_id.last_name}`
        : 'Unknown',
      reassigned_by_name: h.reassigned_by
        ? `${h.reassigned_by.first_name} ${h.reassigned_by.last_name}`
        : 'System',
      action_type: h.action_type || (h.previous_owner_id ? 'REASSIGNED' : 'ASSIGNED'),
      reason: h.reason,
      batch_id: h.batch_id || null,
      reassigned_at: h.reassigned_at,
    })),
  });
});

export const getLeadAssignmentReports = asyncHandler(async (req, res) => {
  const data = await getAssignmentReports(req.user, req.query);
  return sendSuccess(res, data, {
    pagination: {
      total: data.total,
      page: data.page,
      limit: data.limit,
      totalPages: data.totalPages,
    },
  });
});

export const exportLeadsCsv = asyncHandler(async (req, res) => {
  const { query, hasFilters } = await buildLeadFilterQuery(req);
  const { sortField, sortDir } = resolveLeadSort(req);

  const docs = await Lead.find(query)
    .sort({ [sortField]: sortDir, created_at: -1 })
    .populate('assigned_to', 'first_name last_name')
    .lean();

  const headers = [
    'Lead ID',
    'First Name',
    'Last Name',
    'Company',
    'Email',
    'Phone',
    'Source',
    'Status',
    'Priority',
    'Lead Score',
    'Score Tier',
    'Tags / Labels',
    'Estimated Budget (INR)',
    'Currency',
    'Service',
    'Assignment Status',
    'Owner',
    'Assigned At',
    'Created At',
  ];

  const rows = docs.map((l) => {
    const tagNames =
      Array.isArray(l.labels) && l.labels.length > 0
        ? l.labels.map((item) => item.name).filter(Boolean)
        : Array.isArray(l.tags)
          ? l.tags.filter(Boolean)
          : [];
    return [
      l.lead_code,
      l.first_name,
      l.last_name,
      l.company_name,
      l.email,
      l.phone,
      l.lead_source,
      l.lead_status,
      l.priority,
      l.lead_score,
      l.score_tier,
      tagNames.join('; '),
      l.estimated_budget,
      l.currency || 'INR',
      l.interested_service,
      l.assignment_status || (l.assigned_to ? 'ASSIGNED' : 'UNASSIGNED'),
      l.assigned_to ? `${l.assigned_to.first_name} ${l.assigned_to.last_name}` : 'Unassigned',
      l.assigned_at?.toISOString?.() || '',
      l.created_at?.toISOString?.() || '',
    ];
  });

  const filename = hasFilters ? 'sosapient_filtered_leads.csv' : 'sosapient_leads.csv';
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  return res.send(buildCsvDocument(headers, rows));
});

export const listLeadLabels = asyncHandler(async (req, res) => {
  const [workspaceLabels, scopeFilter] = await Promise.all([
    getWorkspaceLeadLabels(),
    buildLeadScopeFilter(req.user),
  ]);

  const usageAgg = await Lead.aggregate([
    { $match: scopeFilter },
    { $unwind: '$tags' },
    { $group: { _id: { $toLower: '$tags' }, count: { $sum: 1 } } },
  ]);

  const usageMap = new Map(usageAgg.map((r) => [String(r._id || ''), r.count]));

  const items = workspaceLabels.map((lbl) => ({
    ...lbl,
    usage_count: usageMap.get(lbl.name.toLowerCase()) || 0,
  }));

  return sendSuccess(res, { items, colors: LEAD_LABEL_COLOR_VALUES });
});

export const createLeadLabel = asyncHandler(async (req, res) => {
  const { name, color } = req.body;
  const existingLabels = await getWorkspaceLeadLabels();

  const duplicate = existingLabels.find((l) => l.name.toLowerCase() === name.toLowerCase());
  if (duplicate) {
    throw new AppError(`A label named "${duplicate.name}" already exists.`, 409);
  }

  const created = {
    id: `lbl_${crypto.randomBytes(5).toString('hex')}`,
    name,
    color: sanitizeLabelColor(color),
  };

  const nextLabels = [...existingLabels, created];
  await saveWorkspaceLeadLabels(nextLabels, req.user._id);

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'CREATE_LEAD_LABEL',
    module: 'Leads',
    recordId: created.id,
    newValue: created,
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, { item: created, items: nextLabels }, { statusCode: 201 });
});

export const updateLeadLabel = asyncHandler(async (req, res) => {
  const { labelId } = req.params;
  const { name, color } = req.body;
  const existingLabels = await getWorkspaceLeadLabels();
  const idx = existingLabels.findIndex((l) => l.id === labelId);
  if (idx === -1) {
    throw new AppError('Lead label not found.', 404);
  }

  const prev = existingLabels[idx];
  const nextName = name !== undefined ? name : prev.name;
  const nextColor = color !== undefined ? sanitizeLabelColor(color) : prev.color;

  const duplicate = existingLabels.find(
    (l, i) => i !== idx && l.name.toLowerCase() === nextName.toLowerCase()
  );
  if (duplicate) {
    throw new AppError(`Another label named "${duplicate.name}" already exists.`, 409);
  }

  const updated = { ...prev, name: nextName, color: nextColor };
  const nextLabels = [...existingLabels];
  nextLabels[idx] = updated;
  await saveWorkspaceLeadLabels(nextLabels, req.user._id);

  // Cascade renamed / recolored label across existing leads so table & details stay consistent
  const matchRegex = new RegExp(`^${escapeRegex(prev.name)}$`, 'i');
  const affectedLeads = await Lead.find({
    is_deleted: false,
    $or: [{ tags: matchRegex }, { 'labels.name': matchRegex }],
  });

  for (const lead of affectedLeads) {
    const merged = new Map();
    const currentLabels =
      Array.isArray(lead.labels) && lead.labels.length > 0
        ? lead.labels
        : (lead.tags || []).map((t) => ({ name: t, color: 'indigo' }));

    for (const item of currentLabels) {
      if (item.name.toLowerCase() === prev.name.toLowerCase()) {
        merged.set(nextName.toLowerCase(), { name: nextName, color: nextColor });
      } else {
        merged.set(item.name.toLowerCase(), {
          name: item.name,
          color: sanitizeLabelColor(item.color),
        });
      }
    }
    const synced = Array.from(merged.values());
    lead.labels = synced;
    lead.tags = synced.map((l) => l.name);
    await lead.save();
  }

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'UPDATE_LEAD_LABEL',
    module: 'Leads',
    recordId: labelId,
    previousValue: prev,
    newValue: { ...updated, cascadedLeads: affectedLeads.length },
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, {
    item: updated,
    items: nextLabels,
    cascadedLeads: affectedLeads.length,
  });
});

export const deleteLeadLabel = asyncHandler(async (req, res) => {
  const { labelId } = req.params;
  const removeFromLeads = String(req.query.removeFromLeads ?? 'true') !== 'false';
  const existingLabels = await getWorkspaceLeadLabels();
  const target = existingLabels.find((l) => l.id === labelId);
  if (!target) {
    throw new AppError('Lead label not found.', 404);
  }

  const nextLabels = existingLabels.filter((l) => l.id !== labelId);
  await saveWorkspaceLeadLabels(nextLabels, req.user._id);

  let updatedLeadsCount = 0;
  if (removeFromLeads) {
    const matchRegex = new RegExp(`^${escapeRegex(target.name)}$`, 'i');
    const affectedLeads = await Lead.find({
      is_deleted: false,
      $or: [{ tags: matchRegex }, { 'labels.name': matchRegex }],
    });
    for (const lead of affectedLeads) {
      const remaining = (lead.labels || []).filter(
        (item) => item.name.toLowerCase() !== target.name.toLowerCase()
      );
      const remainingTags = (lead.tags || []).filter(
        (t) => String(t).toLowerCase() !== target.name.toLowerCase()
      );
      lead.labels = remaining;
      lead.tags = remaining.length > 0 ? remaining.map((l) => l.name) : remainingTags;
      await lead.save();
    }
    updatedLeadsCount = affectedLeads.length;
  }

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'DELETE_LEAD_LABEL',
    module: 'Leads',
    recordId: labelId,
    previousValue: target,
    newValue: { removedFromLeads: updatedLeadsCount },
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, {
    deleted: target,
    items: nextLabels,
    updatedLeadsCount,
  });
});

export const updateLeadTags = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid lead ID.', 400);
  }
  const existing = await Lead.findOne({ _id: req.params.id, is_deleted: false });
  if (!existing) throw new AppError('Lead not found.', 404);
  if (!(await canAccessLeadRecord(req.user, existing))) {
    throw new AppError('You do not have permission to update tags for this lead.', 403);
  }

  const workspaceLabels = await getWorkspaceLeadLabels();
  const workspaceColorMap = buildWorkspaceColorMap(workspaceLabels);
  const { labels, tags } = normalizeLeadLabelsInput(req.body.labels, [], workspaceColorMap);

  const prevTags = existing.tags || [];
  existing.labels = labels;
  existing.tags = tags;
  existing.updated_by = req.user._id;
  await existing.save();

  let updatedWorkspaceLabels = workspaceLabels;
  if (req.body.saveToWorkspace !== false) {
    const nextWorkspace = [...workspaceLabels];
    let changed = false;
    for (const lbl of labels) {
      if (!nextWorkspace.some((w) => w.name.toLowerCase() === lbl.name.toLowerCase())) {
        nextWorkspace.push({
          id: `lbl_${crypto.randomBytes(5).toString('hex')}`,
          name: lbl.name,
          color: lbl.color,
        });
        changed = true;
      }
    }
    if (changed) {
      updatedWorkspaceLabels = await saveWorkspaceLeadLabels(nextWorkspace, req.user._id);
    }
  }

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'UPDATE_LEAD_TAGS',
    module: 'Leads',
    recordId: existing._id,
    previousValue: { tags: prevTags },
    newValue: { tags },
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, {
    id: String(existing._id),
    labels,
    tags,
    workspaceLabels: updatedWorkspaceLabels,
  });
});

function parseMappingParam(rawMapping) {
  if (!rawMapping) return null;
  if (typeof rawMapping === 'object' && !Array.isArray(rawMapping)) return rawMapping;
  if (typeof rawMapping === 'string') {
    try {
      const parsed = JSON.parse(rawMapping);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

export const previewLeadImport = asyncHandler(async (req, res) => {
  const sheetName = String(req.body?.sheetName || req.query?.sheetName || '').trim();
  const duplicateStrategy = String(req.body?.duplicateStrategy || 'skip').trim();
  const customMapping = parseMappingParam(req.body?.mapping);

  const parsed = req.file
    ? parseUploadedLeadFile(req.file, sheetName)
    : parseRawLeadRecords(req.body?.leads || req.body?.records);

  const evaluation = await evaluateImportRecords({
    parsed,
    customMapping,
    duplicateStrategy,
  });

  const PREVIEW_LIMIT = 200;
  const previewRows = evaluation.evaluatedRows.slice(0, PREVIEW_LIMIT).map((row) => ({
    rowNumber: row.rowNumber,
    displayName: row.displayName,
    leadName: row.displayName,
    company_name: row.data.company_name,
    category: row.data.industry,
    phone: row.data.phone,
    email: row.data.email,
    website: row.data.website,
    address: row.data.address,
    city: row.data.city,
    lead_status: 'New',
    importStatus: row.importStatus,
    duplicateType: row.duplicateType,
    duplicateMatch: row.duplicateMatch,
    reason: row.reason,
  }));

  return sendSuccess(res, {
    fileName: evaluation.fileName,
    fileType: evaluation.fileType,
    fileSize: evaluation.fileSize,
    sheets: evaluation.sheets,
    selectedSheet: evaluation.selectedSheet,
    headers: evaluation.headers,
    mapping: evaluation.mapping,
    targetFields: evaluation.targetFields,
    duplicateStrategy: evaluation.duplicateStrategy,
    summary: evaluation.summary,
    previewRows,
    isPreviewTruncated: evaluation.evaluatedRows.length > PREVIEW_LIMIT,
    previewLimit: PREVIEW_LIMIT,
  });
});

export const importLeads = asyncHandler(async (req, res) => {
  const sheetName = String(req.body?.sheetName || req.query?.sheetName || '').trim();
  const duplicateStrategy = String(req.body?.duplicateStrategy || 'skip').trim();
  const customMapping = parseMappingParam(req.body?.mapping);

  const parsed = req.file
    ? parseUploadedLeadFile(req.file, sheetName)
    : parseRawLeadRecords(req.body?.leads || req.body?.records);

  const result = await executeLeadImport({
    parsed,
    customMapping,
    duplicateStrategy,
    user: req.user,
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, result, { statusCode: 201 });
});

export const createLead = asyncHandler(async (req, res) => {
  const d = req.body;
  const user = req.user;

  const duplicate = await Lead.findOne({
    is_deleted: false,
    email: d.email.toLowerCase(),
    company_name: new RegExp(`^${escapeRegex(d.company_name)}$`, 'i'),
  })
    .select('lead_code company_name')
    .lean();

  if (duplicate && !d.allowDuplicate) {
    throw new AppError(
      `Duplicate lead detected (${duplicate.lead_code} for ${duplicate.company_name}).`,
      409
    );
  }

  let ownerId = null;
  if (user.role === 'Sales Executive') {
    ownerId = user._id;
  } else if (d.assigned_to && user.permissions.includes('leads:assign')) {
    const { user: targetExec } = await resolveEligibleSalesExecutive(user, d.assigned_to);
    ownerId = targetExec._id;
  }

  const ownerDoc = ownerId ? await User.findById(ownerId).select('manager_id').lean() : null;
  const managerId = ownerDoc?.manager_id || (user.role === 'Manager' ? user._id : null);
  const count = await Lead.countDocuments();
  const leadCode = `LD-${3001 + count + Math.floor(Math.random() * 90)}`;
  const now = new Date();

  const workspaceLabels = await getWorkspaceLeadLabels();
  const workspaceColorMap = buildWorkspaceColorMap(workspaceLabels);
  const { labels: normalizedLabels, tags: normalizedTags } = normalizeLeadLabelsInput(
    d.labels,
    d.tags,
    workspaceColorMap
  );

  const created = await Lead.create({
    ...d,
    currency: d.currency || 'INR',
    lead_code: leadCode,
    email: d.email.toLowerCase(),
    tags: normalizedTags,
    labels: normalizedLabels,
    assigned_to: ownerId,
    assigned_manager: managerId,
    assigned_by: ownerId ? user._id : null,
    assigned_at: ownerId ? now : null,
    assignment_status: ownerId ? 'ASSIGNED' : 'UNASSIGNED',
    created_by: user._id,
    updated_by: user._id,
  });

  if (ownerId) {
    await LeadAssignmentHistory.create({
      lead_id: created._id,
      previous_owner_id: null,
      new_owner_id: ownerId,
      reassigned_by: user._id,
      action_type: 'ASSIGNED',
      assignment_status: 'ASSIGNED',
      reason: 'Initial lead assignment',
      reassigned_at: now,
    });

    if (String(ownerId) !== user.id) {
      await createNotification({
        userId: ownerId,
        actorId: user._id,
        actorName: `${user.first_name} ${user.last_name}`.trim(),
        eventType: 'LEAD_ASSIGNED',
        title: 'New Lead Assigned',
        message: `${user.first_name} ${user.last_name} assigned ${d.first_name} ${d.last_name} (${d.company_name}) to you.`,
        type: 'info',
        entityType: 'lead',
        entityId: created._id,
        metadata: {
          leadId: String(created._id),
          leadCode,
          leadName: `${d.first_name} ${d.last_name}`.trim(),
          companyName: d.company_name,
          newStatus: created.lead_status,
          action: 'Lead Assigned',
        },
      });
    }
  }

  await writeAuditLog({
    userId: user._id,
    userName: `${user.first_name} ${user.last_name}`,
    userRole: user.role,
    action: 'CREATE_LEAD',
    module: 'Leads',
    recordId: created._id,
    newValue: {
      lead_code: leadCode,
      company_name: d.company_name,
      assigned_to: ownerId ? String(ownerId) : null,
      assignment_status: created.assignment_status,
      currency: created.currency,
    },
    ipAddress: req.ip || '',
  });

  const scored = await scoreSingleLead(created._id);
  const finalLead = scored?.lead || created;
  fireAiAutomationEvent({
    trigger: 'lead_created',
    targetType: 'lead',
    targetRecord: finalLead,
    user,
  }).catch(() => {});
  if (ownerId) {
    fireAiAutomationEvent({
      trigger: 'lead_assigned',
      targetType: 'lead',
      targetRecord: finalLead,
      user,
    }).catch(() => {});
  }
  await handleLeadStageSequenceTransition({
    lead: finalLead,
    previousStage: null,
    nextStage: finalLead.lead_status,
    actorUser: user,
  }).catch(() => {});
  return sendSuccess(res, finalLead.toJSON(), { statusCode: 201 });
});

export const getLeadDetail = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid lead ID.', 400);
  }
  const lead = await Lead.findOne({ _id: req.params.id, is_deleted: false })
    .populate('assigned_to', 'first_name last_name avatar_color')
    .populate('assigned_manager', 'first_name last_name')
    .populate('assigned_by', 'first_name last_name')
    .lean();

  if (!lead) throw new AppError('Lead not found.', 404);
  if (!(await canAccessLeadRecord(req.user, lead))) {
    throw new AppError('You do not have permission to view this lead.', 403);
  }

  const [historyDocs, activityDocs, dealDocs, customerDoc, emailDocs, scoringConfig, workspaceLabels] =
    await Promise.all([
      LeadAssignmentHistory.find({ lead_id: lead._id })
        .sort({ reassigned_at: -1 })
        .populate('previous_owner_id', 'first_name last_name')
        .populate('new_owner_id', 'first_name last_name')
        .populate('reassigned_by', 'first_name last_name')
        .lean(),
      Activity.find({ lead_id: lead._id })
        .sort({ due_date: -1 })
        .populate('assigned_to', 'first_name last_name')
        .lean(),
      Deal.find({ lead_id: lead._id, is_deleted: false })
        .select('deal_code deal_title deal_value currency pipeline_stage deal_status expected_closing_date')
        .lean(),
      lead.customer_id
        ? Customer.findById(lead.customer_id)
            .select('customer_code company_name primary_contact_name primary_email')
            .lean()
        : null,
      EmailLog.find({ lead_id: lead._id })
        .sort({ sent_at: -1 })
        .populate('sent_by', 'first_name last_name avatar_color')
        .lean(),
      getScoringConfig(),
      getWorkspaceLeadLabels(),
    ]);

  const workspaceColorMap = buildWorkspaceColorMap(workspaceLabels);
  const engagementMetrics = calculateEngagementMetricsFromRecords(lead, emailDocs, activityDocs);

  return sendSuccess(res, {
    ...formatLeadItem(lead, workspaceColorMap),
    engagement_score: engagementMetrics.engagement_score,
    engagementMetrics,
    scoreBreakdown: lead.score_breakdown || [],
    scoringConfig,
    assignmentHistory: historyDocs.map((h) => ({
      id: String(h._id),
      lead_id: String(h.lead_id),
      previous_owner_id: h.previous_owner_id ? String(h.previous_owner_id._id) : null,
      new_owner_id: h.new_owner_id ? String(h.new_owner_id._id) : null,
      previous_owner_name: h.previous_owner_id
        ? `${h.previous_owner_id.first_name} ${h.previous_owner_id.last_name}`
        : null,
      new_owner_name: h.new_owner_id
        ? `${h.new_owner_id.first_name} ${h.new_owner_id.last_name}`
        : 'Unknown',
      reassigned_by_name: h.reassigned_by
        ? `${h.reassigned_by.first_name} ${h.reassigned_by.last_name}`
        : 'System',
      action_type: h.action_type || (h.previous_owner_id ? 'REASSIGNED' : 'ASSIGNED'),
      reason: h.reason,
      reassigned_at: h.reassigned_at,
    })),
    activities: activityDocs.map((a) => ({
      ...a,
      id: String(a._id),
      _id: undefined,
      owner_name: a.assigned_to ? `${a.assigned_to.first_name} ${a.assigned_to.last_name}` : '',
    })),
    relatedDeals: dealDocs.map((d) => ({ ...d, id: String(d._id), _id: undefined })),
    customer: customerDoc ? { ...customerDoc, id: String(customerDoc._id), _id: undefined } : null,
    emailLogs: emailDocs.map((e) => ({
      ...e,
      id: String(e._id),
      _id: undefined,
      sent_by_name: e.sent_by ? `${e.sent_by.first_name} ${e.sent_by.last_name}` : 'System',
      sent_by_color: e.sent_by?.avatar_color || '#635BDB',
    })),
  });
});

export const updateLead = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid lead ID.', 400);
  }
  const existing = await Lead.findOne({ _id: req.params.id, is_deleted: false });
  if (!existing) throw new AppError('Lead not found.', 404);
  if (!(await canAccessLeadRecord(req.user, existing))) {
    throw new AppError('You do not have permission to edit this lead.', 403);
  }

  const user = req.user;
  const body = req.body;
  const previousOwner = existing.assigned_to ? String(existing.assigned_to) : null;
  const ownerChanged =
    typeof body.assigned_to === 'string' &&
    body.assigned_to.length > 0 &&
    body.assigned_to !== previousOwner;

  const now = new Date();
  let actionType = 'ASSIGNED';

  if (ownerChanged) {
    if (!user.permissions.includes('leads:assign')) {
      throw new AppError('You do not have permission to reassign leads.', 403);
    }
    const { user: targetUser } = await resolveEligibleSalesExecutive(user, body.assigned_to);
    actionType = previousOwner ? 'REASSIGNED' : 'ASSIGNED';
    existing.assigned_to = targetUser._id;
    existing.assigned_manager =
      targetUser.manager_id || (user.role === 'Manager' ? user._id : existing.assigned_manager);
    existing.assigned_by = user._id;
    existing.assigned_at = now;
    existing.assignment_status = actionType;
  }

  const prevStatus = existing.lead_status;
  const prevBudget = Number(existing.estimated_budget || 0);
  const updatableFields = [
    'first_name',
    'last_name',
    'company_name',
    'email',
    'phone',
    'alternate_phone',
    'website',
    'industry',
    'designation',
    'country',
    'state',
    'city',
    'address',
    'lead_source',
    'lead_status',
    'priority',
    'estimated_budget',
    'currency',
    'interested_service',
    'expected_closing_date',
    'description',
    'next_follow_up_date',
    'tags',
  ];

  for (const field of updatableFields) {
    if (body[field] !== undefined) {
      existing[field] = field === 'email' ? String(body[field]).toLowerCase() : body[field];
    }
  }
  if (body.labels !== undefined || body.tags !== undefined) {
    const workspaceLabels = await getWorkspaceLeadLabels();
    const workspaceColorMap = buildWorkspaceColorMap(workspaceLabels);
    const { labels: normalizedLabels, tags: normalizedTags } = normalizeLeadLabelsInput(
      body.labels,
      body.tags,
      workspaceColorMap
    );
    existing.labels = normalizedLabels;
    existing.tags = normalizedTags;
  }
  existing.updated_by = user._id;
  await existing.save();

  const actorFullName = `${user.first_name} ${user.last_name}`.trim();
  const leadFullName = `${existing.first_name} ${existing.last_name}`.trim();

  if (ownerChanged) {
    await LeadAssignmentHistory.create({
      lead_id: existing._id,
      previous_owner_id: previousOwner,
      new_owner_id: existing.assigned_to,
      reassigned_by: user._id,
      action_type: actionType,
      assignment_status: actionType,
      reason:
        body.reassign_reason ||
        (actionType === 'REASSIGNED' ? 'Owner reassigned' : 'Assigned to Sales Executive'),
      reassigned_at: now,
    });

    await createNotification({
      userId: existing.assigned_to,
      actorId: user._id,
      actorName: actorFullName,
      eventType: actionType === 'REASSIGNED' ? 'LEAD_REASSIGNED' : 'LEAD_ASSIGNED',
      title: actionType === 'REASSIGNED' ? 'Lead Reassigned to You' : 'New Lead Assigned',
      message: `${leadFullName} (${existing.company_name}) was assigned to you by ${actorFullName}.`,
      type: 'info',
      entityType: 'lead',
      entityId: existing._id,
      metadata: {
        leadId: String(existing._id),
        leadCode: existing.lead_code,
        leadName: leadFullName,
        companyName: existing.company_name,
        action: actionType === 'REASSIGNED' ? 'Lead Reassigned' : 'Lead Assigned',
      },
    });

    await notifyAdminsCrmActivity({
      actor: user,
      excludeActor: user.role === 'Admin',
      eventType: actionType === 'REASSIGNED' ? 'LEAD_REASSIGNED' : 'LEAD_ASSIGNED',
      title:
        actionType === 'REASSIGNED'
          ? `Lead Reassigned · ${leadFullName}`
          : `Lead Assigned · ${leadFullName}`,
      message: `${actorFullName} (${user.role}) ${
        actionType === 'REASSIGNED' ? 'reassigned' : 'assigned'
      } ${leadFullName} (${existing.company_name}).`,
      type: 'info',
      entityType: 'lead',
      entityId: existing._id,
      metadata: {
        leadId: String(existing._id),
        leadCode: existing.lead_code,
        leadName: leadFullName,
        companyName: existing.company_name,
        previousOwnerId: previousOwner,
        newOwnerId: String(existing.assigned_to),
        action: actionType === 'REASSIGNED' ? 'Lead Reassigned' : 'Lead Assigned',
        timestamp: now.toISOString(),
      },
    });
  }

  if (prevStatus !== existing.lead_status) {
    const nextStatus = existing.lead_status;
    const isLost = nextStatus === 'Lost';
    const isConverted = nextStatus === 'Converted';
    const eventType = isLost
      ? 'LEAD_LOST'
      : isConverted
        ? 'LEAD_CONVERTED'
        : 'LEAD_STATUS_CHANGED';
    const priority =
      isLost || isConverted || ['Qualified', 'Negotiation'].includes(nextStatus)
        ? 'high'
        : 'normal';
    const type = isLost ? 'alert' : isConverted ? 'success' : 'info';

    await notifyAdminsCrmActivity({
      actor: user,
      excludeActor: user.role === 'Admin',
      eventType,
      priority,
      type,
      title: isLost
        ? `Lead Marked Lost · ${leadFullName}`
        : isConverted
          ? `Lead Converted · ${leadFullName}`
          : `Lead Status Updated · ${leadFullName}`,
      message: `${actorFullName} (${user.role}) updated ${leadFullName} (${existing.company_name}) from ${prevStatus} to ${nextStatus}.`,
      entityType: 'lead',
      entityId: existing._id,
      dedupeKeyPrefix: isConverted ? `lead_converted:${existing._id}` : '',
      metadata: {
        leadId: String(existing._id),
        leadCode: existing.lead_code,
        leadName: leadFullName,
        companyName: existing.company_name,
        previousStatus: prevStatus,
        newStatus: nextStatus,
        action: isLost ? 'Lead Marked Lost' : isConverted ? 'Lead Converted' : 'Status Updated',
        salesExecutiveId: user.id,
        salesExecutiveName: actorFullName,
        salesExecutiveRole: user.role,
        timestamp: now.toISOString(),
      },
    });
  } else if (
    body.estimated_budget !== undefined &&
    Number(existing.estimated_budget || 0) !== prevBudget
  ) {
    await notifyAdminsCrmActivity({
      actor: user,
      excludeActor: user.role === 'Admin',
      eventType: 'LEAD_UPDATED',
      priority: 'normal',
      type: 'info',
      title: `Lead Value Updated · ${leadFullName}`,
      message: `${actorFullName} (${user.role}) updated estimated budget for ${leadFullName} (${existing.company_name}) from ${formatINR(prevBudget)} to ${formatINR(existing.estimated_budget)}.`,
      entityType: 'lead',
      entityId: existing._id,
      metadata: {
        leadId: String(existing._id),
        leadCode: existing.lead_code,
        leadName: leadFullName,
        companyName: existing.company_name,
        previousBudget: prevBudget,
        newBudget: Number(existing.estimated_budget || 0),
        action: 'Budget Updated',
        timestamp: now.toISOString(),
      },
    });
  }

  await writeAuditLog({
    userId: user._id,
    userName: `${user.first_name} ${user.last_name}`,
    userRole: user.role,
    action: ownerChanged ? 'REASSIGN_LEAD' : 'UPDATE_LEAD',
    module: 'Leads',
    recordId: existing._id,
    previousValue: { lead_status: prevStatus, assigned_to: previousOwner },
    newValue: {
      lead_status: existing.lead_status,
      assigned_to: existing.assigned_to ? String(existing.assigned_to) : null,
    },
    ipAddress: req.ip || '',
  });

  const scored = await scoreSingleLead(existing._id);
  const finalLead = scored?.lead || existing;
  if (ownerChanged) {
    fireAiAutomationEvent({
      trigger: 'lead_assigned',
      targetType: 'lead',
      targetRecord: finalLead,
      user,
    }).catch(() => {});
  }
  if (prevStatus !== existing.lead_status) {
    fireAiAutomationEvent({
      trigger: 'lead_status_changed',
      targetType: 'lead',
      targetRecord: finalLead,
      user,
    }).catch(() => {});
    await handleLeadStageSequenceTransition({
      lead: finalLead,
      previousStage: prevStatus,
      nextStage: existing.lead_status,
      actorUser: user,
    }).catch(() => {});
  }
  return sendSuccess(res, finalLead.toJSON());
});

export const rescoreLead = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid lead ID.', 400);
  }
  const existing = await Lead.findOne({ _id: req.params.id, is_deleted: false });
  if (!existing) throw new AppError('Lead not found.', 404);
  if (!(await canAccessLeadRecord(req.user, existing))) {
    throw new AppError('You do not have permission to score this lead.', 403);
  }

  const evaluation = await scoreSingleLead(existing._id);
  return sendSuccess(res, {
    lead_score: evaluation.score,
    score_tier: evaluation.tier,
    engagement_score:
      evaluation.engagementMetrics?.engagement_score ?? evaluation.lead.engagement_score ?? 0,
    engagementMetrics: evaluation.engagementMetrics,
    priority: evaluation.lead.priority,
    last_scored_at: evaluation.lead.last_scored_at,
    scoreBreakdown: evaluation.breakdown,
    scoringConfig: evaluation.config,
  });
});

export const predictLeadConversion = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid lead ID.', 400);
  }
  const existing = await Lead.findOne({ _id: req.params.id, is_deleted: false });
  if (!existing) throw new AppError('Lead not found.', 404);
  if (!(await canAccessLeadRecord(req.user, existing))) {
    throw new AppError('You do not have permission to predict conversion for this lead.', 403);
  }

  const result = await predictLeadConversionWithAi(existing._id, req.user, req.ip || '');
  return sendSuccess(res, result);
});

export const predictLeadsConversionBatch = asyncHandler(async (req, res) => {
  const { leadIds } = req.body;
  const uniqueIds = [...new Set(leadIds)].filter((id) => mongoose.isValidObjectId(id));
  if (uniqueIds.length === 0) {
    throw new AppError('Provide at least one valid lead ID.', 400);
  }

  const leads = await Lead.find({ _id: { $in: uniqueIds }, is_deleted: false });
  const authorized = [];
  for (const lead of leads) {
    if (await canAccessLeadRecord(req.user, lead)) {
      authorized.push(lead);
    }
  }

  if (authorized.length === 0) {
    throw new AppError('No authorized leads found for AI prediction.', 403);
  }

  const items = [];
  const errors = [];

  for (const lead of authorized) {
    try {
      const resItem = await predictLeadConversionWithAi(lead._id, req.user, req.ip || '');
      items.push(resItem);
    } catch (err) {
      if (err?.code === 'AI_KEY_MISSING' || err?.statusCode === 503 || err?.statusCode === 429) {
        throw err;
      }
      errors.push({ lead_id: String(lead._id), error: err?.message || 'Prediction failed' });
    }
  }

  return sendSuccess(res, {
    succeeded: items.length,
    failed: errors.length,
    items,
    errors,
  });
});

export const addLeadNote = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid lead ID.', 400);
  }
  const existing = await Lead.findOne({ _id: req.params.id, is_deleted: false });
  if (!existing) throw new AppError('Lead not found.', 404);
  if (!(await canAccessLeadRecord(req.user, existing))) {
    throw new AppError('Access denied.', 403);
  }

  const note = {
    id: `note_${crypto.randomBytes(6).toString('hex')}`,
    text: req.body.text,
    author: `${req.user.first_name} ${req.user.last_name}`,
    created_at: new Date().toISOString(),
  };

  existing.notes.unshift(note);
  existing.updated_by = req.user._id;
  await existing.save();

  return sendSuccess(res, note, { statusCode: 201 });
});

export const convertLeadToDeal = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid lead ID.', 400);
  }
  const lead = await Lead.findOne({ _id: req.params.id, is_deleted: false });
  if (!lead) throw new AppError('Lead not found.', 404);
  if (!(await canAccessLeadRecord(req.user, lead))) {
    throw new AppError('You do not have permission to convert this lead.', 403);
  }
  if (lead.lead_status === 'Converted' || lead.converted_deal_id) {
    throw new AppError('This lead has already been converted into a deal.', 409);
  }

  // Secondary database guard preventing duplicate deals for the same lead
  const existingDealForLead = await Deal.findOne({ lead_id: lead._id, is_deleted: false })
    .select('_id deal_code')
    .lean();
  if (existingDealForLead) {
    throw new AppError(
      `A deal (${existingDealForLead.deal_code}) already exists for this lead.`,
      409
    );
  }

  const user = req.user;
  const normalizedCompany = lead.company_name.trim().toLowerCase();
  const normalizedEmail = lead.email.trim().toLowerCase();

  let customer = await Customer.findOne({
    normalized_company: normalizedCompany,
    primary_email: normalizedEmail,
  });
  const reusedExistingCustomer = Boolean(customer);

  if (!customer) {
    const custCount = await Customer.countDocuments();
    const estimatedVal = req.body.deal_value ?? lead.estimated_budget ?? 0;
    customer = await Customer.create({
      customer_code: `CUS-${2001 + custCount + Math.floor(Math.random() * 90)}`,
      company_name: lead.company_name,
      normalized_company: normalizedCompany,
      primary_contact_name: `${lead.first_name} ${lead.last_name}`,
      primary_email: normalizedEmail,
      phone: lead.phone,
      industry: lead.industry,
      website: lead.website,
      city: lead.city,
      country: lead.country,
      account_tier: estimatedVal >= 150000 ? 'Enterprise' : 'Mid-Market',
      account_status: 'Active',
      owner_id: lead.assigned_to || user._id,
      assigned_manager: lead.assigned_manager || user.manager_id,
      contacts: [
        {
          id: `ctc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          name: `${lead.first_name} ${lead.last_name}`,
          email: normalizedEmail,
          phone: lead.phone || '',
          role: lead.designation || 'Decision Maker',
          is_primary: true,
        },
      ],
      created_from_lead_id: lead._id,
    });
  }

  const dealCount = await Deal.countDocuments();
  const dealCode = `DL-${4001 + dealCount + Math.floor(Math.random() * 90)}`;
  const pipelineStage = req.body.pipeline_stage || 'Qualification';
  const now = new Date();

  const deal = await Deal.create({
    deal_code: dealCode,
    deal_title:
      req.body.deal_title ||
      `${lead.company_name} — ${lead.interested_service || 'Enterprise Deal'}`,
    lead_id: lead._id,
    customer_id: customer._id,
    company_name: customer.company_name,
    contact_person: `${lead.first_name} ${lead.last_name}`,
    deal_value: req.body.deal_value ?? lead.estimated_budget ?? 0,
    currency: lead.currency || 'INR',
    pipeline_stage: pipelineStage,
    deal_status: 'Open',
    health_status: 'On Track',
    probability: 30,
    expected_closing_date: req.body.expected_closing_date || lead.expected_closing_date || '',
    assigned_to: lead.assigned_to || user._id,
    assigned_manager: lead.assigned_manager || user.manager_id,
    product_service: lead.interested_service || 'Enterprise Suite',
    lead_source: lead.lead_source || '',
    priority: lead.priority,
    description: lead.description,
    created_by: user._id,
    updated_by: user._id,
  });

  await DealStageHistory.create({
    deal_id: deal._id,
    from_stage: null,
    to_stage: pipelineStage,
    changed_by: user._id,
  });

  // Preserve lead record and all assignment history while marking Converted
  const updatedLead = await Lead.findOneAndUpdate(
    { _id: lead._id, is_deleted: false, converted_deal_id: null },
    {
      $set: {
        lead_status: 'Converted',
        customer_id: customer._id,
        converted_deal_id: deal._id,
        converted_at: now,
        updated_by: user._id,
      },
    },
    { new: true }
  );

  if (!updatedLead) {
    // Roll back deal if concurrent conversion beat this request
    await Deal.deleteOne({ _id: deal._id });
    throw new AppError('This lead has already been converted into a deal.', 409);
  }

  const actorFullName = `${user.first_name} ${user.last_name}`.trim();
  const leadFullName = `${lead.first_name} ${lead.last_name}`.trim();

  await notifyAdminsCrmActivity({
    actor: user,
    excludeActor: user.role === 'Admin',
    eventType: 'LEAD_CONVERTED',
    priority: 'high',
    type: 'success',
    title: `Lead Converted to Deal · ${leadFullName}`,
    message: `${actorFullName} (${user.role}) converted ${leadFullName} (${lead.company_name}) into Deal ${dealCode} (${formatINR(deal.deal_value)}).`,
    entityType: 'lead',
    entityId: lead._id,
    dedupeKeyPrefix: `lead_converted:${lead._id}`,
    metadata: {
      leadId: String(lead._id),
      leadCode: lead.lead_code,
      leadName: leadFullName,
      companyName: lead.company_name,
      previousStatus: lead.lead_status,
      newStatus: 'Converted',
      dealId: String(deal._id),
      dealCode,
      dealValue: Number(deal.deal_value || 0),
      currency: deal.currency || 'INR',
      action: 'Lead Converted',
      salesExecutiveId: user.id,
      salesExecutiveName: actorFullName,
      salesExecutiveRole: user.role,
      timestamp: now.toISOString(),
    },
  });

  await writeAuditLog({
    userId: user._id,
    userName: `${user.first_name} ${user.last_name}`,
    userRole: user.role,
    action: 'CONVERT_LEAD_TO_DEAL',
    module: 'Leads',
    recordId: lead._id,
    newValue: {
      dealId: String(deal._id),
      dealCode,
      dealValue: deal.deal_value,
      currency: deal.currency,
      customerId: String(customer._id),
      reusedExistingCustomer,
    },
    ipAddress: req.ip || '',
  });

  await handleLeadStageSequenceTransition({
    lead: updatedLead,
    previousStage: lead.lead_status,
    nextStage: 'Converted',
    actorUser: user,
  }).catch(() => {});

  return sendSuccess(
    res,
    {
      message: reusedExistingCustomer
        ? `Lead converted to deal ${dealCode} and linked to existing customer ${customer.customer_code} (no duplicate created).`
        : `Lead converted to deal ${dealCode} and new customer record ${customer.customer_code} created.`,
      dealId: String(deal._id),
      dealCode,
      deal: deal.toJSON(),
      customer: customer.toJSON(),
      reusedExistingCustomer,
    },
    { statusCode: 201 }
  );
});

export const bulkDeleteLeads = asyncHandler(async (req, res) => {
  const validIds = req.body.ids.filter((id) => mongoose.isValidObjectId(id));
  if (validIds.length === 0) throw new AppError('No valid lead IDs supplied.', 400);

  const scopeFilter = await buildLeadScopeFilter(req.user);
  const result = await Lead.updateMany(
    { ...scopeFilter, _id: { $in: validIds } },
    { $set: { is_deleted: true, updated_by: req.user._id } }
  );

  if (result.modifiedCount > 0) {
    const actorFullName = `${req.user.first_name} ${req.user.last_name}`.trim();
    await notifyAdminsCrmActivity({
      actor: req.user,
      excludeActor: req.user.role === 'Admin',
      eventType: 'LEAD_DELETED',
      priority: 'normal',
      type: 'warning',
      title: `Leads Deleted (${result.modifiedCount})`,
      message: `${actorFullName} (${req.user.role}) deleted ${result.modifiedCount} lead(s).`,
      entityType: 'lead',
      entityId: String(validIds[0]),
      metadata: {
        deletedCount: result.modifiedCount,
        action: 'Bulk Lead Delete',
        timestamp: new Date().toISOString(),
      },
    });
  }

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'BULK_DELETE_LEADS',
    module: 'Leads',
    newValue: { count: result.modifiedCount },
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, { deleted: result.modifiedCount });
});

export const deleteLead = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid lead ID.', 400);
  }
  const existing = await Lead.findOne({ _id: req.params.id, is_deleted: false });
  if (!existing) throw new AppError('Lead not found.', 404);
  if (!(await canAccessLeadRecord(req.user, existing))) {
    throw new AppError('Access denied.', 403);
  }

  existing.is_deleted = true;
  existing.updated_by = req.user._id;
  await existing.save();

  const actorFullName = `${req.user.first_name} ${req.user.last_name}`.trim();
  const leadFullName = `${existing.first_name} ${existing.last_name}`.trim();
  await notifyAdminsCrmActivity({
    actor: req.user,
    excludeActor: req.user.role === 'Admin',
    eventType: 'LEAD_DELETED',
    priority: 'normal',
    type: 'warning',
    title: `Lead Deleted · ${leadFullName}`,
    message: `${actorFullName} (${req.user.role}) deleted lead ${leadFullName} (${existing.company_name}).`,
    entityType: 'lead',
    entityId: existing._id,
    metadata: {
      leadId: String(existing._id),
      leadCode: existing.lead_code,
      leadName: leadFullName,
      companyName: existing.company_name,
      action: 'Lead Deleted',
      timestamp: new Date().toISOString(),
    },
  });

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'DELETE_LEAD',
    module: 'Leads',
    recordId: existing._id,
    previousValue: { lead_code: existing.lead_code, company_name: existing.company_name },
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, { deleted: true });
});
