import mongoose from 'mongoose';
import { deliverOutboundEmail } from '../config/mailer.js';
import { STAGE_DEFAULT_PROB } from '../constants/scoring.js';
import {
  Activity,
  Customer,
  Deal,
  DealStageHistory,
  EmailLog,
  EmailTemplate,
  Lead,
  User,
} from '../models/index.js';
import { getTeamUserIds } from '../middleware/auth.middleware.js';
import { writeAuditLog } from '../services/audit.service.js';
import { computeDealTelemetryMap } from '../services/ai/intelligence/dealRiskService.js';
import {
  buildTrackedEmailContent,
  resolveTrackingBaseUrl,
} from '../services/emailTracking.service.js';
import { evaluateAndDispatchTargetMilestones } from '../services/targetMilestoneAlert.service.js';
import {
  buildTimelineSyncPayload,
  emitTimelineSync,
  fetchCustomerTimelineSync,
} from '../services/timelineSync.service.js';
import { interpolateEmailTemplate } from './email.controller.js';
import { sendSuccess } from '../utils/apiResponse.js';
import { AppError } from '../utils/AppError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { buildCsvDocument, escapeRegex } from '../utils/csv.js';
import { formatINR } from '../utils/currency.js';

function normalizeCompanyName(name = '') {
  return String(name || '').trim().toLowerCase();
}

async function getScopedCustomerContext(user) {
  if (!user) throw new AppError('Authentication required.', 401);
  if (user.role === 'HR') {
    throw new AppError('Access denied for your role.', 403);
  }
  if (user.role === 'Admin') {
    return {
      isUnrestricted: true,
      customerFilter: { is_deleted: { $ne: true } },
      dealScope: { is_deleted: false },
      leadScope: { is_deleted: false },
      teamIds: [],
    };
  }

  const teamIds = user.role === 'Manager' ? await getTeamUserIds(user.id) : [user.id];
  const dealScope =
    user.role === 'Manager'
      ? {
          is_deleted: false,
          $or: [
            { assigned_manager: user._id },
            { assigned_to: { $in: teamIds } },
            { created_by: user._id },
          ],
        }
      : {
          is_deleted: false,
          $or: [{ assigned_to: user._id }, { created_by: user._id }],
        };

  const leadScope =
    user.role === 'Manager'
      ? {
          is_deleted: false,
          $or: [
            { assigned_manager: user._id },
            { assigned_to: { $in: teamIds } },
            { created_by: user._id },
          ],
        }
      : {
          is_deleted: false,
          assigned_to: user._id,
        };

  const [scopedDeals, scopedLeads] = await Promise.all([
    Deal.find(dealScope).select('customer_id company_name').lean(),
    Lead.find(leadScope).select('customer_id company_name').lean(),
  ]);

  const linkedCustIds = [];
  const linkedNormalizedNames = new Set();

  for (const d of scopedDeals) {
    if (d.customer_id) linkedCustIds.push(d.customer_id);
    if (d.company_name) linkedNormalizedNames.add(normalizeCompanyName(d.company_name));
  }
  for (const l of scopedLeads) {
    if (l.customer_id) linkedCustIds.push(l.customer_id);
    if (l.company_name) linkedNormalizedNames.add(normalizeCompanyName(l.company_name));
  }

  const orClauses = [{ owner_id: { $in: teamIds } }];
  if (user.role === 'Manager') {
    orClauses.push({ assigned_manager: user._id });
  }
  if (linkedCustIds.length > 0) {
    orClauses.push({ _id: { $in: linkedCustIds } });
  }
  if (linkedNormalizedNames.size > 0) {
    orClauses.push({ normalized_company: { $in: Array.from(linkedNormalizedNames) } });
  }

  return {
    isUnrestricted: false,
    customerFilter: {
      is_deleted: { $ne: true },
      $or: orClauses,
    },
    dealScope,
    leadScope,
    teamIds,
  };
}

async function canAccessCustomerDoc(user, customerDoc, ctx = null) {
  if (!user || !customerDoc || customerDoc.is_deleted) return false;
  if (user.role === 'Admin') return true;
  if (user.role === 'HR') return false;

  const ownerId = customerDoc.owner_id ? String(customerDoc.owner_id._id || customerDoc.owner_id) : null;
  const managerId = customerDoc.assigned_manager
    ? String(customerDoc.assigned_manager._id || customerDoc.assigned_manager)
    : null;

  if (user.role === 'Manager') {
    const teamIds = ctx?.teamIds || (await getTeamUserIds(user.id));
    if (managerId === user.id || (ownerId && teamIds.includes(ownerId))) {
      return true;
    }
  } else if (ownerId === user.id) {
    return true;
  }

  const resolvedCtx = ctx || (await getScopedCustomerContext(user));
  const companyRx = new RegExp(`^${escapeRegex(customerDoc.company_name || '')}$`, 'i');
  const [hasDeal, hasLead] = await Promise.all([
    Deal.exists({
      $and: [
        resolvedCtx.dealScope,
        { $or: [{ customer_id: customerDoc._id }, { company_name: companyRx }] },
      ],
    }),
    Lead.exists({
      $and: [
        resolvedCtx.leadScope,
        { $or: [{ customer_id: customerDoc._id }, { company_name: companyRx }] },
      ],
    }),
  ]);
  return Boolean(hasDeal || hasLead);
}

