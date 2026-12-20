import mongoose from 'mongoose';
import { ContractRenewal, Deal, DealQuote, Invoice } from '../models/index.js';
import { canAccessScopedRecord, getTeamUserIds } from '../middleware/auth.middleware.js';
import { writeAuditLog } from '../services/audit.service.js';
import { resolveTrackingBaseUrl } from '../services/emailTracking.service.js';
import {
  calculateInvoiceFinancials,
  computeContractEndDate,
  computeDueDateFromTerms,
  createDraftInvoiceFromQuote,
  daysUntilIsoDate,
  emitInvoiceSync,
  emitRenewalSync,
  generateBillingShareToken,
  generateNextContractNumber,
  generateNextInvoiceNumber,
  processBillingAndRenewalReminders,
  recordInvoicePayment,
  sendInvoiceToClient,
  serializeContractRenewal,
  serializeInvoice,
  spawnRenewalDealFromContract,
} from '../services/invoiceBilling.service.js';
import { sendSuccess } from '../utils/apiResponse.js';
import { AppError } from '../utils/AppError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { buildCsvDocument, escapeRegex } from '../utils/csv.js';

async function buildBillingScopeFilter(user) {
  if (user.role === 'Admin') return { is_deleted: { $ne: true } };
  if (user.role === 'Manager') {
    const teamIds = await getTeamUserIds(user.id);
    return {
      is_deleted: { $ne: true },
      $or: [
        { assigned_manager: user._id },
        { owner_id: { $in: teamIds } },
        { created_by: user._id },
      ],
    };
  }
  return { is_deleted: { $ne: true }, owner_id: user._id };
}

function summarizeInvoices(items) {
  const nonVoid = items.filter((i) => i.status !== 'Void');
  return {
    total: items.length,
    totalBilled: nonVoid.reduce((s, i) => s + Number(i.total_amount || 0), 0),
    totalCollected: nonVoid.reduce((s, i) => s + Number(i.amount_paid || 0), 0),
    totalOutstanding: nonVoid.reduce((s, i) => s + Number(i.balance_due || 0), 0),
    overdueAmount: nonVoid
      .filter((i) => i.status === 'Overdue')
      .reduce((s, i) => s + Number(i.balance_due || 0), 0),
    overdueCount: nonVoid.filter((i) => i.status === 'Overdue').length,
    paidCount: nonVoid.filter((i) => i.status === 'Paid').length,
  };
}

export const listInvoices = asyncHandler(async (req, res) => {
  const scopeFilter = await buildBillingScopeFilter(req.user);
  const queryParts = [scopeFilter];

  if (req.query.deal_id && mongoose.isValidObjectId(req.query.deal_id)) {
    queryParts.push({ deal_id: req.query.deal_id });
  }
  if (req.query.customer_id && mongoose.isValidObjectId(req.query.customer_id)) {
    queryParts.push({ customer_id: req.query.customer_id });
  }
  if (req.query.quote_id && mongoose.isValidObjectId(req.query.quote_id)) {
    queryParts.push({ quote_id: req.query.quote_id });
  }
  const search = String(req.query.search || '').trim();
  if (search) {
    const rx = new RegExp(escapeRegex(search), 'i');
    queryParts.push({
      $or: [
        { invoice_number: rx },
        { title: rx },
        { company_name: rx },
        { recipient_name: rx },
        { recipient_email: rx },
      ],
    });
  }

  const finalQuery = queryParts.length === 1 ? queryParts[0] : { $and: queryParts };
  const baseUrl = resolveTrackingBaseUrl(req);
  const docs = await Invoice.find(finalQuery)
    .sort({ created_at: -1 })
    .limit(100)
    .populate('owner_id', 'first_name last_name email')
    .populate('deal_id', 'deal_title deal_code company_name')
    .populate('customer_id', 'company_name')
    .populate('quote_id', 'quote_number')
    .lean();

  let items = docs.map((d) => serializeInvoice(d, baseUrl));
  const statusFilter = String(req.query.status || '').trim();
  if (statusFilter && statusFilter !== 'All') {
    items = items.filter((inv) => inv.status === statusFilter);
  }

  return sendSuccess(res, {
    items,
    summary: summarizeInvoices(items),
  });
});

export const getInvoice = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid invoice ID.', 400);
  }
  const doc = await Invoice.findOne({ _id: req.params.id, is_deleted: { $ne: true } })
    .populate('owner_id', 'first_name last_name email')
    .populate('deal_id', 'deal_title deal_code company_name')
    .populate('customer_id', 'company_name')
    .populate('quote_id', 'quote_number')
    .lean();

  if (!doc) throw new AppError('Invoice not found.', 404);
  const canAccess = await canAccessScopedRecord(req.user, {
    assigned_to: doc.owner_id?._id || doc.owner_id,
    assigned_manager: doc.assigned_manager,
    created_by: doc.created_by,
  });
  if (!canAccess) throw new AppError('Access denied for this invoice.', 403);

  return sendSuccess(res, serializeInvoice(doc, resolveTrackingBaseUrl(req)));
});

