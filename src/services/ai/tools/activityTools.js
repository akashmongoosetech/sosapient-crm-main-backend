import { Activity, Customer, EmailLog, Lead } from '../../../models/index.js';
import { getTeamUserIds } from '../../../middleware/auth.middleware.js';

function escapeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function buildActivityScopeFilter(user) {
  if (user.role === 'HR') {
    const err = new Error('Access denied: HR role cannot view sales activities or follow-ups.');
    err.code = 'RBAC_DENIED';
    err.statusCode = 403;
    throw err;
  }
  if (user.role === 'Admin') return {};
  if (user.role === 'Manager') {
    const teamIds = await getTeamUserIds(user.id);
    return { $or: [{ assigned_to: { $in: teamIds } }, { created_by: { $in: teamIds } }] };
  }
  return { $or: [{ assigned_to: user._id }, { created_by: user._id }] };
}

function formatActivity(a) {
  return {
    id: String(a._id),
    activity_type: a.activity_type,
    title: a.title,
    description: a.description || '',
    due_date: a.due_date,
    priority: a.priority,
    status: a.status,
    outcome: a.outcome || '',
    assigned_to: a.assigned_to ? `${a.assigned_to.first_name} ${a.assigned_to.last_name}` : 'Unassigned',
    lead: a.lead_id ? `${a.lead_id.lead_code} (${a.lead_id.first_name} ${a.lead_id.last_name} - ${a.lead_id.company_name})` : null,
    deal: a.deal_id ? `${a.deal_id.deal_code} (${a.deal_id.deal_title})` : null,
  };
}

function activityToSourceCard(a) {
  return {
    type: 'activity',
    id: String(a._id),
    code: a.activity_type || 'TASK',
    title: a.title,
    subtitle: `Due ${a.due_date || 'N/A'} • ${a.assigned_to ? `${a.assigned_to.first_name} ${a.assigned_to.last_name}` : 'Unassigned'}`,
    status: a.status,
    metric: a.priority,
    route: '/app/activities',
    searchQuery: a.title,
  };
}

export async function getFollowUps(user, args = {}) {
  const scope = await buildActivityScopeFilter(user);
  const mode = args.mode || 'pending';
  const todayIso = new Date().toISOString().slice(0, 10);
  const next7Iso = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
  const conditions = [scope];

  if (mode === 'overdue') {
    conditions.push({ $or: [{ status: 'Overdue' }, { status: 'Scheduled', due_date: { $lt: todayIso } }] });
  } else if (mode === 'upcoming') {
    conditions.push({ status: 'Scheduled', due_date: { $gte: todayIso, $lte: next7Iso } });
  } else if (mode === 'pending') {
    conditions.push({ status: { $in: ['Scheduled', 'Overdue'] } });
  }

  if (args.query) {
    const rx = new RegExp(escapeRegex(args.query), 'i');
    conditions.push({ $or: [{ title: rx }, { description: rx }, { outcome: rx }] });
  }

  const filter = conditions.length === 1 ? conditions[0] : { $and: conditions };
  const activities = await Activity.find(filter)
    .sort({ due_date: 1 })
    .limit(15)
    .populate('assigned_to', 'first_name last_name')
    .populate('lead_id', 'lead_code first_name last_name company_name')
    .populate('deal_id', 'deal_code deal_title')
    .lean();

  return {
    data: { mode, asOfDate: todayIso, count: activities.length, activities: activities.map(formatActivity) },
    sources: activities.slice(0, 6).map(activityToSourceCard),
  };
}

export async function getCustomerInteractionHistory(user, args = {}) {
  if (user.role === 'HR') {
    const err = new Error('Access denied: HR role cannot access customer interaction history.');
    err.code = 'RBAC_DENIED';
    err.statusCode = 403;
    throw err;
  }
  const query = String(args.query || '').trim();
  if (!query) return { data: { found: false, message: 'Provide a customer or company name.' }, sources: [] };

  const rx = new RegExp(escapeRegex(query), 'i');
  const leadScope =
    user.role === 'Admin'
      ? { is_deleted: false }
      : user.role === 'Manager'
        ? { is_deleted: false, $or: [{ assigned_manager: user._id }, { assigned_to: { $in: await getTeamUserIds(user.id) } }] }
        : { is_deleted: false, $or: [{ assigned_to: user._id }, { created_by: user._id }] };

  const [leads, customers] = await Promise.all([
    Lead.find({ $and: [leadScope, { $or: [{ company_name: rx }, { first_name: rx }, { last_name: rx }, { email: rx }] }] }).limit(5).lean(),
    user.role === 'Admin' || user.role === 'Manager'
      ? Customer.find({ $or: [{ company_name: rx }, { primary_contact_name: rx }, { primary_email: rx }] }).limit(5).lean()
      : [],
  ]);

  const leadIds = leads.map((l) => l._id);
  const customerIds = customers.map((c) => c._id);

  const [activities, emails] = await Promise.all([
    leadIds.length > 0 ? Activity.find({ lead_id: { $in: leadIds } }).sort({ due_date: -1 }).limit(10).populate('assigned_to', 'first_name last_name').lean() : [],
    leadIds.length > 0 || customerIds.length > 0
      ? EmailLog.find({
          $or: [
            ...(leadIds.length > 0 ? [{ lead_id: { $in: leadIds } }] : []),
            ...(customerIds.length > 0 ? [{ customer_id: { $in: customerIds } }] : []),
          ],
        }).sort({ sent_at: -1 }).limit(8).select('subject direction status contact_name company_name sent_at').lean()
      : [],
  ]);

  return {
    data: {
      found: leads.length > 0 || customers.length > 0,
      matchedCustomers: customers.map((c) => ({ id: String(c._id), customer_code: c.customer_code, company_name: c.company_name, primary_contact_name: c.primary_contact_name, primary_email: c.primary_email, phone: c.phone, industry: c.industry })),
      matchedLeadsCount: leads.length,
      activities: activities.map(formatActivity),
      emails: emails.map((e) => ({ subject: e.subject, direction: e.direction, status: e.status, contact_name: e.contact_name, company_name: e.company_name, sent_at: e.sent_at })),
    },
    sources: activities.slice(0, 4).map(activityToSourceCard),
  };
}
