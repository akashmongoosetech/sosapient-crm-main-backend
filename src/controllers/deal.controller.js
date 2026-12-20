import mongoose from 'mongoose';
import { STAGE_DEFAULT_PROB } from '../constants/scoring.js';
import { Activity, Customer, Deal, DealStageHistory, User } from '../models/index.js';
import { canAccessScopedRecord, getTeamUserIds } from '../middleware/auth.middleware.js';
import { createNotification, writeAuditLog } from '../services/audit.service.js';
import { fireAiAutomationEvent } from '../services/ai/intelligence/automationEngineService.js';
import {
  assessDealsRiskBatch,
  assessSingleDealRiskWithAi,
  computeDealTelemetryMap,
} from '../services/ai/intelligence/dealRiskService.js';
import { sendSuccess } from '../utils/apiResponse.js';
import { scoreSingleLead } from '../services/scoring.service.js';
import { evaluateAndDispatchTargetMilestones } from '../services/targetMilestoneAlert.service.js';
import { emitTimelineSync, fetchDealTimelineSync } from '../services/timelineSync.service.js';
import { formatINR } from '../utils/currency.js';
import { AppError } from '../utils/AppError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { buildCsvDocument, escapeRegex } from '../utils/csv.js';

async function buildDealScopeFilter(user) {
  if (user.role === 'Admin') return { is_deleted: false };
  if (user.role === 'Manager') {
    const teamIds = await getTeamUserIds(user.id);
    return {
      is_deleted: false,
      $or: [
        { assigned_manager: user._id },
        { assigned_to: { $in: teamIds } },
        { created_by: user._id },
      ],
    };
  }
  return {
    is_deleted: false,
    $or: [{ assigned_to: user._id }, { created_by: user._id }],
  };
}

function formatDealItem(doc, telemetry = null) {
  const owner = doc.assigned_to && typeof doc.assigned_to === 'object' ? doc.assigned_to : null;
  const manager =
    doc.assigned_manager && typeof doc.assigned_manager === 'object' ? doc.assigned_manager : null;
  const leadObj = doc.lead_id && typeof doc.lead_id === 'object' ? doc.lead_id : null;
  return {
    ...doc,
    id: String(doc._id || doc.id),
    _id: undefined,
    lead_id: leadObj ? String(leadObj._id) : doc.lead_id ? String(doc.lead_id) : null,
    customer_id: doc.customer_id
      ? String(typeof doc.customer_id === 'object' ? doc.customer_id._id || doc.customer_id : doc.customer_id)
      : null,
    lead_source: doc.lead_source || leadObj?.lead_source || 'Direct Deal',
    assigned_to: owner ? String(owner._id) : doc.assigned_to ? String(doc.assigned_to) : null,
    assigned_manager: manager
      ? String(manager._id)
      : doc.assigned_manager
        ? String(doc.assigned_manager)
        : null,
    owner_name: owner ? `${owner.first_name} ${owner.last_name}` : 'Unassigned',
    owner_color: owner?.avatar_color || '#635BDB',
    manager_name: manager ? `${manager.first_name} ${manager.last_name}` : null,
    ...(telemetry ? { telemetry_signals: telemetry } : {}),
  };
}

async function buildDealListQuery(user, queryParams = {}) {
  const scopeFilter = await buildDealScopeFilter(user);
  const query = { ...scopeFilter };

  const search = String(queryParams.search || '').trim();
  const stage = String(queryParams.stage || '').trim();
  const status = String(queryParams.status || '').trim();
  const assignedTo = String(queryParams.assigned_to || '').trim();

  if (search) {
    const regex = new RegExp(escapeRegex(search), 'i');
    query.$and = [
      ...(query.$and || []),
      {
        $or: [
          { deal_title: regex },
          { company_name: regex },
          { contact_person: regex },
          { deal_code: regex },
          { product_service: regex },
        ],
      },
    ];
  }
  if (stage && stage !== 'All') query.pipeline_stage = stage;
  if (status && status !== 'All') query.deal_status = status;
  if (assignedTo && assignedTo !== 'All' && mongoose.isValidObjectId(assignedTo)) {
    query.assigned_to = assignedTo;
  }

  return { scopeFilter, query };
}

