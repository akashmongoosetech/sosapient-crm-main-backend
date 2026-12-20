import crypto from 'crypto';
import { env } from '../config/env.js';
import { EmailLog } from '../models/index.js';
import { escapeHtml } from './emailTemplate.service.js';
import { emitTimelineSync } from './timelineSync.service.js';

export const TRANSPARENT_GIF_BUFFER = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  'base64'
);

const SAFE_TOKEN_RX = /^[A-Za-z0-9_-]{12,64}$/;
const URL_IN_TEXT_RX = /https?:\/\/[^\s<>"')]+/gi;

export function normalizeSafeHttpUrl(rawUrl) {
  const candidate = String(rawUrl || '').trim();
  if (!candidate) return null;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function resolveTrackingBaseUrl(req) {
  const forwardedHost = String(req?.headers?.['x-forwarded-host'] || '')
    .split(',')[0]
    .trim();
  const host = forwardedHost || String(req?.get?.('host') || '').trim();
  const protoHeader = String(req?.headers?.['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim();
  const proto = protoHeader || req?.protocol || 'https';
  if (host) {
    return `${proto}://${host}`.replace(/\/+$/, '');
  }
  return String(env.company.frontendUrl || 'http://localhost:3000').replace(/\/+$/, '');
}

export function buildTrackedEmailContent({
  subject,
  body,
  ctaUrl = '',
  ctaLabel = '',
  trackingEnabled = true,
  baseUrl,
  senderName = 'Account Executive',
  companyName = '',
}) {
  const cleanBody = String(body || '');
  const trackingToken = trackingEnabled ? crypto.randomBytes(18).toString('base64url') : '';
  const trackedLinks = [];
  const urlToTrackedEntry = new Map();

  const registerLink = (rawUrl, label = '') => {
    const safeUrl = normalizeSafeHttpUrl(rawUrl);
    if (!safeUrl) return null;
    const existing = urlToTrackedEntry.get(safeUrl);
    if (existing) return existing;
    const linkId = `lnk_${trackedLinks.length + 1}`;
    const entry = {
      link_id: linkId,
      original_url: safeUrl,
      label: String(label || '').trim().slice(0, 120),
      clicks: 0,
      last_clicked_at: null,
    };
    trackedLinks.push(entry);
    urlToTrackedEntry.set(safeUrl, entry);
    return entry;
  };

  if (trackingEnabled) {
    const matches = cleanBody.match(URL_IN_TEXT_RX) || [];
    for (const match of matches) {
      registerLink(match, 'Inline link');
    }
    if (ctaUrl) {
      registerLink(ctaUrl, ctaLabel || 'Open Resource');
    }
  }

  const pixelUrl =
    trackingEnabled && trackingToken
      ? `${baseUrl}/api/v1/public/email-track/open/${trackingToken}.gif`
      : '';

  const getTrackedRedirectUrl = (entry) =>
    trackingEnabled && trackingToken && entry
      ? `${baseUrl}/api/v1/public/email-track/click/${trackingToken}?lid=${encodeURIComponent(entry.link_id)}`
      : entry?.original_url || '';

  // Safely escape plain text and replace detected safe URLs with tracked anchor tags
  const bodyHtmlLines = cleanBody.split('\n').map((line) => {
    let result = '';
    let lastIdx = 0;
    URL_IN_TEXT_RX.lastIndex = 0;
    let match;
    while ((match = URL_IN_TEXT_RX.exec(line)) !== null) {
      result += escapeHtml(line.slice(lastIdx, match.index));
      const matchedUrl = match[0];
      const entry = urlToTrackedEntry.get(normalizeSafeHttpUrl(matchedUrl) || '');
      if (entry) {
        const href = trackingEnabled ? getTrackedRedirectUrl(entry) : entry.original_url;
        result += `<a href="${escapeHtml(href)}" style="color:#635BDB;text-decoration:underline;">${escapeHtml(matchedUrl)}</a>`;
      } else {
        result += escapeHtml(matchedUrl);
      }
      lastIdx = match.index + matchedUrl.length;
    }
    result += escapeHtml(line.slice(lastIdx));
    return result || '&nbsp;';
  });

  const safeCtaUrl = ctaUrl ? normalizeSafeHttpUrl(ctaUrl) : null;
  const safeCta = safeCtaUrl
    ? trackingEnabled
      ? registerLink(safeCtaUrl, ctaLabel || 'View Details')
      : { link_id: '', original_url: safeCtaUrl, label: ctaLabel || 'View Details', clicks: 0, last_clicked_at: null }
    : null;
  const ctaHref = safeCta ? (trackingEnabled ? getTrackedRedirectUrl(safeCta) : safeCta.original_url) : '';
  const ctaText = String(ctaLabel || '').trim() || 'Open Shared Link';

  const text = safeCta && !cleanBody.includes(safeCta.original_url)
    ? `${cleanBody}\n\n${ctaText}: ${safeCta.original_url}`
    : cleanBody;

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:24px;background-color:#F8FAFC;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0F172A;">
  <div style="max-width:600px;margin:0 auto;background:#FFFFFF;border:1px solid #E2E8F0;border-radius:12px;padding:28px;">
    <div style="font-size:14px;line-height:1.65;color:#1E293B;">
      ${bodyHtmlLines.join('<br/>')}
    </div>
    ${
      safeCta
        ? `<div style="margin-top:22px;">
             <a href="${escapeHtml(ctaHref)}" style="display:inline-block;padding:10px 18px;background-color:#635BDB;color:#FFFFFF;text-decoration:none;border-radius:8px;font-size:13px;font-weight:600;">${escapeHtml(ctaText)}</a>
           </div>`
        : ''
    }
    <div style="margin-top:24px;padding-top:16px;border-top:1px solid #E2E8F0;font-size:12px;color:#64748B;">
      Sent by ${escapeHtml(senderName)}${companyName ? ` via ${escapeHtml(companyName)}` : ''}
    </div>
  </div>
  ${
    pixelUrl
      ? `<img src="${escapeHtml(pixelUrl)}" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0;opacity:0;" />`
      : ''
  }
</body>
</html>`;

  return {
    text,
    html,
    trackingEnabled: Boolean(trackingEnabled),
    trackingToken,
    pixelUrl,
    trackedLinks: trackedLinks.map((lnk) => ({
      ...lnk,
      tracked_url: getTrackedRedirectUrl(lnk),
    })),
  };
}

export async function recordEmailOpen(rawToken) {
  const token = String(rawToken || '').trim();
  if (!SAFE_TOKEN_RX.test(token)) return null;

  const existing = await EmailLog.findOne({ tracking_token: token, tracking_enabled: true });
  if (!existing) return null;

  const now = new Date();
  existing.open_count = Number(existing.open_count || 0) + 1;
  if (!existing.first_opened_at) existing.first_opened_at = now;
  existing.last_opened_at = now;
  await existing.save();

  emitTimelineSync({
    entityType: 'email',
    entityId: existing._id,
    customerId: existing.customer_id,
    leadId: existing.lead_id,
    companyName: existing.company_name,
    category: 'email',
    action: 'email_opened',
  });

  return existing;
}

export async function recordEmailClick(rawToken, rawLinkId) {
  const token = String(rawToken || '').trim();
  const linkId = String(rawLinkId || '').trim();
  if (!SAFE_TOKEN_RX.test(token) || !linkId) return null;

  const existing = await EmailLog.findOne({ tracking_token: token, tracking_enabled: true });
  if (!existing) return null;

  const linkEntry = (existing.tracked_links || []).find((l) => l.link_id === linkId);
  if (!linkEntry) return null;

  const safeUrl = normalizeSafeHttpUrl(linkEntry.original_url);
  if (!safeUrl) return null;

  const now = new Date();
  existing.click_count = Number(existing.click_count || 0) + 1;
  if (!existing.first_clicked_at) existing.first_clicked_at = now;
  existing.last_clicked_at = now;
  linkEntry.clicks = Number(linkEntry.clicks || 0) + 1;
  linkEntry.last_clicked_at = now;
  await existing.save();

  emitTimelineSync({
    entityType: 'email',
    entityId: existing._id,
    customerId: existing.customer_id,
    leadId: existing.lead_id,
    companyName: existing.company_name,
    category: 'email',
    action: 'email_clicked',
  });

  return { emailLog: existing, destinationUrl: safeUrl };
}