export const createInvoice = asyncHandler(async (req, res) => {
  const payload = req.body;
  if (!mongoose.isValidObjectId(payload.deal_id)) {
    throw new AppError('Valid deal_id is required.', 400);
  }
  const deal = await Deal.findOne({ _id: payload.deal_id, is_deleted: false });
  if (!deal) throw new AppError('Linked deal not found.', 404);
  if (!(await canAccessScopedRecord(req.user, deal))) {
    throw new AppError('Access denied for this deal.', 403);
  }

  const issueDate = payload.issue_date || new Date().toISOString().slice(0, 10);
  const paymentTerms = payload.payment_terms || 'Net 15';
  const dueDate = payload.due_date || computeDueDateFromTerms(issueDate, paymentTerms);

  const financials = calculateInvoiceFinancials({
    line_items: payload.line_items,
    discount_type: payload.discount_type,
    discount_value: payload.discount_value,
    tax_rate_pct: payload.tax_rate_pct,
    payments: [],
  });

  const invoiceNumber = await generateNextInvoiceNumber();
  const shareToken = generateBillingShareToken();

  const created = await Invoice.create({
    invoice_number: invoiceNumber,
    title: payload.title,
    quote_id: payload.quote_id && mongoose.isValidObjectId(payload.quote_id) ? payload.quote_id : null,
    deal_id: deal._id,
    customer_id:
      payload.customer_id && mongoose.isValidObjectId(payload.customer_id)
        ? payload.customer_id
        : deal.customer_id || null,
    lead_id: deal.lead_id || null,
    owner_id: deal.assigned_to || req.user._id,
    assigned_manager: deal.assigned_manager || null,
    company_name: deal.company_name || '',
    recipient_name: payload.recipient_name,
    recipient_email: payload.recipient_email,
    currency: payload.currency || deal.currency || 'INR',
    issue_date: issueDate,
    due_date: dueDate,
    payment_terms: paymentTerms,
    status: 'Draft',
    ...financials,
    payment_instructions: payload.payment_instructions || '',
    notes: payload.notes || '',
    share_token: shareToken,
    share_enabled: true,
    created_by: req.user._id,
    updated_by: req.user._id,
  });

  const baseUrl = resolveTrackingBaseUrl(req);
  let emailDelivery = null;
  if (payload.send_immediately) {
    const dispatched = await sendInvoiceToClient({
      invoice: created,
      deal,
      actorUser: req.user,
      baseUrl,
      customMessage: payload.custom_message || '',
    });
    emailDelivery = dispatched.delivery;
  } else {
    emitInvoiceSync(created, 'created');
  }

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'CREATE_INVOICE',
    module: 'Billing',
    recordId: created._id,
    newValue: {
      invoice_number: created.invoice_number,
      deal_id: String(deal._id),
      total_amount: created.total_amount,
    },
    ipAddress: req.ip || '',
  });

  const populated = await Invoice.findById(created._id)
    .populate('owner_id', 'first_name last_name email')
    .populate('deal_id', 'deal_title deal_code company_name')
    .populate('customer_id', 'company_name')
    .populate('quote_id', 'quote_number')
    .lean();

  return sendSuccess(
    res,
    { invoice: serializeInvoice(populated, baseUrl), emailDelivery },
    { statusCode: 201 }
  );
});

export const convertQuoteToInvoice = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.quoteId)) {
    throw new AppError('Invalid quote ID.', 400);
  }
  const quote = await DealQuote.findOne({ _id: req.params.quoteId, is_deleted: { $ne: true } });
  if (!quote) throw new AppError('Quote not found.', 404);

  const canAccess = await canAccessScopedRecord(req.user, {
    assigned_to: quote.owner_id,
    assigned_manager: quote.assigned_manager,
    created_by: quote.created_by,
  });
  if (!canAccess) throw new AppError('Access denied for this quote.', 403);

  const deal = await Deal.findOne({ _id: quote.deal_id, is_deleted: false });
  if (!deal) throw new AppError('Linked deal not found.', 404);

  const created = await createDraftInvoiceFromQuote({
    quote,
    deal,
    actorUser: req.user,
    overrides: req.body,
  });

  const baseUrl = resolveTrackingBaseUrl(req);
  let emailDelivery = null;
  if (req.body.send_immediately) {
    const dispatched = await sendInvoiceToClient({
      invoice: created,
      deal,
      actorUser: req.user,
      baseUrl,
      customMessage: req.body.custom_message || '',
    });
    emailDelivery = dispatched.delivery;
  }

  const populated = await Invoice.findById(created._id)
    .populate('owner_id', 'first_name last_name email')
    .populate('deal_id', 'deal_title deal_code company_name')
    .populate('customer_id', 'company_name')
    .populate('quote_id', 'quote_number')
    .lean();

  return sendSuccess(
    res,
    { invoice: serializeInvoice(populated, baseUrl), emailDelivery },
    { statusCode: 201 }
  );
});

export const updateInvoice = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid invoice ID.', 400);
  }
  const existing = await Invoice.findOne({ _id: req.params.id, is_deleted: { $ne: true } });
  if (!existing) throw new AppError('Invoice not found.', 404);

  const canAccess = await canAccessScopedRecord(req.user, {
    assigned_to: existing.owner_id,
    assigned_manager: existing.assigned_manager,
    created_by: existing.created_by,
  });
  if (!canAccess) throw new AppError('Access denied for this invoice.', 403);

  if (existing.status === 'Paid' || existing.status === 'Void') {
    throw new AppError(`Cannot edit a ${existing.status.toLowerCase()} invoice.`, 400);
  }

  const payload = req.body;
  const financials = calculateInvoiceFinancials({
    line_items: payload.line_items ?? existing.line_items,
    discount_type: payload.discount_type ?? existing.discount_type,
    discount_value: payload.discount_value ?? existing.discount_value,
    tax_rate_pct: payload.tax_rate_pct ?? existing.tax_rate_pct,
    payments: existing.payments,
  });

  if (financials.total_amount < existing.amount_paid) {
    throw new AppError('Invoice total cannot be reduced below payments already collected.', 400);
  }

  const directFields = [
    'title',
    'recipient_name',
    'currency',
    'issue_date',
    'due_date',
    'payment_terms',
    'payment_instructions',
    'notes',
    'share_enabled',
  ];
  for (const field of directFields) {
    if (payload[field] !== undefined) existing[field] = payload[field];
  }
  if (payload.recipient_email !== undefined) {
    existing.recipient_email = payload.recipient_email.trim().toLowerCase();
  }

  existing.line_items = financials.line_items;
  existing.discount_type = financials.discount_type;
  existing.discount_value = financials.discount_value;
  existing.tax_rate_pct = financials.tax_rate_pct;
  existing.subtotal_amount = financials.subtotal_amount;
  existing.discount_amount = financials.discount_amount;
  existing.tax_amount = financials.tax_amount;
  existing.total_amount = financials.total_amount;
  existing.amount_paid = financials.amount_paid;
  existing.balance_due = financials.balance_due;
  if (financials.balance_due === 0 && financials.total_amount > 0) {
    existing.status = 'Paid';
    existing.paid_at = existing.paid_at || new Date();
  }
  existing.updated_by = req.user._id;
  await existing.save();

  emitInvoiceSync(existing, 'updated');
  const populated = await Invoice.findById(existing._id)
    .populate('owner_id', 'first_name last_name email')
    .populate('deal_id', 'deal_title deal_code company_name')
    .populate('customer_id', 'company_name')
    .populate('quote_id', 'quote_number')
    .lean();

  return sendSuccess(res, serializeInvoice(populated, resolveTrackingBaseUrl(req)));
});

