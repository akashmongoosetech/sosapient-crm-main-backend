import mongoose from 'mongoose';
import { deliverOutboundEmail } from '../config/mailer.js';
import { Activity, EmailLog, EmailTemplate, Lead } from '../models/index.js';
import { canAccessScopedRecord, getTeamUserIds } from '../middleware/auth.middleware.js';
import { writeAuditLog } from '../services/audit.service.js';
import { scoreSingleLead } from '../services/scoring.service.js';
import { cancelSequencesOnLeadReply } from '../services/emailSequence.service.js';
import { emitTimelineSync } from '../services/timelineSync.service.js';
import { sendSuccess } from '../utils/apiResponse.js';
import { formatINR } from '../utils/currency.js';
import { AppError } from '../utils/AppError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { escapeRegex } from '../utils/csv.js';

export function interpolateEmailTemplate(text, vars) {
  return String(text || '').replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (_match, key) => {
    const val = vars[String(key).toLowerCase()];
    return val !== undefined ? val : '';
  });
}

export const listTemplates = asyncHandler(async (req, res) => {
  const query = { $or: [{ is_shared: true }, { created_by: req.user._id }] };
  const category = String(req.query.category || '').trim();
  const search = String(req.query.search || '').trim();

  if (category && category !== 'All') query.category = category;
  if (search) {
    const regex = new RegExp(escapeRegex(search), 'i');
    query.$and = [{ $or: [{ name: regex }, { subject: regex }, { body: regex }] }];
  }

  const docs = await EmailTemplate.find(query)
    .sort({ updated_at: -1 })
    .populate('created_by', 'first_name last_name')
    .lean();

  return sendSuccess(res, {
    items: docs.map((t) => ({
      ...t,
      id: String(t._id),
      _id: undefined,
      created_by: t.created_by ? String(t.created_by._id) : null,
      author_name: t.created_by ? `${t.created_by.first_name} ${t.created_by.last_name}` : 'System',
    })),
  });
});

export const createTemplate = asyncHandler(async (req, res) => {
  const created = await EmailTemplate.create({
    ...req.body,
    created_by: req.user._id,
  });

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'CREATE_EMAIL_TEMPLATE',
    module: 'Email Templates',
    recordId: created._id,
    newValue: { name: created.name, category: created.category },
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, created.toJSON(), { statusCode: 201 });
});

export const updateTemplate = asyncHandler(async (req, res) => {
  const existing = await EmailTemplate.findById(req.params.id);
  if (!existing) throw new AppError('Email template not found.', 404);
  if (req.user.role !== 'Admin' && String(existing.created_by) !== req.user.id) {
    throw new AppError('Only the template author or an Admin can edit this template.', 403);
  }

  const prevName = existing.name;
  for (const field of ['name', 'category', 'subject', 'body', 'is_shared']) {
    if (req.body[field] !== undefined) existing[field] = req.body[field];
  }
  await existing.save();

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'UPDATE_EMAIL_TEMPLATE',
    module: 'Email Templates',
    recordId: existing._id,
    previousValue: { name: prevName },
    newValue: { name: existing.name },
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, existing.toJSON());
});

export const deleteTemplate = asyncHandler(async (req, res) => {
  const existing = await EmailTemplate.findById(req.params.id);
  if (!existing) throw new AppError('Email template not found.', 404);
  if (req.user.role !== 'Admin' && String(existing.created_by) !== req.user.id) {
    throw new AppError('Only the template author or an Admin can delete this template.', 403);
  }

  await existing.deleteOne();

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'DELETE_EMAIL_TEMPLATE',
    module: 'Email Templates',
    recordId: existing._id,
    previousValue: { name: existing.name },
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, { deleted: true });
});

export const listEmailLogs = asyncHandler(async (req, res) => {
  const user = req.user;
  const leadId = String(req.query.lead_id || '').trim();
  const direction = String(req.query.direction || '').trim();
  const search = String(req.query.search || '').trim();

  const query = {};
  if (leadId) {
    if (!mongoose.isValidObjectId(leadId)) throw new AppError('Invalid lead ID.', 400);
    const lead = await Lead.findOne({ _id: leadId, is_deleted: false }).lean();
    if (!lead) throw new AppError('Lead not found.', 404);
    if (!(await canAccessScopedRecord(user, lead))) {
      throw new AppError('You do not have permission to view emails for this lead.', 403);
    }
    query.lead_id = lead._id;
  } else if (user.role === 'Manager') {
    const teamIds = await getTeamUserIds(user.id);
    const teamLeads = await Lead.find({
      is_deleted: false,
      $or: [{ assigned_manager: user._id }, { assigned_to: { $in: teamIds } }],
    })
      .select('_id')
      .lean();
    query.$or = [
      { lead_id: { $in: teamLeads.map((l) => l._id) } },
      { sent_by: { $in: teamIds } },
    ];
  } else if (user.role === 'Sales Executive') {
    const myLeads = await Lead.find({ is_deleted: false, assigned_to: user._id })
      .select('_id')
      .lean();
    query.$or = [{ lead_id: { $in: myLeads.map((l) => l._id) } }, { sent_by: user._id }];
  }

  if (direction && direction !== 'All') query.direction = direction;
  if (search) {
    const regex = new RegExp(escapeRegex(search), 'i');
    query.$and = [
      {
        $or: [
          { contact_name: regex },
          { company_name: regex },
          { recipient_email: regex },
          { subject: regex },
        ],
      },
    ];
  }

  const docs = await EmailLog.find(query)
    .sort({ sent_at: -1 })
    .limit(120)
    .populate('sent_by', 'first_name last_name avatar_color')
    .populate('lead_id', 'lead_code')
    .lean();

  return sendSuccess(res, {
    items: docs.map((e) => ({
      ...e,
      id: String(e._id),
      _id: undefined,
      lead_id: e.lead_id ? String(e.lead_id._id || e.lead_id) : null,
      lead_code: e.lead_id?.lead_code || '',
      sent_by_name: e.sent_by ? `${e.sent_by.first_name} ${e.sent_by.last_name}` : 'System',
      sent_by_color: e.sent_by?.avatar_color || '#635BDB',
    })),
  });
});

