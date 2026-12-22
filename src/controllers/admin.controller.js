import crypto from 'crypto';
import mongoose from 'mongoose';
import {
  ADMIN_ESSENTIAL_PERMISSIONS,
  ALL_PERMISSIONS,
  USER_ROLES,
} from '../constants/rbac.js';
import {
  AuditLog,
  CrmSetting,
  Invitation,
  LeadScoringRule,
  LoginHistory,
  RefreshToken,
  RolePermission,
  User,
} from '../models/index.js';
import { getRolePermissions } from '../middleware/auth.middleware.js';
import { writeAuditLog } from '../services/audit.service.js';
import { notifyAdminsCrmActivity } from '../services/notification.service.js';
import { disconnectUserSockets, syncUserSocketRole } from '../realtime/socket.js';
import {
  getScoringConfig,
  getScoringSummary,
  recalculateAllLeads,
} from '../services/scoring.service.js';
import { dispatchWelcomeEmailForUser } from '../services/welcomeEmail.service.js';
import { sendSuccess } from '../utils/apiResponse.js';
import { AppError } from '../utils/AppError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { escapeRegex } from '../utils/csv.js';
import { hashPassword } from '../utils/jwt.js';

function generateTemporaryPassword() {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnpqrstuvwxyz';
  const digits = '23456789';
  const symbols = '!@#$%&*';
  const all = upper + lower + digits + symbols;
  const pick = (pool) => pool[crypto.randomInt(0, pool.length)];

  const chars = [pick(upper), pick(lower), pick(digits), pick(symbols)];
  while (chars.length < 12) {
    chars.push(pick(all));
  }
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(0, i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

function deriveUsername(rawUsername, email) {
  const cleaned = String(rawUsername || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '');
  if (cleaned) return cleaned.slice(0, 60);
  const emailLocal = String(email || '')
    .split('@')[0]
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '');
  return (emailLocal || `user_${crypto.randomBytes(3).toString('hex')}`).slice(0, 60);
}

const AVATAR_PALETTE = ['#635BDB', '#0EA5E9', '#10B981', '#F59E0B', '#8B5CF6', '#EC4899'];

const ALLOWED_SETTINGS_KEYS = [
  'company_name',
  'default_currency',
  'fiscal_year_start',
  'tv_refresh_seconds',
  'tv_display_title',
  'require_invite_for_signup',
  'duplicate_lead_check',
];

// Full settings schema with defaults, groups, types, validation
const SETTINGS_DEFINITIONS = [
  // Company Identity
  { key: 'company_name', group: 'company', label: 'Company Name', type: 'string', description: 'Your organization name displayed across the CRM and in emails.', default_value: 'Sosapient CRM', validation: { required: true, max: 80 }, sort_order: 1 },
  { key: 'company_logo_url', group: 'company', label: 'Company Logo URL', type: 'string', description: 'URL to your company logo (used in emails, PDF exports, login page).', default_value: '', validation: { pattern: '^https?://' }, sort_order: 2 },
  { key: 'company_website', group: 'company', label: 'Company Website', type: 'string', description: 'Corporate website URL.', default_value: '', validation: { pattern: '^https?://' }, sort_order: 3 },
  { key: 'company_address', group: 'company', label: 'Company Address', type: 'string', description: 'Physical address for invoices and legal documents.', default_value: '', sort_order: 4 },
  { key: 'company_phone', group: 'company', label: 'Company Phone', type: 'string', description: 'Main contact phone number.', default_value: '', sort_order: 5 },
  { key: 'company_email', group: 'company', label: 'Company Email', type: 'string', description: 'Primary contact email address.', default_value: '', validation: { pattern: '^[^@]+@[^@]+\\.[^@]+$' }, sort_order: 6 },

  // Localization
  { key: 'default_currency', group: 'localization', label: 'Default Currency', type: 'select', description: 'Base currency for deals, invoices, and reporting.', default_value: 'INR', options: ['INR', 'USD', 'EUR', 'GBP', 'AED', 'SGD'], sort_order: 1 },
  { key: 'timezone', group: 'localization', label: 'Default Timezone', type: 'select', description: 'Timezone for all date/time displays and scheduling.', default_value: 'Asia/Kolkata', options: ['Asia/Kolkata', 'UTC', 'America/New_York', 'America/Los_Angeles', 'Europe/London', 'Europe/Paris', 'Asia/Dubai', 'Asia/Singapore'], sort_order: 2 },
  { key: 'date_format', group: 'localization', label: 'Date Format', type: 'select', description: 'Default date display format.', default_value: 'DD/MM/YYYY', options: ['DD/MM/YYYY', 'MM/DD/YYYY', 'YYYY-MM-DD', 'DD MMM YYYY'], sort_order: 3 },
  { key: 'time_format', group: 'localization', label: 'Time Format', type: 'select', description: 'Default time display format.', default_value: '24h', options: ['12h', '24h'], sort_order: 4 },
  { key: 'number_format', group: 'localization', label: 'Number Format', type: 'select', description: 'Number and currency formatting style.', default_value: 'en-IN', options: ['en-IN', 'en-US', 'en-GB', 'de-DE', 'fr-FR'], sort_order: 5 },
  { key: 'language', group: 'localization', label: 'Default Language', type: 'select', description: 'Default UI language (more languages coming soon).', default_value: 'en', options: ['en', 'hi'], sort_order: 6 },
  { key: 'fiscal_year_start', group: 'localization', label: 'Fiscal Year Start', type: 'string', description: 'Month and day when fiscal year starts (MM-DD format).', default_value: '04-01', validation: { pattern: '^(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])$' }, sort_order: 7 },

  // Lead Defaults
  { key: 'default_lead_source', group: 'leads', label: 'Default Lead Source', type: 'select', description: 'Default source for manually created leads.', default_value: 'Manual', options: ['Manual', 'Website', 'Referral', 'LinkedIn', 'Conference', 'Partner', 'Cold Outreach', 'Email', 'Phone'], sort_order: 1 },
  { key: 'default_lead_status', group: 'leads', label: 'Default Lead Status', type: 'select', description: 'Initial status for new leads.', default_value: 'New', options: ['New', 'Contacted', 'Qualified'], sort_order: 2 },
  { key: 'default_lead_priority', group: 'leads', label: 'Default Lead Priority', type: 'select', description: 'Initial priority for new leads.', default_value: 'Medium', options: ['Low', 'Medium', 'High', 'Urgent'], sort_order: 3 },
  { key: 'auto_assign_leads', group: 'leads', label: 'Auto-Assign New Leads', type: 'boolean', description: 'Automatically assign new leads to sales executives based on workload.', default_value: 'false', sort_order: 4 },
  { key: 'lead_assignment_strategy', group: 'leads', label: 'Assignment Strategy', type: 'select', description: 'Algorithm for auto-assigning leads.', default_value: 'round_robin', options: ['round_robin', 'least_loaded', 'by_territory', 'by_expertise'], sort_order: 5 },
  { key: 'duplicate_lead_check', group: 'leads', label: 'Duplicate Lead Detection', type: 'boolean', description: 'Block duplicate leads by email/phone and reuse customer records on conversion.', default_value: 'true', sort_order: 6 },
  { key: 'lead_score_visible_to_all', group: 'leads', label: 'Show Lead Scores to All Roles', type: 'boolean', description: 'Allow Sales Executives to see lead scores (not just Admins/Managers).', default_value: 'false', sort_order: 7 },

  // Email Settings
  { key: 'email_tracking_enabled', group: 'email', label: 'Enable Email Open/Click Tracking', type: 'boolean', description: 'Track email opens and link clicks using invisible pixels.', default_value: 'true', sort_order: 1 },
  { key: 'email_tracking_domain', group: 'email', label: 'Custom Tracking Domain', type: 'string', description: 'Your branded domain for tracking links (e.g., track.yourcompany.com).', default_value: '', validation: { pattern: '^[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}$' }, sort_order: 2 },
  { key: 'default_email_signature', group: 'email', label: 'Default Email Signature', type: 'string', description: 'HTML signature appended to all outbound emails.', default_value: '', sort_order: 3 },
  { key: 'email_send_limit_daily', group: 'email', label: 'Daily Email Send Limit', type: 'number', description: 'Maximum outbound emails per user per day (0 = unlimited).', default_value: '200', validation: { min: 0, max: 5000 }, sort_order: 4 },
  { key: 'email_sequence_enabled', group: 'email', label: 'Enable Email Sequences', type: 'boolean', description: 'Allow creation and enrollment of automated email sequences.', default_value: 'true', sort_order: 5 },
  { key: 'email_unsubscribe_footer', group: 'email', label: 'Include Unsubscribe Footer', type: 'boolean', description: 'Automatically add unsubscribe link to marketing/sequence emails.', default_value: 'true', sort_order: 6 },
  { key: 'email_reply_to_address', group: 'email', label: 'Default Reply-To Address', type: 'string', description: 'Email address for replies (defaults to sender).', default_value: '', validation: { pattern: '^[^@]+@[^@]+\\.[^@]+$' }, sort_order: 7 },

  // Security Policies
  { key: 'require_invite_for_signup', group: 'security', label: 'Require Admin Invitation for Signup', type: 'boolean', description: 'Prevent external/unverified staff from self-assigning privileged CRM roles.', default_value: 'true', sort_order: 1 },
  { key: 'password_min_length', group: 'security', label: 'Minimum Password Length', type: 'number', description: 'Minimum characters for user passwords.', default_value: '8', validation: { min: 8, max: 32 }, sort_order: 2 },
  { key: 'password_require_uppercase', group: 'security', label: 'Require Uppercase', type: 'boolean', description: 'Enforce at least one uppercase letter in passwords.', default_value: 'true', sort_order: 3 },
  { key: 'password_require_lowercase', group: 'security', label: 'Require Lowercase', type: 'boolean', description: 'Enforce at least one lowercase letter in passwords.', default_value: 'true', sort_order: 4 },
  { key: 'password_require_number', group: 'security', label: 'Require Number', type: 'boolean', description: 'Enforce at least one digit in passwords.', default_value: 'true', sort_order: 5 },
  { key: 'password_require_symbol', group: 'security', label: 'Require Symbol', type: 'boolean', description: 'Enforce at least one special character in passwords.', default_value: 'true', sort_order: 6 },
  { key: 'password_expiry_days', group: 'security', label: 'Password Expiry (days)', type: 'number', description: 'Force password change after this many days (0 = never expire).', default_value: '90', validation: { min: 0, max: 365 }, sort_order: 7 },
  { key: 'session_timeout_minutes', group: 'security', label: 'Session Timeout (minutes)', type: 'number', description: 'Auto-logout after inactivity.', default_value: '480', validation: { min: 15, max: 1440 }, sort_order: 8 },
  { key: 'max_failed_login_attempts', group: 'security', label: 'Max Failed Login Attempts', type: 'number', description: 'Lock account after this many failed attempts.', default_value: '5', validation: { min: 3, max: 20 }, sort_order: 9 },
  { key: 'lockout_duration_minutes', group: 'security', label: 'Account Lockout Duration (minutes)', type: 'number', description: 'How long to lock account after max failed attempts.', default_value: '30', validation: { min: 5, max: 1440 }, sort_order: 10 },
  { key: 'two_factor_enabled', group: 'security', label: 'Enable Two-Factor Authentication', type: 'boolean', description: 'Allow users to enable 2FA (TOTP authenticator apps).', default_value: 'false', sort_order: 11 },
  { key: 'ip_whitelist', group: 'security', label: 'IP Whitelist (CIDR)', type: 'string', description: 'Comma-separated CIDR ranges allowed to access CRM (empty = all).', default_value: '', sort_order: 12 },

  // Notifications
  { key: 'email_notifications_enabled', group: 'notifications', label: 'Enable Email Notifications', type: 'boolean', description: 'Send email notifications for assignments, mentions, reminders.', default_value: 'true', sort_order: 1 },
  { key: 'in_app_notifications_enabled', group: 'notifications', label: 'Enable In-App Notifications', type: 'boolean', description: 'Show notification bell and toast messages in CRM.', default_value: 'true', sort_order: 2 },
  { key: 'notify_lead_assigned', group: 'notifications', label: 'Notify on Lead Assignment', type: 'boolean', description: 'Email + in-app when a lead is assigned to a user.', default_value: 'true', sort_order: 3 },
  { key: 'notify_lead_reassigned', group: 'notifications', label: 'Notify on Lead Reassignment', type: 'boolean', description: 'Email + in-app when a lead is reassigned.', default_value: 'true', sort_order: 4 },
  { key: 'notify_deal_stage_change', group: 'notifications', label: 'Notify on Deal Stage Change', type: 'boolean', description: 'Email + in-app when deal stage changes.', default_value: 'true', sort_order: 5 },
  { key: 'notify_followup_due', group: 'notifications', label: 'Notify on Follow-Up Due', type: 'boolean', description: 'Reminder when follow-up is due/overdue.', default_value: 'true', sort_order: 6 },
  { key: 'notify_mentions', group: 'notifications', label: 'Notify on @Mentions', type: 'boolean', description: 'Notify users when mentioned in notes/comments.', default_value: 'true', sort_order: 7 },
  { key: 'daily_digest_enabled', group: 'notifications', label: 'Daily Digest Email', type: 'boolean', description: 'Send morning summary of tasks, overdue items, pipeline.', default_value: 'false', sort_order: 8 },
  { key: 'daily_digest_time', group: 'notifications', label: 'Daily Digest Send Time', type: 'string', description: 'Time to send daily digest (HH:MM in server timezone).', default_value: '08:00', validation: { pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' }, sort_order: 9 },

  // TV Display
  { key: 'tv_display_title', group: 'tv', label: 'Office TV Display Title', type: 'string', description: 'Title shown on the office TV dashboard.', default_value: 'Sales Command Center', sort_order: 1 },
  { key: 'tv_refresh_seconds', group: 'tv', label: 'TV Auto-Refresh Interval (seconds)', type: 'number', description: 'How often the TV dashboard refreshes data.', default_value: '30', validation: { min: 10, max: 300 }, sort_order: 2 },
  { key: 'tv_show_leaderboard', group: 'tv', label: 'Show Leaderboard on TV', type: 'boolean', description: 'Display top performers on TV dashboard.', default_value: 'true', sort_order: 3 },
  { key: 'tv_show_pipeline', group: 'tv', label: 'Show Pipeline on TV', type: 'boolean', description: 'Display pipeline summary on TV dashboard.', default_value: 'true', sort_order: 4 },
  { key: 'tv_show_activities', group: 'tv', label: 'Show Activities on TV', type: 'boolean', description: 'Display upcoming/overdue activities on TV.', default_value: 'true', sort_order: 5 },
  { key: 'tv_theme', group: 'tv', label: 'TV Theme', type: 'select', description: 'Visual theme for TV dashboard.', default_value: 'dark', options: ['dark', 'light', 'auto'], sort_order: 6 },

  // API & Webhooks
  { key: 'api_rate_limit_per_minute', group: 'api', label: 'API Rate Limit (req/min)', type: 'number', description: 'Maximum API requests per minute per IP.', default_value: '120', validation: { min: 10, max: 1000 }, sort_order: 1 },
  { key: 'webhook_retry_attempts', group: 'api', label: 'Webhook Retry Attempts', type: 'number', description: 'How many times to retry failed webhook deliveries.', default_value: '3', validation: { min: 0, max: 10 }, sort_order: 2 },
  { key: 'webhook_timeout_seconds', group: 'api', label: 'Webhook Timeout (seconds)', type: 'number', description: 'Timeout for webhook HTTP requests.', default_value: '10', validation: { min: 5, max: 60 }, sort_order: 3 },
  { key: 'webhook_signing_secret', group: 'api', label: 'Webhook Signing Secret', type: 'password', description: 'Secret for verifying webhook signatures (HMAC-SHA256).', default_value: '', sort_order: 4, read_only: true },
  { key: 'cors_allowed_origins', group: 'api', label: 'Additional CORS Origins', type: 'string', description: 'Comma-separated additional origins for API access (besides main domain).', default_value: '', sort_order: 5 },

  // Custom Fields
  { key: 'custom_lead_fields', group: 'custom_fields', label: 'Custom Lead Fields', type: 'json', description: 'JSON array of custom field definitions for leads.', default_value: '[]', sort_order: 1 },
  { key: 'custom_deal_fields', group: 'custom_fields', label: 'Custom Deal Fields', type: 'json', description: 'JSON array of custom field definitions for deals.', default_value: '[]', sort_order: 2 },
  { key: 'custom_customer_fields', group: 'custom_fields', label: 'Custom Customer Fields', type: 'json', description: 'JSON array of custom field definitions for customers.', default_value: '[]', sort_order: 3 },
  { key: 'custom_activity_fields', group: 'custom_fields', label: 'Custom Activity Fields', type: 'json', description: 'JSON array of custom field definitions for activities.', default_value: '[]', sort_order: 4 },

  // Data Retention
  { key: 'audit_log_retention_days', group: 'data_retention', label: 'Audit Log Retention (days)', type: 'number', description: 'How long to keep audit logs before archival.', default_value: '365', validation: { min: 30, max: 2555 }, sort_order: 1 },
  { key: 'email_log_retention_days', group: 'data_retention', label: 'Email Log Retention (days)', type: 'number', description: 'How long to keep email logs.', default_value: '730', validation: { min: 30, max: 2555 }, sort_order: 2 },
  { key: 'activity_retention_days', group: 'data_retention', label: 'Activity Retention (days)', type: 'number', description: 'How long to keep completed/cancelled activities.', default_value: '1095', validation: { min: 30, max: 2555 }, sort_order: 3 },
  { key: 'deleted_record_retention_days', group: 'data_retention', label: 'Soft-Deleted Record Retention (days)', type: 'number', description: 'Days before permanently purging soft-deleted records.', default_value: '30', validation: { min: 1, max: 365 }, sort_order: 4 },
  { key: 'auto_archive_won_deals_days', group: 'data_retention', label: 'Auto-Archive Won Deals (days)', type: 'number', description: 'Archive deals after this many days in Closed Won (0 = never).', default_value: '365', validation: { min: 0, max: 2555 }, sort_order: 5 },
  { key: 'auto_archive_lost_deals_days', group: 'data_retention', label: 'Auto-Archive Lost Deals (days)', type: 'number', description: 'Archive deals after this many days in Closed Lost (0 = never).', default_value: '180', validation: { min: 0, max: 2555 }, sort_order: 6 },
];

// ======================== USER MANAGEMENT ========================

export const listAdminUsers = asyncHandler(async (_req, res) => {
  const [usersDocs, inviteDocs, historyDocs] = await Promise.all([
    User.find()
      .sort({ created_at: -1 })
      .populate('manager_id', 'first_name last_name')
      .lean(),
    Invitation.find()
      .sort({ created_at: -1 })
      .limit(30)
      .populate('invited_by', 'first_name last_name')
      .lean(),
    LoginHistory.find().sort({ created_at: -1 }).limit(30).lean(),
  ]);

  return sendSuccess(res, {
    users: usersDocs.map((u) => ({
      id: String(u._id),
      first_name: u.first_name,
      last_name: u.last_name,
      username: u.username || '',
      email: u.email,
      mobile: u.mobile || '',
      role: u.role,
      status: u.status,
      must_change_password: Boolean(u.must_change_password),
      welcome_email_status: u.welcome_email_status || 'not_sent',
      welcome_email_sent_at: u.welcome_email_sent_at || null,
      welcome_email_error: u.welcome_email_error || '',
      welcome_email_attempts: u.welcome_email_attempts || 0,
      manager_id: u.manager_id ? String(u.manager_id._id) : null,
      manager_name: u.manager_id ? `${u.manager_id.first_name} ${u.manager_id.last_name}` : null,
      department: u.department,
      designation: u.designation,
      avatar_color: u.avatar_color,
      last_login_at: u.last_login_at,
      created_at: u.created_at,
    })),
    invitations: inviteDocs.map((i) => ({
      ...i,
      id: String(i._id),
      _id: undefined,
      invited_by: i.invited_by ? String(i.invited_by._id) : null,
      invited_by_name: i.invited_by
        ? `${i.invited_by.first_name} ${i.invited_by.last_name}`
        : 'Admin',
    })),
    loginHistory: historyDocs.map((h) => ({
      ...h,
      id: String(h._id),
      _id: undefined,
    })),
  });
});

export const createAdminUser = asyncHandler(async (req, res) => {
  const d = req.body;
  const normalizedEmail = d.email.toLowerCase().trim();
  const normalizedUsername = deriveUsername(d.username, normalizedEmail);

  const dupEmail = await User.findOne({ email: normalizedEmail }).select('_id').lean();
  if (dupEmail) throw new AppError('A user with this email already exists.', 409);

  if (normalizedUsername) {
    const dupUsername = await User.findOne({ username: normalizedUsername }).select('_id').lean();
    if (dupUsername) {
      throw new AppError('This username is already assigned to another account.', 409);
    }
  }

  let temporaryPassword =
    d.password && String(d.password).trim().length >= 8
      ? String(d.password)
      : generateTemporaryPassword();

  try {
    const passwordHash = await hashPassword(temporaryPassword);

    const created = await User.create({
      first_name: d.first_name,
      last_name: d.last_name,
      username: normalizedUsername,
      email: normalizedEmail,
      mobile: d.mobile || '',
      password_hash: passwordHash,
      role: d.role,
      status: 'active',
      must_change_password: true,
      welcome_email_status: 'not_sent',
      department: d.department || 'Sales',
      designation: d.designation || d.role,
      manager_id: d.manager_id && mongoose.isValidObjectId(d.manager_id) ? d.manager_id : null,
      avatar_color: AVATAR_PALETTE[Math.floor(Math.random() * AVATAR_PALETTE.length)],
    });

    await writeAuditLog({
      userId: req.user._id,
      userName: `${req.user.first_name} ${req.user.last_name}`,
      userRole: req.user.role,
      action: 'CREATE_USER',
      module: 'User Management',
      recordId: created._id,
      newValue: {
        email: created.email,
        username: created.username,
        role: created.role,
        must_change_password: true,
      },
      ipAddress: req.ip || '',
    });

    let welcomeEmail = {
      sent: false,
      skipped: true,
      status: 'not_sent',
      mode: 'disabled',
    };

    if (d.send_welcome_email !== false) {
      welcomeEmail = await dispatchWelcomeEmailForUser({
        user: created,
        temporaryPassword,
        createdBy: req.user,
        isResend: false,
      });
    }

    await notifyAdminsCrmActivity({
      actor: req.user,
      excludeActor: true,
      eventType: 'USER_CREATED',
      title: `New User Created · ${created.first_name} ${created.last_name}`,
      message: `${req.user.first_name} ${req.user.last_name} created ${created.role} account for ${created.email}.`,
      type: 'info',
      entityType: 'user',
      entityId: created._id,
      metadata: {
        userId: String(created._id),
        email: created.email,
        role: created.role,
        action: 'User Created',
        timestamp: new Date().toISOString(),
      },
    });

    const refreshedUser = await User.findById(created._id).lean();
    const safeUser = refreshedUser
      ? {
          id: String(refreshedUser._id),
          first_name: refreshedUser.first_name,
          last_name: refreshedUser.last_name,
          username: refreshedUser.username || '',
          email: refreshedUser.email,
          mobile: refreshedUser.mobile || '',
          role: refreshedUser.role,
          status: refreshedUser.status,
          must_change_password: Boolean(refreshedUser.must_change_password),
          welcome_email_status: refreshedUser.welcome_email_status || 'not_sent',
          welcome_email_sent_at: refreshedUser.welcome_email_sent_at || null,
          welcome_email_error: refreshedUser.welcome_email_error || '',
          welcome_email_attempts: refreshedUser.welcome_email_attempts || 0,
          manager_id: refreshedUser.manager_id ? String(refreshedUser.manager_id) : null,
          department: refreshedUser.department,
          designation: refreshedUser.designation,
          avatar_color: refreshedUser.avatar_color,
          created_at: refreshedUser.created_at,
        }
      : created.toJSON();

    return sendSuccess(
      res,
      {
        ...safeUser,
        welcomeEmail,
      },
      { statusCode: 201 }
    );
  } finally {
    temporaryPassword = '';
  }
});

export const resendWelcomeEmail = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('Invalid user ID.', 400);
  }
  const user = await User.findById(req.params.id);
  if (!user) throw new AppError('User not found.', 404);
  if (user.status !== 'active') {
    throw new AppError('Welcome emails can only be resent to active accounts.', 400);
  }

  let freshTempPassword = generateTemporaryPassword();
  try {
    // Deliver FIRST, rotate only on proven delivery. Previously the password
    // was overwritten before dispatch: if the email failed (or Brevo was not
    // configured), the only hash in the DB belonged to a password nobody had
    // ever seen, silently locking the user out ("Invalid email or password").
    const welcomeEmail = await dispatchWelcomeEmailForUser({
      user,
      temporaryPassword: freshTempPassword,
      createdBy: req.user,
      isResend: true,
      forceResend: true,
    });

    let passwordRotated = false;
    if (welcomeEmail.sent) {
      user.password_hash = await hashPassword(freshTempPassword);
      user.must_change_password = true;
      await user.save();
      passwordRotated = true;

      await RefreshToken.updateMany(
        { user_id: user._id, revoked_at: null },
        { $set: { revoked_at: new Date() } }
      );
      disconnectUserSockets(user._id);
    } else {
      console.warn(
        `[Admin] welcome resend email not delivered; existing password left unchanged userId=${user._id} mode=${welcomeEmail.mode}`
      );
    }

    await writeAuditLog({
      userId: req.user._id,
      userName: `${req.user.first_name} ${req.user.last_name}`,
      userRole: req.user.role,
      action: 'RESEND_WELCOME_EMAIL',
      module: 'User Management',
      recordId: user._id,
      newValue: {
        email: user.email,
        welcome_email_status: welcomeEmail.status,
        mode: welcomeEmail.mode,
        password_rotated: passwordRotated,
      },
      ipAddress: req.ip || '',
    });

    const refreshed = await User.findById(user._id).lean();
    return sendSuccess(res, {
      user: {
        id: String(refreshed._id),
        welcome_email_status: refreshed.welcome_email_status,
        welcome_email_sent_at: refreshed.welcome_email_sent_at,
        welcome_email_error: refreshed.welcome_email_error || '',
        welcome_email_attempts: refreshed.welcome_email_attempts || 0,
        must_change_password: Boolean(refreshed.must_change_password),
      },
      welcomeEmail,
    });
  } finally {
    freshTempPassword = '';
  }
});

