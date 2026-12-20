import crypto from 'crypto';
import { env } from '../config/env.js';
import { deliverOutboundEmail } from '../config/mailer.js';
import {
  Activity,
  Customer,
  Deal,
  DealQuote,
  DealStageHistory,
  EmailLog,
  User,
} from '../models/index.js';
import { emitToRole, emitToUser } from '../realtime/socket.js';
import { formatCurrencyValue } from '../utils/currency.js';
import { createNotification, writeAuditLog } from './audit.service.js';
import { escapeHtml } from './emailTemplate.service.js';
import { notifyAdminsCrmActivity } from './notification.service.js';
import { emitTimelineSync } from './timelineSync.service.js';

export const SAFE_SHARE_TOKEN_RX = /^[A-Za-z0-9_-]{16,80}$/;

function roundCurrency(value) {
  return Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
}

export function generateQuoteShareToken() {
  return crypto.randomBytes(24).toString('base64url');
}

export async function generateNextQuoteNumber() {
  const count = await DealQuote.countDocuments();
  const suffix = String(Math.floor(100 + Math.random() * 900));
  return `QT-${5001 + count}-${suffix}`;
}

export function calculateQuoteTotals({
  line_items = [],
  discount_type = 'percent',
  discount_value = 0,
  tax_rate_pct = 18,
}) {
  const sanitizedItems = (Array.isArray(line_items) ? line_items : []).map((item) => {
    const qty = Math.max(0.01, Number(item.quantity || 1));
    const unitPrice = Math.max(0, Number(item.unit_price || 0));
    const lineDiscPct = Math.min(100, Math.max(0, Number(item.discount_pct || 0)));
    const rawLine = qty * unitPrice * (1 - lineDiscPct / 100);
    return {
      name: String(item.name || '').trim(),
      description: String(item.description || '').trim(),
      quantity: roundCurrency(qty),
      unit_price: roundCurrency(unitPrice),
      discount_pct: roundCurrency(lineDiscPct),
      line_total: roundCurrency(rawLine),
    };
  });

  const subtotalAmount = roundCurrency(
    sanitizedItems.reduce((sum, item) => sum + item.line_total, 0)
  );
  const safeDiscountVal = Math.max(0, Number(discount_value || 0));
  let discountAmount = 0;
  if (discount_type === 'percent') {
    const clampedPct = Math.min(100, safeDiscountVal);
    discountAmount = roundCurrency(subtotalAmount * (clampedPct / 100));
  } else {
    discountAmount = roundCurrency(Math.min(subtotalAmount, safeDiscountVal));
  }

  const taxableBase = Math.max(0, roundCurrency(subtotalAmount - discountAmount));
  const safeTaxRate = Math.min(100, Math.max(0, Number(tax_rate_pct ?? 0)));
  const taxAmount = roundCurrency(taxableBase * (safeTaxRate / 100));
  const totalAmount = roundCurrency(taxableBase + taxAmount);

  return {
    line_items: sanitizedItems,
    discount_type: discount_type === 'flat' ? 'flat' : 'percent',
    discount_value:
      discount_type === 'percent' ? Math.min(100, safeDiscountVal) : safeDiscountVal,
    tax_rate_pct: safeTaxRate,
    subtotal_amount: subtotalAmount,
    discount_amount: discountAmount,
    tax_amount: taxAmount,
    total_amount: totalAmount,
  };
}

export function isQuoteExpired(quote) {
  if (!quote?.valid_until || !/^\d{4}-\d{2}-\d{2}$/.test(quote.valid_until)) {
    return false;
  }
  if (quote.status === 'Approved' || quote.status === 'Declined') {
    return false;
  }
  const todayIso = new Date().toISOString().slice(0, 10);
  return quote.valid_until < todayIso;
}

export function resolveEffectiveQuoteStatus(quote) {
  if (quote?.status === 'Expired' || isQuoteExpired(quote)) {
    return 'Expired';
  }
  return quote?.status || 'Draft';
}

