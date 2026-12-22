import { User } from '../models/index.js';
import { sendSuccess } from '../utils/apiResponse.js';
import { AppError } from '../utils/AppError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { writeAuditLog } from '../services/audit.service.js';
import fs from 'fs';
import path from 'path';

const AVATAR_UPLOAD_DIR = path.resolve('uploads');

function avatarFilePath(avatarUrl) {
  if (!avatarUrl) return null;
  try {
    const parsed = new URL(avatarUrl);
    return path.join(AVATAR_UPLOAD_DIR, decodeURIComponent(parsed.pathname.split('/').pop()));
  } catch {
    return path.join(AVATAR_UPLOAD_DIR, path.basename(avatarUrl));
  }
}

function deleteFileIfExists(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // Best-effort cleanup; do not fail the request for cleanup errors.
  }
}

export const getProfile = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const user = await User.findById(userId);
  if (!user) throw new AppError('User not found.', 404);

  return sendSuccess(res, {
    message: 'Profile fetched successfully.',
    user: serializeSafeUserMinimal(user),
  });
});

export const updateProfile = asyncHandler(async (req, res) => {  const userId = req.user.id;
  const { firstName, lastName, email, mobile } = req.body;

  const user = await User.findById(userId);
  if (!user) throw new AppError('User not found.', 404);

  // Mass-assignment protection: only editable personal fields are touched.
  if (firstName !== undefined) user.first_name = firstName;
  if (lastName !== undefined) user.last_name = lastName;
  if (email !== undefined) {
    const normalized = String(email || '').trim().toLowerCase();
    if (normalized !== user.email) {
      const existing = await User.findOne({ email: normalized }).select('_id').lean();
      if (existing && String(existing._id) !== userId) {
        throw new AppError('An account with this email already exists.', 409);
      }
      user.email = normalized;
    }
  }
  if (mobile !== undefined) user.mobile = mobile;

  await user.save();

  await writeAuditLog({
    userId: user._id,
    userName: `${user.first_name} ${user.last_name}`,
    userRole: user.role,
    action: 'UPDATE_PROFILE',
    module: 'Profile',
    recordId: user._id,
    ipAddress: req.ip || '',
  }).catch(() => {});

  return sendSuccess(res, {
    message: 'Profile updated successfully.',
    user: serializeSafeUserMinimal(user),
  });
});

export const uploadProfilePicture = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  if (!req.file) throw new AppError('No profile picture file provided.', 400);

  const user = await User.findById(userId);
  if (!user) throw new AppError('User not found.', 404);

  // Delete previous user avatar (never delete shared defaults or others' files).
  if (user.avatar_url) {
    deleteFileIfExists(avatarFilePath(user.avatar_url));
  }

  // Build the persistent public URL for the uploaded avatar.
  const avatarUrl = `/api/v1/uploads/${path.basename(req.file.path)}`;
  user.avatar_url = avatarUrl;
  await user.save();

  await writeAuditLog({
    userId: user._id,
    userName: `${user.first_name} ${user.last_name}`,
    userRole: user.role,
    action: 'UPLOAD_PROFILE_PICTURE',
    module: 'Profile',
    recordId: user._id,
    ipAddress: req.ip || '',
  }).catch(() => {});

  return sendSuccess(res, {
    message: 'Profile picture uploaded successfully.',
    user: serializeSafeUserMinimal(user),
    avatarUrl,
  });
});

export const removeProfilePicture = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const user = await User.findById(userId);
  if (!user) throw new AppError('User not found.', 404);

  if (user.avatar_url) {
    deleteFileIfExists(avatarFilePath(user.avatar_url));
    user.avatar_url = '';
    await user.save();

    await writeAuditLog({
      userId: user._id,
      userName: `${user.first_name} ${user.last_name}`,
      userRole: user.role,
      action: 'REMOVE_PROFILE_PICTURE',
      module: 'Profile',
      recordId: user._id,
      ipAddress: req.ip || '',
    }).catch(() => {});
  }

  return sendSuccess(res, {
    message: 'Profile picture removed successfully.',
    user: serializeSafeUserMinimal(user),
    avatarUrl: '',
  });
});

function serializeSafeUserMinimal(userDoc) {
  return {
    id: String(userDoc._id || userDoc.id),
    first_name: userDoc.first_name,
    last_name: userDoc.last_name,
    email: userDoc.email,
    mobile: userDoc.mobile || '',
    role: userDoc.role,
    status: userDoc.status,
    avatar_color: userDoc.avatar_color || '#635BDB',
    avatar_url: userDoc.avatar_url || '',
    updated_at: userDoc.updated_at,
  };
}