function formatCustomerSummary(doc, stats = {}) {
  const owner = doc.owner_id && typeof doc.owner_id === 'object' ? doc.owner_id : null;
  const manager =
    doc.assigned_manager && typeof doc.assigned_manager === 'object' ? doc.assigned_manager : null;

  return {
    id: String(doc._id || doc.id),
    customer_code: doc.customer_code,
    company_name: doc.company_name,
    normalized_company: doc.normalized_company,
    primary_contact_name: doc.primary_contact_name,
    primary_email: doc.primary_email,
    phone: doc.phone || '',
    industry: doc.industry || '',
    website: doc.website || '',
    city: doc.city || '',
    country: doc.country || '',
    account_tier: doc.account_tier || 'Mid-Market',
    account_status: doc.account_status || 'Active',
    annual_revenue: Number(doc.annual_revenue || 0),
    employee_count: Number(doc.employee_count || 0),
    owner_id: owner ? String(owner._id) : doc.owner_id ? String(doc.owner_id) : null,
    owner_name: owner ? `${owner.first_name} ${owner.last_name}`.trim() : 'Unassigned',
    owner_color: owner?.avatar_color || '#635BDB',
    assigned_manager: manager
      ? String(manager._id)
      : doc.assigned_manager
        ? String(doc.assigned_manager)
        : null,
    account_summary: doc.account_summary || '',
    contacts_count: Array.isArray(doc.contacts) ? doc.contacts.length : 0,
    notes_count: Array.isArray(doc.notes) ? doc.notes.length : 0,
    created_at: doc.created_at,
    updated_at: doc.updated_at,
    metrics: {
      wonRevenue: stats.wonRevenue || 0,
      openPipeline: stats.openPipeline || 0,
      weightedPipeline: stats.weightedPipeline || 0,
      dealsCount: stats.dealsCount || 0,
      openDealsCount: stats.openDealsCount || 0,
      wonDealsCount: stats.wonDealsCount || 0,
      contactsCount: Math.max(1, stats.contactsCount || 1),
      emailsCount: stats.emailsCount || 0,
      lastActivityAt: stats.lastActivityAt || doc.updated_at || doc.created_at,
    },
  };
}

async function computeCustomerStatsMap(customers, ctx) {
  if (!customers || customers.length === 0) return new Map();

  const custIds = customers.map((c) => c._id);
  const normalizedSet = new Set(
    customers.map((c) => c.normalized_company || normalizeCompanyName(c.company_name))
  );
  const companyRegexList = Array.from(normalizedSet)
    .filter(Boolean)
    .map((n) => new RegExp(`^${escapeRegex(n)}$`, 'i'));

  const [deals, leads, emails] = await Promise.all([
    Deal.find({
      $and: [
        ctx.dealScope,
        {
          $or: [
            { customer_id: { $in: custIds } },
            ...(companyRegexList.length ? [{ company_name: { $in: companyRegexList } }] : []),
          ],
        },
      ],
    })
      .select('customer_id company_name deal_value deal_status pipeline_stage probability updated_at closed_at')
      .lean(),
    Lead.find({
      $and: [
        ctx.leadScope,
        {
          $or: [
            { customer_id: { $in: custIds } },
            ...(companyRegexList.length ? [{ company_name: { $in: companyRegexList } }] : []),
          ],
        },
      ],
    })
      .select('customer_id company_name email')
      .lean(),
    EmailLog.find({
      $or: [
        { customer_id: { $in: custIds } },
        ...(companyRegexList.length ? [{ company_name: { $in: companyRegexList } }] : []),
      ],
    })
      .select('customer_id company_name sent_at')
      .lean(),
  ]);

  const idByNormCompany = new Map();
  const statsMap = new Map();

  for (const c of customers) {
    const cid = String(c._id);
    const norm = c.normalized_company || normalizeCompanyName(c.company_name);
    if (norm && !idByNormCompany.has(norm)) idByNormCompany.set(norm, cid);
    statsMap.set(cid, {
      wonRevenue: 0,
      openPipeline: 0,
      weightedPipeline: 0,
      dealsCount: 0,
      openDealsCount: 0,
      wonDealsCount: 0,
      contactEmails: new Set(
        [
          String(c.primary_email || '').toLowerCase(),
          ...(c.contacts || []).map((x) => String(x.email || '').toLowerCase()),
        ].filter(Boolean)
      ),
      contactsCount: 1 + (Array.isArray(c.contacts) ? c.contacts.length : 0),
      emailsCount: 0,
      lastActivityAt: c.updated_at || c.created_at,
    });
  }

  const resolveCustomerId = (rec) => {
    if (rec.customer_id && statsMap.has(String(rec.customer_id))) {
      return String(rec.customer_id);
    }
    const norm = normalizeCompanyName(rec.company_name);
    return norm ? idByNormCompany.get(norm) || null : null;
  };

  for (const d of deals) {
    const cid = resolveCustomerId(d);
    if (!cid) continue;
    const st = statsMap.get(cid);
    const val = Math.max(0, Number(d.deal_value || 0));
    st.dealsCount += 1;
    if (d.deal_status === 'Won') {
      st.wonRevenue += val;
      st.wonDealsCount += 1;
    } else if (d.deal_status === 'Open') {
      const parsedProb = Number(d.probability);
      const prob = Number.isFinite(parsedProb)
        ? Math.min(100, Math.max(0, parsedProb))
        : STAGE_DEFAULT_PROB[d.pipeline_stage] ?? 25;
      st.openPipeline += val;
      st.weightedPipeline += Math.round(val * (prob / 100));
      st.openDealsCount += 1;
    }
    const dt = d.closed_at || d.updated_at;
    if (dt && new Date(dt).getTime() > new Date(st.lastActivityAt || 0).getTime()) {
      st.lastActivityAt = dt;
    }
  }

  for (const l of leads) {
    const cid = resolveCustomerId(l);
    if (!cid) continue;
    const st = statsMap.get(cid);
    const em = String(l.email || '').trim().toLowerCase();
    if (em) st.contactEmails.add(em);
    st.contactsCount = Math.max(st.contactsCount, st.contactEmails.size);
  }

  for (const e of emails) {
    const cid = resolveCustomerId(e);
    if (!cid) continue;
    const st = statsMap.get(cid);
    st.emailsCount += 1;
    if (e.sent_at && new Date(e.sent_at).getTime() > new Date(st.lastActivityAt || 0).getTime()) {
      st.lastActivityAt = e.sent_at;
    }
  }

  return statsMap;
}

