import crypto from 'crypto';
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { deliverOutboundEmail } from '../config/mailer.js';
import {
  Activity,
  ContractRenewal,
  Customer,
  Deal,
  DealStageHistory,
  EmailLog,
  Invoice,
} from '../models/index.js';
import { emitToRole, emitToUser } from '../realtime/socket.js';
import { formatCurrencyValue } from '../utils/currency.js';
import { createNotification, writeAuditLog } from './audit.service.js';
import { calculateQuoteTotals, SAFE_SHARE_TOKEN_RX } from './dealQuote.service.js';
import { escapeHtml } from './emailTemplate.service.js';
import { notifyAdminsCrmActivity } from './notification.service.js';
import { emitTimelineSync } from './timelineSync.service.js';

let billingWorkerInterval = null;

function roundCurrency(value) {
  return Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
}

export function generateBillingShareToken() {
  return crypto.randomBytes(24).toString('base64url');
}

export function addDaysIso(baseDateIso, days) {
  const base =
    baseDateIso && /^\d{4}-\d{2}-\d{2}$/.test(baseDateIso)
      ? new Date(`${baseDateIso}T00:00:00.000Z`)
      : new Date();
  const next = new Date(base.getTime() + Number(days || 0) * 86400000);
  return next.toISOString().slice(0, 10);
}

export function computeDueDateFromTerms(issueDateIso, paymentTerms = 'Net 15') {
  const map = {
    'Due on Receipt': 0,
    'Net 7': 7,
    'Net 15': 15,
    'Net 30': 30,
    'Net 45': 45,
    'Net 60': 60,
  };
  const days = map[paymentTerms] ?? 15;
  return addDaysIso(issueDateIso, days);
}

export function computeContractEndDate(startDateIso, billingCycle = 'Annual') {
  const base =
    startDateIso && /^\d{4}-\d{2}-\d{2}$/.test(startDateIso)
      ? new Date(`${startDateIso}T00:00:00.000Z`)
      : new Date();
  const monthsByCycle = {
    Monthly: 1,
    Quarterly: 3,
    'Semi-Annual': 6,
    Annual: 12,
  };
  const months = monthsByCycle[billingCycle] ?? 12;
  const target = new Date(base);
  target.setUTCMonth(target.getUTCMonth() + months);
  target.setUTCDate(target.getUTCDate() - 1);
  return target.toISOString().slice(0, 10);
}

export async function generateNextInvoiceNumber() {
  const count = await Invoice.countDocuments();
  const suffix = String(Math.floor(100 + Math.random() * 900));
  return `INV-${7001 + count}-${suffix}`;
}

export async function generateNextContractNumber() {
  const count = await ContractRenewal.countDocuments();
  const suffix = String(Math.floor(100 + Math.random() * 900));
  return `CTR-${3001 + count}-${suffix}`;
}

export function calculateInvoiceFinancials({
  line_items = [],
  discount_type = 'percent',
  discount_value = 0,
  tax_rate_pct = 18,
  payments = [],
}) {
  const totals = calculateQuoteTotals({
    line_items,
    discount_type,
    discount_value,
    tax_rate_pct,
  });
  const safePayments = Array.isArray(payments) ? payments : [];
  const amountPaid = roundCurrency(
    safePayments.reduce((sum, p) => sum + Math.max(0, Number(p.amount || 0)), 0)
  );
  const balanceDue = roundCurrency(Math.max(0, totals.total_amount - amountPaid));
  return {
    ...totals,
    amount_paid: amountPaid,
    balance_due: balanceDue,
  };
}

export function isInvoiceOverdue(invoice) {
  if (!invoice?.due_date || !/^\d{4}-\d{2}-\d{2}$/.test(invoice.due_date)) {
    return false;
  }
  if (invoice.status === 'Paid' || invoice.status === 'Void' || invoice.status === 'Draft') {
    return false;
  }
  const balance = Number(invoice.balance_due ?? invoice.total_amount ?? 0);
  if (balance <= 0) return false;
  const todayIso = new Date().toISOString().slice(0, 10);
  return invoice.due_date < todayIso;
}

export function resolveEffectiveInvoiceStatus(invoice) {
  if (!invoice) return 'Draft';
  if (invoice.status === 'Void' || invoice.status === 'Paid') return invoice.status;
  if (isInvoiceOverdue(invoice)) return 'Overdue';
  return invoice.status || 'Draft';
}

export function daysUntilIsoDate(dateIso) {
  if (!dateIso || !/^\d{4}-\d{2}-\d{2}$/.test(dateIso)) return null;
  const todayIso = new Date().toISOString().slice(0, 10);
  const diffMs =
    new Date(`${dateIso}T00:00:00.000Z`).getTime() -
    new Date(`${todayIso}T00:00:00.000Z`).getTime();
  return Math.round(diffMs / 86400000);
}

export function buildPublicInvoiceUrl(baseUrl, shareToken) {
  const cleanBase = String(baseUrl || env.company.frontendUrl || 'http://localhost:3000').replace(
    /\/+$/,
    ''
  );
  return `${cleanBase}/invoice/${shareToken}`;
}

export function emitInvoiceSync(invoice, action = 'updated') {
  try {
    const payload = {
      invoiceId: String(invoice._id || invoice.id),
      invoiceNumber: invoice.invoice_number,
      dealId: invoice.deal_id ? String(invoice.deal_id._id || invoice.deal_id) : null,
      customerId: invoice.customer_id
        ? String(invoice.customer_id._id || invoice.customer_id)
        : null,
      quoteId: invoice.quote_id ? String(invoice.quote_id._id || invoice.quote_id) : null,
      status: resolveEffectiveInvoiceStatus(invoice),
      action,
      syncedAt: new Date().toISOString(),
    };
    if (invoice.owner_id) {
      emitToUser(String(invoice.owner_id._id || invoice.owner_id), 'invoice:sync', payload);
    }
    emitToRole('Admin', 'invoice:sync', payload);
    emitToRole('Manager', 'invoice:sync', payload);
    emitToRole('Sales Executive', 'invoice:sync', payload);
  } catch {
    // Non-blocking realtime sync
  }
}

export function emitRenewalSync(contract, action = 'updated') {
  try {
    const payload = {
      contractId: String(contract._id || contract.id),
      contractNumber: contract.contract_number,
      dealId: contract.deal_id ? String(contract.deal_id._id || contract.deal_id) : null,
      customerId: contract.customer_id
        ? String(contract.customer_id._id || contract.customer_id)
        : null,
      status: contract.status,
      action,
      syncedAt: new Date().toISOString(),
    };
    if (contract.owner_id) {
      emitToUser(String(contract.owner_id._id || contract.owner_id), 'renewal:sync', payload);
    }
    emitToRole('Admin', 'renewal:sync', payload);
    emitToRole('Manager', 'renewal:sync', payload);
    emitToRole('Sales Executive', 'renewal:sync', payload);
  } catch {
    // Non-blocking realtime sync
  }
}

