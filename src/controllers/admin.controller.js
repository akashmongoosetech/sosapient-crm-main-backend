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
  const docs = await CrmSetting.find().sort({ key: 1 }).lean();
  const settings = {};
  for (const d of docs) settings[d.key] = d.value;
  return sendSuccess(res, { settings });
});

export const updateCrmSettings = asyncHandler(async (req, res) => {
  const incoming = req.body?.settings || {};
  for (const key of ALLOWED_SETTINGS_KEYS) {
    if (incoming[key] !== undefined) {
      await CrmSetting.findOneAndUpdate(
        { key },
        { $set: { key, value: String(incoming[key]).trim(), updated_by: req.user._id } },
        { upsert: true }
      );
    }
  }

  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'UPDATE_SETTINGS',
    module: 'CRM Settings',
    newValue: incoming,
    ipAddress: req.ip || '',
  });

  const docs = await CrmSetting.find().lean();
  const settings = {};
  for (const d of docs) settings[d.key] = d.value;
  return sendSuccess(res, { settings });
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