export const updateAdminUser = asyncHandler(async (req, res) => {
  const existing = await User.findById(req.params.id);
  if (!existing) throw new AppError('User not found.', 404);

  const b = req.body;
  if (
    String(existing._id) === req.user.id &&
    ((b.role && b.role !== 'Admin') || (b.status && b.status !== 'active'))
  ) {
    throw new AppError('You cannot demote or deactivate your own Admin account.', 400);
  }

  const prev = { role: existing.role, status: existing.status };
  if (b.role) existing.role = b.role;
  if (b.status) existing.status = b.status;
  if (b.department !== undefined) existing.department = b.department;
  if (b.designation !== undefined) existing.designation = b.designation;
  if (b.manager_id !== undefined) {
    existing.manager_id =
      b.manager_id && mongoose.isValidObjectId(b.manager_id) ? b.manager_id : null;
  }
  await existing.save();

  if (existing.status !== 'active') {
    await RefreshToken.updateMany(
      { user_id: existing._id, revoked_at: null },
      { $set: { revoked_at: new Date() } }
    );
    disconnectUserSockets(existing._id);
  } else if (prev.role !== existing.role) {
    await syncUserSocketRole(existing._id, prev.role, existing.role);
  }

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'UPDATE_USER',
    module: 'User Management',
    recordId: existing._id,
    previousValue: prev,
    newValue: { role: existing.role, status: existing.status },
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, existing.toJSON());
});