export const listCustomers = asyncHandler(async (req, res) => {
  const ctx = await getScopedCustomerContext(req.user);
  const query = { ...ctx.customerFilter };

  const search = String(req.query.search || '').trim();
  const tier = String(req.query.tier || '').trim();
  const status = String(req.query.status || '').trim();
  const ownerId = String(req.query.owner_id || '').trim();

  if (search) {
    const rx = new RegExp(escapeRegex(search), 'i');
    query.$and = [
      ...(query.$and || []),
      {
        $or: [
          { company_name: rx },
          { customer_code: rx },
          { primary_contact_name: rx },
          { primary_email: rx },
          { industry: rx },
        ],
      },
    ];
  }
  if (tier && tier !== 'All') query.account_tier = tier;
  if (status && status !== 'All') query.account_status = status;
  if (ownerId && ownerId !== 'All' && mongoose.isValidObjectId(ownerId)) {
    query.owner_id = ownerId;
  }

  const docs = await Customer.find(query)
    .sort({ updated_at: -1, company_name: 1 })
    .populate('owner_id', 'first_name last_name avatar_color')
    .populate('assigned_manager', 'first_name last_name')
    .lean();

  const statsMap = await computeCustomerStatsMap(docs, ctx);
  const sortMode = String(req.query.sort || 'revenue').trim();

  const items = docs
    .map((doc) => formatCustomerSummary(doc, statsMap.get(String(doc._id))))
    .sort((a, b) => {
      if (sortMode === 'pipeline') return b.metrics.openPipeline - a.metrics.openPipeline;
      if (sortMode === 'name') return a.company_name.localeCompare(b.company_name);
      if (sortMode === 'recent') {
        return (
          new Date(b.metrics.lastActivityAt || 0).getTime() -
          new Date(a.metrics.lastActivityAt || 0).getTime()
        );
      }
      const revDiff = b.metrics.wonRevenue + b.metrics.openPipeline - (a.metrics.wonRevenue + a.metrics.openPipeline);
      if (revDiff !== 0) return revDiff;
      return a.company_name.localeCompare(b.company_name);
    });

  const summary = {
    totalAccounts: items.length,
    totalWonRevenue: items.reduce((s, a) => s + a.metrics.wonRevenue, 0),
    totalOpenPipeline: items.reduce((s, a) => s + a.metrics.openPipeline, 0),
    expansionAccounts: items.filter((a) => a.account_status === 'Expansion' || (a.metrics.wonDealsCount > 0 && a.metrics.openDealsCount > 0)).length,
    atRiskAccounts: items.filter((a) => a.account_status === 'At Risk').length,
  };

  return sendSuccess(res, { items, total: items.length, summary });
});

export const exportCustomersCsv = asyncHandler(async (req, res) => {
  const ctx = await getScopedCustomerContext(req.user);
  const docs = await Customer.find(ctx.customerFilter)
    .sort({ company_name: 1 })
    .populate('owner_id', 'first_name last_name')
    .lean();

  const statsMap = await computeCustomerStatsMap(docs, ctx);

  const headers = [
    'Account ID',
    'Company',
    'Industry',
    'Tier',
    'Status',
    'Primary Contact',
    'Email',
    'Phone',
    'City',
    'Country',
    'Closed Won (INR)',
    'Open Pipeline (INR)',
    'Weighted Pipeline (INR)',
    'Deals',
    'Contacts',
    'Owner',
  ];

  const rows = docs.map((d) => {
    const st = statsMap.get(String(d._id)) || {};
    return [
      d.customer_code,
      d.company_name,
      d.industry || '',
      d.account_tier || 'Mid-Market',
      d.account_status || 'Active',
      d.primary_contact_name,
      d.primary_email,
      d.phone || '',
      d.city || '',
      d.country || '',
      st.wonRevenue || 0,
      st.openPipeline || 0,
      st.weightedPipeline || 0,
      st.dealsCount || 0,
      st.contactsCount || 1,
      d.owner_id ? `${d.owner_id.first_name} ${d.owner_id.last_name}` : 'Unassigned',
    ];
  });

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="sosapient_accounts_360.csv"');
  return res.send(buildCsvDocument(headers, rows));
});