const dispatchInvoiceHandler = (isReminder) =>
  asyncHandler(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) {
      throw new AppError('Invalid invoice ID.', 400);
    }
    const existing = await Invoice.findOne({ _id: req.params.id, is_deleted: { $ne: true } });
    if (!existing) throw new AppError('Invoice not found.', 404);
    const canAccess = await canAccessScopedRecord(req.user, {
      assigned_to: existing.owner_id,
      assigned_manager: existing.assigned_manager,
      created_by: existing.created_by,
    });
    if (!canAccess) throw new AppError('Access denied for this invoice.', 403);
    if (existing.status === 'Void') {
      throw new AppError('Cannot send a voided invoice.', 400);
    }

    const deal = await Deal.findOne({ _id: existing.deal_id, is_deleted: false });
    if (req.body.recipient_email) {
      existing.recipient_email = req.body.recipient_email.trim().toLowerCase();
    }
    if (req.body.recipient_name) {
      existing.recipient_name = req.body.recipient_name.trim();
    }

    const baseUrl = resolveTrackingBaseUrl(req);
    const { delivery, shareUrl } = await sendInvoiceToClient({
      invoice: existing,
      deal,
      actorUser: req.user,
      baseUrl,
      customMessage: req.body.custom_message || '',
      isReminder,
    });

    const populated = await Invoice.findById(existing._id)
      .populate('owner_id', 'first_name last_name email')
      .populate('deal_id', 'deal_title deal_code company_name')
      .populate('customer_id', 'company_name')
      .populate('quote_id', 'quote_number')
      .lean();

    return sendSuccess(res, {
      invoice: serializeInvoice(populated, baseUrl),
      shareUrl,
      emailDelivery: delivery,
    });
  });

export const sendInvoice = dispatchInvoiceHandler(false);
export const remindInvoice = dispatchInvoiceHandler(true);

export const addInvoicePayment = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid invoice ID.', 400);
  }
  const existing = await Invoice.findOne({ _id: req.params.id, is_deleted: { $ne: true } });
  if (!existing) throw new AppError('Invoice not found.', 404);

  const canAccess = await canAccessScopedRecord(req.user, {
    assigned_to: existing.owner_id,
    assigned_manager: existing.assigned_manager,
    created_by: existing.created_by,
  });
  if (!canAccess) throw new AppError('Access denied for this invoice.', 403);

  const baseUrl = resolveTrackingBaseUrl(req);
  const result = await recordInvoicePayment({
    invoice: existing,
    paymentInput: req.body,
    actorUser: req.user,
    baseUrl,
  });
  if (result.errorStatus) {
    throw new AppError(result.error, result.errorStatus);
  }

  const populated = await Invoice.findById(existing._id)
    .populate('owner_id', 'first_name last_name email')
    .populate('deal_id', 'deal_title deal_code company_name')
    .populate('customer_id', 'company_name')
    .populate('quote_id', 'quote_number')
    .lean();

  return sendSuccess(res, {
    invoice: serializeInvoice(populated, baseUrl),
    payment: result.payment,
    contract: result.contract ? serializeContractRenewal(result.contract) : null,
  });
});

export const voidInvoice = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid invoice ID.', 400);
  }
  const existing = await Invoice.findOne({ _id: req.params.id, is_deleted: { $ne: true } });
  if (!existing) throw new AppError('Invoice not found.', 404);
  const canAccess = await canAccessScopedRecord(req.user, {
    assigned_to: existing.owner_id,
    assigned_manager: existing.assigned_manager,
    created_by: existing.created_by,
  });
  if (!canAccess) throw new AppError('Access denied for this invoice.', 403);
  if (existing.status === 'Paid') {
    throw new AppError('Paid invoices cannot be voided.', 400);
  }

  existing.status = 'Void';
  existing.share_enabled = false;
  existing.voided_at = new Date();
  existing.void_reason = req.body.reason || 'Voided by workspace user';
  existing.updated_by = req.user._id;
  await existing.save();

  emitInvoiceSync(existing, 'voided');
  const populated = await Invoice.findById(existing._id)
    .populate('owner_id', 'first_name last_name email')
    .populate('deal_id', 'deal_title deal_code company_name')
    .populate('customer_id', 'company_name')
    .populate('quote_id', 'quote_number')
    .lean();

  return sendSuccess(res, serializeInvoice(populated, resolveTrackingBaseUrl(req)));
});

// ======================== Contract Renewals ========================

export const listContracts = asyncHandler(async (req, res) => {
  const scopeFilter = await buildBillingScopeFilter(req.user);
  const queryParts = [scopeFilter];

  if (req.query.deal_id && mongoose.isValidObjectId(req.query.deal_id)) {
    queryParts.push({ deal_id: req.query.deal_id });
  }
  if (req.query.customer_id && mongoose.isValidObjectId(req.query.customer_id)) {
    queryParts.push({ customer_id: req.query.customer_id });
  }
  if (req.query.status && req.query.status !== 'All') {
    queryParts.push({ status: String(req.query.status) });
  }

  const finalQuery = queryParts.length === 1 ? queryParts[0] : { $and: queryParts };
  const docs = await ContractRenewal.find(finalQuery)
    .sort({ renewal_date: 1 })
    .limit(100)
    .populate('owner_id', 'first_name last_name email')
    .populate('deal_id', 'deal_title deal_code company_name')
    .populate('renewal_deal_id', 'deal_title deal_code pipeline_stage')
    .lean();

  const items = docs.map((d) => serializeContractRenewal(d));
  const activeStatuses = new Set(['Active', 'Upcoming Renewal', 'Renewal In Progress']);
  return sendSuccess(res, {
    items,
    summary: {
      total: items.length,
      activeCount: items.filter((c) => activeStatuses.has(c.status)).length,
      upcomingCount: items.filter(
        (c) => c.status === 'Upcoming Renewal' || c.status === 'Renewal In Progress'
      ).length,
      totalActiveValue: items
        .filter((c) => activeStatuses.has(c.status))
        .reduce((s, c) => s + Number(c.contract_value || 0), 0),
    },
  });
});

