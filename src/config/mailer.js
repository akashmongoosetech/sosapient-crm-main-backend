import { env } from './env.js';

let mailerInitialized = false;
let transporterOverride = null;

/**
 * Initializes the Brevo email client configuration.
 * Validates required environment variables are present.
 */
export function initializeBrevoClient() {
  if (mailerInitialized) return;
  if (!env.brevo.apiKey) {
    console.warn(
      '[Brevo] BREVO_API_KEY is not configured. Email delivery will be degraded to logged-only mode.'
    );
  }
  if (!env.brevo.senderEmail) {
    console.warn(
      '[Brevo] BREVO_SENDER_EMAIL is not configured. Emails cannot be sent without a verified sender address.'
    );
  }
  mailerInitialized = true;
}

/**
 * Allows overriding the email delivery mechanism (used by tests).
 * When set, deliverOutboundEmail will call override.sendMail(mailPayload)
 * instead of the Brevo API.
 */
export function setMailerTransporterOverride(customTransporter = null) {
  transporterOverride = customTransporter;
}

export function resetMailerTransporter() {
  transporterOverride = null;
}

export function isBrevoConfigured() {
  return Boolean(env.brevo.apiKey && env.brevo.senderEmail);
}

export function isSmtpConfigured() {
  return isBrevoConfigured() || Boolean(transporterOverride);
}

function isNonRetryableError(err) {
  const code = String(err?.code || '').toUpperCase();
  const responseCode = Number(err?.responseCode || 0);
  if (code === 'EAUTH' || code === 'EENVELOPE') return true;
  if (responseCode >= 500 && responseCode < 600) return true;
  return false;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const BREVO_API_URL = 'https://api.brevo.com/v3/smtp/email';
const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 350;
const REQUEST_TIMEOUT_MS = 15000;

/**
 * Determines whether a Brevo API error is retryable (transient).
 * 4xx errors (except 429 rate limit) are non-retryable.
 * 5xx errors and 429 are retryable.
 */
function isRetryableBrevoError(status, body) {
  if (status === 429) return true;
  if (status >= 500 && status < 600) return true;
  return false;
}

/**
 * Dispatches an outbound CRM email via Brevo Transactional Email API.
 * Supports HTML + plain-text content and transient failure retries.
 * Safely degrades to logged-only mode when Brevo is not configured.
 *
 * If a transporter override is set (e.g., in tests), it is used instead
 * of the Brevo API, preserving backward compatibility.
 *
 * Return shape:
 *   { delivered: boolean, mode: string, attempts: number, messageId: string, error: string }
 */
export async function deliverOutboundEmail({
  to,
  subject,
  text,
  html,
  replyTo,
  from,
  attachments,
  maxAttempts = 3,
  retryDelayMs = 350,
}) {
  initializeBrevoClient();

  // If a transporter override is set (e.g., in tests), use it instead of Brevo.
  if (transporterOverride && typeof transporterOverride.sendMail === 'function') {
    const attemptsLimit = Math.max(1, Math.min(5, Number(maxAttempts) || 1));
    let attemptsUsed = 0;
    let lastError = null;

    for (let attempt = 1; attempt <= attemptsLimit; attempt += 1) {
      attemptsUsed = attempt;
      try {
        const mailPayload = {
          from: from || `"${env.brevo.senderName || 'Sosapient CRM'}" <${env.brevo.senderEmail}>`,
          to,
          subject,
          text,
        };
        if (html) mailPayload.html = html;
        if (replyTo) mailPayload.replyTo = replyTo;
        if (Array.isArray(attachments) && attachments.length > 0) {
          mailPayload.attachments = attachments;
        }

        const info = await transporterOverride.sendMail(mailPayload);
        return {
          delivered: true,
          mode: 'brevo',
          attempts: attemptsUsed,
          messageId: info?.messageId || '',
        };
      } catch (err) {
        lastError = err;
        if (attempt >= attemptsLimit || isNonRetryableError(err)) {
          break;
        }
        const delay = Math.max(0, Number(retryDelayMs) || RETRY_DELAY_MS) * attempt;
        if (delay > 0) {
          await sleep(delay);
        }
      }
    }

    return {
      delivered: false,
      mode: 'brevo_fallback',
      attempts: attemptsUsed,
      error: lastError?.message || 'Brevo delivery failed.',
    };
  }

  if (!isBrevoConfigured()) {
    return {
      delivered: false,
      mode: 'logged_only',
      attempts: 0,
      error: 'Brevo is not configured (set BREVO_API_KEY, BREVO_SENDER_EMAIL, BREVO_SENDER_NAME).',
    };
  }

  const attemptsLimit = Math.max(1, Math.min(5, Number(maxAttempts) || 1));
  const delayMs = Math.max(0, Number(retryDelayMs) || RETRY_DELAY_MS);
  let attemptsUsed = 0;
  let lastError = null;

  const sender = {
    email: env.brevo.senderEmail,
    name: env.brevo.senderName || 'Sosapient CRM',
  };

  for (let attempt = 1; attempt <= attemptsLimit; attempt += 1) {
    attemptsUsed = attempt;
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

      const body = {
        sender,
        to: [{ email: to }],
        subject,
        textContent: text || '',
        htmlContent: html || '',
        ...(replyTo
          ? {
              replyTo: {
                email: replyTo,
                name: env.brevo.senderName || 'Sosapient CRM',
              },
            }
          : {}),
        headers: { 'X-CRM-Source': 'Sosapient CRM' },
      };

      const response = await fetch(BREVO_API_URL, {
        method: 'POST',
        headers: {
          'api-key': env.brevo.apiKey,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      const responseBody = await response.json().catch(() => ({}));

      if (response.ok) {
        return {
          delivered: true,
          mode: 'brevo',
          attempts: attemptsUsed,
          messageId: responseBody.messageId || '',
        };
      }

      lastError = new Error(
        `Brevo API error (HTTP ${response.status}): ${responseBody.message || responseBody.error || 'Unknown error'}`
      );

      if (!isRetryableBrevoError(response.status, responseBody)) {
        break;
      }
    } catch (err) {
      if (err.name === 'AbortError') {
        lastError = new Error('Brevo API request timed out.');
      } else {
        lastError = err;
      }
      if (attempt >= attemptsLimit) break;
    }

    if (attempt < attemptsLimit) {
      await sleep(delayMs * attempt);
    }
  }

  return {
    delivered: false,
    mode: 'brevo_fallback',
    attempts: attemptsUsed,
    error: lastError?.message || 'Brevo delivery failed.',
  };
}