export function serializeInvoice(doc, baseUrl = '') {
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
  const quoteObj =
    doc.quote_id && typeof doc.quote_id === 'object' && doc.quote_id.quote_number
      ? doc.quote_id
      : null;

  const effectiveStatus = resolveEffectiveInvoiceStatus(doc);
  return {
    id: String(doc._id || doc.id),
    invoice_number: doc.invoice_number,
    title: doc.title,
    quote_id: quoteObj ? String(quoteObj._id) : doc.quote_id ? String(doc.quote_id) : null,
    quote_number: quoteObj?.quote_number || '',
    deal_id: dealObj ? String(dealObj._id) : doc.deal_id ? String(doc.deal_id) : null,
    deal_title: dealObj?.deal_title || '',
    deal_code: dealObj?.deal_code || '',
    customer_id: customerObj
      ? String(customerObj._id)
      : doc.customer_id
        ? String(doc.customer_id)
        : null,
    lead_id: doc.lead_id ? String(doc.lead_id) : null,
    contract_id: doc.contract_id ? String(doc.contract_id) : null,
    owner_id: ownerObj ? String(ownerObj._id) : doc.owner_id ? String(doc.owner_id) : null,
    owner_name: ownerObj ? `${ownerObj.first_name} ${ownerObj.last_name}`.trim() : '',
    owner_email: ownerObj?.email || '',
    company_name: doc.company_name || customerObj?.company_name || dealObj?.company_name || '',
    recipient_name: doc.recipient_name,
    recipient_email: doc.recipient_email,
    currency: doc.currency || 'INR',
    issue_date: doc.issue_date || '',
    due_date: doc.due_date || '',
    payment_terms: doc.payment_terms || 'Net 15',
    status: effectiveStatus,
    days_until_due: daysUntilIsoDate(doc.due_date),
    line_items: Array.isArray(doc.line_items) ? doc.line_items : [],
    discount_type: doc.discount_type || 'percent',
    discount_value: Number(doc.discount_value || 0),
    tax_rate_pct: Number(doc.tax_rate_pct ?? 0),
    subtotal_amount: Number(doc.subtotal_amount || 0),
    discount_amount: Number(doc.discount_amount || 0),
    tax_amount: Number(doc.tax_amount || 0),
    total_amount: Number(doc.total_amount || 0),
    payments: (Array.isArray(doc.payments) ? doc.payments : []).map((p) => ({
      id: p.id,
      amount: Number(p.amount || 0),
      paid_at: p.paid_at,
      method: p.method || 'Bank Transfer',
      reference: p.reference || '',
      notes: p.notes || '',
      recorded_by_name: p.recorded_by_name || '',
      created_at: p.created_at ? new Date(p.created_at).toISOString() : null,
    })),
    amount_paid: Number(doc.amount_paid || 0),
    balance_due: Number(doc.balance_due ?? Math.max(0, Number(doc.total_amount || 0) - Number(doc.amount_paid || 0))),
    payment_instructions: doc.payment_instructions || '',
    notes: doc.notes || '',
    share_token: doc.share_token,
    share_enabled: Boolean(doc.share_enabled),
    share_url: buildPublicInvoiceUrl(baseUrl, doc.share_token),
    sent_at: doc.sent_at ? new Date(doc.sent_at).toISOString() : null,
    first_viewed_at: doc.first_viewed_at ? new Date(doc.first_viewed_at).toISOString() : null,
    last_viewed_at: doc.last_viewed_at ? new Date(doc.last_viewed_at).toISOString() : null,
    view_count: Number(doc.view_count || 0),
    paid_at: doc.paid_at ? new Date(doc.paid_at).toISOString() : null,
    voided_at: doc.voided_at ? new Date(doc.voided_at).toISOString() : null,
    void_reason: doc.void_reason || '',
    reminder_count: Number(doc.reminder_count || 0),
    last_reminder_sent_at: doc.last_reminder_sent_at
      ? new Date(doc.last_reminder_sent_at).toISOString()
      : null,
    created_at: doc.created_at ? new Date(doc.created_at).toISOString() : null,
    updated_at: doc.updated_at ? new Date(doc.updated_at).toISOString() : null,
  };
}

export function serializePublicInvoice(doc) {
  const ownerObj =
    doc.owner_id && typeof doc.owner_id === 'object' && doc.owner_id.first_name
      ? doc.owner_id
      : null;
  const dealObj =
    doc.deal_id && typeof doc.deal_id === 'object' && doc.deal_id.deal_title ? doc.deal_id : null;
  const quoteObj =
    doc.quote_id && typeof doc.quote_id === 'object' && doc.quote_id.quote_number
      ? doc.quote_id
      : null;

  return {
    invoice_number: doc.invoice_number,
    title: doc.title,
    quote_number: quoteObj?.quote_number || '',
    deal_title: dealObj?.deal_title || '',
    company_name: doc.company_name || dealObj?.company_name || '',
    recipient_name: doc.recipient_name,
    recipient_email: doc.recipient_email,
    currency: doc.currency || 'INR',
    issue_date: doc.issue_date || '',
    due_date: doc.due_date || '',
    payment_terms: doc.payment_terms || 'Net 15',
    status: resolveEffectiveInvoiceStatus(doc),
    line_items: Array.isArray(doc.line_items) ? doc.line_items : [],
    discount_type: doc.discount_type || 'percent',
    discount_value: Number(doc.discount_value || 0),
    tax_rate_pct: Number(doc.tax_rate_pct ?? 0),
    subtotal_amount: Number(doc.subtotal_amount || 0),
    discount_amount: Number(doc.discount_amount || 0),
    tax_amount: Number(doc.tax_amount || 0),
    total_amount: Number(doc.total_amount || 0),
    payments: (Array.isArray(doc.payments) ? doc.payments : []).map((p) => ({
      id: p.id,
      amount: Number(p.amount || 0),
      paid_at: p.paid_at,
      method: p.method || 'Bank Transfer',
      reference: p.reference || '',
    })),
    amount_paid: Number(doc.amount_paid || 0),
    balance_due: Number(doc.balance_due ?? 0),
    payment_instructions: doc.payment_instructions || '',
    notes: doc.notes || '',
    seller: {
      company_name: env.company.name,
      website: env.company.website,
      owner_name: ownerObj
        ? `${ownerObj.first_name} ${ownerObj.last_name}`.trim()
        : env.company.name,
      owner_email: ownerObj?.email || env.company.supportEmail,
    },
    sent_at: doc.sent_at ? new Date(doc.sent_at).toISOString() : null,
    paid_at: doc.paid_at ? new Date(doc.paid_at).toISOString() : null,
    voided_at: doc.voided_at ? new Date(doc.voided_at).toISOString() : null,
  };
}