export const createContract = asyncHandler(async (req, res) => {
  const payload = req.body;
  if (!mongoose.isValidObjectId(payload.deal_id)) {
    throw new AppError('Valid deal_id is required.', 400);
  }
  const deal = await Deal.findOne({ _id: payload.deal_id, is_deleted: false });
  if (!deal) throw new AppError('Linked deal not found.', 404);
  if (!(await canAccessScopedRecord(req.user, deal))) {
    throw new AppError('Access denied for this deal.', 403);
  }

  const endDate = payload.end_date || computeContractEndDate(payload.start_date, payload.billing_cycle);
  const renewalDate = payload.renewal_date || endDate;
  const contractNumber = await generateNextContractNumber();

  const created = await ContractRenewal.create({
    contract_number: contractNumber,
    title: payload.title,
    customer_id:
      payload.customer_id && mongoose.isValidObjectId(payload.customer_id)
        ? payload.customer_id
        : deal.customer_id || null,
    deal_id: deal._id,
    source_invoice_id:
      payload.source_invoice_id && mongoose.isValidObjectId(payload.source_invoice_id)
        ? payload.source_invoice_id
        : null,
    source_quote_id:
      payload.source_quote_id && mongoose.isValidObjectId(payload.source_quote_id)
        ? payload.source_quote_id
        : null,
    owner_id: deal.assigned_to || req.user._id,
    assigned_manager: deal.assigned_manager || null,
    company_name: deal.company_name || '',
    contact_name: payload.contact_name || deal.contact_person || '',
    contact_email: payload.contact_email || '',
    currency: payload.currency || deal.currency || 'INR',
    contract_value: payload.contract_value,
    billing_cycle: payload.billing_cycle || 'Annual',
    start_date: payload.start_date,
    end_date: endDate,
    renewal_date: renewalDate,
    auto_renew: payload.auto_renew !== false,
    notice_days: payload.notice_days || 30,
    status: 'Active',
    notes: payload.notes || '',
    created_by: req.user._id,
    updated_by: req.user._id,
  });

  emitRenewalSync(created, 'created');
  const populated = await ContractRenewal.findById(created._id)
    .populate('owner_id', 'first_name last_name email')
    .populate('deal_id', 'deal_title deal_code company_name')
    .populate('renewal_deal_id', 'deal_title deal_code pipeline_stage')
    .lean();

  return sendSuccess(res, serializeContractRenewal(populated), { statusCode: 201 });
});

export const updateContract = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid contract ID.', 400);
  }
  const existing = await ContractRenewal.findOne({ _id: req.params.id, is_deleted: { $ne: true } });
  if (!existing) throw new AppError('Contract not found.', 404);
  const canAccess = await canAccessScopedRecord(req.user, {
    assigned_to: existing.owner_id,
    assigned_manager: existing.assigned_manager,
    created_by: existing.created_by,
  });
  if (!canAccess) throw new AppError('Access denied for this contract.', 403);

  const allowed = [
    'title',
    'contact_name',
    'contact_email',
    'currency',
    'contract_value',
    'billing_cycle',
    'start_date',
    'end_date',
    'renewal_date',
    'auto_renew',
    'notice_days',
    'status',
    'notes',
  ];
  for (const field of allowed) {
    if (req.body[field] !== undefined) existing[field] = req.body[field];
  }
  existing.updated_by = req.user._id;
  await existing.save();

  emitRenewalSync(existing, 'updated');
  const populated = await ContractRenewal.findById(existing._id)
    .populate('owner_id', 'first_name last_name email')
    .populate('deal_id', 'deal_title deal_code company_name')
    .populate('renewal_deal_id', 'deal_title deal_code pipeline_stage')
    .lean();

  return sendSuccess(res, serializeContractRenewal(populated));
});

export const spawnRenewalDeal = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid contract ID.', 400);
  }
  const existing = await ContractRenewal.findOne({ _id: req.params.id, is_deleted: { $ne: true } });
  if (!existing) throw new AppError('Contract not found.', 404);
  const canAccess = await canAccessScopedRecord(req.user, {
    assigned_to: existing.owner_id,
    assigned_manager: existing.assigned_manager,
    created_by: existing.created_by,
  });
  if (!canAccess) throw new AppError('Access denied for this contract.', 403);

  const result = await spawnRenewalDealFromContract({ contract: existing, actorUser: req.user });
  const populated = await ContractRenewal.findById(existing._id)
    .populate('owner_id', 'first_name last_name email')
    .populate('deal_id', 'deal_title deal_code company_name')
    .populate('renewal_deal_id', 'deal_title deal_code pipeline_stage')
    .lean();

  return sendSuccess(res, {
    contract: serializeContractRenewal(populated),
    deal: {
      id: String(result.deal._id),
      deal_code: result.deal.deal_code,
      deal_title: result.deal.deal_title,
      pipeline_stage: result.deal.pipeline_stage,
      deal_value: result.deal.deal_value,
    },
    alreadyExisted: result.alreadyExisted,
  });
});

export const deleteContract = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid contract ID.', 400);
  }
  const existing = await ContractRenewal.findOne({ _id: req.params.id, is_deleted: { $ne: true } });
  if (!existing) throw new AppError('Contract not found.', 404);
  const canAccess = await canAccessScopedRecord(req.user, {
    assigned_to: existing.owner_id,
    assigned_manager: existing.assigned_manager,
    created_by: existing.created_by,
  });
  if (!canAccess) throw new AppError('Access denied for this contract.', 403);

  existing.is_deleted = true;
  existing.updated_by = req.user._id;
  await existing.save();

  emitRenewalSync(existing, 'deleted');
  return sendSuccess(res, { deleted: true });
});

// ======================== Command Center, Bulk Actions & Exports ========================

function roundMoney(value) {
  return Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
}

function classifyAgingBucket(invoice) {
  const status = invoice.status;
  if (status === 'Paid' || status === 'Void' || status === 'Draft' || Number(invoice.balance_due || 0) <= 0) {
    return { bucket: null, daysOverdue: 0 };
  }
  const daysLeft = daysUntilIsoDate(invoice.due_date);
  if (daysLeft === null || daysLeft >= 0) {
    return { bucket: 'current', daysOverdue: 0 };
  }
  const daysOverdue = Math.abs(daysLeft);
  if (daysOverdue <= 30) return { bucket: 'days_1_30', daysOverdue };
  if (daysOverdue <= 60) return { bucket: 'days_31_60', daysOverdue };
  if (daysOverdue <= 90) return { bucket: 'days_61_90', daysOverdue };
  return { bucket: 'days_90_plus', daysOverdue };
}

function buildMonthKeys(monthsBack, includeFuture = false) {
  const keys = [];
  const now = new Date();
  const baseYear = now.getUTCFullYear();
  const baseMonth = now.getUTCMonth();
  const formatter = new Intl.DateTimeFormat('en-US', { month: 'short', year: '2-digit', timeZone: 'UTC' });

  const start = includeFuture ? 0 : -(monthsBack - 1);
  const end = includeFuture ? monthsBack - 1 : 0;

  for (let offset = start; offset <= end; offset += 1) {
    const d = new Date(Date.UTC(baseYear, baseMonth + offset, 1));
    const key = d.toISOString().slice(0, 7);
    keys.push({ month: key, label: formatter.format(d) });
  }
  return keys;
}

