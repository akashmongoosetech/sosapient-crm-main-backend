import { rateLimit } from 'express-rate-limit';
import { env } from '../config/env.js';

const ipKeyGenerator = (req) => req.ip || req.connection?.remoteAddress || '127.0.0.1';

export const apiRateLimiter = rateLimit({
  windowMs: env.rateLimitWindowMs,
  max: env.rateLimitMax,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: 'Too many requests from this IP. Please try again shortly.',
  },
});

export const authRateLimiter = rateLimit({
  windowMs: env.rateLimitWindowMs,
  max: env.authRateLimitMax,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: 'Too many authentication attempts. Please try again shortly.',
  },
});

export const publicFormRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: env.nodeEnv === 'test' ? 100 : 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: 'Too many form submissions from this IP. Please wait 15 minutes and try again.',
  },
});

export const aiRateLimiter = rateLimit({
  windowMs: env.ai.rateLimitWindowMs,
  max: env.nodeEnv === 'test' ? 200 : env.ai.rateLimitMaxRequests,
  keyGenerator: (req) => (req.user?.id ? `ai-user:${req.user.id}` : `ai-ip:${ipKeyGenerator(req.ip || '127.0.0.1')}`),
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: 'AI Assistant request limit reached. Please wait a few minutes and try again.',
  },
});