export function serializeContractRenewal(doc) {
  const ownerObj =
    doc.owner_id && typeof doc.owner_id === 'object' && doc.owner_id.first_name
      ? doc.owner_id
      : null;
  const dealObj =
    doc.deal_id && typeof doc.deal_id === 'object' && doc.deal_id.deal_title ? doc.deal_id : null;
  const renewalDealObj =
    doc.renewal_deal_id && typeof doc.renewal_deal_id === 'object' && doc.renewal_deal_id.deal_title
      ? doc.renewal_deal_id
      : null;

  return {
    id: String(doc._id || doc.id),
    contract_number: doc.contract_number,
    title: doc.title,
    customer_id: doc.customer_id ? String(doc.customer_id._id || doc.customer_id) : null,
    deal_id: dealObj ? String(dealObj._id) : doc.deal_id ? String(doc.deal_id) : null,
    deal_title: dealObj?.deal_title || '',
    deal_code: dealObj?.deal_code || '',
    source_quote_id: doc.source_quote_id ? String(doc.source_quote_id) : null,
    source_invoice_id: doc.source_invoice_id ? String(doc.source_invoice_id) : null,
    renewal_deal_id: renewalDealObj
      ? String(renewalDealObj._id)
      : doc.renewal_deal_id
        ? String(doc.renewal_deal_id)
        : null,
    renewal_deal_title: renewalDealObj?.deal_title || '',
    renewal_deal_code: renewalDealObj?.deal_code || '',
    renewal_deal_stage: renewalDealObj?.pipeline_stage || '',
    owner_id: ownerObj ? String(ownerObj._id) : doc.owner_id ? String(doc.owner_id) : null,
    owner_name: ownerObj ? `${ownerObj.first_name} ${ownerObj.last_name}`.trim() : '',
    company_name: doc.company_name || dealObj?.company_name || '',
    contact_name: doc.contact_name || '',
    contact_email: doc.contact_email || '',
    currency: doc.currency || 'INR',
    contract_value: Number(doc.contract_value || 0),
    billing_cycle: doc.billing_cycle || 'Annual',
    start_date: doc.start_date,
    end_date: doc.end_date,
    renewal_date: doc.renewal_date,
    days_until_renewal: daysUntilIsoDate(doc.renewal_date),
    auto_renew: Boolean(doc.auto_renew),
    notice_days: Number(doc.notice_days || 30),
    status: doc.status || 'Active',
    reminder_stage: doc.reminder_stage || 'none',
    last_reminder_sent_at: doc.last_reminder_sent_at
      ? new Date(doc.last_reminder_sent_at).toISOString()
      : null,
    notes: doc.notes || '',
    created_at: doc.created_at ? new Date(doc.created_at).toISOString() : null,
    updated_at: doc.updated_at ? new Date(doc.updated_at).toISOString() : null,
  };
}

function buildInvoiceRowsHtml(invoice) {
  return (invoice.line_items || [])
    .map(
      (item) => `
      <tr>
        <td style="padding:10px 12px;border-bottom:1px solid #E2E8F0;font-size:13px;color:#0F172A;">
          <strong>${escapeHtml(item.name)}</strong>
          ${item.description ? `<div style="font-size:12px;color:#64748B;margin-top:2px;">${escapeHtml(item.description)}</div>` : ''}
        </td>
        <td style="padding:10px 12px;border-bottom:1px solid #E2E8F0;font-size:13px;text-align:right;color:#334155;">${Number(item.quantity)}</td>
        <td style="padding:10px 12px;border-bottom:1px solid #E2E8F0;font-size:13px;text-align:right;color:#334155;">${escapeHtml(formatCurrencyValue(item.unit_price, invoice.currency))}</td>
        <td style="padding:10px 12px;border-bottom:1px solid #E2E8F0;font-size:13px;text-align:right;font-weight:600;color:#0F172A;">${escapeHtml(formatCurrencyValue(item.line_total, invoice.currency))}</td>
      </tr>`
    )
    .join('');
}

export async function createDraftInvoiceFromQuote({
  quote,
  deal,
  actorUser = null,
  overrides = {},
}) {
  const todayIso = new Date().toISOString().slice(0, 10);
  const issueDate = overrides.issue_date || todayIso;
  const paymentTerms = overrides.payment_terms || 'Net 15';
  const dueDate = overrides.due_date || computeDueDateFromTerms(issueDate, paymentTerms);

  const financials = calculateInvoiceFinancials({
    line_items: quote.line_items || [],
    discount_type: quote.discount_type || 'percent',
    discount_value: quote.discount_value || 0,
    tax_rate_pct: quote.tax_rate_pct ?? 18,
    payments: [],
  });

  const invoiceNumber = await generateNextInvoiceNumber();
  const shareToken = generateBillingShareToken();
  const ownerId = quote.owner_id?._id || quote.owner_id || deal?.assigned_to || actorUser?._id;
  const managerId = quote.assigned_manager || deal?.assigned_manager || null;

  const created = await Invoice.create({
    invoice_number: invoiceNumber,
    title: overrides.title || `Invoice — ${quote.title}`,
    quote_id: quote._id,
    deal_id: deal?._id || quote.deal_id?._id || quote.deal_id,
    customer_id: quote.customer_id || deal?.customer_id || null,
    lead_id: quote.lead_id || deal?.lead_id || null,
    owner_id: ownerId,
    assigned_manager: managerId,
    company_name: quote.company_name || deal?.company_name || '',
    recipient_name: quote.recipient_name,
    recipient_email: quote.recipient_email,
    currency: quote.currency || deal?.currency || 'INR',
    issue_date: issueDate,
    due_date: dueDate,
    payment_terms: paymentTerms,
    status: 'Draft',
    ...financials,
    payment_instructions:
      overrides.payment_instructions ||
      'Please remit payment via bank transfer / UPI referencing the invoice number above.',
    notes:
      overrides.notes ||
      `Generated from approved proposal ${quote.quote_number}.`,
    share_token: shareToken,
    share_enabled: true,
    created_by: actorUser?._id || ownerId || null,
    updated_by: actorUser?._id || ownerId || null,
  });

  emitInvoiceSync(created, 'created');
  emitTimelineSync({
    entityType: 'deal',
    entityId: created.deal_id,
    customerId: created.customer_id,
    dealId: created.deal_id,
    leadId: created.lead_id,
    companyName: created.company_name,
    category: 'meeting_note',
    action: 'invoice_created',
  });

  return created;
}

