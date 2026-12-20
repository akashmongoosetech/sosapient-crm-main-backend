import mongoose from 'mongoose';
import { Activity, Deal, Employee, Notification, SalesTarget } from '../models/index.js';
import { getTeamUserIds } from '../middleware/auth.middleware.js';
import {
  createNotification,
  serializeNotification,
  writeAuditLog,
} from '../services/audit.service.js';
import { emitUnreadSyncToUser } from '../services/notification.service.js';
import { scoreSingleLead } from '../services/scoring.service.js';
import { evaluateAndDispatchTargetMilestones } from '../services/targetMilestoneAlert.service.js';
import { emitTimelineSync } from '../services/timelineSync.service.js';
import { sendSuccess } from '../utils/apiResponse.js';
import { AppError } from '../utils/AppError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { escapeRegex } from '../utils/csv.js';

// ======================== EMPLOYEES ========================

export const listEmployees = asyncHandler(async (req, res) => {
  const search = String(req.query.search || '').trim();
  const department = String(req.query.department || '').trim();
  const status = String(req.query.status || '').trim();

  const query = {};
  if (search) {
    const regex = new RegExp(escapeRegex(search), 'i');
    query.$or = [
      { first_name: regex },
      { last_name: regex },
      { email: regex },
      { employee_code: regex },
      { designation: regex },
    ];
  }
  if (department && department !== 'All') query.department = department;
  if (status && status !== 'All') query.employment_status = status;

  const [docs, departments] = await Promise.all([
    Employee.find(query)
      .sort({ employee_code: 1 })
      .populate('reporting_manager_id', 'first_name last_name')
      .lean(),
    Employee.distinct('department'),
  ]);

  return sendSuccess(res, {
    items: docs.map((e) => ({
      ...e,
      id: String(e._id),
      _id: undefined,
      reporting_manager_id: e.reporting_manager_id ? String(e.reporting_manager_id._id) : null,
      reporting_manager_name: e.reporting_manager_id
        ? `${e.reporting_manager_id.first_name} ${e.reporting_manager_id.last_name}`
        : null,
    })),
    departments: departments.sort(),
  });
});

export const createEmployee = asyncHandler(async (req, res) => {
  const d = req.body;
  const dup = await Employee.findOne({ email: d.email.toLowerCase() }).select('_id').lean();
  if (dup) throw new AppError('An employee profile with this email already exists.', 409);

  const count = await Employee.countDocuments();
  const code = `EMP-${1001 + count + Math.floor(Math.random() * 50)}`;

  const created = await Employee.create({
    ...d,
    employee_code: code,
    email: d.email.toLowerCase(),
    reporting_manager_id:
      d.reporting_manager_id && mongoose.isValidObjectId(d.reporting_manager_id)
        ? d.reporting_manager_id
        : null,
  });

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'CREATE_EMPLOYEE',
    module: 'Employees',
    recordId: created._id,
    newValue: { employee_code: code, name: `${d.first_name} ${d.last_name}`, department: d.department },
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, created.toJSON(), { statusCode: 201 });
});

export const updateEmployee = asyncHandler(async (req, res) => {
  const existing = await Employee.findById(req.params.id);
  if (!existing) throw new AppError('Employee not found.', 404);

  const prev = { employment_status: existing.employment_status, department: existing.department };
  const fields = [
    'first_name',
    'last_name',
    'mobile',
    'department',
    'designation',
    'employment_type',
    'employment_status',
    'assigned_role',
    'address',
    'emergency_contact',
    'onboarding_stage',
  ];

  for (const field of fields) {
    if (req.body[field] !== undefined) existing[field] = req.body[field];
  }
  if (req.body.reporting_manager_id !== undefined) {
    existing.reporting_manager_id =
      req.body.reporting_manager_id && mongoose.isValidObjectId(req.body.reporting_manager_id)
        ? req.body.reporting_manager_id
        : null;
  }
  await existing.save();

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'UPDATE_EMPLOYEE',
    module: 'Employees',
    recordId: existing._id,
    previousValue: prev,
    newValue: { employment_status: existing.employment_status, department: existing.department },
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, existing.toJSON());
});