export const getCustomerDetail = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid account ID.', 400);
  }
  const ctx = await getScopedCustomerContext(req.user);
  const doc = await Customer.findOne({ _id: req.params.id, is_deleted: { $ne: true } })
    .populate('owner_id', 'first_name last_name avatar_color email')
    .populate('assigned_manager', 'first_name last_name')
    .lean();

  if (!doc) throw new AppError('Customer account not found.', 404);
  if (!(await canAccessCustomerDoc(req.user, doc, ctx))) {
    throw new AppError('Access denied.', 403);
  }

  const companyRx = new RegExp(`^${escapeRegex(doc.company_name)}$`, 'i');

  const [dealDocs, leadDocs] = await Promise.all([
    Deal.find({
      $and: [
        ctx.dealScope,
        { $or: [{ customer_id: doc._id }, { company_name: companyRx }] },
      ],
    })
      .sort({ updated_at: -1 })
      .populate('assigned_to', 'first_name last_name avatar_color')
      .populate('assigned_manager', 'first_name last_name')
      .lean(),
    Lead.find({
      $and: [
        ctx.leadScope,
        { $or: [{ customer_id: doc._id }, { company_name: companyRx }] },
      ],
    })
      .sort({ updated_at: -1 })
      .populate('assigned_to', 'first_name last_name')
      .lean(),
  ]);

  const dealIds = dealDocs.map((d) => d._id);
  const leadIds = leadDocs.map((l) => l._id);

  const contactEmails = Array.from(
    new Set(
      [
        String(doc.primary_email || '').toLowerCase(),
        ...(doc.contacts || []).map((c) => String(c.email || '').toLowerCase()),
        ...leadDocs.map((l) => String(l.email || '').toLowerCase()),
      ].filter(Boolean)
    )
  );

  const emailQueryOr = [{ customer_id: doc._id }, { company_name: companyRx }];
  if (leadIds.length > 0) emailQueryOr.push({ lead_id: { $in: leadIds } });
  if (contactEmails.length > 0) emailQueryOr.push({ recipient_email: { $in: contactEmails } });

  const activityQueryOr = [];
  if (dealIds.length > 0) activityQueryOr.push({ deal_id: { $in: dealIds } });
  if (leadIds.length > 0) activityQueryOr.push({ lead_id: { $in: leadIds } });

  const [emailDocs, activityDocs, telemetryMap] = await Promise.all([
    EmailLog.find({ $or: emailQueryOr })
      .sort({ sent_at: -1 })
      .limit(50)
      .populate('sent_by', 'first_name last_name')
      .lean(),
    activityQueryOr.length > 0
      ? Activity.find({ $or: activityQueryOr })
          .sort({ due_date: -1 })
          .limit(50)
          .populate('assigned_to', 'first_name last_name')
          .lean()
      : Promise.resolve([]),
    computeDealTelemetryMap(dealDocs),
  ]);

  let wonRevenue = 0;
  let openPipeline = 0;
  let weightedPipeline = 0;
  let lostValue = 0;
  let wonDealsCount = 0;
  let openDealsCount = 0;
  let lostDealsCount = 0;

  const deals = dealDocs.map((d) => {
    const val = Math.max(0, Number(d.deal_value || 0));
    const parsedProb = Number(d.probability);
    const prob = Number.isFinite(parsedProb)
      ? Math.min(100, Math.max(0, parsedProb))
      : STAGE_DEFAULT_PROB[d.pipeline_stage] ?? 25;

    if (d.deal_status === 'Won') {
      wonRevenue += val;
      wonDealsCount += 1;
    } else if (d.deal_status === 'Lost') {
      lostValue += val;
      lostDealsCount += 1;
    } else {
      openPipeline += val;
      weightedPipeline += Math.round(val * (prob / 100));
      openDealsCount += 1;
    }

    const owner = d.assigned_to && typeof d.assigned_to === 'object' ? d.assigned_to : null;
    return {
      ...d,
      id: String(d._id),
      _id: undefined,
      customer_id: d.customer_id ? String(d.customer_id) : null,
      lead_id: d.lead_id ? String(d.lead_id) : null,
      assigned_to: owner ? String(owner._id) : null,
      owner_name: owner ? `${owner.first_name} ${owner.last_name}`.trim() : 'Unassigned',
      owner_color: owner?.avatar_color || '#635BDB',
      telemetry_signals: telemetryMap.get(String(d._id)) || null,
    };
  });

  // Merge stakeholders: explicit customer contacts + primary contact + linked leads
  const contactsByEmail = new Map();
  const primaryEmailLower = String(doc.primary_email || '').trim().toLowerCase();
  if (primaryEmailLower) {
    contactsByEmail.set(primaryEmailLower, {
      id: `primary:${String(doc._id)}`,
      name: doc.primary_contact_name,
      email: primaryEmailLower,
      phone: doc.phone || '',
      role: 'Primary Contact',
      is_primary: true,
      source: 'account',
      removable: false,
      lead_id: doc.created_from_lead_id ? String(doc.created_from_lead_id) : null,
      lead_code: null,
      lead_status: null,
      lead_score: null,
    });
  }

  for (const c of doc.contacts || []) {
    const emailKey = String(c.email || '').trim().toLowerCase();
    if (!emailKey) continue;
    const prev = contactsByEmail.get(emailKey);
    contactsByEmail.set(emailKey, {
      id: c.id,
      name: c.name,
      email: emailKey,
      phone: c.phone || prev?.phone || '',
      role: c.role || prev?.role || 'Stakeholder',
      is_primary: Boolean(c.is_primary || prev?.is_primary),
      source: 'account',
      removable: true,
      lead_id: prev?.lead_id || null,
      lead_code: prev?.lead_code || null,
      lead_status: prev?.lead_status || null,
      lead_score: prev?.lead_score ?? null,
    });
  }

  for (const l of leadDocs) {
    const emailKey = String(l.email || '').trim().toLowerCase();
    const existing = emailKey ? contactsByEmail.get(emailKey) : null;
    const fullName = `${l.first_name || ''} ${l.last_name || ''}`.trim() || l.email;
    const entry = {
      id: existing?.id || `lead:${String(l._id)}`,
      name: existing?.name || fullName,
      email: emailKey,
      phone: existing?.phone || l.phone || '',
      role: existing?.role || l.designation || 'Lead Contact',
      is_primary: Boolean(existing?.is_primary),
      source: existing?.source === 'account' ? 'both' : 'lead',
      removable: Boolean(existing?.removable),
      lead_id: String(l._id),
      lead_code: l.lead_code,
      lead_status: l.lead_status,
      lead_score: Number(l.lead_score || 0),
    };
    contactsByEmail.set(emailKey || String(l._id), entry);
  }

  const contacts = Array.from(contactsByEmail.values());
  const todayIso = new Date().toISOString().slice(0, 10);
  const overdueActivitiesCount = activityDocs.filter(
    (a) => a.status === 'Overdue' || (a.status === 'Scheduled' && a.due_date && a.due_date < todayIso)
  ).length;

  const emails = emailDocs.map((e) => ({
    id: String(e._id),
    subject: e.subject,
    body: e.body,
    recipient_email: e.recipient_email,
    contact_name: e.contact_name,
    direction: e.direction || 'Outbound',
    status: e.status || 'Logged',
    template_name: e.template_name || '',
    tracking_enabled: Boolean(e.tracking_enabled),
    open_count: Number(e.open_count || 0),
    click_count: Number(e.click_count || 0),
    first_opened_at: e.first_opened_at || null,
    last_opened_at: e.last_opened_at || null,
    last_clicked_at: e.last_clicked_at || null,
    sent_at: e.sent_at || e.created_at,
    sent_by_name: e.sent_by
      ? `${e.sent_by.first_name} ${e.sent_by.last_name}`.trim()
      : 'CRM Team',
  }));

  const activities = activityDocs.map((a) => ({
    id: String(a._id),
    activity_type: a.activity_type,
    title: a.title,
    description: a.description || '',
    due_date: a.due_date,
    priority: a.priority,
    status: a.status,
    outcome: a.outcome || '',
    owner_name: a.assigned_to
      ? `${a.assigned_to.first_name} ${a.assigned_to.last_name}`.trim()
      : 'Unassigned',
  }));

  const closedCount = wonDealsCount + lostDealsCount;
  const winRate = closedCount > 0 ? Number(((wonDealsCount / closedCount) * 100).toFixed(1)) : 0;

  const account = {
    ...formatCustomerSummary(doc, {
      wonRevenue,
      openPipeline,
      weightedPipeline,
      dealsCount: deals.length,
      openDealsCount,
      wonDealsCount,
      contactsCount: contacts.length,
      emailsCount: emails.length,
    }),
    notes: [...(doc.notes || [])].reverse(),
  };

  const dealNotes = dealDocs.flatMap((d) =>
    (d.notes || []).map((n) => ({
      ...n,
      source_type: 'deal_note',
      note_scope: `Deal Note (${d.deal_code || d.deal_title})`,
    }))
  );
  const accountNotes = (doc.notes || []).map((n) => ({
    ...n,
    source_type: 'customer_note',
    note_scope: 'Account Meeting Note',
  }));
  const timelineSync = buildTimelineSyncPayload({
    emailDocs,
    activityDocs,
    notes: [...accountNotes, ...dealNotes],
  });

  return sendSuccess(res, {
    account,
    metrics: {
      wonRevenue,
      openPipeline,
      weightedPipeline,
      lostValue,
      winRate,
      dealsCount: deals.length,
      openDealsCount,
      wonDealsCount,
      lostDealsCount,
      contactsCount: contacts.length,
      leadsCount: leadDocs.length,
      emailsCount: emails.length,
      activitiesCount: activities.length,
      overdueActivitiesCount,
    },
    deals,
    contacts,
    emails,
    activities,
    notes: [...(doc.notes || [])].reverse(),
    timelineSync,
  });
});