export async function sendInvoiceToClient({
  invoice,
  deal,
  actorUser,
  baseUrl,
  customMessage = '',
  isReminder = false,
}) {
  const shareUrl = buildPublicInvoiceUrl(baseUrl, invoice.share_token);
  const senderName =
    actorUser
      ? `${actorUser.first_name || ''} ${actorUser.last_name || ''}`.trim() || 'Finance Team'
      : env.company.name;
  const totalFormatted = formatCurrencyValue(invoice.total_amount, invoice.currency);
  const balanceFormatted = formatCurrencyValue(invoice.balance_due, invoice.currency);
  const overdue = isInvoiceOverdue(invoice);
  const subjectPrefix = isReminder ? (overdue ? 'Overdue Payment Reminder' : 'Payment Reminder') : 'Invoice';
  const subject = `${subjectPrefix} ${invoice.invoice_number}: ${invoice.title} (${balanceFormatted} due)`;

  const text = [
    `Hi ${invoice.recipient_name},`,
    '',
    customMessage
      ? customMessage.trim()
      : isReminder
        ? `This is a friendly reminder regarding balance due on invoice ${invoice.invoice_number}.`
        : `Please find invoice ${invoice.invoice_number} for ${invoice.company_name || deal?.company_name || 'your account'}.`,
    '',
    `Invoice Total: ${totalFormatted}`,
    `Amount Paid: ${formatCurrencyValue(invoice.amount_paid, invoice.currency)}`,
    `Balance Due: ${balanceFormatted}`,
    `Due Date: ${invoice.due_date} (${invoice.payment_terms})`,
    '',
    `View Invoice & Payment Status: ${shareUrl}`,
    '',
    invoice.payment_instructions ? `Payment Instructions: ${invoice.payment_instructions}` : '',
    '',
    `Best regards,`,
    senderName,
  ]
    .filter(Boolean)
    .join('\n');

  const accentColor = overdue ? '#DC2626' : '#635BDB';
  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8" /><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:24px;background-color:#F8FAFC;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0F172A;">
  <div style="max-width:640px;margin:0 auto;background:#FFFFFF;border:1px solid #E2E8F0;border-radius:12px;overflow:hidden;">
    <div style="height:4px;background:${accentColor};"></div>
    <div style="padding:28px;">
      <p style="margin:0 0 6px 0;font-size:11px;font-weight:700;letter-spacing:0.06em;color:${accentColor};">${escapeHtml(subjectPrefix.toUpperCase())} · ${escapeHtml(invoice.invoice_number)}</p>
      <h1 style="margin:0 0 12px 0;font-size:20px;line-height:1.3;color:#0F172A;">${escapeHtml(invoice.title)}</h1>
      <p style="margin:0 0 16px 0;font-size:14px;line-height:1.6;color:#334155;">
        Hi ${escapeHtml(invoice.recipient_name)},<br/><br/>
        ${escapeHtml(
          customMessage
            ? customMessage.trim()
            : isReminder
              ? `A balance of ${balanceFormatted} remains open on invoice ${invoice.invoice_number} (due ${invoice.due_date}).`
              : `Please review invoice ${invoice.invoice_number} issued on ${invoice.issue_date} (${invoice.payment_terms}).`
        )}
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
        <tbody>${buildInvoiceRowsHtml(invoice)}</tbody>
      </table>

      <div style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:10px;padding:14px 16px;font-size:13px;">
        <div style="display:flex;justify-content:space-between;margin-bottom:4px;"><span>Invoice Total:</span><strong>${escapeHtml(totalFormatted)}</strong></div>
        <div style="display:flex;justify-content:space-between;margin-bottom:6px;color:#059669;"><span>Paid to Date:</span><strong>${escapeHtml(formatCurrencyValue(invoice.amount_paid, invoice.currency))}</strong></div>
        <div style="display:flex;justify-content:space-between;padding-top:8px;border-top:1px solid #CBD5E1;font-size:15px;"><strong>Balance Due (${escapeHtml(invoice.due_date)}):</strong><strong style="color:${accentColor};">${escapeHtml(balanceFormatted)}</strong></div>
      </div>

      ${invoice.payment_instructions ? `<p style="margin:14px 0 0 0;font-size:12px;color:#475569;"><strong>Payment Instructions:</strong> ${escapeHtml(invoice.payment_instructions)}</p>` : ''}

      <div style="margin-top:22px;">
        <a href="${escapeHtml(shareUrl)}" style="display:inline-block;padding:11px 20px;background-color:${accentColor};color:#FFFFFF;text-decoration:none;border-radius:8px;font-size:13px;font-weight:600;">View Invoice Online</a>
      </div>
    </div>
  </div>
</body>
</html>`;

  const delivery = await deliverOutboundEmail({
    to: invoice.recipient_email,
    subject,
    text,
    html,
    replyTo: actorUser?.email || undefined,
  });

  const now = new Date();
  if (invoice.status === 'Draft') {
    invoice.status = 'Sent';
  }
  invoice.sent_at = invoice.sent_at || now;
  invoice.share_enabled = true;
  if (isReminder) {
    invoice.reminder_count = Number(invoice.reminder_count || 0) + 1;
    invoice.last_reminder_sent_at = now;
  }
  if (actorUser?._id) {
    invoice.updated_by = actorUser._id;
  }
  await invoice.save();

  await EmailLog.create({
    lead_id: invoice.lead_id || deal?.lead_id || null,
    customer_id: invoice.customer_id || deal?.customer_id || null,
    contact_name: invoice.recipient_name,
    company_name: invoice.company_name || deal?.company_name || '',
    recipient_email: invoice.recipient_email,
    subject,
    body: text,
    template_name: isReminder ? 'Invoice Payment Reminder' : 'Client Invoice Dispatch',
    direction: 'Outbound',
    status: delivery.delivered ? 'Sent' : 'Logged',
    sent_by: actorUser?._id || invoice.owner_id || null,
    sent_at: now,
  }).catch(() => {});

  await Activity.create({
    activity_type: 'Email',
    title: `${subjectPrefix} Sent: ${invoice.invoice_number} (${balanceFormatted})`,
    description: `${isReminder ? 'Payment reminder' : 'Invoice'} dispatched to ${invoice.recipient_name} <${invoice.recipient_email}>.`,
    lead_id: invoice.lead_id || deal?.lead_id || null,
    deal_id: invoice.deal_id,
    assigned_to: invoice.owner_id || actorUser?._id,
    due_date: now.toISOString().slice(0, 10),
    priority: overdue ? 'Urgent' : 'High',
    status: 'Completed',
    outcome: `${subjectPrefix} sent (${delivery.mode})`,
    created_by: actorUser?._id || invoice.owner_id,
  }).catch(() => {});

  if (invoice.owner_id) {
    await createNotification({
      userId: invoice.owner_id,
      eventType: isReminder ? 'INVOICE_OVERDUE_REMINDER' : 'INVOICE_SENT',
      title: `${subjectPrefix}: ${invoice.invoice_number}`,
      message: `${balanceFormatted} due ${invoice.due_date} sent to ${invoice.recipient_name}.`,
      type: overdue ? 'warning' : 'info',
      entityType: 'deal',
      entityId: String(invoice.deal_id),
      metadata: { invoiceId: String(invoice._id), invoiceNumber: invoice.invoice_number },
    });
  }

  emitTimelineSync({
    entityType: 'deal',
    entityId: invoice.deal_id,
    customerId: invoice.customer_id,
    dealId: invoice.deal_id,
    leadId: invoice.lead_id,
    companyName: invoice.company_name,
    category: 'email',
    action: isReminder ? 'invoice_reminder_sent' : 'invoice_sent',
  });
  emitInvoiceSync(invoice, isReminder ? 'reminded' : 'sent');

  return { delivery, shareUrl };
}

export async function recordInvoicePayment({
  invoice,
  paymentInput,
  actorUser,
  baseUrl,
}) {
  if (invoice.status === 'Void') {
    return { errorStatus: 400, error: 'Cannot record payments on a voided invoice.' };
  }
  if (invoice.status === 'Paid' || Number(invoice.balance_due) <= 0) {
    return { errorStatus: 409, error: 'This invoice is already paid in full.' };
  }

  const payAmount = roundCurrency(Number(paymentInput.amount || 0));
  if (payAmount <= 0) {
    return { errorStatus: 400, error: 'Payment amount must be greater than zero.' };
  }
  const currentBalance = roundCurrency(
    Math.max(0, Number(invoice.total_amount || 0) - Number(invoice.amount_paid || 0))
  );
  if (payAmount > currentBalance + 0.01) {
    return {
      errorStatus: 400,
      error: `Payment exceeds remaining balance due (${formatCurrencyValue(currentBalance, invoice.currency)}).`,
    };
  }

  const now = new Date();
  const paidDate = paymentInput.paid_at || now.toISOString().slice(0, 10);
  const recorderName =
    `${actorUser.first_name || ''} ${actorUser.last_name || ''}`.trim() || 'Finance';

  const paymentEntry = {
    id: `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
    amount: Math.min(payAmount, currentBalance),
    paid_at: paidDate,
    method: paymentInput.method || 'Bank Transfer',
    reference: String(paymentInput.reference || '').trim(),
    notes: String(paymentInput.notes || '').trim(),
    recorded_by: actorUser._id,
    recorded_by_name: recorderName,
    created_at: now,
  };

  invoice.payments.push(paymentEntry);
  const newAmountPaid = roundCurrency(
    invoice.payments.reduce((sum, p) => sum + Number(p.amount || 0), 0)
  );
  const newBalanceDue = roundCurrency(Math.max(0, Number(invoice.total_amount || 0) - newAmountPaid));
  invoice.amount_paid = newAmountPaid;
  invoice.balance_due = newBalanceDue;
  const isPaidInFull = newBalanceDue <= 0.01;
  invoice.balance_due = isPaidInFull ? 0 : newBalanceDue;
  invoice.status = isPaidInFull ? 'Paid' : 'Partially Paid';
  if (isPaidInFull) {
    invoice.paid_at = now;
  }
  invoice.updated_by = actorUser._id;
  await invoice.save();

  const paidFormatted = formatCurrencyValue(paymentEntry.amount, invoice.currency);
  const remainingFormatted = formatCurrencyValue(invoice.balance_due, invoice.currency);
  const dealDoc = invoice.deal_id ? await Deal.findById(invoice.deal_id) : null;

  // Auto-sync Deal -> Closed Won when paid in full
  let createdRenewal = null;
  if (dealDoc) {
    const noteText = isPaidInFull
      ? `[Invoice ${invoice.invoice_number} Paid in Full] ${paidFormatted} received via ${paymentEntry.method}${paymentEntry.reference ? ` (Ref: ${paymentEntry.reference})` : ''}.`
      : `[Invoice ${invoice.invoice_number} Partial Payment] ${paidFormatted} received via ${paymentEntry.method}. Remaining balance: ${remainingFormatted}.`;

    dealDoc.notes.push({
      id: `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      text: noteText,
      author: recorderName,
      created_at: now.toISOString(),
    });

    if (isPaidInFull && dealDoc.deal_status !== 'Won') {
      const prevStage = dealDoc.pipeline_stage;
      dealDoc.pipeline_stage = 'Closed Won';
      dealDoc.deal_status = 'Won';
      dealDoc.probability = 100;
      dealDoc.closed_at = dealDoc.closed_at || now;
      await DealStageHistory.create({
        deal_id: dealDoc._id,
        from_stage: prevStage,
        to_stage: 'Closed Won',
        changed_by: actorUser._id,
      }).catch(() => {});
    }
    await dealDoc.save();

    if (dealDoc.customer_id) {
      await Customer.findByIdAndUpdate(dealDoc.customer_id, {
        $push: {
          notes: {
            id: `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
            text: noteText,
            author: recorderName,
            created_at: now.toISOString(),
          },
        },
      }).catch(() => {});
    }
  }

  // Optional automated Contract Renewal creation when paid in full
  if (isPaidInFull && paymentInput.create_renewal && !invoice.contract_id) {
    const existingContract = await ContractRenewal.findOne({
      source_invoice_id: invoice._id,
      is_deleted: { $ne: true },
    });
    if (!existingContract) {
      const startDate = paymentInput.contract_start_date || paidDate;
      const cycle = paymentInput.billing_cycle || 'Annual';
      const endDate = computeContractEndDate(startDate, cycle);
      const contractNumber = await generateNextContractNumber();
      createdRenewal = await ContractRenewal.create({
        contract_number: contractNumber,
        title: `${invoice.company_name || dealDoc?.company_name || 'Account'} — ${cycle} Contract`,
        customer_id: invoice.customer_id || dealDoc?.customer_id || null,
        deal_id: invoice.deal_id,
        source_quote_id: invoice.quote_id || null,
        source_invoice_id: invoice._id,
        owner_id: invoice.owner_id,
        assigned_manager: invoice.assigned_manager,
        company_name: invoice.company_name || dealDoc?.company_name || '',
        contact_name: invoice.recipient_name,
        contact_email: invoice.recipient_email,
        currency: invoice.currency,
        contract_value: invoice.total_amount,
        billing_cycle: cycle,
        start_date: startDate,
        end_date: endDate,
        renewal_date: endDate,
        auto_renew: paymentInput.auto_renew !== false,
        notice_days: 30,
        status: 'Active',
        notes: `Auto-created from paid invoice ${invoice.invoice_number}.`,
        created_by: actorUser._id,
        updated_by: actorUser._id,
      });
      invoice.contract_id = createdRenewal._id;
      await invoice.save();
      emitRenewalSync(createdRenewal, 'created');
    }
  }

  // Activity Log
  await Activity.create({
    activity_type: 'Follow-up',
    title: isPaidInFull
      ? `Payment Settled: ${invoice.invoice_number} (${paidFormatted})`
      : `Payment Recorded: ${invoice.invoice_number} (${paidFormatted})`,
    description: `${paidFormatted} recorded via ${paymentEntry.method}${paymentEntry.reference ? ` · Ref ${paymentEntry.reference}` : ''}. Balance due: ${remainingFormatted}.`,
    lead_id: invoice.lead_id || dealDoc?.lead_id || null,
    deal_id: invoice.deal_id,
    assigned_to: invoice.owner_id || actorUser._id,
    due_date: paidDate,
    priority: 'High',
    status: 'Completed',
    outcome: isPaidInFull ? 'Invoice paid in full' : 'Partial payment recorded',
    created_by: actorUser._id,
  }).catch(() => {});

  // Client Receipt Email
  if (paymentInput.send_receipt !== false && invoice.recipient_email) {
    const shareUrl = buildPublicInvoiceUrl(baseUrl, invoice.share_token);
    const receiptSubject = isPaidInFull
      ? `Payment Receipt: Invoice ${invoice.invoice_number} Paid in Full`
      : `Payment Receipt: ${paidFormatted} received for Invoice ${invoice.invoice_number}`;
    const receiptText = `Hi ${invoice.recipient_name},\n\nWe received your payment of ${paidFormatted} (${paymentEntry.method}${paymentEntry.reference ? `, Ref: ${paymentEntry.reference}` : ''}) on ${paidDate} for invoice ${invoice.invoice_number}.\n\nRemaining Balance: ${remainingFormatted}\n\nView your receipt online: ${shareUrl}\n\nThank you,\n${env.company.name}`;
    const receiptHtml = `<p>Hi ${escapeHtml(invoice.recipient_name)},</p><p>We received your payment of <strong>${escapeHtml(paidFormatted)}</strong> via ${escapeHtml(paymentEntry.method)}${paymentEntry.reference ? ` (Ref: <strong>${escapeHtml(paymentEntry.reference)}</strong>)` : ''} on ${escapeHtml(paidDate)} for invoice <strong>${escapeHtml(invoice.invoice_number)}</strong>.</p><p><strong>Status:</strong> ${escapeHtml(invoice.status)} · <strong>Remaining Balance:</strong> ${escapeHtml(remainingFormatted)}</p><p><a href="${escapeHtml(shareUrl)}" style="display:inline-block;padding:10px 18px;background:#059669;color:#FFFFFF;text-decoration:none;border-radius:8px;font-size:13px;font-weight:600;">View Payment Receipt</a></p>`;
    const delivery = await deliverOutboundEmail({
      to: invoice.recipient_email,
      subject: receiptSubject,
      text: receiptText,
      html: receiptHtml,
    }).catch(() => ({ delivered: false, mode: 'logged_only' }));

    await EmailLog.create({
      lead_id: invoice.lead_id || dealDoc?.lead_id || null,
      customer_id: invoice.customer_id || dealDoc?.customer_id || null,
      contact_name: invoice.recipient_name,
      company_name: invoice.company_name || dealDoc?.company_name || '',
      recipient_email: invoice.recipient_email,
      subject: receiptSubject,
      body: receiptText,
      template_name: isPaidInFull ? 'Invoice Paid Receipt' : 'Partial Payment Receipt',
      direction: 'Outbound',
      status: delivery.delivered ? 'Sent' : 'Logged',
      sent_by: actorUser._id,
      sent_at: now,
    }).catch(() => {});
  }

  // Notifications & Admin Feed
  if (invoice.owner_id) {
    await createNotification({
      userId: invoice.owner_id,
      eventType: isPaidInFull ? 'INVOICE_PAID' : 'INVOICE_PAYMENT_RECORDED',
      priority: 'high',
      title: isPaidInFull
        ? `Invoice Paid in Full: ${invoice.invoice_number}`
        : `Payment Received: ${invoice.invoice_number}`,
      message: isPaidInFull
        ? `${paidFormatted} collected for ${invoice.company_name}. Deal marked Closed Won.`
        : `${paidFormatted} recorded for ${invoice.company_name}. ${remainingFormatted} remaining.`,
      type: 'success',
      entityType: 'deal',
      entityId: String(invoice.deal_id),
      metadata: {
        invoiceId: String(invoice._id),
        invoiceNumber: invoice.invoice_number,
        amount: paymentEntry.amount,
        balanceDue: invoice.balance_due,
      },
    });
  }

  if (isPaidInFull) {
    await notifyAdminsCrmActivity({
      eventType: 'INVOICE_PAID',
      title: `Invoice Settled: ${invoice.invoice_number}`,
      message: `${invoice.company_name || 'Client'} paid ${formatCurrencyValue(invoice.total_amount, invoice.currency)} in full.`,
      type: 'success',
      priority: 'high',
      entityType: 'deal',
      entityId: String(invoice.deal_id),
    }).catch(() => {});
  }

  await writeAuditLog({
    userId: actorUser._id,
    userName: recorderName,
    userRole: actorUser.role,
    action: isPaidInFull ? 'INVOICE_PAID_IN_FULL' : 'RECORD_INVOICE_PAYMENT',
    module: 'Billing',
    recordId: invoice._id,
    newValue: {
      invoice_number: invoice.invoice_number,
      amount: paymentEntry.amount,
      method: paymentEntry.method,
      balance_due: invoice.balance_due,
      status: invoice.status,
    },
  }).catch(() => {});

  emitTimelineSync({
    entityType: 'deal',
    entityId: invoice.deal_id,
    customerId: invoice.customer_id,
    dealId: invoice.deal_id,
    leadId: invoice.lead_id,
    companyName: invoice.company_name,
    category: 'meeting_note',
    action: isPaidInFull ? 'invoice_paid' : 'invoice_payment_recorded',
  });
  emitInvoiceSync(invoice, isPaidInFull ? 'paid' : 'payment_recorded');

  return { invoice, payment: paymentEntry, contract: createdRenewal };
}