function decorateInvoiceWithAging(inv) {
  const { bucket, daysOverdue } = classifyAgingBucket(inv);
  return {
    ...inv,
    aging_bucket: bucket,
    days_overdue: daysOverdue,
  };
}

function decorateContractWithWindow(ctr) {
  const daysRemaining = daysUntilIsoDate(ctr.renewal_date);
  return {
    ...ctr,
    days_to_renewal: daysRemaining,
  };
}

export const getBillingCommandCenter = asyncHandler(async (req, res) => {
  const scopeFilter = await buildBillingScopeFilter(req.user);
  const baseUrl = resolveTrackingBaseUrl(req);
  const currencyFilter = String(req.query.currency || '').trim().toUpperCase();
  const dateFrom = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date_from || ''))
    ? String(req.query.date_from)
    : '';
  const dateTo = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date_to || ''))
    ? String(req.query.date_to)
    : '';

  const [invoiceDocs, contractDocs] = await Promise.all([
    Invoice.find(scopeFilter)
      .sort({ created_at: -1 })
      .limit(500)
      .populate('owner_id', 'first_name last_name email')
      .populate('deal_id', 'deal_title deal_code company_name')
      .populate('customer_id', 'company_name')
      .populate('quote_id', 'quote_number')
      .lean(),
    ContractRenewal.find(scopeFilter)
      .sort({ renewal_date: 1 })
      .limit(500)
      .populate('owner_id', 'first_name last_name email')
      .populate('deal_id', 'deal_title deal_code company_name')
      .populate('renewal_deal_id', 'deal_title deal_code pipeline_stage')
      .lean(),
  ]);

  let invoices = invoiceDocs.map((d) => decorateInvoiceWithAging(serializeInvoice(d, baseUrl)));
  let contracts = contractDocs.map((d) => decorateContractWithWindow(serializeContractRenewal(d)));

  // Collect available currencies before applying optional currency filter
  const currencySet = new Set();
  for (const inv of invoices) if (inv.currency) currencySet.add(inv.currency.toUpperCase());
  for (const ctr of contracts) if (ctr.currency) currencySet.add(ctr.currency.toUpperCase());
  const currencies = Array.from(currencySet).sort();

  // Compute multi-currency rollup across all scoped non-void invoices
  const currencyRollupMap = new Map();
  for (const inv of invoices) {
    if (inv.status === 'Void') continue;
    const code = (inv.currency || 'INR').toUpperCase();
    const cur = currencyRollupMap.get(code) || {
      currency: code,
      billed: 0,
      collected: 0,
      outstanding: 0,
      overdue: 0,
      invoiceCount: 0,
    };
    cur.billed = roundMoney(cur.billed + Number(inv.total_amount || 0));
    cur.collected = roundMoney(cur.collected + Number(inv.amount_paid || 0));
    cur.outstanding = roundMoney(cur.outstanding + Number(inv.balance_due || 0));
    if (inv.status === 'Overdue') {
      cur.overdue = roundMoney(cur.overdue + Number(inv.balance_due || 0));
    }
    cur.invoiceCount += 1;
    currencyRollupMap.set(code, cur);
  }
  const multiCurrencyTotals = Array.from(currencyRollupMap.values()).sort(
    (a, b) => b.billed - a.billed
  );

  // Apply currency & date range filters for focused view
  if (currencyFilter && currencyFilter !== 'ALL') {
    invoices = invoices.filter((i) => (i.currency || 'INR').toUpperCase() === currencyFilter);
    contracts = contracts.filter((c) => (c.currency || 'INR').toUpperCase() === currencyFilter);
  }
  if (dateFrom) {
    invoices = invoices.filter((i) => !i.issue_date || i.issue_date >= dateFrom);
  }
  if (dateTo) {
    invoices = invoices.filter((i) => !i.issue_date || i.issue_date <= dateTo);
  }

  const primaryCurrency =
    currencyFilter && currencyFilter !== 'ALL'
      ? currencyFilter
      : multiCurrencyTotals[0]?.currency || 'INR';

  const nonVoid = invoices.filter((i) => i.status !== 'Void');
  const totalBilled = roundMoney(nonVoid.reduce((s, i) => s + Number(i.total_amount || 0), 0));
  const totalCollected = roundMoney(nonVoid.reduce((s, i) => s + Number(i.amount_paid || 0), 0));
  const totalOutstanding = roundMoney(nonVoid.reduce((s, i) => s + Number(i.balance_due || 0), 0));
  const overdueInvoices = nonVoid.filter((i) => i.status === 'Overdue' || i.days_overdue > 0);
  const overdueAmount = roundMoney(
    overdueInvoices.reduce((s, i) => s + Number(i.balance_due || 0), 0)
  );
  const collectionRatePct = totalBilled > 0 ? Math.round((totalCollected / totalBilled) * 1000) / 10 : 0;

  // Average days to pay across fully paid invoices
  let paidDaysSum = 0;
  let paidDaysCount = 0;
  for (const inv of nonVoid) {
    if (inv.status === 'Paid' && inv.issue_date && inv.paid_at) {
      const start = new Date(`${inv.issue_date}T00:00:00.000Z`).getTime();
      const end = new Date(inv.paid_at).getTime();
      if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
        paidDaysSum += Math.round((end - start) / 86400000);
        paidDaysCount += 1;
      }
    }
  }
  const avgDaysToPay = paidDaysCount > 0 ? Math.round(paidDaysSum / paidDaysCount) : null;

  // Weighted average days overdue across open receivables (DSO proxy)
  let weightedOverdueSum = 0;
  let weightedBase = 0;
  for (const inv of nonVoid) {
    const bal = Number(inv.balance_due || 0);
    if (bal > 0 && inv.aging_bucket) {
      weightedOverdueSum += bal * Number(inv.days_overdue || 0);
      weightedBase += bal;
    }
  }
  const avgDaysPastDue = weightedBase > 0 ? Math.round(weightedOverdueSum / weightedBase) : 0;

  // AR Aging buckets
  const bucketDefs = [
    { key: 'current', label: 'Current (Not Due)' },
    { key: 'days_1_30', label: '1–30 Days Overdue' },
    { key: 'days_31_60', label: '31–60 Days Overdue' },
    { key: 'days_61_90', label: '61–90 Days Overdue' },
    { key: 'days_90_plus', label: '90+ Days Overdue' },
  ];
  const agingBuckets = bucketDefs.map((def) => {
    const matched = nonVoid.filter((i) => i.aging_bucket === def.key && Number(i.balance_due || 0) > 0);
    return {
      key: def.key,
      label: def.label,
      count: matched.length,
      amount: roundMoney(matched.reduce((s, i) => s + Number(i.balance_due || 0), 0)),
    };
  });

  // 6-Month Cash Trend (billed by issue_date, collected by payment paid_at)
  const pastMonths = buildMonthKeys(6, false);
  const trendMap = new Map(
    pastMonths.map((m) => [m.month, { month: m.month, label: m.label, billed: 0, collected: 0, outstanding: 0 }])
  );
  for (const inv of nonVoid) {
    const issueMonth = (inv.issue_date || '').slice(0, 7);
    if (trendMap.has(issueMonth)) {
      const point = trendMap.get(issueMonth);
      point.billed = roundMoney(point.billed + Number(inv.total_amount || 0));
      point.outstanding = roundMoney(point.outstanding + Number(inv.balance_due || 0));
    }
    const payments = Array.isArray(inv.payments) ? inv.payments : [];
    for (const p of payments) {
      const payMonth = String(p.paid_at || '').slice(0, 7);
      if (trendMap.has(payMonth)) {
        const point = trendMap.get(payMonth);
        point.collected = roundMoney(point.collected + Number(p.amount || 0));
      }
    }
  }
  const cashTrend = Array.from(trendMap.values());

  // Account-level AR Aging / Overdue rollups
  const accountMap = new Map();
  for (const inv of nonVoid) {
    if (!inv.aging_bucket || Number(inv.balance_due || 0) <= 0) continue;
    const key = inv.customer_id || `company:${(inv.company_name || inv.recipient_name || 'Unknown').toLowerCase()}`;
    const existingAcc = accountMap.get(key) || {
      key,
      customer_id: inv.customer_id || null,
      company_name: inv.company_name || inv.recipient_name || 'Unknown Account',
      current: 0,
      days_1_30: 0,
      days_31_60: 0,
      days_61_90: 0,
      days_90_plus: 0,
      totalOutstanding: 0,
      overdueAmount: 0,
      openCount: 0,
      overdueCount: 0,
      maxDaysOverdue: 0,
      oldestDueDate: inv.due_date || '',
      overdueInvoiceIds: [],
      currency: inv.currency || primaryCurrency,
    };
    const bal = Number(inv.balance_due || 0);
    existingAcc[inv.aging_bucket] = roundMoney(existingAcc[inv.aging_bucket] + bal);
    existingAcc.totalOutstanding = roundMoney(existingAcc.totalOutstanding + bal);
    existingAcc.openCount += 1;
    if (inv.days_overdue > 0) {
      existingAcc.overdueAmount = roundMoney(existingAcc.overdueAmount + bal);
      existingAcc.overdueCount += 1;
      existingAcc.overdueInvoiceIds.push(inv.id);
      if (inv.days_overdue > existingAcc.maxDaysOverdue) {
        existingAcc.maxDaysOverdue = inv.days_overdue;
      }
    }
    if (inv.due_date && (!existingAcc.oldestDueDate || inv.due_date < existingAcc.oldestDueDate)) {
      existingAcc.oldestDueDate = inv.due_date;
    }
    accountMap.set(key, existingAcc);
  }
  const overdueAccounts = Array.from(accountMap.values()).sort(
    (a, b) => b.overdueAmount - a.overdueAmount || b.totalOutstanding - a.totalOutstanding
  );

  // Contract Renewal Forecast Runway (next 6 months)
  const activeStatuses = new Set(['Active', 'Upcoming Renewal', 'Renewal In Progress']);
  const activeContracts = contracts.filter((c) => activeStatuses.has(c.status));
  const activeArr = roundMoney(activeContracts.reduce((s, c) => s + Number(c.contract_value || 0), 0));
  const autoRenewValue = roundMoney(
    activeContracts.filter((c) => c.auto_renew).reduce((s, c) => s + Number(c.contract_value || 0), 0)
  );
  const upcoming30 = activeContracts.filter(
    (c) => c.days_to_renewal !== null && c.days_to_renewal >= 0 && c.days_to_renewal <= 30
  );
  const upcoming60 = activeContracts.filter(
    (c) => c.days_to_renewal !== null && c.days_to_renewal >= 0 && c.days_to_renewal <= 60
  );
  const upcoming90 = activeContracts.filter(
    (c) => c.days_to_renewal !== null && c.days_to_renewal >= 0 && c.days_to_renewal <= 90
  );
  const pastDueContracts = activeContracts.filter(
    (c) => c.days_to_renewal !== null && c.days_to_renewal < 0
  );

  const futureMonths = buildMonthKeys(6, true);
  const runwayMap = new Map(
    futureMonths.map((m) => [
      m.month,
      { month: m.month, label: m.label, value: 0, autoRenewValue: 0, manualValue: 0, count: 0 },
    ])
  );
  for (const ctr of activeContracts) {
    const rm = (ctr.renewal_date || '').slice(0, 7);
    if (runwayMap.has(rm)) {
      const point = runwayMap.get(rm);
      const val = Number(ctr.contract_value || 0);
      point.value = roundMoney(point.value + val);
      if (ctr.auto_renew) point.autoRenewValue = roundMoney(point.autoRenewValue + val);
      else point.manualValue = roundMoney(point.manualValue + val);
      point.count += 1;
    }
  }
  const renewalRunway = Array.from(runwayMap.values());

  return sendSuccess(res, {
    primaryCurrency,
    currencies,
    multiCurrencyTotals,
    summary: {
      totalInvoices: invoices.length,
      totalBilled,
      totalCollected,
      totalOutstanding,
      overdueAmount,
      overdueCount: overdueInvoices.length,
      draftCount: nonVoid.filter((i) => i.status === 'Draft').length,
      sentCount: nonVoid.filter((i) => i.status === 'Sent' || i.status === 'Viewed').length,
      partialCount: nonVoid.filter((i) => i.status === 'Partially Paid').length,
      paidCount: nonVoid.filter((i) => i.status === 'Paid').length,
      voidCount: invoices.filter((i) => i.status === 'Void').length,
      collectionRatePct,
      avgDaysToPay,
      avgDaysPastDue,
      activeArr,
      activeContractsCount: activeContracts.length,
      autoRenewValue,
      renewals30Count: upcoming30.length,
      renewals30Value: roundMoney(upcoming30.reduce((s, c) => s + Number(c.contract_value || 0), 0)),
      renewals60Count: upcoming60.length,
      renewals60Value: roundMoney(upcoming60.reduce((s, c) => s + Number(c.contract_value || 0), 0)),
      renewals90Count: upcoming90.length,
      renewals90Value: roundMoney(upcoming90.reduce((s, c) => s + Number(c.contract_value || 0), 0)),
      pastDueRenewalsCount: pastDueContracts.length,
      atRiskRenewalsCount: activeContracts.filter(
        (c) => (c.days_to_renewal !== null && c.days_to_renewal <= 30) || !c.auto_renew
      ).length,
    },
    agingBuckets,
    cashTrend,
    overdueAccounts,
    renewalRunway,
    invoices,
    contracts,
  });
});

