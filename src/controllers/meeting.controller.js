import mongoose from 'mongoose';
import { ClientMeeting, Customer, Deal, Lead, User } from '../models/index.js';
import { getTeamUserIds } from '../middleware/auth.middleware.js';
import { createNotification, writeAuditLog } from '../services/audit.service.js';
import {
  buildMeetingIcsContent,
  dispatchMeetingEmail,
  emitMeetingSync,
  findHostConflictingMeeting,
  formatMeetingDateTimeInZone,
  generateUniqueMeetingIcsUid,
  getHostAvailabilityForDate,
  normalizeSafeTimeZone,
  processDueMeetingReminders,
  resolveMeetingEntityContext,
  serializeClientMeeting,
  syncMeetingToActivityAndTimeline,
} from '../services/meetingScheduler.service.js';
import { sendSuccess } from '../utils/apiResponse.js';
import { AppError } from '../utils/AppError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { escapeRegex } from '../utils/csv.js';

async function buildMeetingScopeFilter(user) {
  if (user.role === 'Admin') return {};
  if (user.role === 'Manager') {
    const teamIds = await getTeamUserIds(user.id);
    return {
      $or: [{ host_user_id: { $in: teamIds } }, { created_by: user._id }],
    };
  }
  return { host_user_id: user._id };
}

async function canAccessMeeting(user, meeting) {
  if (!user || !meeting) return false;
  if (user.role === 'Admin') return true;
  const hostId = String(meeting.host_user_id?._id || meeting.host_user_id || '');
  const createdById = String(meeting.created_by?._id || meeting.created_by || '');
  if (user.role === 'Manager') {
    const teamIds = await getTeamUserIds(user.id);
    return teamIds.includes(hostId) || createdById === user.id;
  }
  return hostId === user.id;
}

async function resolveAllowedHostId(actorUser, requestedHostId) {
  if (!requestedHostId || !mongoose.isValidObjectId(requestedHostId)) {
    return actorUser._id;
  }
  const candidateId = String(requestedHostId);
  if (candidateId === actorUser.id) return actorUser._id;

  if (actorUser.role === 'Admin') {
    const target = await User.findOne({ _id: candidateId, status: 'active' }).select('_id').lean();
    if (!target) throw new AppError('Selected meeting host was not found or is inactive.', 404);
    return target._id;
  }
  if (actorUser.role === 'Manager') {
    const teamIds = await getTeamUserIds(actorUser.id);
    if (!teamIds.includes(candidateId)) {
      throw new AppError('Managers can only schedule meetings for themselves or direct reports.', 403);
    }
    return candidateId;
  }
  throw new AppError('You can only check availability or schedule meetings for your own calendar.', 403);
}

function computeReminderDueAt(startAt, reminderMinutesBefore) {
  const mins = Number(reminderMinutesBefore || 0);
  if (mins <= 0) return null;
  return new Date(startAt.getTime() - mins * 60000);
}

export const listMeetings = asyncHandler(async (req, res) => {
  const scopeFilter = await buildMeetingScopeFilter(req.user);
  const queryParts = [scopeFilter];

  const status = String(req.query.status || '').trim();
  if (status && status !== 'All') {
    queryParts.push({ status });
  }

  const upcomingOnly = String(req.query.upcomingOnly || '').toLowerCase() === 'true';
  if (upcomingOnly) {
    queryParts.push({ status: 'Confirmed', end_at: { $gte: new Date(Date.now() - 30 * 60000) } });
  }

  if (req.query.customer_id && mongoose.isValidObjectId(req.query.customer_id)) {
    queryParts.push({ customer_id: req.query.customer_id });
  }
  if (req.query.deal_id && mongoose.isValidObjectId(req.query.deal_id)) {
    queryParts.push({ deal_id: req.query.deal_id });
  }
  if (req.query.lead_id && mongoose.isValidObjectId(req.query.lead_id)) {
    queryParts.push({ lead_id: req.query.lead_id });
  }

  const search = String(req.query.search || '').trim();
  if (search) {
    const rx = new RegExp(escapeRegex(search), 'i');
    queryParts.push({
      $or: [
        { title: rx },
        { attendee_name: rx },
        { attendee_email: rx },
        { company_name: rx },
      ],
    });
  }

  const finalQuery = queryParts.length === 1 ? queryParts[0] : { $and: queryParts };

  const docs = await ClientMeeting.find(finalQuery)
    .sort({ start_at: 1 })
    .limit(60)
    .populate('host_user_id', 'first_name last_name email avatar_color')
    .populate('deal_id', 'deal_title company_name')
    .populate('customer_id', 'company_name')
    .lean();

  const nowMs = Date.now();
  const items = docs.map(serializeClientMeeting);
  const confirmedUpcoming = items.filter(
    (m) => m.status === 'Confirmed' && m.end_at && new Date(m.end_at).getTime() >= nowMs
  ).length;
  const remindersPending = items.filter(
    (m) =>
      m.status === 'Confirmed' &&
      m.reminder_minutes_before > 0 &&
      !m.reminder_sent_at &&
      m.start_at &&
      new Date(m.start_at).getTime() >= nowMs
  ).length;
  const remindersSent = items.filter((m) => Boolean(m.reminder_sent_at)).length;

  return sendSuccess(res, {
    items,
    summary: {
      total: items.length,
      confirmedUpcoming,
      remindersPending,
      remindersSent,
      completed: items.filter((m) => m.status === 'Completed').length,
    },
  });
});