export async function recordPublicInvoiceView({ token, ipAddress = '' }) {
  const cleanToken = String(token || '').trim();
  if (!SAFE_SHARE_TOKEN_RX.test(cleanToken)) return null;

  const existing = await Invoice.findOne({
    share_token: cleanToken,
    share_enabled: true,
    is_deleted: { $ne: true },
  })
    .populate('owner_id', 'first_name last_name email')
    .populate('deal_id', 'deal_title deal_code company_name customer_id lead_id')
    .populate('quote_id', 'quote_number');

  if (!existing) return null;

  const now = new Date();
  const isFirstView = !existing.first_viewed_at;

  existing.view_count = Number(existing.view_count || 0) + 1;
  existing.last_viewed_at = now;
  if (!existing.first_viewed_at) existing.first_viewed_at = now;
  if (existing.status === 'Sent') {
    existing.status = 'Viewed';
  }
  await existing.save();

  if (isFirstView) {
    const dealId = existing.deal_id?._id || existing.deal_id;
    const ownerId = existing.owner_id?._id || existing.owner_id;
    const ownerEmail = existing.owner_id?.email || '';
    const balanceFormatted = formatCurrencyValue(existing.balance_due, existing.currency);

    await Activity.create({
      activity_type: 'Task',
      title: `Client Viewed Invoice: ${existing.invoice_number}`,
      description: `${existing.recipient_name} opened shared invoice link (${balanceFormatted} due ${existing.due_date}).`,
      lead_id: existing.lead_id || existing.deal_id?.lead_id || null,
      deal_id: dealId || null,
      assigned_to: ownerId,
      due_date: now.toISOString().slice(0, 10),
      priority: 'Medium',
      status: 'Completed',
      outcome: 'Client viewed live invoice link',
    }).catch(() => {});

    if (ownerId) {
      await createNotification({
        userId: ownerId,
        eventType: 'INVOICE_VIEWED',
        title: `Invoice Viewed: ${existing.invoice_number}`,
        message: `${existing.recipient_name} (${existing.company_name}) opened invoice ${existing.invoice_number}.`,
        type: 'info',
        entityType: 'deal',
        entityId: String(dealId || existing._id),
        metadata: { invoiceId: String(existing._id), invoiceNumber: existing.invoice_number },
      });
    }

    if (ownerEmail) {
      await deliverOutboundEmail({
        to: ownerEmail,
        subject: `Client Viewed Invoice ${existing.invoice_number} — ${existing.company_name}`,
        text: `${existing.recipient_name} opened invoice ${existing.invoice_number} (${balanceFormatted} due ${existing.due_date}).`,
        html: `<p><strong>${escapeHtml(existing.recipient_name)}</strong> opened invoice <strong>${escapeHtml(existing.invoice_number)}</strong> (${escapeHtml(balanceFormatted)} due ${escapeHtml(existing.due_date)}).</p>`,
      }).catch(() => {});
    }

    await writeAuditLog({
      userName: existing.recipient_name,
      userRole: 'Client',
      action: 'VIEW_SHARED_INVOICE',
      module: 'Billing',
      recordId: existing._id,
      newValue: { invoice_number: existing.invoice_number, view_count: existing.view_count },
      ipAddress,
    }).catch(() => {});

    emitInvoiceSync(existing, 'viewed');
    emitTimelineSync({
      entityType: 'deal',
      entityId: dealId,
      customerId: existing.customer_id || existing.deal_id?.customer_id,
      dealId,
      leadId: existing.lead_id || existing.deal_id?.lead_id,
      companyName: existing.company_name,
      category: 'meeting_note',
      action: 'invoice_viewed',
    });
  }

  return existing;
}

