import { DEFAULT_ROLE_PERMISSIONS } from '../constants/rbac.js';
import { RolePermission } from '../models/RolePermission.js';
import { User } from '../models/User.js';
import { AppError } from '../utils/AppError.js';
import { verifyAccessToken } from '../utils/jwt.js';

export async function getRolePermissions(role) {
  const doc = await RolePermission.findOne({ role }).lean();
  if (doc && Array.isArray(doc.permissions)) {
    return doc.permissions;
  }
  return DEFAULT_ROLE_PERMISSIONS[role] || [];
}

export async function getTeamUserIds(managerId) {
  const reports = await User.find({ manager_id: managerId }).select('_id').lean();
  return [String(managerId), ...reports.map((r) => String(r._id))];
}

const PASSWORD_CHANGE_ALLOWED_PATHS = [
  '/api/v1/auth/change-password',
  '/api/v1/auth/me',
  '/api/v1/auth/logout',
  '/api/v1/auth/refresh',
  '/api/v1/health',
];

function isPasswordChangeExemptPath(originalUrl = '') {
  const pathOnly = String(originalUrl).split('?')[0].replace(/\/+$/, '') || '/';
  return PASSWORD_CHANGE_ALLOWED_PATHS.includes(pathOnly);
}

export async function requireAuth(req, _res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

    if (!token) {
      return next(new AppError('Authentication required.', 401));
    }

    const decoded = verifyAccessToken(token);
    if (!decoded?.sub) {
      return next(new AppError('Session expired or invalid token.', 401));
    }

    const user = await User.findById(decoded.sub).lean();
    if (!user || user.status !== 'active') {
      return next(new AppError('Account is inactive or not found.', 403));
    }

    const mustChangePassword = Boolean(user.must_change_password);
    if (mustChangePassword && !isPasswordChangeExemptPath(req.originalUrl || req.url)) {
      return next(
        new AppError(
          'Password change required on first login before accessing CRM resources.',
          403,
          { code: 'PASSWORD_CHANGE_REQUIRED' }
        )
      );
    }

    const permissions = await getRolePermissions(user.role);
    req.user = {
      id: String(user._id),
      _id: user._id,
      first_name: user.first_name,
      last_name: user.last_name,
      username: user.username || '',
      email: user.email,
      mobile: user.mobile || '',
      role: user.role,
      status: user.status,
      must_change_password: mustChangePassword,
      manager_id: user.manager_id ? String(user.manager_id) : null,
      department: user.department || '',
      designation: user.designation || '',
      avatar_color: user.avatar_color || '#635BDB',
      avatar_url: user.avatar_url || '',
      permissions,
    };

    return next();
  } catch (err) {
    return next(err);
  }
}

export function requirePermission(permission) {
  return (req, _res, next) => {
    if (!req.user) {
      return next(new AppError('Authentication required.', 401));
    }
    if (!req.user.permissions.includes(permission)) {
      return next(
        new AppError(`Access denied: missing permission (${permission}) for role ${req.user.role}.`, 403)
      );
    }
    return next();
  };
}

export function requireAnyPermission(...permissions) {
  return (req, _res, next) => {
    if (!req.user) {
      return next(new AppError('Authentication required.', 401));
    }
    const allowed = permissions.some((p) => req.user.permissions.includes(p));
    if (!allowed) {
      return next(
        new AppError(
          `Access denied: missing required permission (${permissions.join(' or ')}) for role ${req.user.role}.`,
          403
        )
      );
    }
    return next();
  };
}

export function requireRoles(...roles) {
  return (req, _res, next) => {
    if (!req.user) {
      return next(new AppError('Authentication required.', 401));
    }
    if (!roles.includes(req.user.role)) {
      return next(new AppError('Access denied for your role.', 403));
    }
    return next();
  };
}

export async function canAccessScopedRecord(user, record) {
  if (!user || !record) return false;
  if (user.role === 'Admin') return true;
  if (user.role === 'HR') return false;

  const assignedTo = record.assigned_to ? String(record.assigned_to._id || record.assigned_to) : null;
  const assignedManager = record.assigned_manager
    ? String(record.assigned_manager._id || record.assigned_manager)
    : null;
  const createdBy = record.created_by ? String(record.created_by._id || record.created_by) : null;

  if (user.role === 'Manager') {
    const teamIds = await getTeamUserIds(user.id);
    return (
      assignedManager === user.id ||
      (assignedTo !== null && teamIds.includes(assignedTo)) ||
      createdBy === user.id
    );
  }

  // Sales Executive: strict ownership by current assignee only
  return assignedTo === user.id;
}

export async function canAccessLeadRecord(user, lead) {
  if (!user || !lead) return false;
  if (user.role === 'Admin') return true;
  if (user.role === 'HR') {
    return (
      user.permissions.includes('leads:read') || user.permissions.includes('leads:assign')
    );
  }

  const assignedTo = lead.assigned_to ? String(lead.assigned_to._id || lead.assigned_to) : null;
  const assignedManager = lead.assigned_manager
    ? String(lead.assigned_manager._id || lead.assigned_manager)
    : null;
  const createdBy = lead.created_by ? String(lead.created_by._id || lead.created_by) : null;

  if (user.role === 'Manager') {
    const teamIds = await getTeamUserIds(user.id);
    return (
      assignedTo === null ||
      assignedManager === user.id ||
      teamIds.includes(assignedTo) ||
      createdBy === user.id
    );
  }

  // Sales Executive: strictly assigned leads only (never unassigned or other reps' leads)
  return assignedTo !== null && assignedTo === user.id;
}