export const getMeetingAvailability = asyncHandler(async (req, res) => {
  const dateStr = String(req.query.date || new Date().toISOString().slice(0, 10)).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    throw new AppError('Date must be formatted as YYYY-MM-DD.', 400);
  }

  const durationMinutes = Math.max(
    15,
    Math.min(240, Number(req.query.duration_minutes) || 30)
  );
  const timeZone = normalizeSafeTimeZone(req.query.timezone || 'UTC');
  const hostUserId = await resolveAllowedHostId(req.user, req.query.host_user_id);
  const excludeMeetingId = req.query.exclude_meeting_id || null;

  const availability = await getHostAvailabilityForDate({
    hostUserId,
    dateStr,
    durationMinutes,
    timeZone,
    excludeMeetingId,
  });

  return sendSuccess(res, availability);
});

export const getSchedulerOptions = asyncHandler(async (req, res) => {
  const user = req.user;
  let customerQuery = { is_deleted: { $ne: true } };
  let dealQuery = { is_deleted: false, deal_status: 'Open' };
  let leadQuery = { is_deleted: false, lead_status: { $nin: ['Lost'] } };

  if (user.role === 'Manager') {
    const teamIds = await getTeamUserIds(user.id);
    customerQuery = { ...customerQuery, owner_id: { $in: teamIds } };
    dealQuery = { ...dealQuery, assigned_to: { $in: teamIds } };
    leadQuery = { ...leadQuery, assigned_to: { $in: teamIds } };
  } else if (user.role === 'Sales Executive') {
    customerQuery = { ...customerQuery, owner_id: user._id };
    dealQuery = { ...dealQuery, assigned_to: user._id };
    leadQuery = { ...leadQuery, assigned_to: user._id };
  }

  const [customers, deals, leads] = await Promise.all([
    Customer.find(customerQuery)
      .sort({ updated_at: -1 })
      .limit(40)
      .select('_id customer_code company_name primary_contact_name primary_email contacts')
      .lean(),
    Deal.find(dealQuery)
      .sort({ updated_at: -1 })
      .limit(40)
      .select('_id deal_code deal_title company_name contact_person customer_id lead_id')
      .lean(),
    Lead.find(leadQuery)
      .sort({ updated_at: -1 })
      .limit(40)
      .select('_id lead_code first_name last_name company_name email customer_id')
      .lean(),
  ]);

  return sendSuccess(res, {
    accounts: customers.map((c) => ({
      id: String(c._id),
      code: c.customer_code,
      company_name: c.company_name,
      primary_contact_name: c.primary_contact_name,
      primary_email: c.primary_email,
      contacts: (c.contacts || []).slice(0, 8).map((ct) => ({
        name: ct.name,
        email: ct.email,
        role: ct.role || 'Contact',
      })),
    })),
    deals: deals.map((d) => ({
      id: String(d._id),
      code: d.deal_code,
      deal_title: d.deal_title,
      company_name: d.company_name,
      contact_person: d.contact_person || '',
      customer_id: d.customer_id ? String(d.customer_id) : null,
      lead_id: d.lead_id ? String(d.lead_id) : null,
    })),
    leads: leads.map((l) => ({
      id: String(l._id),
      code: l.lead_code,
      name: `${l.first_name || ''} ${l.last_name || ''}`.trim(),
      company_name: l.company_name,
      email: l.email,
      customer_id: l.customer_id ? String(l.customer_id) : null,
    })),
  });
});