export async function spawnRenewalDealFromContract({ contract, actorUser }) {
  if (contract.renewal_deal_id) {
    const existingDeal = await Deal.findById(contract.renewal_deal_id).lean();
    if (existingDeal && !existingDeal.is_deleted) {
      return { deal: existingDeal, alreadyExisted: true };
    }
  }

  const nextDealCount = await Deal.countDocuments();
  const suffix = String(Math.floor(10 + Math.random() * 89));
  const dealCode = `DL-${1001 + nextDealCount}-${suffix}`;
  const creatorName = `${actorUser.first_name || ''} ${actorUser.last_name || ''}`.trim();

  const newDeal = await Deal.create({
    deal_code: dealCode,
    deal_title: `Renewal — ${contract.title}`,
    customer_id: contract.customer_id || null,
    company_name: contract.company_name,
    contact_person: contract.contact_name || contract.company_name,
    deal_value: contract.contract_value,
    currency: contract.currency || 'INR',
    pipeline_stage: 'Qualification',
    deal_status: 'Open',
    health_status: 'On Track',
    probability: 65,
    expected_closing_date: contract.renewal_date,
    assigned_to: contract.owner_id || actorUser._id,
    assigned_manager: contract.assigned_manager || null,
    product_service: `${contract.billing_cycle} Contract Renewal (${contract.contract_number})`,
    priority: 'High',
    description: `Auto-generated renewal deal for contract ${contract.contract_number} expiring ${contract.renewal_date}.`,
    created_by: actorUser._id,
    updated_by: actorUser._id,
  });

  contract.renewal_deal_id = newDeal._id;
  contract.status = 'Renewal In Progress';
  contract.updated_by = actorUser._id;
  await contract.save();

  await Activity.create({
    activity_type: 'Follow-up',
    title: `Renewal Deal Created: ${newDeal.deal_code} (${contract.contract_number})`,
    description: `Opened renewal opportunity for ${contract.company_name} due ${contract.renewal_date}.`,
    deal_id: newDeal._id,
    assigned_to: contract.owner_id || actorUser._id,
    due_date: new Date().toISOString().slice(0, 10),
    priority: 'High',
    status: 'Scheduled',
    created_by: actorUser._id,
  }).catch(() => {});

  if (contract.owner_id) {
    await createNotification({
      userId: contract.owner_id,
      eventType: 'CONTRACT_RENEWAL_CREATED',
      priority: 'high',
      title: `Renewal Deal Opened: ${contract.contract_number}`,
      message: `${creatorName} launched renewal deal "${newDeal.deal_title}" for ${contract.company_name}.`,
      type: 'info',
      entityType: 'deal',
      entityId: String(newDeal._id),
      metadata: { contractId: String(contract._id), dealId: String(newDeal._id) },
    });
  }

  emitRenewalSync(contract, 'renewal_deal_created');
  emitTimelineSync({
    entityType: 'deal',
    entityId: newDeal._id,
    customerId: contract.customer_id,
    dealId: newDeal._id,
    companyName: contract.company_name,
    category: 'call',
    action: 'renewal_deal_created',
  });

  return { deal: newDeal, alreadyExisted: false };
}