export const listDeals = asyncHandler(async (req, res) => {
  const { scopeFilter, query } = await buildDealListQuery(req.user, req.query);

  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(200, Math.max(5, Number(req.query.limit) || 50));
  const skip = (page - 1) * limit;

  const [total, docs, stageSummary] = await Promise.all([
    Deal.countDocuments(query),
    Deal.find(query)
      .sort({ updated_at: -1 })
      .skip(skip)
      .limit(limit)
      .populate('assigned_to', 'first_name last_name avatar_color')
      .populate('assigned_manager', 'first_name last_name')
      .populate('lead_id', 'lead_source')
      .lean(),
    Deal.aggregate([
      { $match: scopeFilter },
      {
        $group: {
          _id: '$pipeline_stage',
          count: { $sum: 1 },
          total_value: { $sum: '$deal_value' },
        },
      },
      { $project: { _id: 0, pipeline_stage: '$_id', count: 1, total_value: 1 } },
    ]),
  ]);

  const telemetryMap = await computeDealTelemetryMap(docs);

  const totalPages = Math.max(1, Math.ceil(total / limit));
  return sendSuccess(
    res,
    {
      items: docs.map((doc) => formatDealItem(doc, telemetryMap.get(String(doc._id)) || null)),
      total,
      page,
      limit,
      totalPages,
      stageSummary,
    },
    { pagination: { total, page, limit, totalPages } }
  );
});

export const exportDealsCsv = asyncHandler(async (req, res) => {
  const { query } = await buildDealListQuery(req.user, req.query);
  const docs = await Deal.find(query)
    .sort({ created_at: -1 })
    .populate('assigned_to', 'first_name last_name')
    .lean();

  const headers = [
    'Deal ID',
    'Title',
    'Company',
    'Contact',
    'Product / Service',
    'Value (INR)',
    'Stage',
    'Status',
    'Health',
    'Priority',
    'Probability %',
    'Expected Close',
    'Owner',
    'Created At',
  ];

  const rows = docs.map((d) => [
    d.deal_code,
    d.deal_title,
    d.company_name,
    d.contact_person,
    d.product_service || '',
    d.deal_value,
    d.pipeline_stage,
    d.deal_status,
    d.health_status || '',
    d.priority || '',
    d.probability,
    d.expected_closing_date,
    d.assigned_to ? `${d.assigned_to.first_name} ${d.assigned_to.last_name}` : '',
    d.created_at?.toISOString?.() || '',
  ]);

  const isFiltered = Boolean(
    String(req.query.search || '').trim() ||
      (req.query.stage && req.query.stage !== 'All') ||
      (req.query.status && req.query.status !== 'All') ||
      (req.query.assigned_to && req.query.assigned_to !== 'All')
  );

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${isFiltered ? 'sosapient_filtered_deals.csv' : 'sosapient_deals.csv'}"`
  );
  return res.send(buildCsvDocument(headers, rows));
});

