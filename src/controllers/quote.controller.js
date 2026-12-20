import mongoose from 'mongoose';
import { Deal, DealQuote } from '../models/index.js';
import { canAccessScopedRecord, getTeamUserIds } from '../middleware/auth.middleware.js';
import { writeAuditLog } from '../services/audit.service.js';
import {
  calculateQuoteTotals,
  emitQuoteSync,
  generateNextQuoteNumber,
  generateQuoteShareToken,
  sendQuoteProposalToClient,
  serializeDealQuote,
} from '../services/dealQuote.service.js';
import { resolveTrackingBaseUrl } from '../services/emailTracking.service.js';
import { sendSuccess } from '../utils/apiResponse.js';
import { AppError } from '../utils/AppError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { escapeRegex } from '../utils/csv.js';

async function buildQuoteScopeFilter(user) {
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

export const listQuotes = asyncHandler(async (req, res) => {
  const scopeFilter = await buildQuoteScopeFilter(req.user);
  const queryParts = [scopeFilter];

  if (req.query.deal_id && mongoose.isValidObjectId(req.query.deal_id)) {
    queryParts.push({ deal_id: req.query.deal_id });
  }
  if (req.query.customer_id && mongoose.isValidObjectId(req.query.customer_id)) {
    queryParts.push({ customer_id: req.query.customer_id });
  }
  const status = String(req.query.status || '').trim();
  if (status && status !== 'All') {
    queryParts.push({ status });
  }
  const search = String(req.query.search || '').trim();
  if (search) {
    const rx = new RegExp(escapeRegex(search), 'i');
    queryParts.push({
      $or: [
        { quote_number: rx },
        { title: rx },
        { company_name: rx },
        { recipient_name: rx },
        { recipient_email: rx },
      ],
    });
  }

  const finalQuery = queryParts.length === 1 ? queryParts[0] : { $and: queryParts };
  const baseUrl = resolveTrackingBaseUrl(req);

  const docs = await DealQuote.find(finalQuery)
    .sort({ created_at: -1 })
    .limit(80)
    .populate('owner_id', 'first_name last_name email')
    .populate('deal_id', 'deal_title deal_code company_name')
    .populate('customer_id', 'company_name')
    .lean();

  const items = docs.map((d) => serializeDealQuote(d, baseUrl));
  return sendSuccess(res, {
    items,
    summary: {
      total: items.length,
      draft: items.filter((q) => q.status === 'Draft').length,
      awaitingSignOff: items.filter((q) => q.status === 'Sent' || q.status === 'Viewed').length,
      approved: items.filter((q) => q.status === 'Approved').length,
      approvedValue: items
        .filter((q) => q.status === 'Approved')
        .reduce((acc, q) => acc + Number(q.total_amount || 0), 0),
    },
  });
});

export const getQuote = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid quote ID.', 400);
  }
  const doc = await DealQuote.findOne({ _id: req.params.id, is_deleted: { $ne: true } })
    .populate('owner_id', 'first_name last_name email')
    .populate('deal_id', 'deal_title deal_code company_name assigned_to assigned_manager created_by')
    .populate('customer_id', 'company_name')
    .lean();

  if (!doc) throw new AppError('Quote not found.', 404);
  const canAccess = await canAccessScopedRecord(req.user, {
    assigned_to: doc.owner_id?._id || doc.owner_id,
    assigned_manager: doc.assigned_manager,
    created_by: doc.created_by,
  });
  if (!canAccess) throw new AppError('Access denied for this quote.', 403);

  return sendSuccess(res, serializeDealQuote(doc, resolveTrackingBaseUrl(req)));
});

export const createQuote = asyncHandler(async (req, res) => {
  const payload = req.body;
  if (!mongoose.isValidObjectId(payload.deal_id)) {
    throw new AppError('Valid deal_id is required.', 400);
  }

  const deal = await Deal.findOne({ _id: payload.deal_id, is_deleted: false });
  if (!deal) throw new AppError('Linked deal not found.', 404);
  if (!(await canAccessScopedRecord(req.user, deal))) {
    throw new AppError('Access denied for this deal.', 403);
  }

  const pricing = calculateQuoteTotals({
    line_items: payload.line_items,
    discount_type: payload.discount_type,
    discount_value: payload.discount_value,
    tax_rate_pct: payload.tax_rate_pct,
  });

  const quoteNumber = await generateNextQuoteNumber();
  const shareToken = generateQuoteShareToken();

  const created = await DealQuote.create({
    quote_number: quoteNumber,
    title: payload.title,
    deal_id: deal._id,
    customer_id: payload.customer_id && mongoose.isValidObjectId(payload.customer_id)
      ? payload.customer_id
      : deal.customer_id || null,
    lead_id: deal.lead_id || null,
    owner_id: deal.assigned_to || req.user._id,
    assigned_manager: deal.assigned_manager || null,
    company_name: deal.company_name || '',
    recipient_name: payload.recipient_name,
    recipient_email: payload.recipient_email,
    currency: payload.currency || deal.currency || 'INR',
    valid_until: payload.valid_until || '',
    status: 'Draft',
    ...pricing,
    executive_summary: payload.executive_summary || '',
    terms_and_conditions: payload.terms_and_conditions || '',
    share_token: shareToken,
    share_enabled: true,
    sync_deal_value: payload.sync_deal_value !== false,
    created_by: req.user._id,
    updated_by: req.user._id,
  });

  const baseUrl = resolveTrackingBaseUrl(req);
  let emailDelivery = null;
  if (payload.send_immediately) {
    const dispatched = await sendQuoteProposalToClient({
      quote: created,
      deal,
      actorUser: req.user,
      baseUrl,
      customMessage: payload.custom_message || '',
    });
    emailDelivery = dispatched.delivery;
  } else {
    emitQuoteSync(created, 'created');
  }

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'CREATE_DEAL_QUOTE',
    module: 'Quotes',
    recordId: created._id,
    newValue: {
      quote_number: created.quote_number,
      deal_id: String(deal._id),
      total_amount: created.total_amount,
      status: created.status,
    },
    ipAddress: req.ip || '',
  });

  const populated = await DealQuote.findById(created._id)
    .populate('owner_id', 'first_name last_name email')
    .populate('deal_id', 'deal_title deal_code company_name')
    .populate('customer_id', 'company_name')
    .lean();

  return sendSuccess(
    res,
    {
      quote: serializeDealQuote(populated, baseUrl),
      emailDelivery,
    },
    { statusCode: 201 }
  );
});