export const getCustomerTimeline = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid account ID.', 400);
  }
  const ctx = await getScopedCustomerContext(req.user);
  const doc = await Customer.findOne({ _id: req.params.id, is_deleted: { $ne: true } }).lean();
  if (!doc) throw new AppError('Customer account not found.', 404);
  if (!(await canAccessCustomerDoc(req.user, doc, ctx))) {
    throw new AppError('Access denied.', 403);
  }
  const timelineSync = await fetchCustomerTimelineSync(doc, ctx);
  return sendSuccess(res, timelineSync);
});

export const createCustomer = asyncHandler(async (req, res) => {
  const b = req.body;
  const user = req.user;
  if (user.role === 'HR') {
    throw new AppError('Access denied for your role.', 403);
  }

  const normalizedCompany = normalizeCompanyName(b.company_name);
  const normalizedEmail = String(b.primary_email || '').trim().toLowerCase();

  const existing = await Customer.findOne({
    normalized_company: normalizedCompany,
    primary_email: normalizedEmail,
    is_deleted: { $ne: true },
  }).lean();
  if (existing) {
    throw new AppError(
      `An account for ${b.company_name} with primary contact ${normalizedEmail} already exists.`,
      409
    );
  }

  let ownerId = user._id;
  if (b.owner_id && (user.role === 'Admin' || user.role === 'Manager')) {
    if (!mongoose.isValidObjectId(b.owner_id)) {
      throw new AppError('Invalid account owner ID.', 400);
    }
    if (user.role === 'Manager') {
      const teamIds = await getTeamUserIds(user.id);
      if (!teamIds.includes(b.owner_id)) {
        throw new AppError('Managers can only assign accounts within their team.', 403);
      }
    }
    ownerId = b.owner_id;
  }

  const ownerDoc = await User.findById(ownerId).select('manager_id').lean();
  const managerId = ownerDoc?.manager_id || (user.role === 'Manager' ? user._id : null);

  const count = await Customer.countDocuments();
  const customerCode = `CUS-${2001 + count + Math.floor(Math.random() * 90)}`;

  const created = await Customer.create({
    ...b,
    customer_code: customerCode,
    normalized_company: normalizedCompany,
    primary_email: normalizedEmail,
    owner_id: ownerId,
    assigned_manager: managerId,
  });

  // Back-link unlinked deals/leads matching the company name
  const companyRx = new RegExp(`^${escapeRegex(b.company_name)}$`, 'i');
  await Promise.all([
    Deal.updateMany(
      { company_name: companyRx, customer_id: null, is_deleted: false },
      { $set: { customer_id: created._id } }
    ),
    Lead.updateMany(
      { company_name: companyRx, customer_id: null, is_deleted: false },
      { $set: { customer_id: created._id } }
    ),
  ]);

  await writeAuditLog({
    userId: user._id,
    userName: `${user.first_name} ${user.last_name}`,
    userRole: user.role,
    action: 'CREATE_CUSTOMER',
    module: 'Customers',
    recordId: created._id,
    newValue: {
      customer_code: customerCode,
      company_name: created.company_name,
      account_tier: created.account_tier,
    },
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, { ...created.toJSON(), id: String(created._id) }, { statusCode: 201 });
});

export const updateCustomer = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid account ID.', 400);
  }
  const existing = await Customer.findOne({ _id: req.params.id, is_deleted: { $ne: true } });
  if (!existing) throw new AppError('Customer account not found.', 404);
  if (!(await canAccessCustomerDoc(req.user, existing))) {
    throw new AppError('Access denied.', 403);
  }

  const b = req.body;
  const updatable = [
    'company_name',
    'primary_contact_name',
    'primary_email',
    'phone',
    'industry',
    'website',
    'city',
    'country',
    'account_tier',
    'account_status',
    'annual_revenue',
    'employee_count',
    'account_summary',
  ];

  for (const key of updatable) {
    if (b[key] !== undefined) existing[key] = b[key];
  }
  if (b.company_name !== undefined) {
    existing.normalized_company = normalizeCompanyName(b.company_name);
  }
  if (b.primary_email !== undefined) {
    existing.primary_email = String(b.primary_email).trim().toLowerCase();
  }
  if (b.owner_id !== undefined && (req.user.role === 'Admin' || req.user.role === 'Manager')) {
    if (b.owner_id && !mongoose.isValidObjectId(b.owner_id)) {
      throw new AppError('Invalid owner ID.', 400);
    }
    existing.owner_id = b.owner_id || null;
  }

  await existing.save();

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'UPDATE_CUSTOMER',
    module: 'Customers',
    recordId: existing._id,
    newValue: b,
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, { ...existing.toJSON(), id: String(existing._id) });
});

