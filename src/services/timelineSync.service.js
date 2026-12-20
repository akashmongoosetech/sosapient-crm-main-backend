import { Activity, Customer, Deal, EmailLog, Lead } from '../models/index.js';
import { emitToRole } from '../realtime/socket.js';
import { escapeRegex } from '../utils/csv.js';

const CALL_ACTIVITY_TYPES = new Set(['Phone Call', 'WhatsApp', 'Follow-up']);
const MEETING_ACTIVITY_TYPES = new Set(['Meeting', 'Demo', 'Customer Visit', 'Internal Note', 'Task']);

function toSafeIso(value, fallbackIso = null) {
  if (!value) return fallbackIso || new Date().toISOString();
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) {
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
      return `${value.trim()}T12:00:00.000Z`;
    }
    return fallbackIso || new Date().toISOString();
  }
  return d.toISOString();
}

function getUserName(userObj, fallback = 'CRM Team') {
  if (!userObj || typeof userObj !== 'object') return fallback;
  const full = `${userObj.first_name || ''} ${userObj.last_name || ''}`.trim();
  return full || fallback;
}

export function emitTimelineSync(payload = {}) {
  try {
    const eventPayload = {
      entityType: payload.entityType || 'workspace',
      entityId: payload.entityId ? String(payload.entityId) : null,
      customerId: payload.customerId ? String(payload.customerId) : null,
      dealId: payload.dealId ? String(payload.dealId) : null,
      leadId: payload.leadId ? String(payload.leadId) : null,
      companyName: payload.companyName || null,
      category: payload.category || 'all',
      action: payload.action || 'updated',
      syncedAt: new Date().toISOString(),
    };
    emitToRole('Admin', 'timeline:sync', eventPayload);
    emitToRole('Manager', 'timeline:sync', eventPayload);
    emitToRole('Sales Executive', 'timeline:sync', eventPayload);
  } catch {
    // Non-blocking real-time signal
  }
}