export const deleteEmployee = asyncHandler(async (req, res) => {
  const existing = await Employee.findById(req.params.id);
  if (!existing) throw new AppError('Employee not found.', 404);

  await existing.deleteOne();

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'DELETE_EMPLOYEE',
    module: 'Employees',
    recordId: existing._id,
    previousValue: { employee_code: existing.employee_code },
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, { deleted: true });
});

// ======================== ACTIVITIES ========================

export const listActivities = asyncHandler(async (req, res) => {
  const user = req.user;
  const query = {};

  if (user.role === 'Manager') {
    const teamIds = await getTeamUserIds(user.id);
    query.assigned_to = { $in: teamIds };
  } else if (user.role === 'Sales Executive') {
    query.assigned_to = user._id;
  }

  const status = String(req.query.status || '').trim();
  const type = String(req.query.type || '').trim();
  const search = String(req.query.search || '').trim();
  const startDate = String(req.query.startDate || '').trim();
  const endDate = String(req.query.endDate || '').trim();

  if (status && status !== 'All') query.status = status;
  if (type && type !== 'All') query.activity_type = type;

  const dueRange = {};
  if (/^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
    dueRange.$gte = startDate;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
    dueRange.$lte = endDate;
  }
  if (Object.keys(dueRange).length > 0) {
    query.due_date = dueRange;
  }

  if (search) {
    const regex = new RegExp(escapeRegex(search), 'i');
    query.$or = [{ title: regex }, { description: regex }, { outcome: regex }];
  }

  const docs = await Activity.find(query)
    .sort({ due_date: 1 })
    .populate('assigned_to', 'first_name last_name avatar_color')
    .populate('lead_id', 'company_name')
    .populate('deal_id', 'deal_title')
    .lean();

  return sendSuccess(res, {
    items: docs.map((a) => ({
      ...a,
      id: String(a._id),
      _id: undefined,
      assigned_to: a.assigned_to ? String(a.assigned_to._id) : null,
      owner_name: a.assigned_to ? `${a.assigned_to.first_name} ${a.assigned_to.last_name}` : '',
      owner_color: a.assigned_to?.avatar_color || '#635BDB',
      lead_id: a.lead_id ? String(a.lead_id._id) : null,
      lead_company: a.lead_id?.company_name || null,
      deal_id: a.deal_id ? String(a.deal_id._id) : null,
      deal_title: a.deal_id?.deal_title || null,
    })),
  });
});

export const createActivity = asyncHandler(async (req, res) => {
  const d = req.body;
  const user = req.user;
  const ownerId =
    d.assigned_to &&
    mongoose.isValidObjectId(d.assigned_to) &&
    (user.role === 'Admin' || user.role === 'Manager')
      ? d.assigned_to
      : user._id;

  const created = await Activity.create({
    ...d,
    lead_id: d.lead_id && mongoose.isValidObjectId(d.lead_id) ? d.lead_id : null,
    deal_id: d.deal_id && mongoose.isValidObjectId(d.deal_id) ? d.deal_id : null,
    assigned_to: ownerId,
    created_by: user._id,
  });

  if (String(ownerId) !== user.id) {
    await createNotification({
      userId: ownerId,
      title: 'Follow-up Scheduled',
      message: `${user.first_name} ${user.last_name} assigned "${d.title}" due ${d.due_date}.`,
      type: 'info',
      entityType: 'activity',
      entityId: created._id,
    });
  }

  if (created.lead_id) {
    await scoreSingleLead(created.lead_id);
  }

  emitTimelineSync({
    entityType: 'activity',
    entityId: created._id,
    dealId: created.deal_id,
    leadId: created.lead_id,
    category: ['Phone Call', 'WhatsApp', 'Follow-up'].includes(created.activity_type)
      ? 'call'
      : 'meeting_note',
    action: 'activity_created',
  });

  return sendSuccess(res, created.toJSON(), { statusCode: 201 });
});