export const createMeeting = asyncHandler(async (req, res) => {
  const payload = req.body;
  const hostUserId = await resolveAllowedHostId(req.user, payload.host_user_id);

  const startAt = new Date(payload.start_at);
  if (Number.isNaN(startAt.getTime())) {
    throw new AppError('Invalid start date/time.', 400);
  }
  const durationMinutes = Number(payload.duration_minutes || 30);
  const endAt = new Date(startAt.getTime() + durationMinutes * 60000);
  const timeZone = normalizeSafeTimeZone(payload.timezone || 'UTC');

  // Conflict protection against host's confirmed schedule
  const conflict = await findHostConflictingMeeting({
    hostUserId,
    startAt,
    endAt,
  });
  if (conflict) {
    throw new AppError(
      `Calendar slot conflicts with "${conflict.title}" (${formatMeetingDateTimeInZone(
        conflict.start_at,
        timeZone
      )}). Please select another available time slot.`,
      409
    );
  }

  const context = await resolveMeetingEntityContext({
    customer_id: payload.customer_id,
    deal_id: payload.deal_id,
    lead_id: payload.lead_id,
    company_name: payload.company_name,
    attendee_name: payload.attendee_name,
    attendee_email: payload.attendee_email,
  });

  const icsUid = await generateUniqueMeetingIcsUid();
  const reminderMinutes = Number(payload.reminder_minutes_before ?? 60);
  const reminderDueAt = computeReminderDueAt(startAt, reminderMinutes);

  const meeting = await ClientMeeting.create({
    title: payload.title,
    meeting_type: payload.meeting_type,
    meeting_mode: payload.meeting_mode,
    location: payload.location || '',
    meeting_url: payload.meeting_url || '',
    agenda: payload.agenda || '',
    start_at: startAt,
    end_at: endAt,
    duration_minutes: durationMinutes,
    timezone: timeZone,
    status: 'Confirmed',
    host_user_id: hostUserId,
    created_by: req.user._id,
    customer_id: context.customer_id,
    deal_id: context.deal_id,
    lead_id: context.lead_id,
    company_name: context.company_name,
    attendee_name: context.attendee_name,
    attendee_email: context.attendee_email,
    cc_emails: Array.from(
      new Set((payload.cc_emails || []).map((e) => e.trim().toLowerCase()).filter(Boolean))
    ),
    reminder_minutes_before: reminderMinutes,
    reminder_due_at: reminderDueAt,
    ics_uid: icsUid,
    ics_sequence: 0,
    last_synced_at: new Date(),
  });

  const hostUser = await User.findById(hostUserId).select('first_name last_name email').lean();
  await syncMeetingToActivityAndTimeline(meeting, hostUser);

  let emailDelivery = { delivered: false, mode: 'skipped', attempts: 0 };
  if (payload.send_confirmation !== false) {
    const dispatched = await dispatchMeetingEmail({
      meeting,
      hostUser,
      kind: 'confirmation',
    });
    emailDelivery = dispatched.delivery;
    meeting.confirmation_sent_at = new Date();
    meeting.confirmation_delivery_mode = emailDelivery.mode || 'logged_only';
    meeting.confirmation_email_log_id = dispatched.emailLogDoc?._id || null;
    await meeting.save();
  }

  if (String(hostUserId) !== req.user.id) {
    await createNotification({
      userId: hostUserId,
      eventType: 'MEETING_SCHEDULED',
      title: 'Client Meeting Scheduled',
      message: `${req.user.first_name} ${req.user.last_name} booked "${meeting.title}" with ${meeting.attendee_name} for ${formatMeetingDateTimeInZone(meeting.start_at, timeZone)}.`,
      type: 'info',
      entityType: 'meeting',
      entityId: meeting._id,
    });
  }

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'SCHEDULE_CLIENT_MEETING',
    module: 'Meetings',
    recordId: meeting._id,
    newValue: {
      title: meeting.title,
      start_at: meeting.start_at,
      attendee_email: meeting.attendee_email,
      company_name: meeting.company_name,
    },
    ipAddress: req.ip || '',
  });

  const populated = await ClientMeeting.findById(meeting._id)
    .populate('host_user_id', 'first_name last_name email avatar_color')
    .populate('deal_id', 'deal_title company_name')
    .populate('customer_id', 'company_name')
    .lean();

  return sendSuccess(
    res,
    {
      meeting: serializeClientMeeting(populated),
      emailDelivery,
    },
    { statusCode: 201 }
  );
});

