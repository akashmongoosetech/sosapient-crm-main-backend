import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

dotenv.config();

const isProduction = process.env.NODE_ENV === 'production';
const isTest = process.env.NODE_ENV === 'test';

// Development-only JWT secrets: generated once with strong randomness and
// persisted to a gitignored local file so local restarts keep sessions valid
// without any predictable hardcoded secret in source code.
const DEV_SECRETS_PATH = path.join(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'),
  '.dev-secrets.json'
);

function loadOrCreateDevSecret(envKey) {
  try {
    const existing = JSON.parse(fs.readFileSync(DEV_SECRETS_PATH, 'utf8'));
    if (typeof existing?.[envKey] === 'string' && existing[envKey].length >= 16) {
      return existing[envKey];
    }
  } catch {
    // No readable dev-secrets file yet — create one below.
  }
  const generated = crypto.randomBytes(32).toString('hex');
  try {
    let store = {};
    try {
      store = JSON.parse(fs.readFileSync(DEV_SECRETS_PATH, 'utf8')) || {};
    } catch {
      store = {};
    }
    store[envKey] = generated;
    fs.writeFileSync(DEV_SECRETS_PATH, JSON.stringify(store, null, 2), { mode: 0o600 });
    console.warn(
      `[Sosapient CRM] ${envKey} not set; generated a strong local development secret and persisted it to .dev-secrets.json (gitignored). Set ${envKey} in .env for explicit control.`
    );
  } catch {
    console.warn(
      `[Sosapient CRM] ${envKey} not set and dev-secret persistence failed; using an ephemeral per-process development secret.`
    );
  }
  return generated;
}

function resolveSecret(envKey) {
  const value = process.env[envKey]?.trim();
  if (value && value.length >= 16) return value;
  if (isProduction) {
    // Fail fast: silently using an ephemeral signing key in production would
    // invalidate every session on each restart and mask misconfiguration.
    throw new Error(
      `[Sosapient CRM] Missing required configuration: ${envKey} must be set to a stable secret (>=16 chars) in the production environment. Refusing to start with an ephemeral JWT signing secret.`
    );
  }
  return loadOrCreateDevSecret(envKey);
}

const rawOrigins = [
  ...(process.env.CORS_ORIGINS || 'http://localhost:3000,http://localhost:5173')
    .split(',')
    .map((o) => o.trim()),
  process.env.APP_URL ? process.env.APP_URL.trim().replace(/\/$/, '') : '',
].filter(Boolean);

export const env = {
  nodeEnv: process.env.NODE_ENV || 'development',
  isProduction,
  isTest,
  port: Number(process.env.PORT) || 5000,
  explicitMongodbUri: process.env.MONGODB_URI?.trim() || '',
  mongodbUri: process.env.MONGODB_URI?.trim() || 'mongodb://127.0.0.1:27017/Sosapient_crm',
  siteUrl: process.env.SITE_URL?.trim().replace(/\/+$/, '') || '',
  indexNowKey: process.env.INDEXNOW_KEY?.trim() || '',
  disableEmbeddedMongo: process.env.DISABLE_EMBEDDED_MONGO === 'true',
  jwtAccessSecret: resolveSecret('JWT_ACCESS_SECRET'),
  jwtRefreshSecret: resolveSecret('JWT_REFRESH_SECRET'),
  passwordResetExpiresMs: (Number(process.env.PASSWORD_RESET_EXPIRES_MINUTES) || 60) * 60 * 1000,
  jwtAccessExpiresIn: process.env.JWT_ACCESS_EXPIRES_IN || '30m',
  jwtRefreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '7d',
  refreshCookieMaxAgeMs: 7 * 24 * 60 * 60 * 1000,
  corsOrigins: Array.from(new Set(rawOrigins)),
  rateLimitWindowMs: Number(process.env.RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000,
  rateLimitMax: Number(process.env.RATE_LIMIT_MAX) || 300,
  authRateLimitMax: Number(process.env.AUTH_RATE_LIMIT_MAX) || 40,
  brevo: {
    apiKey: process.env.BREVO_API_KEY?.trim() || '',
    senderEmail: process.env.BREVO_SENDER_EMAIL?.trim() || '',
    senderName: process.env.BREVO_SENDER_NAME?.trim() || 'Sosapient CRM',
  },
  company: {
    name: process.env.COMPANY_NAME?.trim() || 'Sosapient CRM',
    logoUrl: process.env.COMPANY_LOGO_URL?.trim() || '',
    website: process.env.COMPANY_WEBSITE?.trim() || 'https://sosapient.in',
    supportEmail:
      process.env.COMPANY_SUPPORT_EMAIL?.trim() ||
      process.env.EMAIL_FROM_ADDRESS?.trim() ||
      'sales@sosapient.in',
    phone: process.env.COMPANY_PHONE?.trim() || '',
    frontendUrl: (
      process.env.FRONTEND_URL?.trim() ||
      process.env.APP_URL?.trim() ||
      process.env.SITE_URL?.trim() ||
      'http://localhost:3000'
    ).replace(/\/+$/, ''),
  },
  maxUploadBytes: (Number(process.env.MAX_UPLOAD_MB) || 5) * 1024 * 1024,
  admin: {
    email: process.env.ADMIN_EMAIL?.trim() || '',
    password: process.env.ADMIN_PASSWORD?.trim() || '',
    emailName: process.env.ADMIN_EMAIL?.trim()?.split('@')[0] || 'admin',
  },
  ai: {
    enabled: process.env.AI_ENABLED !== 'false',
    provider: (process.env.AI_PROVIDER || 'gemini').trim().toLowerCase(),
    model: (process.env.AI_MODEL || 'gemini-4-hydrogen').trim(),
    openaiModel: (process.env.AI_OPENAI_MODEL || 'gpt-4o-mini').trim(),
    embeddingModel: (process.env.AI_EMBEDDING_MODEL || 'gemini-embedding-2').trim(),
    openaiEmbeddingModel: (process.env.AI_OPENAI_EMBEDDING_MODEL || 'text-embedding-3-small').trim(),
    geminiApiKey: process.env.GEMINI_API_KEY?.trim() || '',
    openaiApiKey: process.env.OPENAI_API_KEY?.trim() || '',
    maxContextTokens: Number(process.env.AI_MAX_CONTEXT_TOKENS) || 8000,
    maxOutputTokens: Number(process.env.AI_MAX_OUTPUT_TOKENS) || 1400,
    requestTimeoutMs: Number(process.env.AI_REQUEST_TIMEOUT) || 30000,
    vectorProvider: (process.env.VECTOR_PROVIDER || 'mongodb').trim().toLowerCase(),
    vectorIndexName: (process.env.VECTOR_INDEX_NAME || 'ai_knowledge_vector_index').trim(),
    maxResults: Number(process.env.AI_MAX_RESULTS) || 12,
    maxHistoryMessages: Number(process.env.AI_MAX_HISTORY_MESSAGES) || 10,
    rateLimitWindowMs: Number(process.env.AI_RATE_LIMIT_WINDOW) || 15 * 60 * 1000,
    rateLimitMaxRequests: Number(process.env.AI_RATE_LIMIT_MAX_REQUESTS) || 60,
  },
};

// Startup validation: in production, refuse to run against an implicit
// localhost database default — MONGODB_URI must be configured explicitly.
if (isProduction && !env.explicitMongodbUri) {
  throw new Error(
    '[Sosapient CRM] Missing required configuration: MONGODB_URI must be set in the production environment. Refusing to start.'
  );
}