export const createInvitation = asyncHandler(async (req, res) => {
  const d = req.body;
  const token = `VNT-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

  const created = await Invitation.create({
    token,
    email: d.email.toLowerCase(),
    role: d.role,
    department: d.department || 'Sales',
    designation: d.designation || d.role,
    manager_id: d.manager_id && mongoose.isValidObjectId(d.manager_id) ? d.manager_id : null,
    invited_by: req.user._id,
    expires_at: expiresAt,
  });

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'CREATE_INVITATION',
    module: 'User Management',
    recordId: created._id,
    newValue: { email: created.email, role: created.role },
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, created.toJSON(), { statusCode: 201 });
});

// ======================== ROLES & PERMISSIONS ========================

export const getRolesMatrix = asyncHandler(async (_req, res) => {
  const matrix = await Promise.all(
    USER_ROLES.map(async (role) => ({
      role,
      permissions: await getRolePermissions(role),
    }))
  );
  return sendSuccess(res, { allPermissions: ALL_PERMISSIONS, matrix });
});

export const updateRolePermissions = asyncHandler(async (req, res) => {
  const role = req.params.role;
  if (!USER_ROLES.includes(role)) throw new AppError('Invalid role.', 400);

  const perms = req.body.permissions.filter((p) => ALL_PERMISSIONS.includes(p));
  if (role === 'Admin') {
    for (const essential of ADMIN_ESSENTIAL_PERMISSIONS) {
      if (!perms.includes(essential)) perms.push(essential);
    }
  }

  const prev = await getRolePermissions(role);
  await RolePermission.findOneAndUpdate(
    { role },
    { $set: { role, permissions: perms, updated_by: req.user._id } },
    { upsert: true, new: true }
  );

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'UPDATE_ROLE_PERMISSIONS',
    module: 'Roles & Permissions',
    recordId: role,
    previousValue: { count: prev.length },
    newValue: { count: perms.length },
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, { role, permissions: perms });
});

// ======================== AUDIT LOGS ========================

export const listAuditLogs = asyncHandler(async (req, res) => {
  const moduleFilter = String(req.query.module || '').trim();
  const search = String(req.query.search || '').trim();
  const query = {};

  if (moduleFilter && moduleFilter !== 'All') query.module = moduleFilter;
  if (search) {
    const regex = new RegExp(escapeRegex(search), 'i');
    query.$or = [
      { user_name: regex },
      { action: regex },
      { record_id: regex },
      { new_value: regex },
    ];
  }

  const [docs, modules] = await Promise.all([
    AuditLog.find(query).sort({ created_at: -1 }).limit(120).lean(),
    AuditLog.distinct('module'),
  ]);

  return sendSuccess(res, {
    items: docs.map((a) => ({ ...a, id: String(a._id), _id: undefined })),
    modules: modules.sort(),
  });
});

// ======================== CRM SETTINGS ========================

export const getCrmSettings = asyncHandler(async (_req, res) => {
  const docs = await CrmSetting.find().sort({ group: 1, sort_order: 1, key: 1 }).lean();
  const settings = {};
  const metadata = {};
  for (const d of docs) {
    settings[d.key] = d.value;
    metadata[d.key] = {
      group: d.group,
      type: d.type,
      label: d.label,
      description: d.description,
      default_value: d.default_value,
      validation: d.validation,
      options: d.options,
      sort_order: d.sort_order,
      requires_restart: d.requires_restart,
      read_only: d.read_only,
    };
  }
  // Also include settings definitions for keys not yet in DB
  for (const def of SETTINGS_DEFINITIONS) {
    if (!(def.key in settings)) {
      settings[def.key] = def.default_value;
      metadata[def.key] = {
        group: def.group,
        type: def.type,
        label: def.label,
        description: def.description,
        default_value: def.default_value,
        validation: def.validation,
        options: def.options,
        sort_order: def.sort_order,
        requires_restart: def.requires_restart,
        read_only: def.read_only,
      };
    }
  }
  return sendSuccess(res, { settings, metadata });
});

export const updateCrmSettings = asyncHandler(async (req, res) => {
  const incoming = req.body?.settings || {};
  const previousValues = {};
  const updatedKeys = [];

  // Get current values for audit log
  const currentDocs = await CrmSetting.find({ key: { $in: Object.keys(incoming) } }).lean();
  for (const d of currentDocs) {
    previousValues[d.key] = d.value;
  }

  for (const [key, value] of Object.entries(incoming)) {
    const def = SETTINGS_DEFINITIONS.find((d) => d.key === key);
    if (!def) continue; // Skip unknown settings
    if (def.read_only) continue; // Skip read-only settings

    // Validate value based on type
    let validatedValue = value;
    if (def.type === 'boolean') {
      validatedValue = value === true || value === 'true' || value === '1' ? 'true' : 'false';
    } else if (def.type === 'number') {
      const num = Number(value);
      if (isNaN(num)) {
        throw new AppError(`Invalid number value for ${key}`, 400);
      }
      if (def.validation?.min !== undefined && num < def.validation.min) {
        throw new AppError(`${def.label} must be at least ${def.validation.min}`, 400);
      }
      if (def.validation?.max !== undefined && num > def.validation.max) {
        throw new AppError(`${def.label} must be at most ${def.validation.max}`, 400);
      }
      validatedValue = String(num);
    } else if (def.type === 'json') {
      try {
        JSON.parse(value);
        validatedValue = value;
      } catch {
        throw new AppError(`${def.label} must be valid JSON`, 400);
      }
    } else if (def.type === 'select' || def.type === 'multiselect') {
      if (def.options && !def.options.includes(value)) {
        throw new AppError(`Invalid value for ${def.label}`, 400);
      }
      validatedValue = String(value).trim();
    } else if (def.type === 'password') {
      // For password fields, we store the value as-is (hashed elsewhere if needed)
      validatedValue = String(value);
    } else {
      validatedValue = String(value).trim();
      if (def.validation?.pattern) {
        const regex = new RegExp(def.validation.pattern);
        if (!regex.test(validatedValue)) {
          throw new AppError(`${def.label} format is invalid`, 400);
        }
      }
      if (def.validation?.max && validatedValue.length > def.validation.max) {
        throw new AppError(`${def.label} exceeds maximum length of ${def.validation.max}`, 400);
      }
    }

    await CrmSetting.findOneAndUpdate(
      { key },
      { $set: { key, value: validatedValue, updated_by: req.user._id } },
      { upsert: true }
    );
    updatedKeys.push(key);
  }

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'UPDATE_SETTINGS',
    module: 'CRM Settings',
    previousValue: previousValues,
    newValue: incoming,
    ipAddress: req.ip || '',
  });

  // Return updated settings with metadata
  const docs = await CrmSetting.find({ key: { $in: updatedKeys } }).lean();
  const settings = {};
  for (const d of docs) settings[d.key] = d.value;
  return sendSuccess(res, { settings, updated: updatedKeys });
});

// ======================== SETTINGS IMPORT/EXPORT ========================

export const exportCrmSettings = asyncHandler(async (_req, res) => {
  const docs = await CrmSetting.find().sort({ group: 1, sort_order: 1, key: 1 }).lean();
  const exportData = {
    version: 1,
    exported_at: new Date().toISOString(),
    settings: docs.map((d) => ({
      key: d.key,
      value: d.value,
      group: d.group,
      type: d.type,
      label: d.label,
      description: d.description,
      default_value: d.default_value,
      validation: d.validation,
      options: d.options,
      sort_order: d.sort_order,
      requires_restart: d.requires_restart,
      read_only: d.read_only,
    })),
  };
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="crm-settings-${new Date().toISOString().slice(0, 10)}.json"`);
  return res.send(JSON.stringify(exportData, null, 2));
});