export function buildTimelineSyncPayload({
  emailDocs = [],
  activityDocs = [],
  notes = [],
}) {
  const items = [];
  const seenIds = new Set();

  // 1. Recent Emails from EmailLog
  for (const e of emailDocs) {
    const sid = `email:${String(e._id || e.id)}`;
    if (seenIds.has(sid)) continue;
    seenIds.add(sid);

    const ts = toSafeIso(e.sent_at || e.created_at);
    const actorName = e.sent_by_name || getUserName(e.sent_by, 'CRM Team');
    items.push({
      id: sid,
      source_id: String(e._id || e.id),
      source_type: 'email_log',
      category: 'email',
      subtype: e.direction || 'Outbound',
      title: e.subject || '(No subject)',
      summary: `${e.direction || 'Outbound'} email · ${e.contact_name || e.recipient_email}`,
      body: e.body || '',
      status: e.status || 'Logged',
      direction: e.direction || 'Outbound',
      actor_name: actorName,
      contact_name: e.contact_name || '',
      recipient_email: e.recipient_email || '',
      template_name: e.template_name || '',
      tracking_enabled: Boolean(e.tracking_enabled),
      open_count: Number(e.open_count || 0),
      click_count: Number(e.click_count || 0),
      first_opened_at: e.first_opened_at ? toSafeIso(e.first_opened_at) : null,
      last_opened_at: e.last_opened_at ? toSafeIso(e.last_opened_at) : null,
      last_clicked_at: e.last_clicked_at ? toSafeIso(e.last_clicked_at) : null,
      due_date: ts.slice(0, 10),
      priority: '',
      is_upcoming: false,
      timestamp: ts,
    });
  }

  // 2. Scheduled Calls & Meeting Notes from Activity (skipping 'Email' already sourced from EmailLog)
  for (const a of activityDocs) {
    if (a.activity_type === 'Email') continue;
    const aid = `activity:${String(a._id || a.id)}`;
    if (seenIds.has(aid)) continue;
    seenIds.add(aid);

    const isCall = CALL_ACTIVITY_TYPES.has(a.activity_type);
    const category = isCall ? 'call' : MEETING_ACTIVITY_TYPES.has(a.activity_type) ? 'meeting_note' : 'meeting_note';
    const actorName = a.owner_name || getUserName(a.assigned_to, 'Unassigned');
    const dueIso = a.due_date && /^\d{4}-\d{2}-\d{2}$/.test(a.due_date)
      ? `${a.due_date}T12:00:00.000Z`
      : toSafeIso(a.updated_at || a.created_at);

    const bodyParts = [a.description || '', a.outcome ? `Outcome: ${a.outcome}` : ''].filter(Boolean);
    const isUpcoming = a.status === 'Scheduled';

    items.push({
      id: aid,
      source_id: String(a._id || a.id),
      source_type: 'activity',
      category,
      subtype: a.activity_type,
      title: a.title,
      summary: `${a.activity_type} · ${actorName}${a.due_date ? ` · Due ${a.due_date}` : ''}`,
      body: bodyParts.join('\n'),
      status: a.status || 'Scheduled',
      direction: '',
      actor_name: actorName,
      contact_name: '',
      recipient_email: '',
      due_date: a.due_date || '',
      priority: a.priority || 'Medium',
      is_upcoming: isUpcoming,
      timestamp: dueIso,
    });
  }

  // 3. Direct Account & Deal Meeting Notes
  for (const n of notes) {
    const nid = `note:${String(n.id || n._id || `${n.created_at}-${n.author}`)}`;
    if (seenIds.has(nid)) continue;
    seenIds.add(nid);

    const ts = toSafeIso(n.created_at);
    const scopeLabel = n.note_scope || 'Meeting Note';
    items.push({
      id: nid,
      source_id: String(n.id || ''),
      source_type: n.source_type || 'note',
      category: 'meeting_note',
      subtype: scopeLabel,
      title: `${scopeLabel} · ${n.author || 'Account Executive'}`,
      summary: `Captured by ${n.author || 'Account Executive'}`,
      body: n.text || '',
      status: 'Logged',
      direction: '',
      actor_name: n.author || 'Account Executive',
      contact_name: '',
      recipient_email: '',
      due_date: ts.slice(0, 10),
      priority: '',
      is_upcoming: false,
      timestamp: ts,
    });
  }

  items.sort((a, b) => new Date(b.timestamp || 0).getTime() - new Date(a.timestamp || 0).getTime());

  const counts = {
    total: items.length,
    emails: items.filter((i) => i.category === 'email').length,
    scheduledCalls: items.filter((i) => i.category === 'call').length,
    upcomingCalls: items.filter((i) => i.category === 'call' && i.status === 'Scheduled').length,
    meetingNotes: items.filter((i) => i.category === 'meeting_note').length,
  };

  return {
    syncedAt: new Date().toISOString(),
    syncMode: 'realtime',
    counts,
    items,
  };
}