export const updateMeeting = asyncHandler(async (req, res) => {
  const existing = await ClientMeeting.findById(req.params.id);
  if (!existing) throw new AppError('Meeting not found.', 404);
  if (!(await canAccessMeeting(req.user, existing))) {
    throw new AppError('Access denied for this meeting.', 403);
  }

  const payload = req.body;
  const previousStartMs = existing.start_at.getTime();
  const previousDuration = existing.duration_minutes;
  const previousStatus = existing.status;

  let nextStartAt = existing.start_at;
  if (payload.start_at) {
    const parsed = new Date(payload.start_at);
    if (Number.isNaN(parsed.getTime())) throw new AppError('Invalid start_at date/time.', 400);
    nextStartAt = parsed;
  }
  const nextDuration = payload.duration_minutes ?? existing.duration_minutes;
  const nextEndAt = new Date(nextStartAt.getTime() + nextDuration * 60000);
  const nextStatus = payload.status || existing.status;
  const nextTz = payload.timezone ? normalizeSafeTimeZone(payload.timezone) : existing.timezone;

  const timeChanged =
    nextStartAt.getTime() !== previousStartMs || nextDuration !== previousDuration;

  if (nextStatus === 'Confirmed' && (timeChanged || previousStatus !== 'Confirmed')) {
    const conflict = await findHostConflictingMeeting({
      hostUserId: existing.host_user_id,
      startAt: nextStartAt,
      endAt: nextEndAt,
      excludeMeetingId: existing._id,
    });
    if (conflict) {
      throw new AppError(
        `Calendar slot conflicts with "${conflict.title}" (${formatMeetingDateTimeInZone(
          conflict.start_at,
          nextTz
        )}).`,
        409
      );
    }
  }

  const directFields = [
    'title',
    'meeting_type',
    'meeting_mode',
    'location',
    'meeting_url',
    'agenda',
    'attendee_name',
    'cancel_reason',
  ];
  for (const field of directFields) {
    if (payload[field] !== undefined) existing[field] = payload[field];
  }
  if (payload.attendee_email !== undefined) {
    existing.attendee_email = payload.attendee_email.trim().toLowerCase();
  }
  if (payload.cc_emails !== undefined) {
    existing.cc_emails = Array.from(
      new Set(payload.cc_emails.map((e) => e.trim().toLowerCase()).filter(Boolean))
    );
  }
  if (payload.reminder_minutes_before !== undefined) {
    existing.reminder_minutes_before = Number(payload.reminder_minutes_before);
  }

  existing.start_at = nextStartAt;
  existing.end_at = nextEndAt;
  existing.duration_minutes = nextDuration;
  existing.timezone = nextTz;
  existing.status = nextStatus;

  if (nextStatus === 'Cancelled' && previousStatus !== 'Cancelled') {
    existing.cancelled_at = new Date();
  } else if (nextStatus === 'Confirmed') {
    existing.cancelled_at = null;
  }

  if (timeChanged || payload.reminder_minutes_before !== undefined) {
    existing.reminder_due_at = computeReminderDueAt(
      existing.start_at,
      existing.reminder_minutes_before
    );
    // Reset reminder lock if rescheduled or reminder lead changed for a future meeting
    if (existing.reminder_due_at && existing.reminder_due_at.getTime() > Date.now()) {
      existing.reminder_sent_at = null;
    }
  }

  if (timeChanged || nextStatus === 'Cancelled' || payload.location !== undefined || payload.meeting_url !== undefined) {
    existing.ics_sequence = Number(existing.ics_sequence || 0) + 1;
  }
  existing.last_synced_at = new Date();
  await existing.save();

  const hostUser = await User.findById(existing.host_user_id)
    .select('first_name last_name email')
    .lean();
  await syncMeetingToActivityAndTimeline(existing, hostUser);

  let emailDelivery = null;
  if (payload.send_update_email !== false) {
    if (nextStatus === 'Cancelled' && previousStatus !== 'Cancelled') {
      const dispatched = await dispatchMeetingEmail({
        meeting: existing,
        hostUser,
        kind: 'cancelled',
      });
      emailDelivery = dispatched.delivery;
    } else if (timeChanged && nextStatus === 'Confirmed') {
      const dispatched = await dispatchMeetingEmail({
        meeting: existing,
        hostUser,
        kind: 'rescheduled',
      });
      emailDelivery = dispatched.delivery;
    }
  }

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: nextStatus === 'Cancelled' ? 'CANCEL_CLIENT_MEETING' : 'UPDATE_CLIENT_MEETING',
    module: 'Meetings',
    recordId: existing._id,
    newValue: {
      status: existing.status,
      start_at: existing.start_at,
      ics_sequence: existing.ics_sequence,
    },
    ipAddress: req.ip || '',
  });

  const populated = await ClientMeeting.findById(existing._id)
    .populate('host_user_id', 'first_name last_name email avatar_color')
    .populate('deal_id', 'deal_title company_name')
    .populate('customer_id', 'company_name')
    .lean();

  return sendSuccess(res, {
    meeting: serializeClientMeeting(populated),
    emailDelivery,
  });
});