export function emitQuoteSync(quote, action = 'updated') {
  try {
    const payload = {
      quoteId: String(quote._id || quote.id),
      quoteNumber: quote.quote_number,
      dealId: quote.deal_id ? String(quote.deal_id._id || quote.deal_id) : null,
      customerId: quote.customer_id ? String(quote.customer_id._id || quote.customer_id) : null,
      status: resolveEffectiveQuoteStatus(quote),
      action,
      syncedAt: new Date().toISOString(),
    };
    if (quote.owner_id) {
      emitToUser(String(quote.owner_id._id || quote.owner_id), 'quote:sync', payload);
    }
    emitToRole('Admin', 'quote:sync', payload);
    emitToRole('Manager', 'quote:sync', payload);
    emitToRole('Sales Executive', 'quote:sync', payload);
  } catch {
    // Non-blocking realtime broadcast
  }
}

export function buildPublicProposalUrl(baseUrl, shareToken) {
  const cleanBase = String(baseUrl || env.company.frontendUrl || 'http://localhost:3000').replace(
    /\/+$/,
    ''
  );
  return `${cleanBase}/proposal/${shareToken}`;
}

export function serializeDealQuote(doc, baseUrl = '') {
  const ownerObj =
    doc.owner_id && typeof doc.owner_id === 'object' && doc.owner_id.first_name
      ? doc.owner_id
      : null;
  const dealObj =
    doc.deal_id && typeof doc.deal_id === 'object' && doc.deal_id.deal_title ? doc.deal_id : null;
  const customerObj =
    doc.customer_id && typeof doc.customer_id === 'object' && doc.customer_id.company_name
      ? doc.customer_id
      : null;

  const effectiveStatus = resolveEffectiveQuoteStatus(doc);
  return {
    id: String(doc._id || doc.id),
    quote_number: doc.quote_number,
    title: doc.title,
    deal_id: dealObj ? String(dealObj._id) : doc.deal_id ? String(doc.deal_id) : null,
    deal_title: dealObj?.deal_title || '',
    deal_code: dealObj?.deal_code || '',
    customer_id: customerObj
      ? String(customerObj._id)
      : doc.customer_id
        ? String(doc.customer_id)
        : null,
    lead_id: doc.lead_id ? String(doc.lead_id) : null,
    owner_id: ownerObj ? String(ownerObj._id) : doc.owner_id ? String(doc.owner_id) : null,
    owner_name: ownerObj ? `${ownerObj.first_name} ${ownerObj.last_name}`.trim() : '',
    owner_email: ownerObj?.email || '',
    company_name: doc.company_name || customerObj?.company_name || dealObj?.company_name || '',
    recipient_name: doc.recipient_name,
    recipient_email: doc.recipient_email,
    currency: doc.currency || 'INR',
    valid_until: doc.valid_until || '',
    status: effectiveStatus,
    line_items: Array.isArray(doc.line_items) ? doc.line_items : [],
    discount_type: doc.discount_type || 'percent',
    discount_value: Number(doc.discount_value || 0),
    tax_rate_pct: Number(doc.tax_rate_pct ?? 0),
    subtotal_amount: Number(doc.subtotal_amount || 0),
    discount_amount: Number(doc.discount_amount || 0),
    tax_amount: Number(doc.tax_amount || 0),
    total_amount: Number(doc.total_amount || 0),
    executive_summary: doc.executive_summary || '',
    terms_and_conditions: doc.terms_and_conditions || '',
    share_token: doc.share_token,
    share_enabled: Boolean(doc.share_enabled),
    share_url: buildPublicProposalUrl(baseUrl, doc.share_token),
    sync_deal_value: Boolean(doc.sync_deal_value),
    sent_at: doc.sent_at ? new Date(doc.sent_at).toISOString() : null,
    first_viewed_at: doc.first_viewed_at ? new Date(doc.first_viewed_at).toISOString() : null,
    last_viewed_at: doc.last_viewed_at ? new Date(doc.last_viewed_at).toISOString() : null,
    view_count: Number(doc.view_count || 0),
    approved_at: doc.approved_at ? new Date(doc.approved_at).toISOString() : null,
    approved_by_name: doc.approved_by_name || '',
    approved_by_email: doc.approved_by_email || '',
    approval_signature: doc.approval_signature || '',
    approval_note: doc.approval_note || '',
    declined_at: doc.declined_at ? new Date(doc.declined_at).toISOString() : null,
    decline_reason: doc.decline_reason || '',
    created_at: doc.created_at ? new Date(doc.created_at).toISOString() : null,
    updated_at: doc.updated_at ? new Date(doc.updated_at).toISOString() : null,
  };
}