export const deleteCustomer = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid account ID.', 400);
  }
  const existing = await Customer.findOne({ _id: req.params.id, is_deleted: { $ne: true } });
  if (!existing) throw new AppError('Customer account not found.', 404);
  if (!(await canAccessCustomerDoc(req.user, existing))) {
    throw new AppError('Access denied.', 403);
  }

  existing.is_deleted = true;
  await existing.save();

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'DELETE_CUSTOMER',
    module: 'Customers',
    recordId: existing._id,
    previousValue: { customer_code: existing.customer_code, company_name: existing.company_name },
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, { deleted: true });
});

export const addCustomerNote = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid account ID.', 400);
  }
  const existing = await Customer.findOne({ _id: req.params.id, is_deleted: { $ne: true } });
  if (!existing) throw new AppError('Customer account not found.', 404);
  if (!(await canAccessCustomerDoc(req.user, existing))) {
    throw new AppError('Access denied.', 403);
  }

  const note = {
    id: `note-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    text: req.body.text,
    author: `${req.user.first_name} ${req.user.last_name}`.trim(),
    author_id: req.user._id,
    created_at: new Date().toISOString(),
  };

  existing.notes = [...(existing.notes || []), note];
  await existing.save();

  emitTimelineSync({
    entityType: 'customer',
    entityId: existing._id,
    customerId: existing._id,
    companyName: existing.company_name,
    category: 'meeting_note',
    action: 'note_added',
  });

  return sendSuccess(res, note, { statusCode: 201 });
});

export const addCustomerContact = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid account ID.', 400);
  }
  const existing = await Customer.findOne({ _id: req.params.id, is_deleted: { $ne: true } });
  if (!existing) throw new AppError('Customer account not found.', 404);
  if (!(await canAccessCustomerDoc(req.user, existing))) {
    throw new AppError('Access denied.', 403);
  }

  const emailLower = String(req.body.email || '').trim().toLowerCase();
  if ((existing.contacts || []).some((c) => String(c.email || '').toLowerCase() === emailLower)) {
    throw new AppError(`Stakeholder with email ${emailLower} is already linked to this account.`, 409);
  }

  const contact = {
    id: `ctc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    name: req.body.name,
    email: emailLower,
    phone: req.body.phone || '',
    role: req.body.role || 'Stakeholder',
    is_primary: Boolean(req.body.is_primary),
  };

  existing.contacts = [...(existing.contacts || []), contact];
  await existing.save();

  return sendSuccess(res, contact, { statusCode: 201 });
});