export const sendMeetingReminderNow = asyncHandler(async (req, res) => {
  const meeting = await ClientMeeting.findById(req.params.id);
  if (!meeting) throw new AppError('Meeting not found.', 404);
  if (!(await canAccessMeeting(req.user, meeting))) {
    throw new AppError('Access denied for this meeting.', 403);
  }
  if (meeting.status === 'Cancelled') {
    throw new AppError('Cannot send a reminder for a cancelled meeting.', 400);
  }

  const hostUser = await User.findById(meeting.host_user_id)
    .select('first_name last_name email')
    .lean();
  const { delivery, emailLogDoc } = await dispatchMeetingEmail({
    meeting,
    hostUser,
    kind: 'reminder',
  });

  const now = new Date();
  meeting.reminder_sent_at = now;
  meeting.reminder_delivery_mode = delivery.mode || 'logged_only';
  meeting.reminder_email_log_id = emailLogDoc?._id || meeting.reminder_email_log_id;
  meeting.last_synced_at = now;
  await meeting.save();

  emitMeetingSync(meeting, 'reminder_sent');

  const populated = await ClientMeeting.findById(meeting._id)
    .populate('host_user_id', 'first_name last_name email avatar_color')
    .populate('deal_id', 'deal_title company_name')
    .populate('customer_id', 'company_name')
    .lean();

  return sendSuccess(res, {
    meeting: serializeClientMeeting(populated),
    emailDelivery: delivery,
  });
});

export const processDueRemindersEndpoint = asyncHandler(async (req, res) => {
  if (req.user.role !== 'Admin' && req.user.role !== 'Manager') {
    throw new AppError('Only Managers and Admins can batch-process meeting reminders.', 403);
  }
  const result = await processDueMeetingReminders({ limit: 50 });
  return sendSuccess(res, result);
});

export const downloadMeetingIcs = asyncHandler(async (req, res) => {
  const meeting = await ClientMeeting.findById(req.params.id).lean();
  if (!meeting) throw new AppError('Meeting not found.', 404);
  if (!(await canAccessMeeting(req.user, meeting))) {
    throw new AppError('Access denied for this meeting.', 403);
  }

  const hostUser = await User.findById(meeting.host_user_id)
    .select('first_name last_name email')
    .lean();
  const icsContent = buildMeetingIcsContent(meeting, hostUser);

  const safeFileSlug = String(meeting.title || 'meeting')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);

  res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${safeFileSlug || 'meeting'}-invite.ics"`
  );
  return res.status(200).send(icsContent);
});