export const createDeal = asyncHandler(async (req, res) => {
  const d = req.body;
  const user = req.user;

  let ownerId = user._id;
  if (d.assigned_to && (user.role === 'Admin' || user.role === 'Manager')) {
    if (!mongoose.isValidObjectId(d.assigned_to)) {
      throw new AppError('Invalid owner ID.', 400);
    }
    if (user.role === 'Manager') {
      const teamIds = await getTeamUserIds(user.id);
      if (!teamIds.includes(d.assigned_to)) {
        throw new AppError('Managers can only assign deals within their team.', 403);
      }
    }
    ownerId = d.assigned_to;
  }

  const ownerDoc = await User.findById(ownerId).select('manager_id').lean();
  const managerId = ownerDoc?.manager_id || (user.role === 'Manager' ? user._id : null);

  const dealStatus =
    d.pipeline_stage === 'Closed Won' ? 'Won' : d.pipeline_stage === 'Closed Lost' ? 'Lost' : 'Open';
  const probability = d.probability ?? STAGE_DEFAULT_PROB[d.pipeline_stage] ?? 25;
  const closedAt = dealStatus !== 'Open' ? new Date() : null;

  let resolvedCustomerId = d.customer_id || null;
  if (!resolvedCustomerId) {
    const existingCustomer = await Customer.findOne({
      normalized_company: d.company_name.trim().toLowerCase(),
      is_deleted: { $ne: true },
    })
      .select('_id')
      .lean();
    resolvedCustomerId = existingCustomer?._id || null;
  }

  const count = await Deal.countDocuments();
  const dealCode = `DL-${4001 + count + Math.floor(Math.random() * 90)}`;

  const created = await Deal.create({
    ...d,
    deal_code: dealCode,
    customer_id: resolvedCustomerId,
    deal_status: dealStatus,
    probability,
    closed_at: closedAt,
    assigned_to: ownerId,
    assigned_manager: managerId,
    created_by: user._id,
    updated_by: user._id,
  });

  await DealStageHistory.create({
    deal_id: created._id,
    from_stage: null,
    to_stage: d.pipeline_stage,
    changed_by: user._id,
  });

  await writeAuditLog({
    userId: user._id,
    userName: `${user.first_name} ${user.last_name}`,
    userRole: user.role,
    action: 'CREATE_DEAL',
    module: 'Deals',
    recordId: created._id,
    newValue: { deal_code: dealCode, deal_title: d.deal_title, deal_value: d.deal_value },
    ipAddress: req.ip || '',
  });

  if (created.lead_id) {
    await scoreSingleLead(created.lead_id).catch(() => {});
  }

  if (dealStatus === 'Won') {
    await evaluateAndDispatchTargetMilestones({
      actor: user,
      triggerSource: 'deal_created_won',
    }).catch(() => {});
  }

  return sendSuccess(res, created.toJSON(), { statusCode: 201 });
});

export const getDealDetail = asyncHandler(async (req, res) => {
  const deal = await Deal.findOne({ _id: req.params.id, is_deleted: false })
    .populate('assigned_to', 'first_name last_name avatar_color')
    .populate('lead_id', 'lead_source')
    .lean();

  if (!deal) throw new AppError('Deal not found.', 404);
  if (!(await canAccessScopedRecord(req.user, deal))) {
    throw new AppError('Access denied.', 403);
  }

  const [stageDocs, activityDocs, telemetryMap, timelineSync] = await Promise.all([
    DealStageHistory.find({ deal_id: deal._id })
      .sort({ changed_at: -1 })
      .populate('changed_by', 'first_name last_name')
      .lean(),
    Activity.find({ deal_id: deal._id })
      .sort({ due_date: -1 })
      .populate('assigned_to', 'first_name last_name')
      .lean(),
    computeDealTelemetryMap([deal]),
    fetchDealTimelineSync(deal),
  ]);

  return sendSuccess(res, {
    ...formatDealItem(deal, telemetryMap.get(String(deal._id)) || null),
    notes: [...(deal.notes || [])].reverse(),
    timelineSync,
    stageHistory: stageDocs.map((h) => ({
      id: String(h._id),
      deal_id: String(h.deal_id),
      from_stage: h.from_stage,
      to_stage: h.to_stage,
      changed_by_name: h.changed_by ? `${h.changed_by.first_name} ${h.changed_by.last_name}` : 'System',
      changed_at: h.changed_at,
    })),
    activities: activityDocs.map((a) => ({
      ...a,
      id: String(a._id),
      _id: undefined,
      owner_name: a.assigned_to ? `${a.assigned_to.first_name} ${a.assigned_to.last_name}` : '',
    })),
  });
});