export const removeCustomerContact = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid account ID.', 400);
  }
  const existing = await Customer.findOne({ _id: req.params.id, is_deleted: { $ne: true } });
  if (!existing) throw new AppError('Customer account not found.', 404);
  if (!(await canAccessCustomerDoc(req.user, existing))) {
    throw new AppError('Access denied.', 403);
  }

  const beforeLen = (existing.contacts || []).length;
  existing.contacts = (existing.contacts || []).filter((c) => c.id !== req.params.contactId);
  if (existing.contacts.length === beforeLen) {
    throw new AppError('Stakeholder contact not found.', 404);
  }
  await existing.save();

  return sendSuccess(res, { removed: true });
});

export const createCustomerDeal = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid account ID.', 400);
  }
  const customer = await Customer.findOne({ _id: req.params.id, is_deleted: { $ne: true } });
  if (!customer) throw new AppError('Customer account not found.', 404);
  if (!(await canAccessCustomerDoc(req.user, customer))) {
    throw new AppError('Access denied.', 403);
  }

  const d = req.body;
  const user = req.user;
  const ownerId = customer.owner_id || user._id;
  const ownerDoc = await User.findById(ownerId).select('manager_id').lean();
  const managerId =
    customer.assigned_manager || ownerDoc?.manager_id || (user.role === 'Manager' ? user._id : null);

  const stage = d.pipeline_stage || 'Qualification';
  const dealStatus = stage === 'Closed Won' ? 'Won' : stage === 'Closed Lost' ? 'Lost' : 'Open';
  const probability = d.probability ?? STAGE_DEFAULT_PROB[stage] ?? 25;
  const closedAt = dealStatus !== 'Open' ? new Date() : null;

  const count = await Deal.countDocuments();
  const dealCode = `DL-${4001 + count + Math.floor(Math.random() * 90)}`;

  const created = await Deal.create({
    deal_code: dealCode,
    deal_title: d.deal_title,
    customer_id: customer._id,
    company_name: customer.company_name,
    contact_person: d.contact_person || customer.primary_contact_name,
    deal_value: d.deal_value,
    pipeline_stage: stage,
    deal_status: dealStatus,
    health_status: 'On Track',
    probability,
    expected_closing_date: d.expected_closing_date || '',
    assigned_to: ownerId,
    assigned_manager: managerId,
    product_service: d.product_service || '',
    lead_source: 'Existing Account',
    priority: d.priority || 'Medium',
    description: d.description || '',
    closed_at: closedAt,
    created_by: user._id,
    updated_by: user._id,
  });

  await DealStageHistory.create({
    deal_id: created._id,
    from_stage: null,
    to_stage: stage,
    changed_by: user._id,
  });

  await writeAuditLog({
    userId: user._id,
    userName: `${user.first_name} ${user.last_name}`,
    userRole: user.role,
    action: 'CREATE_DEAL',
    module: 'Deals',
    recordId: created._id,
    newValue: {
      deal_code: dealCode,
      deal_title: created.deal_title,
      customer_id: String(customer._id),
      deal_value: created.deal_value,
    },
    ipAddress: req.ip || '',
  });

  if (dealStatus === 'Won') {
    await evaluateAndDispatchTargetMilestones({
      actor: user,
      triggerSource: 'account_deal_created_won',
    }).catch(() => {});
  }

  emitTimelineSync({
    entityType: 'customer',
    entityId: customer._id,
    customerId: customer._id,
    dealId: created._id,
    companyName: customer.company_name,
    category: 'all',
    action: 'deal_created',
  });

  return sendSuccess(res, { ...created.toJSON(), id: String(created._id) }, { statusCode: 201 });
});