export const importCrmSettings = asyncHandler(async (req, res) => {
  const importData = req.body;
  if (!importData?.settings || !Array.isArray(importData.settings)) {
    throw new AppError('Invalid import file format. Expected { settings: [...] }', 400);
  }

  const results = { imported: 0, skipped: 0, errors: [] };
  for (const setting of importData.settings) {
    if (!setting.key || !SETTINGS_DEFINITIONS.find((d) => d.key === setting.key)) {
      results.skipped += 1;
      results.errors.push(`Unknown setting key: ${setting.key}`);
      continue;
    }
    if (setting.read_only) {
      results.skipped += 1;
      results.errors.push(`Read-only setting skipped: ${setting.key}`);
      continue;
    }

    try {
      let value = setting.value;
      // Validate same as update
      const def = SETTINGS_DEFINITIONS.find((d) => d.key === setting.key);
      if (def.type === 'boolean') {
        value = value === true || value === 'true' || value === '1' ? 'true' : 'false';
      } else if (def.type === 'number') {
        const num = Number(value);
        if (isNaN(num)) throw new Error('Invalid number');
        if (def.validation?.min !== undefined && num < def.validation.min) throw new Error('Below minimum');
        if (def.validation?.max !== undefined && num > def.validation.max) throw new Error('Above maximum');
        value = String(num);
      } else if (def.type === 'json') {
        JSON.parse(value); // Validate
      } else if (def.type === 'select' || def.type === 'multiselect') {
        if (def.options && !def.options.includes(value)) throw new Error('Invalid option');
      }

      await CrmSetting.findOneAndUpdate(
        { key: setting.key },
        {
          $set: {
            key: setting.key,
            value,
            group: setting.group,
            type: setting.type,
            label: setting.label,
            description: setting.description,
            default_value: setting.default_value,
            validation: setting.validation,
            options: setting.options,
            sort_order: setting.sort_order,
            requires_restart: setting.requires_restart,
            read_only: setting.read_only,
            updated_by: req.user._id,
          },
        },
        { upsert: true }
      );
      results.imported += 1;
    } catch (err) {
      results.errors.push(`${setting.key}: ${err.message}`);
    }
  }

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'IMPORT_SETTINGS',
    module: 'CRM Settings',
    newValue: { imported: results.imported, errors: results.errors.length },
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, results);
});

