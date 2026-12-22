import { Router } from 'express';
import {
  updateProfile,
  uploadProfilePicture,
  removeProfilePicture,
  getProfile,
} from '../controllers/profile.controller.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import { handleMulterError, uploadProfilePicture as uploadAvatar } from '../middleware/upload.middleware.js';
import { validateRequest } from '../middleware/validate.middleware.js';
import { updateProfileSchema } from '../validators/profile.validator.js';

export const profileRouter = Router();

// All profile routes require an authenticated session. User identity is derived
// from the JWT (req.user) — never from a client-supplied user ID.
profileRouter.get('/me', requireAuth, getProfile);
profileRouter.put('/me', requireAuth, validateRequest(updateProfileSchema), updateProfile);
profileRouter.post(
  '/me/profile-picture',
  requireAuth,
  uploadAvatar,
  handleMulterError,
  uploadProfilePicture
);
profileRouter.delete('/me/profile-picture', requireAuth, removeProfilePicture);