export const sendCustomerEmail = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid account ID.', 400);
  }
  const customer = await Customer.findOne({ _id: req.params.id, is_deleted: { $ne: true } });
  if (!customer) throw new AppError('Customer account not found.', 404);
  if (!(await canAccessCustomerDoc(req.user, customer))) {
    throw new AppError('Access denied.', 403);
  }

  const {
    recipient_email,
    contact_name,
    subject,
    body,
    template_id,
    tracking_enabled = true,
    cta_url = '',
    cta_label = '',
    save_as_template = false,
    new_template_name = '',
    new_template_category = 'Follow-up',
  } = req.body;
  const emailLower = String(recipient_email).trim().toLowerCase();

  const matchingLead = await Lead.findOne({
    is_deleted: false,
    email: emailLower,
  })
    .select('first_name last_name interested_service estimated_budget')
    .lean();

  const resolvedContactName =
    String(contact_name || '').trim() ||
    (matchingLead
      ? `${matchingLead.first_name || ''} ${matchingLead.last_name || ''}`.trim()
      : '') ||
    customer.primary_contact_name;

  const [firstNamePart, ...restNameParts] = resolvedContactName.split(/\s+/).filter(Boolean);
  const mergeVars = {
    first_name: matchingLead?.first_name || firstNamePart || 'Team',
    last_name: matchingLead?.last_name || restNameParts.join(' ') || '',
    full_name: resolvedContactName,
    primary_contact: customer.primary_contact_name || resolvedContactName,
    company_name: customer.company_name || '',
    account_tier: customer.account_tier || 'Mid-Market',
    industry: customer.industry || 'Enterprise',
    interested_service: matchingLead?.interested_service || 'our enterprise solution',
    estimated_budget: matchingLead?.estimated_budget
      ? formatINR(matchingLead.estimated_budget)
      : customer.annual_revenue
        ? formatINR(customer.annual_revenue)
        : 'TBD',
    sender_name: `${req.user.first_name} ${req.user.last_name}`.trim(),
    sender_title: req.user.designation || req.user.role,
  };

  const resolvedSubject = interpolateEmailTemplate(subject, mergeVars);
  const resolvedBody = interpolateEmailTemplate(body, mergeVars);

  let resolvedTemplateId = null;
  let resolvedTemplateName = '';

  if (save_as_template && String(new_template_name || '').trim()) {
    const savedTpl = await EmailTemplate.create({
      name: String(new_template_name).trim(),
      category: new_template_category || 'Follow-up',
      subject,
      body,
      is_shared: true,
      created_by: req.user._id,
    });
    resolvedTemplateId = savedTpl._id;
    resolvedTemplateName = savedTpl.name;
  } else if (template_id && mongoose.isValidObjectId(template_id)) {
    const tpl = await EmailTemplate.findOne({
      _id: template_id,
      $or: [{ is_shared: true }, { created_by: req.user._id }],
    })
      .select('name')
      .lean();
    if (tpl) {
      resolvedTemplateId = tpl._id;
      resolvedTemplateName = tpl.name;
    }
  }

  const baseUrl = resolveTrackingBaseUrl(req);
  const trackedPayload = buildTrackedEmailContent({
    subject: resolvedSubject,
    body: resolvedBody,
    ctaUrl: cta_url,
    ctaLabel: cta_label,
    trackingEnabled: Boolean(tracking_enabled),
    baseUrl,
    senderName: mergeVars.sender_name,
    companyName: customer.company_name,
  });

  const delivery = await deliverOutboundEmail({
    to: emailLower,
    subject: resolvedSubject,
    text: trackedPayload.text,
    html: trackedPayload.html,
    replyTo: req.user.email,
    maxAttempts: 2,
    retryDelayMs: 100,
  });

  const logStatus = delivery.delivered
    ? 'Sent'
    : delivery.mode === 'logged_only'
      ? 'Logged'
      : 'Failed';

  const logged = await EmailLog.create({
    email_type: 'lead',
    customer_id: customer._id,
    lead_id: matchingLead?._id || customer.created_from_lead_id || null,
    contact_name: resolvedContactName,
    company_name: customer.company_name,
    recipient_email: emailLower,
    subject: resolvedSubject,
    body: trackedPayload.text,
    template_id: resolvedTemplateId,
    template_name: resolvedTemplateName,
    direction: 'Outbound',
    status: logStatus,
    message_id: delivery.messageId || '',
    error_message: delivery.delivered ? '' : String(delivery.error || '').slice(0, 400),
    tracking_enabled: trackedPayload.trackingEnabled,
    tracking_token: trackedPayload.trackingToken,
    tracked_links: trackedPayload.trackedLinks.map((lnk) => ({
      link_id: lnk.link_id,
      original_url: lnk.original_url,
      label: lnk.label,
      clicks: 0,
      last_clicked_at: null,
    })),
    sent_by: req.user._id,
    sent_at: new Date(),
  });

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'SEND_ACCOUNT_EMAIL',
    module: 'Customers',
    recordId: customer._id,
    newValue: {
      recipient_email: emailLower,
      subject: resolvedSubject,
      status: logStatus,
      template_name: resolvedTemplateName,
      tracking_enabled: trackedPayload.trackingEnabled,
    },
    ipAddress: req.ip || '',
  });

  emitTimelineSync({
    entityType: 'customer',
    entityId: customer._id,
    customerId: customer._id,
    leadId: matchingLead?._id || customer.created_from_lead_id || null,
    companyName: customer.company_name,
    category: 'email',
    action: 'email_sent',
  });

  return sendSuccess(
    res,
    {
      ...logged.toJSON(),
      id: String(logged._id),
      sent_by_name: mergeVars.sender_name,
      deliveryMode: delivery.mode,
      tracking_pixel_url: trackedPayload.pixelUrl || null,
      tracked_links: trackedPayload.trackedLinks,
    },
    { statusCode: 201 }
  );
});