// ======================== SETTINGS RESET ========================

export const resetCrmSettings = asyncHandler(async (req, res) => {
  const { keys } = req.body; // Optional array of keys to reset, or all if not provided

  let keysToReset;
  if (keys && Array.isArray(keys)) {
    keysToReset = keys.filter((k) => SETTINGS_DEFINITIONS.find((d) => d.key === k && !d.read_only));
  } else {
    keysToReset = SETTINGS_DEFINITIONS.filter((d) => !d.read_only).map((d) => d.key);
  }

  const previousValues = {};
  const currentDocs = await CrmSetting.find({ key: { $in: keysToReset } }).lean();
  for (const d of currentDocs) {
    previousValues[d.key] = d.value;
  }

  for (const key of keysToReset) {
    const def = SETTINGS_DEFINITIONS.find((d) => d.key === key);
    if (def) {
      await CrmSetting.findOneAndUpdate(
        { key },
        { $set: { key, value: def.default_value, updated_by: req.user._id } },
        { upsert: true }
      );
    }
  }

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'RESET_SETTINGS',
    module: 'CRM Settings',
    previousValue: previousValues,
    newValue: { reset_keys: keysToReset },
    ipAddress: req.ip || '',
  });

  const docs = await CrmSetting.find({ key: { $in: keysToReset } }).lean();
  const settings = {};
  for (const d of docs) settings[d.key] = d.value;
  return sendSuccess(res, { settings, reset: keysToReset });
});

