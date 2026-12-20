import { env } from '../config/env.js';
import { Employee, Invitation, LoginHistory, RefreshToken, User } from '../models/index.js';
import { getRolePermissions } from '../middleware/auth.middleware.js';
import { writeAuditLog } from '../services/audit.service.js';
import { sendSuccess } from '../utils/apiResponse.js';
import { AppError } from '../utils/AppError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import {
  clearRefreshCookie,
  hashPassword,
  hashToken,
  setRefreshCookie,
  signAccessToken,
  signRefreshToken,
  verifyPassword,
  verifyRefreshToken,
} from '../utils/jwt.js';

const AVATAR_PALETTE = ['#635BDB', '#0EA5E9', '#10B981', '#F59E0B', '#8B5CF6', '#EC4899'];

function serializeSafeUser(userDoc, permissions) {
  return {
    id: String(userDoc._id || userDoc.id),
    first_name: userDoc.first_name,
    last_name: userDoc.last_name,
    username: userDoc.username || '',
    email: userDoc.email,
    mobile: userDoc.mobile || '',
    role: userDoc.role,
    status: userDoc.status,
    must_change_password: Boolean(userDoc.must_change_password),
    manager_id: userDoc.manager_id ? String(userDoc.manager_id) : null,
    department: userDoc.department || '',
    designation: userDoc.designation || '',
    avatar_color: userDoc.avatar_color || '#635BDB',
    permissions,
  };
}

export const login = asyncHandler(async (req, res) => {
  const { email, password } = req.body;
  const normalizedEmail = email.toLowerCase();
  const ip = req.ip || '';
  const ua = String(req.headers['user-agent'] || '').slice(0, 200);

  const user = await User.findOne({ email: normalizedEmail }).select('+password_hash');

  if (!user || !(await verifyPassword(password, user.password_hash))) {
    await LoginHistory.create({
      user_id: user?._id || null,
      email: normalizedEmail,
      status: 'failed',
      ip_address: ip,
      user_agent: ua,
    });
    throw new AppError('Invalid email or password.', 401);
  }

  if (user.status === 'pending') {
    throw new AppError(
      'Your account is pending Admin approval. Please contact your CRM administrator.',
      403
    );
  }

  if (user.status !== 'active') {
    throw new AppError(
      'Your account has been deactivated. Please contact your CRM administrator.',
      403
    );
  }

  const accessToken = signAccessToken(user);
  const refreshToken = signRefreshToken(user);

  await RefreshToken.create({
    user_id: user._id,
    token_hash: hashToken(refreshToken),
    expires_at: new Date(Date.now() + env.refreshCookieMaxAgeMs),
    user_agent: ua,
  });

  user.last_login_at = new Date();
  await user.save();

  await LoginHistory.create({
    user_id: user._id,
    email: user.email,
    status: 'success',
    ip_address: ip,
    user_agent: ua,
  });

  await writeAuditLog({
    userId: user._id,
    userName: `${user.first_name} ${user.last_name}`,
    userRole: user.role,
    action: 'LOGIN',
    module: 'Authentication',
    recordId: user._id,
    ipAddress: ip,
  });

  setRefreshCookie(req, res, refreshToken);
  const permissions = await getRolePermissions(user.role);

  return sendSuccess(res, {
    accessToken,
    user: serializeSafeUser(user, permissions),
  });
});