export const sendOrLogEmail = asyncHandler(async (req, res) => {
  const d = req.body;
  const user = req.user;

  const lead = await Lead.findOne({ _id: d.lead_id, is_deleted: false });
  if (!lead) throw new AppError('Lead not found.', 404);
  if (!(await canAccessScopedRecord(user, lead))) {
    throw new AppError('You do not have permission to log or send emails for this lead.', 403);
  }

  const mergeVars = {
    first_name: lead.first_name || '',
    last_name: lead.last_name || '',
    company_name: lead.company_name || '',
    interested_service: lead.interested_service || 'our enterprise solution',
    estimated_budget: lead.estimated_budget
      ? formatINR(lead.estimated_budget)
      : 'TBD',
    sender_name: `${user.first_name} ${user.last_name}`,
    sender_title: user.designation || user.role,
  };

  const resolvedSubject = interpolateEmailTemplate(d.subject, mergeVars);
  const resolvedBody = interpolateEmailTemplate(d.body, mergeVars);

  let templateId = null;
  let templateName = '';

  if (d.save_as_template && d.new_template_name?.trim()) {
    const savedTpl = await EmailTemplate.create({
      name: d.new_template_name.trim(),
      category: d.new_template_category || 'Follow-up',
      subject: d.subject,
      body: d.body,
      is_shared: true,
      created_by: user._id,
    });
    templateId = savedTpl._id;
    templateName = savedTpl.name;
  } else if (d.template_id && mongoose.isValidObjectId(d.template_id)) {
    const tpl = await EmailTemplate.findById(d.template_id).select('name').lean();
    if (tpl) {
      templateId = tpl._id;
      templateName = tpl.name;
    }
  }

  const recipientEmail = (d.recipient_email || lead.email).toLowerCase();

  let delivery = { delivered: false, mode: 'logged_only' };
  let status = d.status || (d.direction === 'Inbound' ? 'Replied' : 'Sent');

  if (d.direction === 'Outbound') {
    // Convert plain text to simple HTML for Brevo API (which requires htmlContent)
    const htmlBody = resolvedBody.split('\n').map(line => line || '<br>').join('<br>');

    delivery = await deliverOutboundEmail({
      to: recipientEmail,
      replyTo: user.email,
      subject: resolvedSubject,
      text: resolvedBody,
      html: htmlBody,
    });

    // Update status based on actual delivery result
    if (delivery.delivered) {
      status = 'Sent';
    } else if (delivery.mode === 'logged_only') {
      status = 'Logged';
    } else {
      status = 'Failed';
    }
  }

  const emailLog = await EmailLog.create({
    lead_id: lead._id,
    customer_id: lead.customer_id || null,
    contact_name: `${lead.first_name} ${lead.last_name}`,
    company_name: lead.company_name,
    recipient_email: recipientEmail,
    subject: resolvedSubject,
    body: resolvedBody,
    template_id: templateId,
    template_name: templateName,
    direction: d.direction,
    status,
    sent_by: user._id,
    sent_at: new Date(),
    message_id: delivery.messageId || '',
    error_message: delivery.error || '',
  });

  // Keep unified activity timeline in sync
  await Activity.create({
    activity_type: 'Email',
    title: `${d.direction === 'Inbound' ? 'Received Email' : 'Sent Email'}: ${resolvedSubject.slice(0, 110)}`,
    description: resolvedBody.slice(0, 400),
    lead_id: lead._id,
    deal_id: lead.converted_deal_id || null,
    assigned_to: user._id,
    due_date: new Date().toISOString().slice(0, 10),
    status: 'Completed',
    priority: 'Medium',
    outcome: `${d.direction} · ${status}`,
    created_by: user._id,
  });

  lead.updated_by = user._id;
  await lead.save();
  await scoreSingleLead(lead._id);
  if (d.direction === 'Inbound') {
    await cancelSequencesOnLeadReply(lead._id).catch(() => {});
  }

  await writeAuditLog({
    userId: user._id,
    userName: `${user.first_name} ${user.last_name}`,
    userRole: user.role,
    action: d.direction === 'Inbound' ? 'LOG_INBOUND_EMAIL' : 'SEND_LEAD_EMAIL',
    module: 'Email History',
    recordId: emailLog._id,
    newValue: {
      lead_id: String(lead._id),
      recipient_email: recipientEmail,
      subject: resolvedSubject,
      deliveryMode: delivery.mode,
    },
    ipAddress: req.ip || '',
  });

  emitTimelineSync({
    entityType: 'email',
    entityId: emailLog._id,
    customerId: lead.customer_id || null,
    dealId: lead.converted_deal_id || null,
    leadId: lead._id,
    companyName: lead.company_name,
    category: 'email',
    action: d.direction === 'Inbound' ? 'email_inbound' : 'email_sent',
  });

  return sendSuccess(
    res,
    {
      ...emailLog.toJSON(),
      sent_by_name: `${user.first_name} ${user.last_name}`,
      sent_by_color: user.avatar_color,
      delivery,
    },
    { statusCode: 201 }
  );
});