export function serializePublicProposal(doc) {
  const ownerObj =
    doc.owner_id && typeof doc.owner_id === 'object' && doc.owner_id.first_name
      ? doc.owner_id
      : null;
  const dealObj =
    doc.deal_id && typeof doc.deal_id === 'object' && doc.deal_id.deal_title ? doc.deal_id : null;

  return {
    quote_number: doc.quote_number,
    title: doc.title,
    deal_title: dealObj?.deal_title || '',
    company_name: doc.company_name || dealObj?.company_name || '',
    recipient_name: doc.recipient_name,
    recipient_email: doc.recipient_email,
    currency: doc.currency || 'INR',
    valid_until: doc.valid_until || '',
    status: resolveEffectiveQuoteStatus(doc),
    line_items: Array.isArray(doc.line_items) ? doc.line_items : [],
    discount_type: doc.discount_type || 'percent',
    discount_value: Number(doc.discount_value || 0),
    tax_rate_pct: Number(doc.tax_rate_pct ?? 0),
    subtotal_amount: Number(doc.subtotal_amount || 0),
    discount_amount: Number(doc.discount_amount || 0),
    tax_amount: Number(doc.tax_amount || 0),
    total_amount: Number(doc.total_amount || 0),
    executive_summary: doc.executive_summary || '',
    terms_and_conditions: doc.terms_and_conditions || '',
    seller: {
      company_name: env.company.name,
      website: env.company.website,
      owner_name: ownerObj
        ? `${ownerObj.first_name} ${ownerObj.last_name}`.trim()
        : env.company.name,
      owner_email: ownerObj?.email || env.company.supportEmail,
    },
    sent_at: doc.sent_at ? new Date(doc.sent_at).toISOString() : null,
    approved_at: doc.approved_at ? new Date(doc.approved_at).toISOString() : null,
    approved_by_name: doc.approved_by_name || '',
    approval_note: doc.approval_note || '',
    declined_at: doc.declined_at ? new Date(doc.declined_at).toISOString() : null,
    decline_reason: doc.decline_reason || '',
  };
}

function buildProposalRowsHtml(quote) {
  return (quote.line_items || [])
    .map(
      (item) => `
      <tr>
        <td style="padding:10px 12px;border-bottom:1px solid #E2E8F0;font-size:13px;color:#0F172A;">
          <strong>${escapeHtml(item.name)}</strong>
          ${item.description ? `<div style="font-size:12px;color:#64748B;margin-top:2px;">${escapeHtml(item.description)}</div>` : ''}
        </td>
        <td style="padding:10px 12px;border-bottom:1px solid #E2E8F0;font-size:13px;text-align:right;color:#334155;">${Number(item.quantity)}</td>
        <td style="padding:10px 12px;border-bottom:1px solid #E2E8F0;font-size:13px;text-align:right;color:#334155;">${escapeHtml(formatCurrencyValue(item.unit_price, quote.currency))}</td>
        <td style="padding:10px 12px;border-bottom:1px solid #E2E8F0;font-size:13px;text-align:right;font-weight:600;color:#0F172A;">${escapeHtml(formatCurrencyValue(item.line_total, quote.currency))}</td>
      </tr>`
    )
    .join('');
}