// ======================== LEAD SCORING RULES ========================

export const listScoringRules = asyncHandler(async (_req, res) => {
  const [docs, config, summary] = await Promise.all([
    LeadScoringRule.find()
      .sort({ is_active: -1, points: -1, created_at: 1 })
      .populate('created_by', 'first_name last_name')
      .lean(),
    getScoringConfig(),
    getScoringSummary(),
  ]);

  return sendSuccess(res, {
    rules: docs.map((r) => ({
      ...r,
      id: String(r._id),
      _id: undefined,
      author_name: r.created_by ? `${r.created_by.first_name} ${r.created_by.last_name}` : 'System',
    })),
    config,
    summary,
  });
});

export const createScoringRule = asyncHandler(async (req, res) => {
  const d = req.body;
  if (!['is_empty', 'is_not_empty'].includes(d.operator) && !d.value) {
    throw new AppError('Provide a target value for the selected condition operator.', 400);
  }

  const rule = await LeadScoringRule.create({
    ...d,
    created_by: req.user._id,
  });

  const recalc = await recalculateAllLeads();

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'CREATE_SCORING_RULE',
    module: 'Lead Scoring',
    recordId: rule._id,
    newValue: { name: d.name, field: d.field, operator: d.operator, value: d.value, points: d.points },
    ipAddress: req.ip || '',
  });

  return sendSuccess(
    res,
    { rule: rule.toJSON(), summary: await getScoringSummary(), updatedCount: recalc.updatedCount },
    { statusCode: 201 }
  );
});

