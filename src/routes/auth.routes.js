import { Router } from 'express';
import {
  changePassword,
  forgotPassword,
  getMe,
  login,
  logout,
  refresh,
  register,
} from '../controllers/auth.controller.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import { authRateLimiter } from '../middleware/rateLimit.middleware.js';
import { validateRequest } from '../middleware/validate.middleware.js';
import {
  changePasswordSchema,
  forgotPasswordSchema,
  loginSchema,
  registerSchema,
} from '../validators/auth.validator.js';

export const authRouter = Router();

authRouter.post('/login', authRateLimiter, validateRequest(loginSchema), login);
authRouter.post('/register', authRateLimiter, validateRequest(registerSchema), register);
authRouter.post('/refresh', refresh);
authRouter.post('/logout', logout);
authRouter.post('/forgot-password', authRateLimiter, validateRequest(forgotPasswordSchema), forgotPassword);
authRouter.post('/change-password', requireAuth, validateRequest(changePasswordSchema), changePassword);
authRouter.get('/me', requireAuth, getMe);