export async function sendQuoteProposalToClient({
  quote,
  deal,
  actorUser,
  baseUrl,
  customMessage = '',
}) {
  const shareUrl = buildPublicProposalUrl(baseUrl, quote.share_token);
  const senderName = `${actorUser.first_name || ''} ${actorUser.last_name || ''}`.trim() || 'Account Executive';
  const totalFormatted = formatCurrencyValue(quote.total_amount, quote.currency);
  const subject = `Proposal ${quote.quote_number}: ${quote.title} (${totalFormatted})`;

  const text = [
    `Hi ${quote.recipient_name},`,
    '',
    customMessage
      ? customMessage.trim()
      : `Please review your itemized commercial proposal (${quote.quote_number}) for ${quote.company_name || deal.company_name}.`,
    '',
    `Total Proposal Value: ${totalFormatted}`,
    quote.valid_until ? `Valid Until: ${quote.valid_until}` : '',
    '',
    `Review & Approve Online: ${shareUrl}`,
    '',
    `Best regards,`,
    senderName,
  ]
    .filter(Boolean)
    .join('\n');

  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8" /><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:24px;background-color:#F8FAFC;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0F172A;">
  <div style="max-width:640px;margin:0 auto;background:#FFFFFF;border:1px solid #E2E8F0;border-radius:12px;overflow:hidden;">
    <div style="height:4px;background:#635BDB;"></div>
    <div style="padding:28px;">
      <p style="margin:0 0 6px 0;font-size:11px;font-weight:700;letter-spacing:0.06em;color:#635BDB;">COMMERCIAL PROPOSAL · ${escapeHtml(quote.quote_number)}</p>
      <h1 style="margin:0 0 12px 0;font-size:20px;line-height:1.3;color:#0F172A;">${escapeHtml(quote.title)}</h1>
      <p style="margin:0 0 16px 0;font-size:14px;line-height:1.6;color:#334155;">
        Hi ${escapeHtml(quote.recipient_name)},<br/><br/>
        ${escapeHtml(customMessage ? customMessage.trim() : `Please find your itemized quote and commercial terms for ${quote.company_name || deal.company_name}. You can review the full breakdown and approve online using the button below.`)}
      </p>

      <table style="width:100%;border-collapse:collapse;margin:16px 0;border:1px solid #E2E8F0;border-radius:8px;overflow:hidden;">
        <thead>
          <tr style="background:#F8FAFC;font-size:11px;text-transform:uppercase;color:#64748B;">
            <th style="padding:9px 12px;text-align:left;">Item</th>
            <th style="padding:9px 12px;text-align:right;">Qty</th>
            <th style="padding:9px 12px;text-align:right;">Rate</th>
            <th style="padding:9px 12px;text-align:right;">Amount</th>
          </tr>
        </thead>
        <tbody>${buildProposalRowsHtml(quote)}</tbody>
      </table>

      <div style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:10px;padding:14px 16px;font-size:13px;">
        <div style="display:flex;justify-content:space-between;margin-bottom:4px;"><span>Subtotal:</span><strong>${escapeHtml(formatCurrencyValue(quote.subtotal_amount, quote.currency))}</strong></div>
        ${quote.discount_amount > 0 ? `<div style="display:flex;justify-content:space-between;margin-bottom:4px;color:#059669;"><span>Discount:</span><strong>-${escapeHtml(formatCurrencyValue(quote.discount_amount, quote.currency))}</strong></div>` : ''}
        <div style="display:flex;justify-content:space-between;margin-bottom:6px;"><span>Tax (${Number(quote.tax_rate_pct || 0)}%):</span><strong>${escapeHtml(formatCurrencyValue(quote.tax_amount, quote.currency))}</strong></div>
        <div style="display:flex;justify-content:space-between;padding-top:8px;border-top:1px solid #CBD5E1;font-size:15px;"><strong>Total Proposed:</strong><strong style="color:#635BDB;">${escapeHtml(totalFormatted)}</strong></div>
      </div>

      <div style="margin-top:22px;">
        <a href="${escapeHtml(shareUrl)}" style="display:inline-block;padding:11px 20px;background-color:#635BDB;color:#FFFFFF;text-decoration:none;border-radius:8px;font-size:13px;font-weight:600;">Review &amp; Approve Proposal</a>
        ${quote.valid_until ? `<span style="margin-left:12px;font-size:12px;color:#64748B;">Valid until ${escapeHtml(quote.valid_until)}</span>` : ''}
      </div>
    </div>
  </div>
</body>
</html>`;

  const delivery = await deliverOutboundEmail({
    to: quote.recipient_email,
    subject,
    text,
    html,
    replyTo: actorUser.email || undefined,
  });

  const now = new Date();
  if (quote.status === 'Draft') {
    quote.status = 'Sent';
  }
  quote.sent_at = quote.sent_at || now;
  quote.share_enabled = true;
  quote.updated_by = actorUser._id;
  await quote.save();

  await EmailLog.create({
    lead_id: quote.lead_id || deal.lead_id || null,
    customer_id: quote.customer_id || deal.customer_id || null,
    contact_name: quote.recipient_name,
    company_name: quote.company_name || deal.company_name || '',
    recipient_email: quote.recipient_email,
    subject,
    body: text,
    template_name: 'Client Proposal & Quote Link',
    direction: 'Outbound',
    status: delivery.delivered ? 'Sent' : 'Logged',
    sent_by: actorUser._id,
    sent_at: now,
  }).catch(() => {});

  const todayIso = now.toISOString().slice(0, 10);
  await Activity.create({
    activity_type: 'Follow-up',
    title: `Proposal Sent: ${quote.quote_number} (${totalFormatted})`,
    description: `Shared proposal "${quote.title}" with ${quote.recipient_name} <${quote.recipient_email}>.`,
    lead_id: quote.lead_id || deal.lead_id || null,
    deal_id: deal._id,
    assigned_to: deal.assigned_to || actorUser._id,
    due_date: todayIso,
    priority: 'High',
    status: 'Completed',
    outcome: `Proposal link sent (${delivery.mode})`,
    created_by: actorUser._id,
  }).catch(() => {});

  // Sync Deal pricing & stage progression if early stage
  let dealUpdated = false;
  if (quote.sync_deal_value && Number(quote.total_amount) > 0 && deal.deal_status === 'Open') {
    deal.deal_value = quote.total_amount;
    dealUpdated = true;
  }
  if (
    deal.deal_status === 'Open' &&
    (deal.pipeline_stage === 'Qualification' || deal.pipeline_stage === 'Needs Analysis')
  ) {
    const prevStage = deal.pipeline_stage;
    deal.pipeline_stage = 'Proposal';
    deal.probability = Math.max(Number(deal.probability || 0), 50);
    dealUpdated = true;
    await DealStageHistory.create({
      deal_id: deal._id,
      from_stage: prevStage,
      to_stage: 'Proposal',
      changed_by: actorUser._id,
    }).catch(() => {});
  }
  if (dealUpdated) {
    deal.updated_by = actorUser._id;
    await deal.save();
  }

  emitTimelineSync({
    entityType: 'deal',
    entityId: deal._id,
    customerId: quote.customer_id || deal.customer_id,
    dealId: deal._id,
    leadId: quote.lead_id || deal.lead_id,
    companyName: quote.company_name || deal.company_name,
    category: 'email',
    action: 'proposal_sent',
  });
  emitQuoteSync(quote, 'sent');

  return { delivery, shareUrl };
}

export async function recordPublicProposalView({ token, ipAddress = '' }) {
  const cleanToken = String(token || '').trim();
  if (!SAFE_SHARE_TOKEN_RX.test(cleanToken)) return null;

  const existing = await DealQuote.findOne({
    share_token: cleanToken,
    share_enabled: true,
    is_deleted: { $ne: true },
  })
    .populate('owner_id', 'first_name last_name email')
    .populate('deal_id', 'deal_title deal_code company_name deal_status customer_id lead_id assigned_to');

  if (!existing) return null;

  const now = new Date();
  const isFirstView = !existing.first_viewed_at;

  existing.view_count = Number(existing.view_count || 0) + 1;
  existing.last_viewed_at = now;
  if (!existing.first_viewed_at) {
    existing.first_viewed_at = now;
  }
  if (existing.status === 'Sent') {
    existing.status = 'Viewed';
  }
  await existing.save();

  if (isFirstView) {
    const dealId = existing.deal_id?._id || existing.deal_id;
    const ownerId = existing.owner_id?._id || existing.owner_id;
    const ownerEmail = existing.owner_id?.email || '';
    const ownerName = existing.owner_id
      ? `${existing.owner_id.first_name || ''} ${existing.owner_id.last_name || ''}`.trim()
      : 'Account Executive';
    const totalFormatted = formatCurrencyValue(existing.total_amount, existing.currency);

    await Activity.create({
      activity_type: 'Task',
      title: `Client Viewed Proposal: ${existing.quote_number}`,
      description: `${existing.recipient_name} opened shared proposal "${existing.title}" (${totalFormatted}).`,
      lead_id: existing.lead_id || existing.deal_id?.lead_id || null,
      deal_id: dealId || null,
      assigned_to: ownerId,
      due_date: now.toISOString().slice(0, 10),
      priority: 'High',
      status: 'Completed',
      outcome: 'Client viewed live proposal link',
    }).catch(() => {});

    if (ownerId) {
      await createNotification({
        userId: ownerId,
        eventType: 'PROPOSAL_VIEWED',
        priority: 'high',
        title: `Proposal Viewed: ${existing.quote_number}`,
        message: `${existing.recipient_name} (${existing.company_name || 'Client'}) just viewed "${existing.title}" (${totalFormatted}).`,
        type: 'info',
        entityType: 'deal',
        entityId: String(dealId || existing._id),
        metadata: { quoteId: String(existing._id), quoteNumber: existing.quote_number },
      });
    }

    if (ownerEmail) {
      const subject = `Client Viewed Proposal ${existing.quote_number} — ${existing.company_name || existing.recipient_name}`;
      const text = `Hi ${ownerName},\n\n${existing.recipient_name} (${existing.recipient_email}) just opened your proposal "${existing.title}" (${totalFormatted}).\n\nFollow up while your pricing is top of mind.`;
      const html = `<p>Hi ${escapeHtml(ownerName)},</p><p><strong>${escapeHtml(existing.recipient_name)}</strong> (${escapeHtml(existing.recipient_email)}) just opened your proposal <strong>${escapeHtml(existing.title)}</strong> (${escapeHtml(totalFormatted)}).</p><p>This view has been automatically logged to your Deal timeline.</p>`;
      await deliverOutboundEmail({ to: ownerEmail, subject, text, html }).catch(() => {});
    }

    await writeAuditLog({
      userName: existing.recipient_name,
      userRole: 'Client',
      action: 'VIEW_SHARED_PROPOSAL',
      module: 'Quotes',
      recordId: existing._id,
      newValue: { quote_number: existing.quote_number, view_count: existing.view_count },
      ipAddress,
    }).catch(() => {});

    emitTimelineSync({
      entityType: 'deal',
      entityId: dealId,
      customerId: existing.customer_id || existing.deal_id?.customer_id,
      dealId,
      leadId: existing.lead_id || existing.deal_id?.lead_id,
      companyName: existing.company_name,
      category: 'meeting_note',
      action: 'proposal_viewed',
    });
    emitQuoteSync(existing, 'viewed');
  }

  return existing;
}

export async function submitPublicProposalDecision({
  token,
  decision,
  signerName,
  signerEmail,
  note = '',
  ipAddress = '',
}) {
  const cleanToken = String(token || '').trim();
  if (!SAFE_SHARE_TOKEN_RX.test(cleanToken)) {
    return { errorStatus: 404, error: 'Proposal link not found.' };
  }

  const quote = await DealQuote.findOne({
    share_token: cleanToken,
    share_enabled: true,
    is_deleted: { $ne: true },
  })
    .populate('owner_id', 'first_name last_name email')
    .populate('deal_id');

  if (!quote) {
    return { errorStatus: 404, error: 'Proposal link not found or disabled.' };
  }

  const currentStatus = resolveEffectiveQuoteStatus(quote);
  if (currentStatus === 'Expired') {
    return { errorStatus: 400, error: 'This proposal has expired. Please ask your sales representative for an updated quote.' };
  }
  if (currentStatus === 'Approved' || currentStatus === 'Declined') {
    return {
      errorStatus: 409,
      error: `This proposal has already been ${currentStatus.toLowerCase()}.`,
    };
  }

  const now = new Date();
  const isApproved = decision === 'approve';
  const cleanName = String(signerName || '').trim();
  const cleanEmail = String(signerEmail || '').trim().toLowerCase();
  const cleanNote = String(note || '').trim();
  const totalFormatted = formatCurrencyValue(quote.total_amount, quote.currency);

  if (isApproved) {
    quote.status = 'Approved';
    quote.approved_at = now;
    quote.approved_by_name = cleanName;
    quote.approved_by_email = cleanEmail;
    quote.approval_signature = cleanName;
    quote.approval_note = cleanNote;
  } else {
    quote.status = 'Declined';
    quote.declined_at = now;
    quote.decline_reason = cleanNote || `Declined by ${cleanName}`;
  }
  await quote.save();

  const dealDoc = quote.deal_id ? await Deal.findById(quote.deal_id._id || quote.deal_id) : null;
  const ownerId = quote.owner_id?._id || quote.owner_id;
  const ownerEmail = quote.owner_id?.email || '';
  const ownerName = quote.owner_id
    ? `${quote.owner_id.first_name || ''} ${quote.owner_id.last_name || ''}`.trim()
    : 'Account Executive';

  // 1. Automatic Activity Log
  await Activity.create({
    activity_type: 'Follow-up',
    title: isApproved
      ? `Proposal Approved & Signed: ${quote.quote_number} (${totalFormatted})`
      : `Proposal Declined / Feedback: ${quote.quote_number}`,
    description: isApproved
      ? `Signed electronically by ${cleanName} <${cleanEmail}>.${cleanNote ? ` Note: ${cleanNote}` : ''}`
      : `Feedback from ${cleanName} <${cleanEmail}>: ${cleanNote || 'Revision requested'}`,
    lead_id: quote.lead_id || dealDoc?.lead_id || null,
    deal_id: dealDoc?._id || null,
    assigned_to: ownerId || dealDoc?.assigned_to,
    due_date: now.toISOString().slice(0, 10),
    priority: 'High',
    status: 'Completed',
    outcome: isApproved ? 'Client approved proposal' : 'Client requested revisions / declined',
  }).catch(() => {});

  // 2. Sync Deal & Customer notes / stage / value
  if (dealDoc) {
    const noteText = isApproved
      ? `[Proposal ${quote.quote_number} Approved] Signed by ${cleanName} (${cleanEmail}) for ${totalFormatted}.${cleanNote ? ` Client note: ${cleanNote}` : ''}`
      : `[Proposal ${quote.quote_number} Declined] Feedback from ${cleanName} (${cleanEmail}): ${cleanNote || 'No reason specified'}`;

    dealDoc.notes.push({
      id: `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      text: noteText,
      author: `${cleanName} (Client)`,
      created_at: now.toISOString(),
    });

    if (isApproved) {
      if (quote.sync_deal_value && Number(quote.total_amount) > 0) {
        dealDoc.deal_value = quote.total_amount;
      }
      if (dealDoc.deal_status === 'Open' && dealDoc.pipeline_stage !== 'Closed Won') {
        const prevStage = dealDoc.pipeline_stage;
        if (prevStage !== 'Contract Sent') {
          dealDoc.pipeline_stage = 'Contract Sent';
          dealDoc.probability = Math.max(Number(dealDoc.probability || 0), 90);
          await DealStageHistory.create({
            deal_id: dealDoc._id,
            from_stage: prevStage,
            to_stage: 'Contract Sent',
            changed_by: ownerId || dealDoc.assigned_to,
          }).catch(() => {});
        }
      }
    }
    await dealDoc.save();

    if (dealDoc.customer_id) {
      await Customer.findByIdAndUpdate(dealDoc.customer_id, {
        $push: {
          notes: {
            id: `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
            text: noteText,
            author: `${cleanName} (Client)`,
            created_at: now.toISOString(),
          },
        },
      }).catch(() => {});
    }
  }

  // 3. Automated Email Notices + EmailLog
  const ownerSubject = isApproved
    ? `Proposal Approved: ${quote.quote_number} (${totalFormatted}) — ${quote.company_name}`
    : `Proposal Declined: ${quote.quote_number} — ${quote.company_name}`;
  const ownerText = isApproved
    ? `Great news ${ownerName},\n\n${cleanName} (${cleanEmail}) approved and signed proposal ${quote.quote_number} ("${quote.title}") for ${totalFormatted}.\n${cleanNote ? `\nClient Note: ${cleanNote}\n` : ''}\nYour Deal stage and timeline have been updated automatically.`
    : `Hi ${ownerName},\n\n${cleanName} (${cleanEmail}) declined proposal ${quote.quote_number} ("${quote.title}").\nReason/Feedback: ${cleanNote || 'Not specified'}\n\nThis update has been synced to your Deal timeline.`;

  const ownerHtml = `<p>Hi ${escapeHtml(ownerName)},</p><p><strong>${escapeHtml(cleanName)}</strong> (${escapeHtml(cleanEmail)}) ${
    isApproved ? 'approved and signed' : 'declined'
  } proposal <strong>${escapeHtml(quote.quote_number)} — ${escapeHtml(quote.title)}</strong> (${escapeHtml(totalFormatted)}).</p>${
    cleanNote ? `<p><strong>Client Note:</strong> ${escapeHtml(cleanNote)}</p>` : ''
  }<p>The activity log, deal notes, and timeline sync have been updated automatically.</p>`;

  if (ownerEmail) {
    await deliverOutboundEmail({
      to: ownerEmail,
      subject: ownerSubject,
      text: ownerText,
      html: ownerHtml,
    }).catch(() => {});
  }

  if (isApproved && cleanEmail) {
    const clientSubject = `Confirmation: Proposal ${quote.quote_number} Approved (${totalFormatted})`;
    const clientText = `Hi ${cleanName},\n\nThank you for approving "${quote.title}" (${quote.quote_number}) for ${totalFormatted}.\nA copy of your approval confirmation has been recorded with ${env.company.name}.\n\nBest regards,\n${ownerName}`;
    const clientHtml = `<p>Hi ${escapeHtml(cleanName)},</p><p>Thank you for approving <strong>${escapeHtml(quote.title)}</strong> (${escapeHtml(quote.quote_number)}) for <strong>${escapeHtml(totalFormatted)}</strong>.</p><p>${escapeHtml(ownerName)} has been notified and will coordinate next steps shortly.</p>`;
    const clientDelivery = await deliverOutboundEmail({
      to: cleanEmail,
      subject: clientSubject,
      text: clientText,
      html: clientHtml,
    }).catch(() => ({ delivered: false, mode: 'logged_only' }));

    await EmailLog.create({
      lead_id: quote.lead_id || dealDoc?.lead_id || null,
      customer_id: quote.customer_id || dealDoc?.customer_id || null,
      contact_name: cleanName,
      company_name: quote.company_name || dealDoc?.company_name || '',
      recipient_email: cleanEmail,
      subject: clientSubject,
      body: clientText,
      template_name: 'Proposal Approval Confirmation',
      direction: 'Outbound',
      status: clientDelivery.delivered ? 'Sent' : 'Logged',
      sent_by: ownerId || null,
      sent_at: now,
    }).catch(() => {});
  }

  // 4. In-App Notification + Admin Feed + Socket Real-Time Sync
  if (ownerId) {
    await createNotification({
      userId: ownerId,
      eventType: isApproved ? 'PROPOSAL_APPROVED' : 'PROPOSAL_DECLINED',
      priority: 'high',
      title: isApproved
        ? `Proposal Signed: ${quote.quote_number}`
        : `Proposal Declined: ${quote.quote_number}`,
      message: isApproved
        ? `${cleanName} approved "${quote.title}" (${totalFormatted}). Deal moved to Contract Sent.`
        : `${cleanName} requested changes on "${quote.title}".`,
      type: isApproved ? 'success' : 'warning',
      entityType: 'deal',
      entityId: String(dealDoc?._id || quote._id),
      metadata: {
        quoteId: String(quote._id),
        quoteNumber: quote.quote_number,
        totalAmount: quote.total_amount,
      },
    });
  }

  await notifyAdminsCrmActivity({
    eventType: isApproved ? 'PROPOSAL_APPROVED' : 'PROPOSAL_DECLINED',
    title: isApproved
      ? `Client Approved Quote ${quote.quote_number}`
      : `Client Declined Quote ${quote.quote_number}`,
    message: `${cleanName} (${quote.company_name || 'Client'}) ${
      isApproved ? `signed for ${totalFormatted}` : 'declined the proposal'
    }.`,
    type: isApproved ? 'success' : 'warning',
    priority: 'high',
    entityType: 'deal',
    entityId: String(dealDoc?._id || quote._id),
  }).catch(() => {});

  await writeAuditLog({
    userName: cleanName,
    userRole: 'Client',
    action: isApproved ? 'APPROVE_PROPOSAL' : 'DECLINE_PROPOSAL',
    module: 'Quotes',
    recordId: quote._id,
    newValue: {
      quote_number: quote.quote_number,
      status: quote.status,
      total_amount: quote.total_amount,
    },
    ipAddress,
  }).catch(() => {});

  emitTimelineSync({
    entityType: 'deal',
    entityId: dealDoc?._id || null,
    customerId: quote.customer_id || dealDoc?.customer_id,
    dealId: dealDoc?._id || null,
    leadId: quote.lead_id || dealDoc?.lead_id,
    companyName: quote.company_name || dealDoc?.company_name,
    category: 'email',
    action: isApproved ? 'proposal_approved' : 'proposal_declined',
  });
  emitQuoteSync(quote, isApproved ? 'approved' : 'declined');

  // 5. Auto-create a Draft Invoice upon proposal approval if one does not already exist
  if (isApproved) {
    try {
      const { Invoice } = await import('../models/index.js');
      const existingInv = await Invoice.findOne({
        quote_id: quote._id,
        is_deleted: { $ne: true },
      })
        .select('_id')
        .lean();
      if (!existingInv) {
        const { createDraftInvoiceFromQuote } = await import('./invoiceBilling.service.js');
        await createDraftInvoiceFromQuote({ quote, deal: dealDoc });
      }
    } catch {
      // Do not break quote approval confirmation if auto-draft billing creation fails
    }
  }

  return { quote };
}