export const bulkRemindInvoices = asyncHandler(async (req, res) => {
  const { invoice_ids, custom_message } = req.body;
  const uniqueIds = Array.from(new Set(invoice_ids));
  const baseUrl = resolveTrackingBaseUrl(req);
  const succeeded = [];
  const skipped = [];

  for (const id of uniqueIds) {
    if (!mongoose.isValidObjectId(id)) {
      skipped.push({ id, reason: 'Invalid invoice ID' });
      continue;
    }
    const existing = await Invoice.findOne({ _id: id, is_deleted: { $ne: true } });
    if (!existing) {
      skipped.push({ id, reason: 'Not found' });
      continue;
    }
    const canAccess = await canAccessScopedRecord(req.user, {
      assigned_to: existing.owner_id,
      assigned_manager: existing.assigned_manager,
      created_by: existing.created_by,
    });
    if (!canAccess) {
      skipped.push({ id, invoice_number: existing.invoice_number, reason: 'Access denied' });
      continue;
    }
    if (existing.status === 'Paid' || existing.status === 'Void') {
      skipped.push({
        id,
        invoice_number: existing.invoice_number,
        reason: `Skipped ${existing.status.toLowerCase()} invoice`,
      });
      continue;
    }
    const deal = await Deal.findOne({ _id: existing.deal_id, is_deleted: false });
    try {
      await sendInvoiceToClient({
        invoice: existing,
        deal,
        actorUser: req.user,
        baseUrl,
        customMessage: custom_message || '',
        isReminder: true,
      });
      succeeded.push({ id: String(existing._id), invoice_number: existing.invoice_number });
    } catch (err) {
      skipped.push({
        id,
        invoice_number: existing.invoice_number,
        reason: err?.message || 'Failed to send',
      });
    }
  }

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'BULK_REMIND_INVOICES',
    module: 'Billing',
    recordId: req.user._id,
    newValue: { sentCount: succeeded.length, skippedCount: skipped.length },
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, { succeeded, skipped });
});

