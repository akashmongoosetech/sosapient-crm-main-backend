import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import morgan from 'morgan';
import path from 'path';
import { env } from './config/env.js';
import { globalErrorHandler, notFoundHandler } from './middleware/error.middleware.js';
import { apiRateLimiter } from './middleware/rateLimit.middleware.js';
import { noSqlSanitizeMiddleware } from './middleware/sanitize.middleware.js';
import { apiV1Router } from './routes/index.js';
import { AppError } from './utils/AppError.js';

function isSameHostOrigin(origin, req) {
  try {
    const parsed = new URL(origin);
    const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    return Boolean(reqHost && parsed.host.toLowerCase() === reqHost);
  } catch {
    return false;
  }
}

export function createApp(options = {}) {
  const { embeddedPreview = false, skipApiErrorHandler = false } = options;
  const app = express();

  app.set('trust proxy', 1);

  // Enforce HTTPS redirect behind production reverse proxies (exempting localhost and health checks)
  if (env.isProduction) {
    app.use((req, res, next) => {
      const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
      const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
      const isLocal = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host);
      if (proto === 'http' && host && !isLocal && req.path !== '/api/v1/health') {
        return res.redirect(301, `https://${host}${req.originalUrl}`);
      }
      return next();
    });
  }

  // Security headers (allow iframe embedding when running inside AI Studio preview)
  app.use(
    helmet(
      embeddedPreview
        ? {
            contentSecurityPolicy: false,
            frameguard: false,
            crossOriginEmbedderPolicy: false,
            crossOriginResourcePolicy: { policy: 'cross-origin' },
          }
        : {
            crossOriginResourcePolicy: { policy: 'cross-origin' },
          }
    )
  );

  // Strict CORS allowlist with same-host support and credentialed cookies
  app.use(
    cors((req, callback) => {
      const origin = req.headers.origin;
      const baseOptions = {
        credentials: true,
        methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
      };

      if (!origin || env.corsOrigins.includes(origin) || isSameHostOrigin(origin, req)) {
        return callback(null, { ...baseOptions, origin: true });
      }
      return callback(new AppError(`CORS policy blocked origin: ${origin}`, 403));
    })
  );

  // Request logging (silenced during automated tests)
  if (env.nodeEnv !== 'test') {
    app.use(morgan(env.isProduction ? 'combined' : 'dev'));
  }

  // Body & cookie parsing with strict payload limits
  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: true, limit: '2mb' }));
  app.use(cookieParser());

  // Serve uploaded profile pictures persistently (avatars survive restarts).
  app.use('/api/v1/uploads', express.static(path.resolve('uploads')));

  // Strip MongoDB operator injection payloads ($ / . / __proto__)
  app.use(noSqlSanitizeMiddleware);

  // Global API rate limiting
  app.use('/api/v1', apiRateLimiter, apiV1Router);

  // 404 for unknown API routes
  app.use('/api', notFoundHandler);

  if (!skipApiErrorHandler) {
    app.use(globalErrorHandler);
  }

  return app;
}