export const updateActivity = asyncHandler(async (req, res) => {
  const existing = await Activity.findById(req.params.id);
  if (!existing) throw new AppError('Activity not found.', 404);

  const user = req.user;
  if (user.role === 'Sales Executive' && String(existing.assigned_to) !== user.id) {
    throw new AppError('Access denied.', 403);
  }
  if (user.role === 'Manager') {
    const teamIds = await getTeamUserIds(user.id);
    if (!teamIds.includes(String(existing.assigned_to))) {
      throw new AppError('Access denied.', 403);
    }
  }

  for (const field of ['title', 'description', 'status', 'priority', 'due_date', 'outcome']) {
    if (req.body[field] !== undefined) existing[field] = req.body[field];
  }
  await existing.save();

  emitTimelineSync({
    entityType: 'activity',
    entityId: existing._id,
    dealId: existing.deal_id,
    leadId: existing.lead_id,
    category: ['Phone Call', 'WhatsApp', 'Follow-up'].includes(existing.activity_type)
      ? 'call'
      : 'meeting_note',
    action: 'activity_updated',
  });

  return sendSuccess(res, existing.toJSON());
});

export const deleteActivity = asyncHandler(async (req, res) => {
  const existing = await Activity.findById(req.params.id);
  if (!existing) throw new AppError('Activity not found.', 404);

  const dealId = existing.deal_id;
  const leadId = existing.lead_id;
  await existing.deleteOne();

  emitTimelineSync({
    entityType: 'activity',
    entityId: req.params.id,
    dealId,
    leadId,
    category: 'all',
    action: 'activity_deleted',
  });

  return sendSuccess(res, { deleted: true });
});

// ======================== SALES TARGETS ========================

export const listTargets = asyncHandler(async (req, res) => {
  const user = req.user;
  let query = {};

  if (user.role === 'Manager') {
    const teamIds = await getTeamUserIds(user.id);
    query = {
      $or: [{ assigned_manager_id: user._id }, { assigned_user_id: { $in: teamIds } }],
    };
  } else if (user.role === 'Sales Executive') {
    query = { assigned_user_id: user._id };
  }

  const targets = await SalesTarget.find(query)
    .sort({ scope: 1, start_date: -1 })
    .populate('assigned_user_id', 'first_name last_name')
    .populate('assigned_manager_id', 'first_name last_name')
    .lean();

  const wonDeals = await Deal.find({ is_deleted: false, deal_status: 'Won' })
    .select('deal_value assigned_to assigned_manager closed_at updated_at created_at')
    .lean();

  const items = await Promise.all(
    targets.map(async (t) => {
      const startMs = new Date(`${t.start_date}T00:00:00Z`).getTime();
      const endMs = new Date(`${t.end_date}T23:59:59Z`).getTime();

      let eligible = wonDeals.filter((d) => {
        const ts = new Date(d.closed_at || d.updated_at || d.created_at).getTime();
        return ts >= startMs && ts <= endMs;
      });

      if (t.scope === 'Team' && t.assigned_manager_id) {
        const mgrId = String(t.assigned_manager_id._id || t.assigned_manager_id);
        const teamIds = await getTeamUserIds(mgrId);
        eligible = eligible.filter(
          (d) => String(d.assigned_manager) === mgrId || teamIds.includes(String(d.assigned_to))
        );
      } else if (t.scope === 'Individual' && t.assigned_user_id) {
        const uid = String(t.assigned_user_id._id || t.assigned_user_id);
        eligible = eligible.filter((d) => String(d.assigned_to) === uid);
      }

      const achieved = eligible.reduce((s, d) => s + Number(d.deal_value || 0), 0);
      const remaining = Math.max(0, t.target_amount - achieved);
      const achievementPct =
        t.target_amount > 0 ? Number(((achieved / t.target_amount) * 100).toFixed(1)) : 0;

      return {
        ...t,
        id: String(t._id),
        _id: undefined,
        assigned_user_id: t.assigned_user_id ? String(t.assigned_user_id._id) : null,
        assigned_user_name: t.assigned_user_id
          ? `${t.assigned_user_id.first_name} ${t.assigned_user_id.last_name}`
          : null,
        assigned_manager_id: t.assigned_manager_id ? String(t.assigned_manager_id._id) : null,
        assigned_manager_name: t.assigned_manager_id
          ? `${t.assigned_manager_id.first_name} ${t.assigned_manager_id.last_name}`
          : null,
        achieved_amount: achieved,
        remaining_amount: remaining,
        achievement_pct: achievementPct,
      };
    })
  );

  return sendSuccess(res, { items });
});