export async function fetchDealTimelineSync(dealDoc) {
  const companyName = String(dealDoc.company_name || '').trim();
  const companyRx = companyName ? new RegExp(`^${escapeRegex(companyName)}$`, 'i') : null;

  const [customerDoc, leadDoc] = await Promise.all([
    dealDoc.customer_id
      ? Customer.findOne({ _id: dealDoc.customer_id, is_deleted: { $ne: true } }).lean()
      : companyRx
        ? Customer.findOne({ normalized_company: companyName.toLowerCase(), is_deleted: { $ne: true } }).lean()
        : Promise.resolve(null),
    dealDoc.lead_id
      ? Lead.findOne({ _id: dealDoc.lead_id, is_deleted: false }).lean()
      : Promise.resolve(null),
  ]);

  const emailAddresses = Array.from(
    new Set(
      [
        leadDoc?.email,
        customerDoc?.primary_email,
        ...(customerDoc?.contacts || []).map((c) => c.email),
      ]
        .map((x) => String(x || '').trim().toLowerCase())
        .filter(Boolean)
    )
  );

  const emailOr = [];
  if (dealDoc.lead_id) emailOr.push({ lead_id: dealDoc.lead_id });
  if (customerDoc?._id) emailOr.push({ customer_id: customerDoc._id });
  if (companyRx) emailOr.push({ company_name: companyRx });
  if (emailAddresses.length > 0) emailOr.push({ recipient_email: { $in: emailAddresses } });

  const activityOr = [{ deal_id: dealDoc._id }];
  if (dealDoc.lead_id) activityOr.push({ lead_id: dealDoc.lead_id });

  const [emailDocs, activityDocs] = await Promise.all([
    emailOr.length > 0
      ? EmailLog.find({ $or: emailOr })
          .sort({ sent_at: -1 })
          .limit(60)
          .populate('sent_by', 'first_name last_name')
          .lean()
      : Promise.resolve([]),
    Activity.find({ $or: activityOr })
      .sort({ due_date: -1, updated_at: -1 })
      .limit(60)
      .populate('assigned_to', 'first_name last_name')
      .lean(),
  ]);

  const mergedNotes = [
    ...(dealDoc.notes || []).map((n) => ({
      ...n,
      source_type: 'deal_note',
      note_scope: 'Deal Meeting Note',
    })),
    ...(customerDoc?.notes || []).map((n) => ({
      ...n,
      source_type: 'customer_note',
      note_scope: 'Account Note',
    })),
  ];

  return buildTimelineSyncPayload({
    emailDocs,
    activityDocs,
    notes: mergedNotes,
  });
}

export async function fetchCustomerTimelineSync(customerDoc, ctx) {
  const companyRx = new RegExp(`^${escapeRegex(customerDoc.company_name || '')}$`, 'i');

  const [dealDocs, leadDocs] = await Promise.all([
    Deal.find({
      $and: [
        ctx.dealScope,
        { $or: [{ customer_id: customerDoc._id }, { company_name: companyRx }] },
      ],
    })
      .select('_id notes deal_code deal_title')
      .lean(),
    Lead.find({
      $and: [
        ctx.leadScope,
        { $or: [{ customer_id: customerDoc._id }, { company_name: companyRx }] },
      ],
    })
      .select('_id email notes')
      .lean(),
  ]);

  const dealIds = dealDocs.map((d) => d._id);
  const leadIds = leadDocs.map((l) => l._id);

  const contactEmails = Array.from(
    new Set(
      [
        String(customerDoc.primary_email || '').toLowerCase(),
        ...(customerDoc.contacts || []).map((c) => String(c.email || '').toLowerCase()),
        ...leadDocs.map((l) => String(l.email || '').toLowerCase()),
      ].filter(Boolean)
    )
  );

  const emailOr = [{ customer_id: customerDoc._id }, { company_name: companyRx }];
  if (leadIds.length > 0) emailOr.push({ lead_id: { $in: leadIds } });
  if (contactEmails.length > 0) emailOr.push({ recipient_email: { $in: contactEmails } });

  const activityOr = [];
  if (dealIds.length > 0) activityOr.push({ deal_id: { $in: dealIds } });
  if (leadIds.length > 0) activityOr.push({ lead_id: { $in: leadIds } });

  const [emailDocs, activityDocs] = await Promise.all([
    EmailLog.find({ $or: emailOr })
      .sort({ sent_at: -1 })
      .limit(60)
      .populate('sent_by', 'first_name last_name')
      .lean(),
    activityOr.length > 0
      ? Activity.find({ $or: activityOr })
          .sort({ due_date: -1, updated_at: -1 })
          .limit(60)
          .populate('assigned_to', 'first_name last_name')
          .lean()
      : Promise.resolve([]),
  ]);

  const dealNotes = dealDocs.flatMap((d) =>
    (d.notes || []).map((n) => ({
      ...n,
      source_type: 'deal_note',
      note_scope: `Deal Note (${d.deal_code || d.deal_title})`,
    }))
  );

  const accountNotes = (customerDoc.notes || []).map((n) => ({
    ...n,
    source_type: 'customer_note',
    note_scope: 'Account Meeting Note',
  }));

  return buildTimelineSyncPayload({
    emailDocs,
    activityDocs,
    notes: [...accountNotes, ...dealNotes],
  });
}