export async function processBillingAndRenewalReminders({ limit = 25 } = {}) {
  const now = new Date();
  const todayIso = now.toISOString().slice(0, 10);
  let overdueProcessed = 0;
  let renewalsProcessed = 0;

  // 1. Overdue unpaid invoices -> notify owner once and mark Overdue
  const overdueInvoices = await Invoice.find({
    is_deleted: { $ne: true },
    status: { $in: ['Sent', 'Viewed', 'Partially Paid'] },
    balance_due: { $gt: 0 },
    due_date: { $lt: todayIso },
    auto_overdue_notified_at: null,
  })
    .limit(limit)
    .populate('owner_id', 'first_name last_name email');

  for (const inv of overdueInvoices) {
    const claimed = await Invoice.findOneAndUpdate(
      { _id: inv._id, auto_overdue_notified_at: null },
      { $set: { status: 'Overdue', auto_overdue_notified_at: now } },
      { returnDocument: 'after' }
    );
    if (!claimed) continue;

    const ownerId = inv.owner_id?._id || inv.owner_id;
    const ownerEmail = inv.owner_id?.email || '';
    const bal = formatCurrencyValue(inv.balance_due, inv.currency);

    if (ownerId) {
      await createNotification({
        userId: ownerId,
        eventType: 'INVOICE_OVERDUE_REMINDER',
        priority: 'high',
        title: `Invoice Overdue: ${inv.invoice_number}`,
        message: `${inv.company_name || inv.recipient_name} has ${bal} overdue (was due ${inv.due_date}).`,
        type: 'alert',
        entityType: 'deal',
        entityId: String(inv.deal_id),
        metadata: { invoiceId: String(inv._id), invoiceNumber: inv.invoice_number },
      });
    }

    if (ownerEmail) {
      await deliverOutboundEmail({
        to: ownerEmail,
        subject: `Action Needed: Invoice ${inv.invoice_number} is Overdue (${bal})`,
        text: `Invoice ${inv.invoice_number} for ${inv.company_name} (${bal}) passed its due date (${inv.due_date}). Open the Deal or Account workspace to send a payment reminder.`,
        html: `<p>Invoice <strong>${escapeHtml(inv.invoice_number)}</strong> for <strong>${escapeHtml(inv.company_name)}</strong> (${escapeHtml(bal)}) passed its due date (${escapeHtml(inv.due_date)}).</p><p>You can send a 1-click payment reminder from the Deal or Account Billing tab.</p>`,
      }).catch(() => {});
    }

    await Activity.create({
      activity_type: 'Follow-up',
      title: `Overdue Alert: ${inv.invoice_number} (${bal})`,
      description: `Invoice passed due date ${inv.due_date}. Follow up with ${inv.recipient_name}.`,
      deal_id: inv.deal_id,
      assigned_to: ownerId,
      due_date: todayIso,
      priority: 'Urgent',
      status: 'Overdue',
    }).catch(() => {});

    emitInvoiceSync(claimed, 'overdue');
    overdueProcessed += 1;
  }

  // 2. Upcoming Contract Renewals -> escalate status & reminder stage idempotently
  const activeContracts = await ContractRenewal.find({
    is_deleted: { $ne: true },
    status: { $in: ['Active', 'Upcoming Renewal'] },
  })
    .limit(limit * 2)
    .populate('owner_id', 'first_name last_name email');

  for (const ctr of activeContracts) {
    const daysLeft = daysUntilIsoDate(ctr.renewal_date);
    if (daysLeft === null) continue;

    let nextStage = null;
    if (daysLeft < 0 && ctr.reminder_stage !== 'overdue') nextStage = 'overdue';
    else if (daysLeft >= 0 && daysLeft <= 7 && !['7d', 'overdue'].includes(ctr.reminder_stage))
      nextStage = '7d';
    else if (
      daysLeft > 7 &&
      daysLeft <= 14 &&
      !['14d', '7d', 'overdue'].includes(ctr.reminder_stage)
    )
      nextStage = '14d';
    else if (
      daysLeft > 14 &&
      daysLeft <= Number(ctr.notice_days || 30) &&
      !['30d', '14d', '7d', 'overdue'].includes(ctr.reminder_stage)
    )
      nextStage = '30d';

    if (!nextStage) continue;

    const nextStatus = daysLeft < 0 ? 'Expired' : 'Upcoming Renewal';
    const claimed = await ContractRenewal.findOneAndUpdate(
      { _id: ctr._id, reminder_stage: ctr.reminder_stage },
      { $set: { reminder_stage: nextStage, status: nextStatus, last_reminder_sent_at: now } },
      { returnDocument: 'after' }
    );
    if (!claimed) continue;

    const ownerId = ctr.owner_id?._id || ctr.owner_id;
    const ownerEmail = ctr.owner_id?.email || '';
    const valFormatted = formatCurrencyValue(ctr.contract_value, ctr.currency);
    const label = daysLeft < 0 ? `overdue by ${Math.abs(daysLeft)}d` : `due in ${daysLeft}d`;

    if (ownerId) {
      await createNotification({
        userId: ownerId,
        eventType: 'CONTRACT_RENEWAL_DUE',
        priority: 'high',
        title: `Renewal ${daysLeft < 0 ? 'Expired' : 'Upcoming'}: ${ctr.contract_number}`,
        message: `${ctr.company_name} (${valFormatted}) renewal is ${label} (${ctr.renewal_date}).`,
        type: daysLeft < 0 ? 'alert' : 'warning',
        entityType: 'deal',
        entityId: String(ctr.deal_id),
        metadata: { contractId: String(ctr._id), contractNumber: ctr.contract_number, daysLeft },
      });
    }

    if (ownerEmail) {
      await deliverOutboundEmail({
        to: ownerEmail,
        subject: `Contract Renewal ${daysLeft < 0 ? 'Expired' : 'Due Soon'}: ${ctr.contract_number} — ${ctr.company_name}`,
        text: `Contract ${ctr.contract_number} (${ctr.title}) valued at ${valFormatted} is ${label} on ${ctr.renewal_date}.`,
        html: `<p>Contract <strong>${escapeHtml(ctr.contract_number)} — ${escapeHtml(ctr.title)}</strong> (${escapeHtml(valFormatted)}) for <strong>${escapeHtml(ctr.company_name)}</strong> is <strong>${escapeHtml(label)}</strong> (${escapeHtml(ctr.renewal_date)}).</p>`,
      }).catch(() => {});
    }

    emitRenewalSync(claimed, 'reminder_sent');
    renewalsProcessed += 1;
  }

  return { overdueProcessed, renewalsProcessed };
}

export function startBillingWorker(intervalMs = 300_000) {
  if (process.env.NODE_ENV === 'test' || billingWorkerInterval) return;
  billingWorkerInterval = setInterval(() => {
    if (mongoose.connection.readyState !== 1) return;
    processBillingAndRenewalReminders({ limit: 25 }).catch((err) => {
      console.error('[BillingWorker] Reminder sweep error:', err?.message || err);
    });
  }, intervalMs);
  if (typeof billingWorkerInterval.unref === 'function') {
    billingWorkerInterval.unref();
  }
}

export function stopBillingWorker() {
  if (billingWorkerInterval) {
    clearInterval(billingWorkerInterval);
    billingWorkerInterval = null;
  }
}