export const updateQuote = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid quote ID.', 400);
  }
  const existing = await DealQuote.findOne({ _id: req.params.id, is_deleted: { $ne: true } });
  if (!existing) throw new AppError('Quote not found.', 404);

  const canAccess = await canAccessScopedRecord(req.user, {
    assigned_to: existing.owner_id,
    assigned_manager: existing.assigned_manager,
    created_by: existing.created_by,
  });
  if (!canAccess) throw new AppError('Access denied for this quote.', 403);

  if (existing.status === 'Approved') {
    throw new AppError(
      'Approved quotes are locked for audit integrity. Create a new quote version instead.',
      400
    );
  }

  const payload = req.body;
  const pricing = calculateQuoteTotals({
    line_items: payload.line_items ?? existing.line_items,
    discount_type: payload.discount_type ?? existing.discount_type,
    discount_value: payload.discount_value ?? existing.discount_value,
    tax_rate_pct: payload.tax_rate_pct ?? existing.tax_rate_pct,
  });

  const directFields = [
    'title',
    'recipient_name',
    'currency',
    'valid_until',
    'executive_summary',
    'terms_and_conditions',
    'sync_deal_value',
    'share_enabled',
  ];
  for (const field of directFields) {
    if (payload[field] !== undefined) existing[field] = payload[field];
  }
  if (payload.recipient_email !== undefined) {
    existing.recipient_email = payload.recipient_email.trim().toLowerCase();
  }

  existing.line_items = pricing.line_items;
  existing.discount_type = pricing.discount_type;
  existing.discount_value = pricing.discount_value;
  existing.tax_rate_pct = pricing.tax_rate_pct;
  existing.subtotal_amount = pricing.subtotal_amount;
  existing.discount_amount = pricing.discount_amount;
  existing.tax_amount = pricing.tax_amount;
  existing.total_amount = pricing.total_amount;
  existing.updated_by = req.user._id;
  await existing.save();

  emitQuoteSync(existing, 'updated');

  const populated = await DealQuote.findById(existing._id)
    .populate('owner_id', 'first_name last_name email')
    .populate('deal_id', 'deal_title deal_code company_name')
    .populate('customer_id', 'company_name')
    .lean();

  return sendSuccess(res, serializeDealQuote(populated, resolveTrackingBaseUrl(req)));
});

export const sendQuoteProposal = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid quote ID.', 400);
  }
  const existing = await DealQuote.findOne({ _id: req.params.id, is_deleted: { $ne: true } });
  if (!existing) throw new AppError('Quote not found.', 404);

  const canAccess = await canAccessScopedRecord(req.user, {
    assigned_to: existing.owner_id,
    assigned_manager: existing.assigned_manager,
    created_by: existing.created_by,
  });
  if (!canAccess) throw new AppError('Access denied for this quote.', 403);

  const deal = await Deal.findOne({ _id: existing.deal_id, is_deleted: false });
  if (!deal) throw new AppError('Linked deal not found.', 404);

  if (req.body.recipient_email) {
    existing.recipient_email = req.body.recipient_email.trim().toLowerCase();
  }
  if (req.body.recipient_name) {
    existing.recipient_name = req.body.recipient_name.trim();
  }

  const baseUrl = resolveTrackingBaseUrl(req);
  const { delivery, shareUrl } = await sendQuoteProposalToClient({
    quote: existing,
    deal,
    actorUser: req.user,
    baseUrl,
    customMessage: req.body.custom_message || '',
  });

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'SEND_DEAL_PROPOSAL',
    module: 'Quotes',
    recordId: existing._id,
    newValue: {
      quote_number: existing.quote_number,
      recipient_email: existing.recipient_email,
      total_amount: existing.total_amount,
    },
    ipAddress: req.ip || '',
  });

  const populated = await DealQuote.findById(existing._id)
    .populate('owner_id', 'first_name last_name email')
    .populate('deal_id', 'deal_title deal_code company_name')
    .populate('customer_id', 'company_name')
    .lean();

  return sendSuccess(res, {
    quote: serializeDealQuote(populated, baseUrl),
    shareUrl,
    emailDelivery: delivery,
  });
});

export const deleteQuote = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid quote ID.', 400);
  }
  const existing = await DealQuote.findOne({ _id: req.params.id, is_deleted: { $ne: true } });
  if (!existing) throw new AppError('Quote not found.', 404);

  const canAccess = await canAccessScopedRecord(req.user, {
    assigned_to: existing.owner_id,
    assigned_manager: existing.assigned_manager,
    created_by: existing.created_by,
  });
  if (!canAccess) throw new AppError('Access denied for this quote.', 403);

  if (existing.status === 'Approved') {
    throw new AppError('Cannot delete an approved & signed client quote.', 400);
  }

  existing.is_deleted = true;
  existing.share_enabled = false;
  existing.updated_by = req.user._id;
  await existing.save();

  emitQuoteSync(existing, 'deleted');
  return sendSuccess(res, { deleted: true });
});