export const register = asyncHandler(async (req, res) => {
  const { firstName, lastName, email, mobile, password, inviteToken, website } = req.body;
  if (website && website.length > 0) {
    throw new AppError('Unable to process registration request.', 400);
  }
  const normalizedEmail = email.toLowerCase();

  const existing = await User.findOne({ email: normalizedEmail }).select('_id').lean();
  if (existing) {
    throw new AppError('An internal account with this email already exists.', 409);
  }

  // Default to unprivileged pending Sales Executive unless backed by a valid Admin invitation
  let assignedRole = 'Sales Executive';
  let status = 'pending';
  let department = 'Sales';
  let designation = 'Sales Executive';
  let managerId = null;

  if (inviteToken) {
    const invite = await Invitation.findOne({ token: inviteToken, used_at: null });
    if (!invite) {
      throw new AppError('Invitation token is invalid or has already been used.', 400);
    }
    if (invite.expires_at.getTime() < Date.now()) {
      throw new AppError('Invitation token has expired. Ask your Admin for a new invite.', 400);
    }
    if (invite.email.toLowerCase() !== normalizedEmail) {
      throw new AppError(
        'This invitation token is issued for a different company email address.',
        400
      );
    }

    assignedRole = invite.role;
    department = invite.department || 'Sales';
    designation = invite.designation || invite.role;
    managerId = invite.manager_id || null;
    status = 'active';

    invite.used_at = new Date();
    await invite.save();
  }

  const avatarColor = AVATAR_PALETTE[Math.floor(Math.random() * AVATAR_PALETTE.length)];
  const created = await User.create({
    first_name: firstName,
    last_name: lastName,
    email: normalizedEmail,
    mobile: mobile || '',
    password_hash: await hashPassword(password),
    role: assignedRole,
    status,
    manager_id: managerId,
    department,
    designation,
    avatar_color: avatarColor,
  });

  await writeAuditLog({
    userId: created._id,
    userName: `${firstName} ${lastName}`,
    userRole: assignedRole,
    action: inviteToken ? 'INVITE_REGISTER' : 'REQUEST_ACCESS',
    module: 'Authentication',
    recordId: created._id,
    newValue: { email: normalizedEmail, role: assignedRole, status },
    ipAddress: req.ip || '',
  });

  return sendSuccess(
    res,
    {
      pendingApproval: status === 'pending',
      message:
        status === 'pending'
          ? 'Access request submitted. An Admin must approve your account and assign your role before sign-in.'
          : `Account activated as ${assignedRole}. You can now sign in.`,
    },
    { statusCode: 201 }
  );
});

export const refresh = asyncHandler(async (req, res) => {
  if (req.headers['x-requested-with'] !== 'VantageCRM') {
    throw new AppError('Missing required CSRF verification header.', 403);
  }

  const rawCookie = req.cookies?.vantage_refresh;
  if (!rawCookie) {
    throw new AppError('No active session.', 401);
  }

  const decoded = verifyRefreshToken(rawCookie);
  if (!decoded?.sub) {
    clearRefreshCookie(req, res);
    throw new AppError('Refresh token invalid or expired.', 401);
  }

  const tokenHash = hashToken(rawCookie);
  const stored = await RefreshToken.findOne({ token_hash: tokenHash, revoked_at: null });
  if (!stored || stored.expires_at.getTime() < Date.now()) {
    clearRefreshCookie(req, res);
    throw new AppError('Session revoked or expired.', 401);
  }

  const user = await User.findById(decoded.sub);
  if (!user || user.status !== 'active') {
    clearRefreshCookie(req, res);
    throw new AppError('Account unavailable.', 403);
  }

  // Rotate refresh token
  stored.revoked_at = new Date();
  await stored.save();

  const newAccess = signAccessToken(user);
  const newRefresh = signRefreshToken(user);

  await RefreshToken.create({
    user_id: user._id,
    token_hash: hashToken(newRefresh),
    expires_at: new Date(Date.now() + env.refreshCookieMaxAgeMs),
    user_agent: String(req.headers['user-agent'] || '').slice(0, 200),
  });

  setRefreshCookie(req, res, newRefresh);
  const permissions = await getRolePermissions(user.role);

  return sendSuccess(res, {
    accessToken: newAccess,
    user: serializeSafeUser(user, permissions),
  });
});

export const logout = asyncHandler(async (req, res) => {
  if (req.headers['x-requested-with'] !== 'VantageCRM') {
    throw new AppError('Missing required CSRF verification header.', 403);
  }

  const rawCookie = req.cookies?.vantage_refresh;
  if (rawCookie) {
    await RefreshToken.updateOne(
      { token_hash: hashToken(rawCookie) },
      { $set: { revoked_at: new Date() } }
    );
  }

  clearRefreshCookie(req, res);
  return sendSuccess(res, { loggedOut: true });
});

export const forgotPassword = asyncHandler(async (req, res) => {
  if (req.body?.website && String(req.body.website).trim().length > 0) {
    throw new AppError('Unable to process password reset request.', 400);
  }
  // Neutral response prevents account enumeration
  return sendSuccess(res, {
    message:
      'If an active internal account exists for this email, a password reset instruction has been logged with IT Administration.',
  });
});

