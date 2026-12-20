import crypto from 'crypto';
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { deliverOutboundEmail } from '../config/mailer.js';
import { Activity, ClientMeeting, Customer, Deal, EmailLog, Lead, User } from '../models/index.js';
import { emitToRole, emitToUser } from '../realtime/socket.js';
import { createNotification } from './audit.service.js';
import { escapeHtml } from './emailTemplate.service.js';
import { normalizeSafeHttpUrl } from './emailTracking.service.js';
import { emitTimelineSync } from './timelineSync.service.js';

let meetingReminderWorkerInterval = null;

export function normalizeSafeTimeZone(rawTz) {
  const candidate = String(rawTz || '').trim();
  if (!candidate) return 'UTC';
  try {
    Intl.DateTimeFormat('en-US', { timeZone: candidate });
    return candidate;
  } catch {
    return 'UTC';
  }
}

function getTimeZoneOffsetMs(date, timeZone) {
  const tz = normalizeSafeTimeZone(timeZone);
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const parts = dtf.formatToParts(date);
  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const h = map.hour === '24' ? '00' : map.hour;
  const asUtc = Date.UTC(
    Number(map.year),
    Number(map.month) - 1,
    Number(map.day),
    Number(h),
    Number(map.minute),
    Number(map.second)
  );
  return asUtc - date.getTime();
}

export function zonedWallTimeToUtc(dateStr, hour, minute, timeZone = 'UTC') {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  const naiveUtcMs = Date.UTC(y, (m || 1) - 1, d || 1, hour || 0, minute || 0, 0, 0);
  const tz = normalizeSafeTimeZone(timeZone);
  const offset1 = getTimeZoneOffsetMs(new Date(naiveUtcMs), tz);
  const pass1 = naiveUtcMs - offset1;
  const offset2 = getTimeZoneOffsetMs(new Date(pass1), tz);
  return new Date(naiveUtcMs - offset2);
}

export function formatMeetingDateTimeInZone(dateValue, timeZone = 'UTC') {
  const tz = normalizeSafeTimeZone(timeZone);
  const d = dateValue instanceof Date ? dateValue : new Date(dateValue);
  if (Number.isNaN(d.getTime())) return String(dateValue || '');
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    }).format(d);
  } catch {
    return d.toISOString();
  }
}

export function formatMeetingTimeInZone(dateValue, timeZone = 'UTC') {
  const tz = normalizeSafeTimeZone(timeZone);
  const d = dateValue instanceof Date ? dateValue : new Date(dateValue);
  if (Number.isNaN(d.getTime())) return '';
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    }).format(d);
  } catch {
    return d.toISOString().slice(11, 16);
  }
}

function toIcsUtcStamp(dateValue) {
  const d = dateValue instanceof Date ? dateValue : new Date(dateValue);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(
    d.getUTCHours()
  )}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

