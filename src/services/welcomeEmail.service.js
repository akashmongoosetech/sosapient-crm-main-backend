import { env } from '../config/env.js';
import { deliverOutboundEmail } from '../config/mailer.js';
import { EmailLog, User } from '../models/index.js';
import { buildWelcomeEmailTemplate } from './emailTemplate.service.js';

/**
 * Sends a welcome email for a newly created (or resent) user account.
 * Never persists the raw temporary password in database logs or user records.
 */
export async function dispatchWelcomeEmailForUser({
  user,
  temporaryPassword,
  createdBy = null,
  isResend = false,
  forceResend = false,
  maxAttempts = 3,
  retryDelayMs = 300,
}) {
  if (!user?._id || !user?.email) {
    throw new Error('Valid user record with email is required for welcome email dispatch.');
  }

  let tempPwRef = String(temporaryPassword || '');
  if (!tempPwRef) {
    throw new Error('Temporary password is required to compose welcome email.');
  }

  try {
    if (!forceResend && !isResend && user.welcome_email_status === 'sent') {
      return {
        sent: true,
        skipped: true,
        status: 'sent',
        mode: 'already_sent',
        messageId: user.welcome_email_message_id || '',
      };
    }

    const creatorName = createdBy
      ? `${createdBy.first_name || ''} ${createdBy.last_name || ''}`.trim() || 'Administrator'
      : 'Administrator';

    const loginUrl = `${env.company.frontendUrl}/login`;
    const rendered = buildWelcomeEmailTemplate({
      user,
      temporaryPassword: tempPwRef,
      loginUrl,
      company: env.company,
      createdByName: creatorName,
      isResend,
    });

    const delivery = await deliverOutboundEmail({
      to: user.email,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      maxAttempts,
      retryDelayMs,
    });

    const status = delivery.delivered
      ? 'sent'
      : delivery.mode === 'logged_only'
        ? 'pending_smtp'
        : 'failed';

    const now = new Date();
    const errorMsg = delivery.delivered ? '' : String(delivery.error || '').slice(0, 400);

    await User.updateOne(
      { _id: user._id },
      {
        $set: {
          welcome_email_status: status,
          welcome_email_sent_at: delivery.delivered ? now : user.welcome_email_sent_at || null,
          welcome_email_message_id: delivery.messageId || user.welcome_email_message_id || '',
          welcome_email_error: errorMsg,
        },
        $inc: {
          welcome_email_attempts: 1,
        },
      }
    );

    // Mask temporary password before persisting delivery audit log
    const maskedBody = [
      `Welcome email (${isResend ? 'Resent Credentials' : 'Initial Provisioning'})`,
      `Recipient: ${user.email}`,
      `Username: ${user.username || user.email.split('@')[0]}`,
      `Role: ${user.role}`,
      `Login URL: ${loginUrl}`,
      `Temporary Password: •••••••• (transmitted transiently, never stored)`,
    ].join('\n');

    await EmailLog.create({
      email_type: 'welcome',
      user_id: user._id,
      lead_id: null,
      contact_name: `${user.first_name || ''} ${user.last_name || ''}`.trim() || user.email,
      company_name: env.company.name,
      recipient_email: user.email.toLowerCase(),
      subject: rendered.subject,
      body: maskedBody,
      direction: 'Outbound',
      status: delivery.delivered ? 'Sent' : delivery.mode === 'logged_only' ? 'Logged' : 'Failed',
      message_id: delivery.messageId || '',
      error_message: errorMsg,
      sent_by: createdBy?._id || user._id,
      sent_at: now,
    }).catch((logErr) => {
      console.error('[WelcomeEmail] Failed to persist EmailLog:', logErr.message);
    });

    if (!delivery.delivered && delivery.mode === 'brevo_fallback') {
      console.error(
        `[WelcomeEmail] Brevo delivery failed for ${user.email} after ${delivery.attempts} attempt(s): ${errorMsg}`
      );
    }

    return {
      sent: delivery.delivered,
      skipped: false,
      status,
      mode: delivery.mode,
      attempts: delivery.attempts,
      messageId: delivery.messageId || '',
      error: errorMsg || undefined,
    };
  } finally {
    // Clear sensitive plaintext reference from local scope after email processing
    tempPwRef = '';
  }
}