export const createTarget = asyncHandler(async (req, res) => {
  const d = req.body;
  const created = await SalesTarget.create({
    ...d,
    assigned_user_id:
      d.assigned_user_id && mongoose.isValidObjectId(d.assigned_user_id)
        ? d.assigned_user_id
        : null,
    assigned_manager_id:
      d.assigned_manager_id && mongoose.isValidObjectId(d.assigned_manager_id)
        ? d.assigned_manager_id
        : null,
    created_by: req.user._id,
  });

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'CREATE_TARGET',
    module: 'Sales Targets',
    recordId: created._id,
    newValue: { title: d.title, target_amount: d.target_amount, scope: d.scope },
    ipAddress: req.ip || '',
  });

  if (created.milestone_alerts_enabled !== false) {
    await evaluateAndDispatchTargetMilestones({
      targetIds: [created._id],
      actor: req.user,
      triggerSource: 'target_created',
    }).catch(() => {});
  }

  const freshCreated = await SalesTarget.findById(created._id).lean();
  return sendSuccess(res, { ...(freshCreated || created.toJSON()), id: String(created._id) }, { statusCode: 201 });
});

export const updateTarget = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid target ID.', 400);
  }
  const existing = await SalesTarget.findById(req.params.id);
  if (!existing) {
    throw new AppError('Sales target not found.', 404);
  }

  if (req.user.role === 'Manager') {
    const teamIds = await getTeamUserIds(req.user.id);
    const ownsTeamTarget =
      String(existing.assigned_manager_id || '') === String(req.user._id) ||
      teamIds.includes(String(existing.assigned_user_id || ''));
    if (!ownsTeamTarget) {
      throw new AppError('You can only update sales targets belonging to your team.', 403);
    }
  }

  const d = req.body;
  const previousAmount = existing.target_amount;
  const updateFields = {};
  for (const key of [
    'title',
    'scope',
    'period',
    'period_label',
    'start_date',
    'end_date',
    'target_amount',
    'milestone_alerts_enabled',
    'milestone_email_alerts_enabled',
    'milestone_thresholds',
    'additional_alert_emails',
  ]) {
    if (d[key] !== undefined) updateFields[key] = d[key];
  }
  if (d.assigned_user_id !== undefined) {
    updateFields.assigned_user_id =
      d.assigned_user_id && mongoose.isValidObjectId(d.assigned_user_id) ? d.assigned_user_id : null;
  }
  if (d.assigned_manager_id !== undefined) {
    updateFields.assigned_manager_id =
      d.assigned_manager_id && mongoose.isValidObjectId(d.assigned_manager_id)
        ? d.assigned_manager_id
        : null;
  }

  const updated = await SalesTarget.findByIdAndUpdate(
    existing._id,
    { $set: updateFields },
    { returnDocument: 'after' }
  );

  // If quota target increased, reset milestone dispatches that haven't been achieved under the new quota
  if (d.target_amount !== undefined && Number(d.target_amount) > Number(previousAmount)) {
    const dispatches = Array.isArray(updated?.milestone_dispatches) ? updated.milestone_dispatches : [];
    const retained = dispatches.filter((item) => {
      const achieved = Number(item.achieved_amount || 0);
      const pctAtNewQuota = (achieved / Number(d.target_amount)) * 100;
      return pctAtNewQuota >= Number(item.pct);
    });
    if (retained.length !== dispatches.length) {
      await SalesTarget.updateOne({ _id: existing._id }, { $set: { milestone_dispatches: retained } });
    }
  }

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'UPDATE_TARGET',
    module: 'Sales Targets',
    recordId: existing._id,
    oldValue: { target_amount: previousAmount },
    newValue: updateFields,
    ipAddress: req.ip || '',
  });

  if (updated?.milestone_alerts_enabled !== false) {
    await evaluateAndDispatchTargetMilestones({
      targetIds: [existing._id],
      actor: req.user,
      triggerSource: 'target_updated',
    }).catch(() => {});
  }

  const latest = await SalesTarget.findById(existing._id).lean();
  return sendSuccess(res, { ...(latest || updated.toJSON()), id: String(existing._id) });
});