function escapeIcsText(value) {
  return String(value || '')
    .replace(/\\/g, '\\\\')
    .replace(/\r?\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,');
}

function cleanHeaderText(value) {
  return String(value || '').replace(/[\r\n"]/g, ' ').trim();
}

export function buildMeetingIcsContent(meeting, hostUser = null, methodOverride = null) {
  const method =
    methodOverride || (meeting.status === 'Cancelled' ? 'CANCEL' : 'REQUEST');
  const status = meeting.status === 'Cancelled' ? 'CANCELLED' : 'CONFIRMED';
  const organizerEmail = hostUser?.email || env.brevo.senderEmail || 'no-reply@sosapient.in';
  const organizerName = hostUser
    ? `${hostUser.first_name || ''} ${hostUser.last_name || ''}`.trim() || env.company.name
    : env.company.name;

  const safeUrl = normalizeSafeHttpUrl(meeting.meeting_url);
  const locationText =
    meeting.location ||
    safeUrl ||
    (meeting.meeting_mode === 'Phone Call' ? 'Phone Call' : 'Online Meeting');

  const descriptionParts = [
    `Meeting Type: ${meeting.meeting_type}`,
    `Mode: ${meeting.meeting_mode}`,
    meeting.company_name ? `Account: ${meeting.company_name}` : '',
    safeUrl ? `Join Link: ${safeUrl}` : '',
    meeting.agenda ? `Agenda:\n${meeting.agenda}` : '',
  ].filter(Boolean);

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Sosapient CRM//Client Meeting Scheduler//EN',
    'CALSCALE:GREGORIAN',
    `METHOD:${method}`,
    'BEGIN:VEVENT',
    `UID:${meeting.ics_uid}`,
    `SEQUENCE:${Number(meeting.ics_sequence || 0)}`,
    `DTSTAMP:${toIcsUtcStamp(new Date())}`,
    `DTSTART:${toIcsUtcStamp(meeting.start_at)}`,
    `DTEND:${toIcsUtcStamp(meeting.end_at)}`,
    `SUMMARY:${escapeIcsText(meeting.title)}`,
    `DESCRIPTION:${escapeIcsText(descriptionParts.join('\n'))}`,
    `LOCATION:${escapeIcsText(locationText)}`,
    `STATUS:${status}`,
    `ORGANIZER;CN="${cleanHeaderText(organizerName)}":mailto:${cleanHeaderText(organizerEmail)}`,
    `ATTENDEE;CN="${cleanHeaderText(meeting.attendee_name)}";ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${cleanHeaderText(meeting.attendee_email)}`,
  ];

  for (const cc of meeting.cc_emails || []) {
    if (cc && cc !== meeting.attendee_email) {
      lines.push(
        `ATTENDEE;ROLE=OPT-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${cleanHeaderText(cc)}`
      );
    }
  }

  if (safeUrl) {
    lines.push(`URL:${safeUrl}`);
  }

  const reminderMins = Number(meeting.reminder_minutes_before || 0);
  if (method !== 'CANCEL' && reminderMins > 0) {
    lines.push(
      'BEGIN:VALARM',
      `TRIGGER:-PT${reminderMins}M`,
      'ACTION:DISPLAY',
      `DESCRIPTION:${escapeIcsText(`Reminder: ${meeting.title}`)}`,
      'END:VALARM'
    );
  }

  lines.push('END:VEVENT', 'END:VCALENDAR', '');
  return lines.join('\r\n');
}

export function buildGoogleCalendarUrl(meeting) {
  const start = toIcsUtcStamp(meeting.start_at);
  const end = toIcsUtcStamp(meeting.end_at);
  const safeUrl = normalizeSafeHttpUrl(meeting.meeting_url);
  const detailsParts = [
    meeting.agenda || '',
    meeting.company_name ? `Account: ${meeting.company_name}` : '',
    safeUrl ? `Join Meeting: ${safeUrl}` : '',
  ].filter(Boolean);

  const params = new URLSearchParams({
    action: 'TEMPLATE',
    text: String(meeting.title || 'Client Meeting'),
    dates: `${start}/${end}`,
    details: detailsParts.join('\n\n'),
    location: String(meeting.location || safeUrl || meeting.meeting_mode || ''),
  });
  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

export function emitMeetingSync(meeting, action = 'updated') {
  try {
    const payload = {
      meetingId: String(meeting._id || meeting.id),
      hostUserId: meeting.host_user_id ? String(meeting.host_user_id) : null,
      customerId: meeting.customer_id ? String(meeting.customer_id) : null,
      dealId: meeting.deal_id ? String(meeting.deal_id) : null,
      leadId: meeting.lead_id ? String(meeting.lead_id) : null,
      status: meeting.status,
      action,
      syncedAt: new Date().toISOString(),
    };
    if (payload.hostUserId) {
      emitToUser(payload.hostUserId, 'meeting:sync', payload);
    }
    emitToRole('Admin', 'meeting:sync', payload);
    emitToRole('Manager', 'meeting:sync', payload);
    emitToRole('Sales Executive', 'meeting:sync', payload);
  } catch {
    // non-blocking realtime broadcast
  }
}

export async function findHostConflictingMeeting({
  hostUserId,
  startAt,
  endAt,
  excludeMeetingId = null,
}) {
  const query = {
    host_user_id: hostUserId,
    status: 'Confirmed',
    start_at: { $lt: endAt },
    end_at: { $gt: startAt },
  };
  if (excludeMeetingId && mongoose.isValidObjectId(excludeMeetingId)) {
    query._id = { $ne: excludeMeetingId };
  }
  return ClientMeeting.findOne(query)
    .select('_id title start_at end_at attendee_name company_name timezone')
    .lean();
}

export async function getHostAvailabilityForDate({
  hostUserId,
  dateStr,
  durationMinutes = 30,
  timeZone = 'UTC',
  excludeMeetingId = null,
}) {
  const tz = normalizeSafeTimeZone(timeZone);
  const duration = Math.max(15, Math.min(240, Number(durationMinutes) || 30));
  const dayStartUtc = zonedWallTimeToUtc(dateStr, 0, 0, tz);
  const dayEndUtc = new Date(zonedWallTimeToUtc(dateStr, 23, 59, tz).getTime() + 60000);

  const query = {
    host_user_id: hostUserId,
    status: 'Confirmed',
    start_at: { $lt: dayEndUtc },
    end_at: { $gt: dayStartUtc },
  };
  if (excludeMeetingId && mongoose.isValidObjectId(excludeMeetingId)) {
    query._id = { $ne: excludeMeetingId };
  }

  const existingMeetings = await ClientMeeting.find(query)
    .sort({ start_at: 1 })
    .select('_id title start_at end_at attendee_name company_name')
    .lean();

  const slots = [];
  const nowMs = Date.now();

  // Working hours 09:00 through 17:30 in 30-min increments
  for (let hour = 9; hour <= 17; hour += 1) {
    for (const minute of [0, 30]) {
      const slotStart = zonedWallTimeToUtc(dateStr, hour, minute, tz);
      const slotEnd = new Date(slotStart.getTime() + duration * 60000);
      const conflict = existingMeetings.find(
        (m) => new Date(m.start_at) < slotEnd && new Date(m.end_at) > slotStart
      );
      const isPast = slotStart.getTime() < nowMs - 60000;
      const label = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
      slots.push({
        label,
        displayTime: formatMeetingTimeInZone(slotStart, tz),
        startAt: slotStart.toISOString(),
        endAt: slotEnd.toISOString(),
        available: !conflict && !isPast,
        isPast,
        conflictTitle: conflict ? conflict.title : null,
      });
    }
  }

  return {
    date: dateStr,
    timezone: tz,
    durationMinutes: duration,
    slots,
    bookedMeetings: existingMeetings.map((m) => ({
      id: String(m._id),
      title: m.title,
      start_at: m.start_at,
      end_at: m.end_at,
      attendee_name: m.attendee_name,
      company_name: m.company_name || '',
    })),
  };
}

export async function syncMeetingToActivityAndTimeline(meeting, hostUser = null) {
  const tz = normalizeSafeTimeZone(meeting.timezone);
  const dueDateParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(meeting.start_at));

  const actStatus =
    meeting.status === 'Cancelled'
      ? 'Cancelled'
      : meeting.status === 'Completed'
        ? 'Completed'
        : 'Scheduled';
  const actType = meeting.meeting_type === 'Product Demo' ? 'Demo' : 'Meeting';
  const timeDisplay = formatMeetingDateTimeInZone(meeting.start_at, tz);
  const descLines = [
    `${meeting.meeting_mode} (${meeting.duration_minutes} min) with ${meeting.attendee_name} <${meeting.attendee_email}>`,
    `When: ${timeDisplay}`,
    meeting.meeting_url ? `Link: ${meeting.meeting_url}` : '',
    meeting.location ? `Location: ${meeting.location}` : '',
    meeting.agenda ? `Agenda: ${meeting.agenda}` : '',
  ].filter(Boolean);

  let activityDoc = meeting.activity_id
    ? await Activity.findById(meeting.activity_id)
    : null;

  if (activityDoc) {
    activityDoc.activity_type = actType;
    activityDoc.title = meeting.title;
    activityDoc.description = descLines.join('\n');
    activityDoc.due_date = dueDateParts;
    activityDoc.status = actStatus;
    activityDoc.assigned_to = meeting.host_user_id;
    activityDoc.lead_id = meeting.lead_id || null;
    activityDoc.deal_id = meeting.deal_id || null;
    await activityDoc.save();
  } else {
    activityDoc = await Activity.create({
      activity_type: actType,
      title: meeting.title,
      description: descLines.join('\n'),
      due_date: dueDateParts,
      priority: 'High',
      status: actStatus,
      assigned_to: meeting.host_user_id,
      lead_id: meeting.lead_id || null,
      deal_id: meeting.deal_id || null,
      created_by: meeting.created_by || meeting.host_user_id,
    });
    meeting.activity_id = activityDoc._id;
    await meeting.save();
  }

  emitTimelineSync({
    entityType: 'activity',
    entityId: activityDoc._id,
    customerId: meeting.customer_id,
    dealId: meeting.deal_id,
    leadId: meeting.lead_id,
    companyName: meeting.company_name,
    category: 'meeting_note',
    action: meeting.status === 'Cancelled' ? 'meeting_cancelled' : 'meeting_synced',
  });

  emitMeetingSync(meeting, meeting.status === 'Cancelled' ? 'cancelled' : 'synced');
  return activityDoc;
}

function buildMeetingEmailHtml({
  kind,
  meeting,
  hostName,
  hostEmail,
  whenLabel,
  safeUrl,
  googleCalUrl,
}) {
  const badgeText =
    kind === 'reminder'
      ? 'UPCOMING MEETING REMINDER'
      : kind === 'cancelled'
        ? 'MEETING CANCELLED'
        : kind === 'rescheduled'
          ? 'MEETING RESCHEDULED'
          : 'MEETING CONFIRMED';
  const accentColor = kind === 'cancelled' ? '#E11D48' : '#635BDB';
  const intro =
    kind === 'reminder'
      ? `This is an automated reminder for your upcoming meeting starting at ${whenLabel}.`
      : kind === 'cancelled'
        ? `Your meeting scheduled for ${whenLabel} has been cancelled.${
            meeting.cancel_reason ? ` Reason: ${meeting.cancel_reason}` : ''
          }`
        : kind === 'rescheduled'
          ? `Your meeting has been updated and synced to your calendar for ${whenLabel}.`
          : `Your meeting with ${hostName} is confirmed and a calendar invite (.ics) is attached.`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(meeting.title)}</title>
</head>
<body style="margin:0;padding:24px;background-color:#F8FAFC;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0F172A;">
  <div style="max-width:600px;margin:0 auto;background:#FFFFFF;border:1px solid #E2E8F0;border-radius:12px;overflow:hidden;">
    <div style="height:4px;background:${accentColor};"></div>
    <div style="padding:26px;">
      <p style="margin:0 0 8px 0;font-size:11px;font-weight:700;letter-spacing:0.06em;color:${accentColor};">${badgeText}</p>
      <h1 style="margin:0 0 12px 0;font-size:19px;line-height:1.35;color:#0F172A;">${escapeHtml(meeting.title)}</h1>
      <p style="margin:0 0 18px 0;font-size:14px;line-height:1.6;color:#334155;">Hi ${escapeHtml(meeting.attendee_name)},<br/><br/>${escapeHtml(intro)}</p>

      <div style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:10px;padding:16px;font-size:13px;line-height:1.7;color:#1E293B;">
        <div><strong>When:</strong> ${escapeHtml(whenLabel)} (${Number(meeting.duration_minutes)} mins)</div>
        <div><strong>Format:</strong> ${escapeHtml(meeting.meeting_type)} · ${escapeHtml(meeting.meeting_mode)}</div>
        <div><strong>Host:</strong> ${escapeHtml(hostName)}${hostEmail ? ` (${escapeHtml(hostEmail)})` : ''}</div>
        ${meeting.company_name ? `<div><strong>Company:</strong> ${escapeHtml(meeting.company_name)}</div>` : ''}
        ${meeting.location ? `<div><strong>Location:</strong> ${escapeHtml(meeting.location)}</div>` : ''}
        ${safeUrl ? `<div><strong>Meeting Link:</strong> <a href="${escapeHtml(safeUrl)}" style="color:#635BDB;">${escapeHtml(safeUrl)}</a></div>` : ''}
        ${meeting.agenda ? `<div style="margin-top:8px;padding-top:8px;border-top:1px solid #E2E8F0;"><strong>Agenda:</strong><br/>${escapeHtml(meeting.agenda).replace(/\n/g, '<br/>')}</div>` : ''}
      </div>

      ${
        kind !== 'cancelled'
          ? `<div style="margin-top:20px;">
              ${
                safeUrl
                  ? `<a href="${escapeHtml(safeUrl)}" style="display:inline-block;margin-right:10px;padding:10px 16px;background-color:#635BDB;color:#FFFFFF;text-decoration:none;border-radius:8px;font-size:13px;font-weight:600;">Join Meeting</a>`
                  : ''
              }
              <a href="${escapeHtml(googleCalUrl)}" style="display:inline-block;padding:10px 16px;background-color:#F1F5F9;color:#0F172A;text-decoration:none;border-radius:8px;font-size:13px;font-weight:600;border:1px solid #CBD5E1;">Add to Google Calendar</a>
            </div>`
          : ''
      }

      <p style="margin:22px 0 0 0;padding-top:14px;border-top:1px solid #E2E8F0;font-size:12px;color:#64748B;">
        Synced automatically via ${escapeHtml(env.company.name)} Calendar Scheduler.
      </p>
    </div>
  </div>
</body>
</html>`;
}

export async function dispatchMeetingEmail({
  meeting,
  hostUser = null,
  kind = 'confirmation', // 'confirmation' | 'rescheduled' | 'reminder' | 'cancelled'
}) {
  const host =
    hostUser ||
    (await User.findById(meeting.host_user_id)
      .select('first_name last_name email')
      .lean());
  const hostName = host
    ? `${host.first_name || ''} ${host.last_name || ''}`.trim() || 'Account Executive'
    : 'Account Executive';
  const hostEmail = host?.email || '';
  const tz = normalizeSafeTimeZone(meeting.timezone);
  const whenLabel = formatMeetingDateTimeInZone(meeting.start_at, tz);
  const safeUrl = normalizeSafeHttpUrl(meeting.meeting_url);
  const googleCalUrl = buildGoogleCalendarUrl(meeting);

  const icsMethod = kind === 'cancelled' ? 'CANCEL' : 'REQUEST';
  const icsContent = buildMeetingIcsContent(meeting, host, icsMethod);

  const subjectPrefix =
    kind === 'reminder'
      ? 'Reminder'
      : kind === 'cancelled'
        ? 'Cancelled'
        : kind === 'rescheduled'
          ? 'Rescheduled'
          : 'Invitation';
  const subject = `${subjectPrefix}: ${meeting.title} (${whenLabel})`;

  const text = [
    `Hi ${meeting.attendee_name},`,
    '',
    kind === 'reminder'
      ? `Reminder for your upcoming ${meeting.meeting_type} with ${hostName}.`
      : kind === 'cancelled'
        ? `Your meeting scheduled for ${whenLabel} has been cancelled.`
        : `Your ${meeting.meeting_type} with ${hostName} is ${
            kind === 'rescheduled' ? 'rescheduled' : 'confirmed'
          }.`,
    '',
    `When: ${whenLabel} (${meeting.duration_minutes} minutes)`,
    `Mode: ${meeting.meeting_mode}`,
    meeting.location ? `Location: ${meeting.location}` : '',
    safeUrl ? `Join Link: ${safeUrl}` : '',
    meeting.agenda ? `Agenda: ${meeting.agenda}` : '',
    kind !== 'cancelled' ? `Add to Google Calendar: ${googleCalUrl}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const html = buildMeetingEmailHtml({
    kind,
    meeting,
    hostName,
    hostEmail,
    whenLabel,
    safeUrl,
    googleCalUrl,
  });

  const recipients = Array.from(
    new Set([meeting.attendee_email, ...(meeting.cc_emails || [])].filter(Boolean))
  ).join(', ');

  const delivery = await deliverOutboundEmail({
    to: recipients,
    subject,
    text,
    html,
    replyTo: hostEmail || undefined,
    attachments: [
      {
        filename: kind === 'cancelled' ? 'meeting-cancel.ics' : 'meeting-invite.ics',
        content: icsContent,
        contentType: `text/calendar; charset=utf-8; method=${icsMethod}`,
      },
    ],
  });

  // Also send host reminder copy when sending automated pre-meeting reminder if Brevo is configured
  if (kind === 'reminder' && hostEmail && hostEmail.toLowerCase() !== meeting.attendee_email.toLowerCase()) {
    await deliverOutboundEmail({
      to: hostEmail,
      subject: `Host Reminder: ${meeting.title} with ${meeting.attendee_name} (${whenLabel})`,
      text,
      html,
      attachments: [
        {
          filename: 'meeting-invite.ics',
          content: icsContent,
          contentType: 'text/calendar; charset=utf-8; method=REQUEST',
        },
      ],
    }).catch(() => {});
  }

  // Persist outbound communication log if tied to a lead, customer, or company
  let emailLogDoc = null;
  if (meeting.lead_id || meeting.customer_id || meeting.company_name) {
    emailLogDoc = await EmailLog.create({
      lead_id: meeting.lead_id || null,
      customer_id: meeting.customer_id || null,
      contact_name: meeting.attendee_name,
      company_name: meeting.company_name || '',
      recipient_email: meeting.attendee_email,
      subject,
      body: text,
      template_name:
        kind === 'reminder'
          ? 'Meeting Reminder Auto-Email'
          : kind === 'cancelled'
            ? 'Meeting Cancellation Notice'
            : 'Meeting Calendar Invite',
      direction: 'Outbound',
      status: delivery.delivered ? 'Sent' : 'Logged',
      sent_by: meeting.host_user_id,
      sent_at: new Date(),
    }).catch(() => null);
  }

  emitTimelineSync({
    entityType: 'email',
    entityId: emailLogDoc?._id || meeting._id,
    customerId: meeting.customer_id,
    dealId: meeting.deal_id,
    leadId: meeting.lead_id,
    companyName: meeting.company_name,
    category: 'email',
    action: kind === 'reminder' ? 'meeting_reminder_sent' : 'meeting_email_sent',
  });

  return { delivery, emailLogDoc };
}

export async function resolveMeetingEntityContext({
  customer_id,
  deal_id,
  lead_id,
  company_name,
  attendee_name,
  attendee_email,
}) {
  let customerDoc = null;
  let dealDoc = null;
  let leadDoc = null;

  if (deal_id && mongoose.isValidObjectId(deal_id)) {
    dealDoc = await Deal.findOne({ _id: deal_id, is_deleted: false }).lean();
  }
  const effectiveCustomerId = customer_id || dealDoc?.customer_id || null;
  if (effectiveCustomerId && mongoose.isValidObjectId(effectiveCustomerId)) {
    customerDoc = await Customer.findOne({ _id: effectiveCustomerId, is_deleted: { $ne: true } }).lean();
  }
  const effectiveLeadId = lead_id || dealDoc?.lead_id || null;
  if (effectiveLeadId && mongoose.isValidObjectId(effectiveLeadId)) {
    leadDoc = await Lead.findOne({ _id: effectiveLeadId, is_deleted: false }).lean();
  }

  const resolvedCompanyName =
    String(company_name || '').trim() ||
    customerDoc?.company_name ||
    dealDoc?.company_name ||
    leadDoc?.company_name ||
    '';

  const resolvedAttendeeName =
    String(attendee_name || '').trim() ||
    customerDoc?.primary_contact_name ||
    dealDoc?.contact_person ||
    (leadDoc ? `${leadDoc.first_name} ${leadDoc.last_name}`.trim() : '') ||
    'Client Contact';

  const resolvedAttendeeEmail =
    String(attendee_email || '').trim().toLowerCase() ||
    customerDoc?.primary_email ||
    leadDoc?.email ||
    '';

  return {
    customer_id: customerDoc?._id || null,
    deal_id: dealDoc?._id || null,
    lead_id: leadDoc?._id || null,
    company_name: resolvedCompanyName,
    attendee_name: resolvedAttendeeName,
    attendee_email: resolvedAttendeeEmail,
  };
}

export function serializeClientMeeting(doc) {
  const hostObj =
    doc.host_user_id && typeof doc.host_user_id === 'object' && doc.host_user_id.first_name
      ? doc.host_user_id
      : null;
  const dealObj =
    doc.deal_id && typeof doc.deal_id === 'object' && doc.deal_id.deal_title ? doc.deal_id : null;
  const customerObj =
    doc.customer_id && typeof doc.customer_id === 'object' && doc.customer_id.company_name
      ? doc.customer_id
      : null;

  return {
    id: String(doc._id || doc.id),
    title: doc.title,
    meeting_type: doc.meeting_type,
    meeting_mode: doc.meeting_mode,
    location: doc.location || '',
    meeting_url: doc.meeting_url || '',
    agenda: doc.agenda || '',
    start_at: doc.start_at ? new Date(doc.start_at).toISOString() : null,
    end_at: doc.end_at ? new Date(doc.end_at).toISOString() : null,
    duration_minutes: Number(doc.duration_minutes || 30),
    timezone: normalizeSafeTimeZone(doc.timezone),
    status: doc.status,
    host_user_id: hostObj ? String(hostObj._id) : doc.host_user_id ? String(doc.host_user_id) : null,
    host_name: hostObj ? `${hostObj.first_name} ${hostObj.last_name}`.trim() : '',
    host_email: hostObj?.email || '',
    host_color: hostObj?.avatar_color || '#635BDB',
    customer_id: customerObj
      ? String(customerObj._id)
      : doc.customer_id
        ? String(doc.customer_id)
        : null,
    deal_id: dealObj ? String(dealObj._id) : doc.deal_id ? String(doc.deal_id) : null,
    deal_title: dealObj?.deal_title || '',
    lead_id: doc.lead_id ? String(doc.lead_id) : null,
    company_name: doc.company_name || customerObj?.company_name || dealObj?.company_name || '',
    attendee_name: doc.attendee_name,
    attendee_email: doc.attendee_email,
    cc_emails: Array.isArray(doc.cc_emails) ? doc.cc_emails : [],
    reminder_minutes_before: Number(doc.reminder_minutes_before || 0),
    reminder_due_at: doc.reminder_due_at ? new Date(doc.reminder_due_at).toISOString() : null,
    reminder_sent_at: doc.reminder_sent_at ? new Date(doc.reminder_sent_at).toISOString() : null,
    confirmation_sent_at: doc.confirmation_sent_at
      ? new Date(doc.confirmation_sent_at).toISOString()
      : null,
    confirmation_delivery_mode: doc.confirmation_delivery_mode || '',
    reminder_delivery_mode: doc.reminder_delivery_mode || '',
    calendar_sync_provider: doc.calendar_sync_provider || 'ics_calendar_sync',
    ics_uid: doc.ics_uid,
    ics_sequence: Number(doc.ics_sequence || 0),
    last_synced_at: doc.last_synced_at ? new Date(doc.last_synced_at).toISOString() : null,
    activity_id: doc.activity_id ? String(doc.activity_id) : null,
    google_calendar_url: buildGoogleCalendarUrl(doc),
    created_at: doc.created_at ? new Date(doc.created_at).toISOString() : null,
    updated_at: doc.updated_at ? new Date(doc.updated_at).toISOString() : null,
  };
}

export async function generateUniqueMeetingIcsUid() {
  const token = crypto.randomBytes(10).toString('hex');
  return `meeting-${Date.now()}-${token}@sosapient-crm`;
}

export async function processDueMeetingReminders({ limit = 25, nowOverride = null } = {}) {
  const now = nowOverride ? new Date(nowOverride) : new Date();
  const minWindow = new Date(now.getTime() - 15 * 60000);

  const candidates = await ClientMeeting.find({
    status: 'Confirmed',
    reminder_minutes_before: { $gt: 0 },
    reminder_sent_at: null,
    reminder_due_at: { $ne: null, $lte: now },
    end_at: { $gt: minWindow },
  })
    .sort({ reminder_due_at: 1 })
    .limit(Math.max(1, Math.min(100, Number(limit) || 25)))
    .select('_id')
    .lean();

  let sent = 0;
  let skipped = 0;

  for (const item of candidates) {
    // Atomic claim so duplicate reminders never fire concurrently
    const locked = await ClientMeeting.findOneAndUpdate(
      {
        _id: item._id,
        status: 'Confirmed',
        reminder_sent_at: null,
      },
      {
        $set: { reminder_sent_at: now, last_synced_at: now },
      },
      { returnDocument: 'after' }
    );

    if (!locked) {
      skipped += 1;
      continue;
    }

    try {
      const { delivery, emailLogDoc } = await dispatchMeetingEmail({
        meeting: locked,
        kind: 'reminder',
      });
      locked.reminder_delivery_mode = delivery.mode || 'logged_only';
      locked.reminder_email_log_id = emailLogDoc?._id || null;
      await locked.save();

      await createNotification({
        userId: locked.host_user_id,
        eventType: 'MEETING_REMINDER_SENT',
        title: 'Meeting Reminder Dispatched',
        message: `Email confirmation reminder sent to ${locked.attendee_name} for "${locked.title}" (${formatMeetingDateTimeInZone(locked.start_at, locked.timezone)}).`,
        type: 'info',
        entityType: 'meeting',
        entityId: locked._id,
        metadata: {
          meetingId: String(locked._id),
          attendeeEmail: locked.attendee_email,
          deliveryMode: delivery.mode,
        },
      });

      emitMeetingSync(locked, 'reminder_sent');
      sent += 1;
    } catch (err) {
      console.error('[MeetingScheduler] Failed sending reminder:', err?.message || err);
      skipped += 1;
    }
  }

  return { scanned: candidates.length, sent, skipped };
}

export function startMeetingReminderWorker(intervalMs = 60_000) {
  if (process.env.NODE_ENV === 'test' || meetingReminderWorkerInterval) return;
  meetingReminderWorkerInterval = setInterval(() => {
    if (mongoose.connection.readyState !== 1) return;
    processDueMeetingReminders({ limit: 25 }).catch((err) => {
      console.error('[MeetingScheduler] Reminder worker error:', err?.message || err);
    });
  }, intervalMs);
  if (typeof meetingReminderWorkerInterval.unref === 'function') {
    meetingReminderWorkerInterval.unref();
  }
}

export function stopMeetingReminderWorker() {
  if (meetingReminderWorkerInterval) {
    clearInterval(meetingReminderWorkerInterval);
    meetingReminderWorkerInterval = null;
  }
}