export const bulkVoidInvoices = asyncHandler(async (req, res) => {
  const { invoice_ids, reason } = req.body;
  const uniqueIds = Array.from(new Set(invoice_ids));
  const succeeded = [];
  const skipped = [];

  for (const id of uniqueIds) {
    if (!mongoose.isValidObjectId(id)) {
      skipped.push({ id, reason: 'Invalid invoice ID' });
      continue;
    }
    const existing = await Invoice.findOne({ _id: id, is_deleted: { $ne: true } });
    if (!existing) {
      skipped.push({ id, reason: 'Not found' });
      continue;
    }
    const canAccess = await canAccessScopedRecord(req.user, {
      assigned_to: existing.owner_id,
      assigned_manager: existing.assigned_manager,
      created_by: existing.created_by,
    });
    if (!canAccess) {
      skipped.push({ id, invoice_number: existing.invoice_number, reason: 'Access denied' });
      continue;
    }
    if (existing.status === 'Paid' || existing.status === 'Void') {
      skipped.push({
        id,
        invoice_number: existing.invoice_number,
        reason: `Cannot void ${existing.status.toLowerCase()} invoice`,
      });
      continue;
    }
    existing.status = 'Void';
    existing.share_enabled = false;
    existing.voided_at = new Date();
    existing.void_reason = reason || 'Voided in bulk from Billing Command Center';
    existing.updated_by = req.user._id;
    await existing.save();
    emitInvoiceSync(existing, 'voided');
    succeeded.push({ id: String(existing._id), invoice_number: existing.invoice_number });
  }

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'BULK_VOID_INVOICES',
    module: 'Billing',
    recordId: req.user._id,
    newValue: { voidedCount: succeeded.length, skippedCount: skipped.length, reason },
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, { succeeded, skipped });
});

export const bulkSpawnRenewals = asyncHandler(async (req, res) => {
  const { contract_ids } = req.body;
  const uniqueIds = Array.from(new Set(contract_ids));
  const succeeded = [];
  const skipped = [];

  for (const id of uniqueIds) {
    if (!mongoose.isValidObjectId(id)) {
      skipped.push({ id, reason: 'Invalid contract ID' });
      continue;
    }
    const existing = await ContractRenewal.findOne({ _id: id, is_deleted: { $ne: true } });
    if (!existing) {
      skipped.push({ id, reason: 'Not found' });
      continue;
    }
    const canAccess = await canAccessScopedRecord(req.user, {
      assigned_to: existing.owner_id,
      assigned_manager: existing.assigned_manager,
      created_by: existing.created_by,
    });
    if (!canAccess) {
      skipped.push({ id, contract_number: existing.contract_number, reason: 'Access denied' });
      continue;
    }
    const result = await spawnRenewalDealFromContract({ contract: existing, actorUser: req.user });
    succeeded.push({
      id: String(existing._id),
      contract_number: existing.contract_number,
      deal_code: result.deal.deal_code,
      alreadyExisted: result.alreadyExisted,
    });
  }

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'BULK_SPAWN_RENEWALS',
    module: 'Billing',
    recordId: req.user._id,
    newValue: { spawnedCount: succeeded.length, skippedCount: skipped.length },
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, { succeeded, skipped });
});

export const bulkUpdateContractsStatus = asyncHandler(async (req, res) => {
  const { contract_ids, status } = req.body;
  const uniqueIds = Array.from(new Set(contract_ids));
  const succeeded = [];
  const skipped = [];

  for (const id of uniqueIds) {
    if (!mongoose.isValidObjectId(id)) {
      skipped.push({ id, reason: 'Invalid contract ID' });
      continue;
    }
    const existing = await ContractRenewal.findOne({ _id: id, is_deleted: { $ne: true } });
    if (!existing) {
      skipped.push({ id, reason: 'Not found' });
      continue;
    }
    const canAccess = await canAccessScopedRecord(req.user, {
      assigned_to: existing.owner_id,
      assigned_manager: existing.assigned_manager,
      created_by: existing.created_by,
    });
    if (!canAccess) {
      skipped.push({ id, contract_number: existing.contract_number, reason: 'Access denied' });
      continue;
    }
    existing.status = status;
    existing.updated_by = req.user._id;
    await existing.save();
    emitRenewalSync(existing, 'updated');
    succeeded.push({ id: String(existing._id), contract_number: existing.contract_number, status });
  }

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'BULK_UPDATE_CONTRACTS_STATUS',
    module: 'Billing',
    recordId: req.user._id,
    newValue: { updatedCount: succeeded.length, skippedCount: skipped.length, status },
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, { succeeded, skipped });
});