export const evaluateTargetMilestones = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid target ID.', 400);
  }
  const existing = await SalesTarget.findById(req.params.id);
  if (!existing) {
    throw new AppError('Sales target not found.', 404);
  }

  if (req.user.role === 'Manager') {
    const teamIds = await getTeamUserIds(req.user.id);
    const ownsTeamTarget =
      String(existing.assigned_manager_id || '') === String(req.user._id) ||
      teamIds.includes(String(existing.assigned_user_id || ''));
    if (!ownsTeamTarget) {
      throw new AppError('You can only evaluate milestones for sales targets belonging to your team.', 403);
    }
  }

  const result = await evaluateAndDispatchTargetMilestones({
    targetIds: [existing._id],
    actor: req.user,
    triggerSource: 'manual_sync',
  });

  return sendSuccess(res, result);
});

export const deleteTarget = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid target ID.', 400);
  }
  await SalesTarget.findByIdAndDelete(req.params.id);
  return sendSuccess(res, { deleted: true });
});

// ======================== NOTIFICATIONS ========================

export const listNotifications = asyncHandler(async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(5, Number(req.query.limit) || 25));
  const skip = (page - 1) * limit;
  const unreadOnly = String(req.query.unreadOnly || '').toLowerCase() === 'true';
  const eventType = String(req.query.eventType || '').trim();

  const query = { user_id: req.user._id };
  if (unreadOnly) query.is_read = 0;
  if (eventType && eventType !== 'ALL') query.event_type = eventType;

  const [total, docs, unreadCount] = await Promise.all([
    Notification.countDocuments(query),
    Notification.find(query).sort({ created_at: -1 }).skip(skip).limit(limit).lean(),
    Notification.countDocuments({ user_id: req.user._id, is_read: 0 }),
  ]);

  const totalPages = Math.max(1, Math.ceil(total / limit));
  return sendSuccess(
    res,
    {
      items: docs.map(serializeNotification),
      total,
      page,
      limit,
      totalPages,
      unreadCount,
    },
    { pagination: { total, page, limit, totalPages } }
  );
});

export const getUnreadNotificationCount = asyncHandler(async (req, res) => {
  const unreadCount = await Notification.countDocuments({ user_id: req.user._id, is_read: 0 });
  return sendSuccess(res, { unreadCount });
});

export const markNotificationRead = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid notification ID.', 400);
  }
  const updated = await Notification.findOneAndUpdate(
    { _id: req.params.id, user_id: req.user._id },
    { $set: { is_read: 1, read_at: new Date() } },
    { new: true }
  ).lean();

  if (!updated) {
    throw new AppError('Notification not found.', 404);
  }

  const unreadCount = await Notification.countDocuments({ user_id: req.user._id, is_read: 0 });
  await emitUnreadSyncToUser(req.user._id, {
    action: 'read',
    notificationId: String(updated._id),
  });

  return sendSuccess(res, {
    read: true,
    id: String(updated._id),
    unreadCount,
  });
});

export const markAllNotificationsRead = asyncHandler(async (req, res) => {
  const now = new Date();
  const result = await Notification.updateMany(
    { user_id: req.user._id, is_read: 0 },
    { $set: { is_read: 1, read_at: now } }
  );

  await emitUnreadSyncToUser(req.user._id, { action: 'read-all' });

  return sendSuccess(res, {
    readAll: true,
    modifiedCount: result.modifiedCount || 0,
    unreadCount: 0,
  });
});

export const deleteNotification = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid notification ID.', 400);
  }
  const deleted = await Notification.findOneAndDelete({
    _id: req.params.id,
    user_id: req.user._id,
  }).lean();

  if (!deleted) {
    throw new AppError('Notification not found.', 404);
  }

  const unreadCount = await Notification.countDocuments({ user_id: req.user._id, is_read: 0 });
  await emitUnreadSyncToUser(req.user._id, {
    action: 'deleted',
    notificationId: String(deleted._id),
  });

  return sendSuccess(res, {
    deleted: true,
    id: String(deleted._id),
    unreadCount,
  });
});