export const changePassword = asyncHandler(async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (currentPassword === newPassword) {
    throw new AppError('New password must be different from your current password.', 400);
  }

  const user = await User.findById(req.user.id).select('+password_hash');

  if (!user || !(await verifyPassword(currentPassword, user.password_hash))) {
    throw new AppError('Current password is incorrect.', 400);
  }

  user.password_hash = await hashPassword(newPassword);
  user.must_change_password = false;
  user.password_changed_at = new Date();
  await user.save();

  await RefreshToken.updateMany(
    { user_id: user._id, revoked_at: null },
    { $set: { revoked_at: new Date() } }
  );

  const newAccessToken = signAccessToken(user);
  const newRefreshToken = signRefreshToken(user);
  await RefreshToken.create({
    user_id: user._id,
    token_hash: hashToken(newRefreshToken),
    expires_at: new Date(Date.now() + env.refreshCookieMaxAgeMs),
    user_agent: String(req.headers['user-agent'] || '').slice(0, 200),
  });
  setRefreshCookie(req, res, newRefreshToken);

  await writeAuditLog({
    userId: user._id,
    userName: `${user.first_name} ${user.last_name}`,
    userRole: user.role,
    action: 'CHANGE_PASSWORD',
    module: 'Authentication',
    recordId: user._id,
    ipAddress: req.ip || '',
  });

  const permissions = await getRolePermissions(user.role);
  return sendSuccess(res, {
    message: 'Password updated successfully.',
    accessToken: newAccessToken,
    user: serializeSafeUser(user, permissions),
  });
});

export const getMe = asyncHandler(async (req, res) => {
  let userDocs = [];

  if (req.user.role === 'Admin') {
    userDocs = await User.find({
      status: 'active',
      role: { $in: ['Admin', 'Manager', 'Sales Executive'] },
    })
      .sort({ first_name: 1 })
      .select('first_name last_name email role status department designation manager_id avatar_color')
      .lean();
  } else if (req.user.role === 'HR' && req.user.permissions.includes('leads:assign')) {
    userDocs = await User.find({
      status: 'active',
      role: 'Sales Executive',
    })
      .sort({ first_name: 1 })
      .select('first_name last_name email role status department designation manager_id avatar_color')
      .lean();
  } else if (req.user.role === 'Manager') {
    userDocs = await User.find({
      status: 'active',
      $or: [{ _id: req.user._id }, { manager_id: req.user._id }],
    })
      .sort({ first_name: 1 })
      .select('first_name last_name email role status department designation manager_id avatar_color')
      .lean();
  } else if (req.user.role === 'Sales Executive') {
    userDocs = [
      {
        _id: req.user._id,
        first_name: req.user.first_name,
        last_name: req.user.last_name,
        email: req.user.email,
        role: req.user.role,
        status: req.user.status,
        department: req.user.department,
        designation: req.user.designation,
        manager_id: req.user.manager_id,
        avatar_color: req.user.avatar_color,
      },
    ];
  }

  const empDocs =
    userDocs.length > 0
      ? await Employee.find({
          $or: [
            { user_id: { $in: userDocs.map((u) => u._id) } },
            { email: { $in: userDocs.map((u) => String(u.email || '').toLowerCase()).filter(Boolean) } },
          ],
        })
          .select('employee_code user_id email department designation employment_status')
          .lean()
      : [];

  const empByUserId = new Map();
  const empByEmail = new Map();
  for (const emp of empDocs) {
    if (emp.user_id) empByUserId.set(String(emp.user_id), emp);
    if (emp.email) empByEmail.set(String(emp.email).toLowerCase(), emp);
  }

  const assignableUsers = userDocs
    .map((u) => {
      const emp =
        empByUserId.get(String(u._id)) ||
        empByEmail.get(String(u.email || '').toLowerCase()) ||
        null;
      return {
        id: String(u._id),
        employee_id: emp ? String(emp._id) : null,
        employee_code: emp?.employee_code || `EMP-${String(u._id).slice(-4).toUpperCase()}`,
        first_name: u.first_name,
        last_name: u.last_name,
        email: u.email || '',
        role: u.role,
        department: emp?.department || u.department || 'Sales',
        designation: emp?.designation || u.designation || u.role,
        status: u.status || 'active',
        employment_status: emp?.employment_status || 'Active',
        manager_id: u.manager_id ? String(u.manager_id) : null,
        avatar_color: u.avatar_color || '#635BDB',
      };
    })
    .filter((u) => u.employment_status !== 'Inactive');

  return sendSuccess(res, {
    user: serializeSafeUser(req.user, req.user.permissions),
    assignableUsers,
  });
});
