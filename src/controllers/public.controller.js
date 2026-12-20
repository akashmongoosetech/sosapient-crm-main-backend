import { Inquiry, User } from '../models/index.js';
import { createNotification, writeAuditLog } from '../services/audit.service.js';
import {
  recordPublicProposalView,
  serializePublicProposal,
  submitPublicProposalDecision,
} from '../services/dealQuote.service.js';
import {
  recordEmailClick,
  recordEmailOpen,
  TRANSPARENT_GIF_BUFFER,
} from '../services/emailTracking.service.js';
import {
  recordPublicInvoiceView,
  serializePublicInvoice,
} from '../services/invoiceBilling.service.js';
import { sendSuccess } from '../utils/apiResponse.js';
import { AppError } from '../utils/AppError.js';
import { asyncHandler } from '../utils/asyncHandler.js';

export const submitPublicInquiry = asyncHandler(async (req, res) => {
  const { fullName, email, companyName, teamSize, topic, message, website } = req.body;

  // Reject automated bot submissions caught by hidden honeypot field
  if (website && website.length > 0) {
    throw new AppError('Unable to process submission.', 400);
  }

  const inquiry = await Inquiry.create({
    full_name: fullName,
    email: email.toLowerCase(),
    company_name: companyName || '',
    team_size: teamSize || '',
    topic,
    message,
    source_path: '/contact',
    ip_address: req.ip || '',
    user_agent: String(req.headers['user-agent'] || '').slice(0, 240),
  });

  // Notify active CRM admins so inquiries appear inside the internal notification feed
  try {
    const admins = await User.find({ role: 'Admin', status: 'active' }).select('_id').limit(5).lean();
    for (const admin of admins) {
      await createNotification({
        userId: admin._id,
        title: `New public inquiry: ${topic}`,
        message: `${fullName}${companyName ? ` (${companyName})` : ''} submitted a ${topic} request.`,
        type: 'info',
        entityType: 'inquiry',
        entityId: String(inquiry._id),
      });
    }
    await writeAuditLog({
      userName: fullName,
      userRole: 'Public',
      action: 'SUBMIT_PUBLIC_INQUIRY',
      module: 'Public Forms',
      recordId: inquiry._id,
      newValue: { topic, companyName: companyName || '' },
      ipAddress: req.ip || '',
    });
  } catch {
    // Do not fail inquiry confirmation if notification write fails
  }

  return sendSuccess(
    res,
    {
      referenceId: String(inquiry._id),
      topic: inquiry.topic,
      submittedAt: inquiry.created_at,
    },
    { statusCode: 201, message: 'Inquiry submitted successfully.' }
  );
});

export const trackEmailOpen = asyncHandler(async (req, res) => {
  await recordEmailOpen(req.params.token).catch(() => {});
  res.setHeader('Content-Type', 'image/gif');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  return res.status(200).send(TRANSPARENT_GIF_BUFFER);
});

export const trackEmailClick = asyncHandler(async (req, res) => {
  const result = await recordEmailClick(req.params.token, req.query.lid);
  if (!result) {
    throw new AppError('Tracked link not found or expired.', 404);
  }
  return res.redirect(302, result.destinationUrl);
});

export const getPublicProposal = asyncHandler(async (req, res) => {
  const quote = await recordPublicProposalView({
    token: req.params.token,
    ipAddress: req.ip || '',
  });
  if (!quote) {
    throw new AppError('Proposal link not found or no longer active.', 404);
  }
  return sendSuccess(res, serializePublicProposal(quote));
});

export const decidePublicProposal = asyncHandler(async (req, res) => {
  const result = await submitPublicProposalDecision({
    token: req.params.token,
    decision: req.body.decision,
    signerName: req.body.signer_name,
    signerEmail: req.body.signer_email,
    note: req.body.note || '',
    ipAddress: req.ip || '',
  });
  if (result.errorStatus) {
    throw new AppError(result.error, result.errorStatus);
  }
  return sendSuccess(res, serializePublicProposal(result.quote), {
    message:
      req.body.decision === 'approve'
        ? 'Proposal approved and signed successfully.'
        : 'Proposal feedback recorded.',
  });
});

export const getPublicInvoice = asyncHandler(async (req, res) => {
  const invoice = await recordPublicInvoiceView({
    token: req.params.token,
    ipAddress: req.ip || '',
  });
  if (!invoice) {
    throw new AppError('Invoice link not found or no longer active.', 404);
  }
  return sendSuccess(res, serializePublicInvoice(invoice));
});