export const exportBillingInvoicesCsv = asyncHandler(async (req, res) => {
  const scopeFilter = await buildBillingScopeFilter(req.user);
  const docs = await Invoice.find(scopeFilter)
    .sort({ created_at: -1 })
    .limit(1000)
    .populate('owner_id', 'first_name last_name email')
    .populate('deal_id', 'deal_title deal_code company_name')
    .populate('quote_id', 'quote_number')
    .lean();

  const baseUrl = resolveTrackingBaseUrl(req);
  let items = docs.map((d) => decorateInvoiceWithAging(serializeInvoice(d, baseUrl)));

  const statusFilter = String(req.query.status || '').trim();
  const bucketFilter = String(req.query.bucket || '').trim();
  const currencyFilter = String(req.query.currency || '').trim().toUpperCase();
  const search = String(req.query.search || '').trim().toLowerCase();
  const idsParam = String(req.query.ids || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => mongoose.isValidObjectId(s));

  if (idsParam.length > 0) {
    const idSet = new Set(idsParam);
    items = items.filter((i) => idSet.has(i.id));
  }
  if (statusFilter && statusFilter !== 'All') {
    items = items.filter((i) => i.status === statusFilter);
  }
  if (bucketFilter && bucketFilter !== 'All') {
    items = items.filter((i) => i.aging_bucket === bucketFilter);
  }
  if (currencyFilter && currencyFilter !== 'ALL') {
    items = items.filter((i) => (i.currency || 'INR').toUpperCase() === currencyFilter);
  }
  if (search) {
    items = items.filter((i) =>
      [i.invoice_number, i.title, i.company_name, i.recipient_name, i.recipient_email]
        .join(' ')
        .toLowerCase()
        .includes(search)
    );
  }

  const headers = [
    'Invoice Number',
    'Title',
    'Account',
    'Recipient',
    'Recipient Email',
    'Deal Code',
    'Quote Number',
    'Status',
    'Aging Bucket',
    'Days Overdue',
    'Currency',
    'Issue Date',
    'Due Date',
    'Payment Terms',
    'Subtotal',
    'Discount',
    'Tax',
    'Total Amount',
    'Amount Paid',
    'Balance Due',
    'Owner',
    'Reminders Sent',
  ];

  const rows = items.map((i) => [
    i.invoice_number,
    i.title,
    i.company_name,
    i.recipient_name,
    i.recipient_email,
    i.deal_code || '',
    i.quote_number || '',
    i.status,
    i.aging_bucket || 'settled',
    i.days_overdue,
    i.currency,
    i.issue_date,
    i.due_date,
    i.payment_terms,
    i.subtotal_amount,
    i.discount_amount,
    i.tax_amount,
    i.total_amount,
    i.amount_paid,
    i.balance_due,
    i.owner_name || '',
    i.reminder_count || 0,
  ]);

  const csv = buildCsvDocument(headers, rows);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="sosapient-invoices-ar-${new Date().toISOString().slice(0, 10)}.csv"`
  );
  return res.status(200).send(csv);
});

export const exportBillingContractsCsv = asyncHandler(async (req, res) => {
  const scopeFilter = await buildBillingScopeFilter(req.user);
  const docs = await ContractRenewal.find(scopeFilter)
    .sort({ renewal_date: 1 })
    .limit(1000)
    .populate('owner_id', 'first_name last_name email')
    .populate('deal_id', 'deal_title deal_code company_name')
    .populate('renewal_deal_id', 'deal_title deal_code pipeline_stage')
    .lean();

  let items = docs.map((d) => decorateContractWithWindow(serializeContractRenewal(d)));

  const statusFilter = String(req.query.status || '').trim();
  const currencyFilter = String(req.query.currency || '').trim().toUpperCase();
  const idsParam = String(req.query.ids || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => mongoose.isValidObjectId(s));

  if (idsParam.length > 0) {
    const idSet = new Set(idsParam);
    items = items.filter((c) => idSet.has(c.id));
  }
  if (statusFilter && statusFilter !== 'All') {
    items = items.filter((c) => c.status === statusFilter);
  }
  if (currencyFilter && currencyFilter !== 'ALL') {
    items = items.filter((c) => (c.currency || 'INR').toUpperCase() === currencyFilter);
  }

  const headers = [
    'Contract Number',
    'Title',
    'Account',
    'Contact',
    'Contact Email',
    'Status',
    'Currency',
    'Contract Value',
    'Billing Cycle',
    'Start Date',
    'End Date',
    'Renewal Date',
    'Days To Renewal',
    'Auto Renew',
    'Notice Days',
    'Source Deal',
    'Renewal Deal',
    'Owner',
  ];

  const rows = items.map((c) => [
    c.contract_number,
    c.title,
    c.company_name,
    c.contact_name,
    c.contact_email,
    c.status,
    c.currency,
    c.contract_value,
    c.billing_cycle,
    c.start_date,
    c.end_date,
    c.renewal_date,
    c.days_to_renewal ?? '',
    c.auto_renew ? 'Yes' : 'No',
    c.notice_days,
    c.deal_code || '',
    c.renewal_deal_code || '',
    c.owner_name || '',
  ]);

  const csv = buildCsvDocument(headers, rows);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="sosapient-contract-renewals-${new Date().toISOString().slice(0, 10)}.csv"`
  );
  return res.status(200).send(csv);
});

export const runBillingAlertSweep = asyncHandler(async (req, res) => {
  if (!['Admin', 'Manager'].includes(req.user.role)) {
    throw new AppError('Only Admins and Managers can trigger a global billing alert sweep.', 403);
  }
  const result = await processBillingAndRenewalReminders({ limit: 50 });
  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'RUN_BILLING_ALERT_SWEEP',
    module: 'Billing',
    recordId: req.user._id,
    newValue: result,
    ipAddress: req.ip || '',
  });
  return sendSuccess(res, result);
});