export const updateScoringRule = asyncHandler(async (req, res) => {
  const existing = await LeadScoringRule.findById(req.params.id);
  if (!existing) throw new AppError('Scoring rule not found.', 404);

  const prev = { name: existing.name, points: existing.points, is_active: existing.is_active };
  for (const field of ['name', 'category', 'field', 'operator', 'value', 'points', 'is_active', 'description']) {
    if (req.body[field] !== undefined) existing[field] = req.body[field];
  }

  if (!['is_empty', 'is_not_empty'].includes(existing.operator) && !existing.value) {
    throw new AppError('Provide a target value for the selected condition operator.', 400);
  }

  await existing.save();
  const recalc = await recalculateAllLeads();

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'UPDATE_SCORING_RULE',
    module: 'Lead Scoring',
    recordId: existing._id,
    previousValue: prev,
    newValue: { name: existing.name, points: existing.points, is_active: existing.is_active },
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, {
    rule: existing.toJSON(),
    summary: await getScoringSummary(),
    updatedCount: recalc.updatedCount,
  });
});

export const deleteScoringRule = asyncHandler(async (req, res) => {
  const existing = await LeadScoringRule.findById(req.params.id);
  if (!existing) throw new AppError('Scoring rule not found.', 404);

  await existing.deleteOne();
  const recalc = await recalculateAllLeads();

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'DELETE_SCORING_RULE',
    module: 'Lead Scoring',
    recordId: existing._id,
    previousValue: { name: existing.name, points: existing.points },
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, {
    deleted: true,
    summary: await getScoringSummary(),
    updatedCount: recalc.updatedCount,
  });
});