export const getDealTimeline = asyncHandler(async (req, res) => {
  const deal = await Deal.findOne({ _id: req.params.id, is_deleted: false }).lean();
  if (!deal) throw new AppError('Deal not found.', 404);
  if (!(await canAccessScopedRecord(req.user, deal))) {
    throw new AppError('Access denied.', 403);
  }
  const timelineSync = await fetchDealTimelineSync(deal);
  return sendSuccess(res, timelineSync);
});

export const addDealNote = asyncHandler(async (req, res) => {
  const existing = await Deal.findOne({ _id: req.params.id, is_deleted: false });
  if (!existing) throw new AppError('Deal not found.', 404);
  if (!(await canAccessScopedRecord(req.user, existing))) {
    throw new AppError('Access denied.', 403);
  }

  const note = {
    id: `dnote-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    text: req.body.text,
    author: `${req.user.first_name} ${req.user.last_name}`.trim(),
    created_at: new Date().toISOString(),
  };

  existing.notes = [...(existing.notes || []), note];
  existing.updated_by = req.user._id;
  await existing.save();

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'ADD_DEAL_NOTE',
    module: 'Deals',
    recordId: existing._id,
    newValue: { note_id: note.id },
    ipAddress: req.ip || '',
  });

  emitTimelineSync({
    entityType: 'deal',
    entityId: existing._id,
    dealId: existing._id,
    customerId: existing.customer_id,
    leadId: existing.lead_id,
    companyName: existing.company_name,
    category: 'meeting_note',
    action: 'note_added',
  });

  return sendSuccess(res, note, { statusCode: 201 });
});

export const updateDealStage = asyncHandler(async (req, res) => {
  const existing = await Deal.findOne({ _id: req.params.id, is_deleted: false });
  if (!existing) throw new AppError('Deal not found.', 404);
  if (!(await canAccessScopedRecord(req.user, existing))) {
    throw new AppError('You do not have permission to move this deal.', 403);
  }

  const prevStage = existing.pipeline_stage;
  const nextStage = req.body.pipeline_stage;
  const nextStatus =
    nextStage === 'Closed Won' ? 'Won' : nextStage === 'Closed Lost' ? 'Lost' : 'Open';

  existing.pipeline_stage = nextStage;
  existing.deal_status = nextStatus;
  existing.probability = STAGE_DEFAULT_PROB[nextStage] ?? existing.probability;
  existing.closed_at = nextStatus !== 'Open' ? new Date() : null;
  if (nextStage === 'Closed Won') existing.health_status = 'On Track';
  existing.updated_by = req.user._id;
  await existing.save();

  if (prevStage !== nextStage) {
    await DealStageHistory.create({
      deal_id: existing._id,
      from_stage: prevStage,
      to_stage: nextStage,
      changed_by: req.user._id,
    });

    if (nextStage === 'Closed Won') {
      const admins = await User.find({ role: 'Admin', status: 'active' }).select('_id').lean();
      const notifyIds = new Set(admins.map((a) => String(a._id)));
      if (existing.assigned_manager) notifyIds.add(String(existing.assigned_manager));
      notifyIds.delete(req.user.id);

      await Promise.all(
        Array.from(notifyIds).map((uid) =>
          createNotification({
            userId: uid,
            title: 'Deal Closed Won',
            message: `${req.user.first_name} ${req.user.last_name} closed ${existing.deal_title} (${formatINR(existing.deal_value)}).`,
            type: 'success',
            entityType: 'deal',
            entityId: existing._id,
          })
        )
      );
    }

    await writeAuditLog({
      userId: req.user._id,
      userName: `${req.user.first_name} ${req.user.last_name}`,
      userRole: req.user.role,
      action: 'CHANGE_DEAL_STAGE',
      module: 'Deals',
      recordId: existing._id,
      previousValue: { pipeline_stage: prevStage },
      newValue: { pipeline_stage: nextStage, deal_status: nextStatus },
      ipAddress: req.ip || '',
    });
    fireAiAutomationEvent({
      trigger: 'deal_stage_changed',
      targetType: 'deal',
      targetRecord: existing,
      user: req.user,
    }).catch(() => {});

    if (nextStatus === 'Won') {
      await evaluateAndDispatchTargetMilestones({
        actor: req.user,
        triggerSource: 'deal_stage_won',
      }).catch(() => {});
    }
  }

  return sendSuccess(res, existing.toJSON());
});

export const updateDeal = asyncHandler(async (req, res) => {
  const existing = await Deal.findOne({ _id: req.params.id, is_deleted: false });
  if (!existing) throw new AppError('Deal not found.', 404);
  if (!(await canAccessScopedRecord(req.user, existing))) {
    throw new AppError('Access denied.', 403);
  }

  const prevStage = existing.pipeline_stage;
  const prevValue = existing.deal_value;
  const body = req.body;

  const updatableFields = [
    'deal_title',
    'company_name',
    'contact_person',
    'deal_value',
    'pipeline_stage',
    'health_status',
    'probability',
    'expected_closing_date',
    'product_service',
    'lead_source',
    'priority',
    'description',
  ];

  for (const field of updatableFields) {
    if (body[field] !== undefined) existing[field] = body[field];
  }

  existing.deal_status =
    existing.pipeline_stage === 'Closed Won'
      ? 'Won'
      : existing.pipeline_stage === 'Closed Lost'
        ? 'Lost'
        : 'Open';
  existing.closed_at = existing.deal_status !== 'Open' ? existing.closed_at || new Date() : null;
  existing.updated_by = req.user._id;
  await existing.save();

  if (prevStage !== existing.pipeline_stage) {
    await DealStageHistory.create({
      deal_id: existing._id,
      from_stage: prevStage,
      to_stage: existing.pipeline_stage,
      changed_by: req.user._id,
    });
  }

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'UPDATE_DEAL',
    module: 'Deals',
    recordId: existing._id,
    previousValue: { deal_value: prevValue, pipeline_stage: prevStage },
    newValue: { deal_value: existing.deal_value, pipeline_stage: existing.pipeline_stage },
    ipAddress: req.ip || '',
  });

  if (existing.lead_id && prevValue !== existing.deal_value) {
    await scoreSingleLead(existing.lead_id).catch(() => {});
  }

  if (existing.deal_status === 'Won' && (prevStage !== existing.pipeline_stage || prevValue !== existing.deal_value)) {
    await evaluateAndDispatchTargetMilestones({
      actor: req.user,
      triggerSource: 'deal_updated_won',
    }).catch(() => {});
  }

  return sendSuccess(res, existing.toJSON());
});

export const deleteDeal = asyncHandler(async (req, res) => {
  const existing = await Deal.findOne({ _id: req.params.id, is_deleted: false });
  if (!existing) throw new AppError('Deal not found.', 404);
  if (!(await canAccessScopedRecord(req.user, existing))) {
    throw new AppError('Access denied.', 403);
  }

  existing.is_deleted = true;
  existing.updated_by = req.user._id;
  await existing.save();

  if (existing.lead_id) {
    await scoreSingleLead(existing.lead_id).catch(() => {});
  }

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'DELETE_DEAL',
    module: 'Deals',
    recordId: existing._id,
    previousValue: { deal_code: existing.deal_code, deal_title: existing.deal_title },
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, { deleted: true });
});

export const assessDealRisk = asyncHandler(async (req, res) => {
  const result = await assessSingleDealRiskWithAi(req.params.id, req.user);
  return sendSuccess(res, result);
});

export const assessDealsRiskBatchController = asyncHandler(async (req, res) => {
  const result = await assessDealsRiskBatch(req.body.dealIds, req.user);
  return sendSuccess(res, result);
});
