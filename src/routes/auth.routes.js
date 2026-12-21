import { Router } from 'express';
import {
  changePassword,
  forgotPassword,
  getMe,
  login,
  logout,
  refresh,
  register,
  resetPassword,
  validateResetToken,
} from '../controllers/auth.controller.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import { authRateLimiter } from '../middleware/rateLimit.middleware.js';
import { validateRequest } from '../middleware/validate.middleware.js';
import {
  changePasswordSchema,
  forgotPasswordSchema,
  loginSchema,
  registerSchema,
  resetPasswordSchema,
  validateResetTokenSchema,
} from '../validators/auth.validator.js';

export const authRouter = Router();

authRouter.post('/login', authRateLimiter, validateRequest(loginSchema), login);
authRouter.post('/register', authRateLimiter, validateRequest(registerSchema), register);
authRouter.post('/refresh', refresh);
authRouter.post('/logout', logout);
authRouter.post('/forgot-password', authRateLimiter, validateRequest(forgotPasswordSchema), forgotPassword);
authRouter.post('/validate-reset-token', authRateLimiter, validateRequest(validateResetTokenSchema), validateResetToken);
authRouter.post('/reset-password', authRateLimiter, validateRequest(resetPasswordSchema), resetPassword);
authRouter.post('/change-password', requireAuth, validateRequest(changePasswordSchema), changePassword);
authRouter.get('/me', requireAuth, getMe);