export const updateScoringConfig = asyncHandler(async (req, res) => {
  const d = req.body;
  const entries = [
    ['scoring_enabled', String(d.enabled)],
    ['scoring_urgent_threshold', String(d.urgentThreshold ?? 85)],
    ['scoring_hot_threshold', String(d.hotThreshold)],
    ['scoring_warm_threshold', String(d.warmThreshold)],
    ['scoring_auto_priority', String(d.autoSyncPriority)],
  ];

  if (d.emailEngagement) {
    entries.push(['scoring_email_engagement_config', JSON.stringify(d.emailEngagement)]);
  }
  if (d.dealSize) {
    entries.push(['scoring_deal_size_config', JSON.stringify(d.dealSize)]);
  }

  for (const [key, value] of entries) {
    await CrmSetting.findOneAndUpdate(
      { key },
      { $set: { key, value, updated_by: req.user._id } },
      { upsert: true }
    );
  }

  const recalc = await recalculateAllLeads();

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'UPDATE_SCORING_CONFIG',
    module: 'Lead Scoring',
    newValue: d,
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, {
    config: await getScoringConfig(),
    summary: await getScoringSummary(),
    updatedCount: recalc.updatedCount,
  });
});

export const triggerScoringRecalculation = asyncHandler(async (req, res) => {
  const recalc = await recalculateAllLeads();

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'RECALCULATE_LEAD_SCORES',
    module: 'Lead Scoring',
    newValue: recalc,
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, {
    ...recalc,
    summary: await getScoringSummary(),
  });
});

// ======================== LEAD SCORING IMPORT/EXPORT/BULK ========================

export const exportScoringRules = asyncHandler(async (_req, res) => {
  const docs = await LeadScoringRule.find()
    .sort({ is_active: -1, points: -1, created_at: 1 })
    .populate('created_by', 'first_name last_name')
    .lean();

  const exportData = {
    version: 1,
    exported_at: new Date().toISOString(),
    rules: docs.map((r) => ({
      name: r.name,
      category: r.category,
      field: r.field,
      operator: r.operator,
      value: r.value,
      points: r.points,
      is_active: r.is_active,
      description: r.description,
      // Don't export created_by, created_at, updated_at, _id
    })),
  };
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="scoring-rules-${new Date().toISOString().slice(0, 10)}.json"`);
  return res.send(JSON.stringify(exportData, null, 2));
});

export const importScoringRules = asyncHandler(async (req, res) => {
  const importData = req.body;
  if (!importData?.rules || !Array.isArray(importData.rules)) {
    throw new AppError('Invalid import file format. Expected { rules: [...] }', 400);
  }

  const results = { imported: 0, skipped: 0, errors: [] };
  for (const rule of importData.rules) {
    if (!rule.name || !rule.field || !rule.operator || rule.points === undefined) {
      results.skipped += 1;
      results.errors.push(`Invalid rule data: missing required fields`);
      continue;
    }
    if (!['is_empty', 'is_not_empty'].includes(rule.operator) && !rule.value) {
      results.skipped += 1;
      results.errors.push(`Rule "${rule.name}": target value required for operator`);
      continue;
    }

    try {
      await LeadScoringRule.create({
        ...rule,
        created_by: req.user._id,
      });
      results.imported += 1;
    } catch (err) {
      results.errors.push(`${rule.name}: ${err.message}`);
    }
  }

  if (results.imported > 0) {
    const recalc = await recalculateAllLeads();
    await writeAuditLog({
      userId: req.user._id,
      userName: `${req.user.first_name} ${req.user.last_name}`,
      userRole: req.user.role,
      action: 'IMPORT_SCORING_RULES',
      module: 'Lead Scoring',
      newValue: { imported: results.imported, errors: results.errors.length, updatedCount: recalc.updatedCount },
      ipAddress: req.ip || '',
    });
  }

  return sendSuccess(res, results);
});

export const bulkUpdateScoringRules = asyncHandler(async (req, res) => {
  const { ruleIds, updates } = req.body; // ruleIds: string[], updates: { is_active?: boolean }
  if (!ruleIds || !Array.isArray(ruleIds) || ruleIds.length === 0) {
    throw new AppError('ruleIds array is required.', 400);
  }
  if (!updates || typeof updates !== 'object') {
    throw new AppError('updates object is required.', 400);
  }

  const allowedUpdates = ['is_active'];
  const updateFields = {};
  for (const key of allowedUpdates) {
    if (updates[key] !== undefined) updateFields[key] = updates[key];
  }
  if (Object.keys(updateFields).length === 0) {
    throw new AppError('No valid update fields provided. Allowed: is_active', 400);
  }

  const rules = await LeadScoringRule.find({ _id: { $in: ruleIds } });
  const previousValues = {};
  for (const rule of rules) {
    previousValues[String(rule._id)] = { name: rule.name, ...updateFields };
    Object.assign(rule, updateFields);
    await rule.save();
  }

  const recalc = await recalculateAllLeads();

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'BULK_UPDATE_SCORING_RULES',
    module: 'Lead Scoring',
    previousValue: previousValues,
    newValue: { updated_count: rules.length, updates: updateFields, updatedCount: recalc.updatedCount },
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, {
    updated: rules.length,
    summary: await getScoringSummary(),
    updatedCount: recalc.updatedCount,
  });
});

export const duplicateScoringRule = asyncHandler(async (req, res) => {
  const existing = await LeadScoringRule.findById(req.params.id);
  if (!existing) throw new AppError('Scoring rule not found.', 404);

  const duplicated = await LeadScoringRule.create({
    name: `${existing.name} (Copy)`,
    category: existing.category,
    field: existing.field,
    operator: existing.operator,
    value: existing.value,
    points: existing.points,
    is_active: false, // Start as inactive
    description: existing.description,
    created_by: req.user._id,
  });

  const recalc = await recalculateAllLeads();

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'DUPLICATE_SCORING_RULE',
    module: 'Lead Scoring',
    recordId: duplicated._id,
    previousValue: { source_rule_id: String(existing._id) },
    newValue: { name: duplicated.name },
    ipAddress: req.ip || '',
  });

  return sendSuccess(res, {
    rule: duplicated.toJSON(),
    summary: await getScoringSummary(),
    updatedCount: recalc.updatedCount,
  }, { statusCode: 201 });
});
