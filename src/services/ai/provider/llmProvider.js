import { env } from '../../../config/env.js';
import { AIUsageLog, CrmSetting } from '../../../models/index.js';
import {
  embedTextsWithGemini,
  generateStructuredJsonWithGemini,
  isGeminiConfigured,
  planToolCallsWithGemini,
  streamTextWithGemini,
} from './geminiProvider.js';
import {
  embedTextsWithOpenAi,
  generateStructuredJsonWithOpenAi,
  isOpenAiConfigured,
  planToolCallsWithOpenAi,
  streamTextWithOpenAi,
} from './openaiProvider.js';

const AI_CONFIG_KEY = 'ai_assistant_config';
const ALLOWED_PROVIDERS = ['gemini', 'openai'];
const ALLOWED_VECTOR_PROVIDERS = ['mongodb', 'mongodb_atlas'];

export const DEFAULT_AI_MODULES = {
  assistant: true,
  leadIntelligence: true,
  communications: true,
  naturalSearch: true,
  analyticsInsights: true,
  dailyBrief: true,
  automations: true,
  emailGenerator: true,
};

export const DEFAULT_AI_CONFIG = {
  enabled: env.ai.enabled,
  provider: ALLOWED_PROVIDERS.includes(env.ai.provider) ? env.ai.provider : 'gemini',
  model: env.ai.model || 'gemini-4-hydrogen',
  openaiModel: env.ai.openaiModel || 'gpt-4o-mini',
  embeddingModel: env.ai.embeddingModel || 'gemini-embedding-2',
  openaiEmbeddingModel: env.ai.openaiEmbeddingModel || 'text-embedding-3-small',
  vectorProvider: ALLOWED_VECTOR_PROVIDERS.includes(env.ai.vectorProvider)
    ? env.ai.vectorProvider
    : 'mongodb',
  maxResults: env.ai.maxResults,
  maxHistoryMessages: env.ai.maxHistoryMessages,
  allowWriteActions: true,
  dailyRequestLimit: 500,
  modules: { ...DEFAULT_AI_MODULES },
};

function sanitizeModules(rawModules, fallback = DEFAULT_AI_MODULES) {
  const next = { ...fallback };
  if (!rawModules || typeof rawModules !== 'object') return next;
  for (const key of Object.keys(DEFAULT_AI_MODULES)) {
    if (typeof rawModules[key] === 'boolean') {
      next[key] = rawModules[key];
    }
  }
  return next;
}

export async function getActiveAiConfig() {
  try {
    const setting = await CrmSetting.findOne({ key: AI_CONFIG_KEY }).lean();
    if (!setting?.value) {
      return { ...DEFAULT_AI_CONFIG, modules: { ...DEFAULT_AI_MODULES } };
    }
    const parsed = JSON.parse(setting.value);
    return {
      ...DEFAULT_AI_CONFIG,
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : DEFAULT_AI_CONFIG.enabled,
      provider: ALLOWED_PROVIDERS.includes(parsed.provider)
        ? parsed.provider
        : DEFAULT_AI_CONFIG.provider,
      model:
        typeof parsed.model === 'string' && parsed.model.trim()
          ? parsed.model.trim()
          : DEFAULT_AI_CONFIG.model,
      openaiModel:
        typeof parsed.openaiModel === 'string' && parsed.openaiModel.trim()
          ? parsed.openaiModel.trim()
          : DEFAULT_AI_CONFIG.openaiModel,
      embeddingModel:
        typeof parsed.embeddingModel === 'string' && parsed.embeddingModel.trim()
          ? parsed.embeddingModel.trim()
          : DEFAULT_AI_CONFIG.embeddingModel,
      openaiEmbeddingModel:
        typeof parsed.openaiEmbeddingModel === 'string' && parsed.openaiEmbeddingModel.trim()
          ? parsed.openaiEmbeddingModel.trim()
          : DEFAULT_AI_CONFIG.openaiEmbeddingModel,
      vectorProvider: ALLOWED_VECTOR_PROVIDERS.includes(parsed.vectorProvider)
        ? parsed.vectorProvider
        : DEFAULT_AI_CONFIG.vectorProvider,
      maxResults: Math.min(25, Math.max(3, Number(parsed.maxResults) || DEFAULT_AI_CONFIG.maxResults)),
      maxHistoryMessages: Math.min(
        20,
        Math.max(2, Number(parsed.maxHistoryMessages) || DEFAULT_AI_CONFIG.maxHistoryMessages)
      ),
      allowWriteActions:
        typeof parsed.allowWriteActions === 'boolean'
          ? parsed.allowWriteActions
          : DEFAULT_AI_CONFIG.allowWriteActions,
      dailyRequestLimit: Math.min(
        10000,
        Math.max(20, Number(parsed.dailyRequestLimit) || DEFAULT_AI_CONFIG.dailyRequestLimit)
      ),
      modules: sanitizeModules(parsed.modules, DEFAULT_AI_MODULES),
    };
  } catch {
    return { ...DEFAULT_AI_CONFIG, modules: { ...DEFAULT_AI_MODULES } };
  }
}

export async function saveAiConfig(updates, updatedBy = null) {
  const current = await getActiveAiConfig();
  const next = {
    ...current,
    ...(typeof updates.enabled === 'boolean' ? { enabled: updates.enabled } : {}),
    ...(ALLOWED_PROVIDERS.includes(updates.provider) ? { provider: updates.provider } : {}),
    ...(typeof updates.model === 'string' && updates.model.trim()
      ? { model: updates.model.trim().slice(0, 80) }
      : {}),
    ...(typeof updates.openaiModel === 'string' && updates.openaiModel.trim()
      ? { openaiModel: updates.openaiModel.trim().slice(0, 80) }
      : {}),
    ...(typeof updates.embeddingModel === 'string' && updates.embeddingModel.trim()
      ? { embeddingModel: updates.embeddingModel.trim().slice(0, 80) }
      : {}),
    ...(typeof updates.openaiEmbeddingModel === 'string' && updates.openaiEmbeddingModel.trim()
      ? { openaiEmbeddingModel: updates.openaiEmbeddingModel.trim().slice(0, 80) }
      : {}),
    ...(ALLOWED_VECTOR_PROVIDERS.includes(updates.vectorProvider)
      ? { vectorProvider: updates.vectorProvider }
      : {}),
    ...(updates.maxResults !== undefined
      ? { maxResults: Math.min(25, Math.max(3, Number(updates.maxResults) || current.maxResults)) }
      : {}),
    ...(updates.maxHistoryMessages !== undefined
      ? {
          maxHistoryMessages: Math.min(
            20,
            Math.max(2, Number(updates.maxHistoryMessages) || current.maxHistoryMessages)
          ),
        }
      : {}),
    ...(typeof updates.allowWriteActions === 'boolean'
      ? { allowWriteActions: updates.allowWriteActions }
      : {}),
    ...(updates.dailyRequestLimit !== undefined
      ? {
          dailyRequestLimit: Math.min(
            10000,
            Math.max(20, Number(updates.dailyRequestLimit) || current.dailyRequestLimit)
          ),
        }
      : {}),
    modules: sanitizeModules(updates.modules, current.modules || DEFAULT_AI_MODULES),
  };

  await CrmSetting.findOneAndUpdate(
    { key: AI_CONFIG_KEY },
    { value: JSON.stringify(next), updated_by: updatedBy || null },
    { upsert: true, returnDocument: 'after' }
  );

  return next;
}

export async function getProviderStatus() {
  const config = await getActiveAiConfig();
  const geminiConfigured = isGeminiConfigured();
  const openaiConfigured = isOpenAiConfigured();
  const activeConfigured = config.provider === 'openai' ? openaiConfigured : geminiConfigured;

  return {
    enabled: config.enabled,
    provider: config.provider,
    activeModel: config.provider === 'openai' ? config.openaiModel : config.model,
    activeEmbeddingModel:
      config.provider === 'openai' ? config.openaiEmbeddingModel : config.embeddingModel,
    vectorProvider: config.vectorProvider,
    vectorIndexName: env.ai.vectorIndexName,
    providersConfigured: { gemini: geminiConfigured, openai: openaiConfigured },
    ready: Boolean(config.enabled && activeConfigured),
    allowWriteActions: config.allowWriteActions,
    maxResults: config.maxResults,
    maxHistoryMessages: config.maxHistoryMessages,
    dailyRequestLimit: config.dailyRequestLimit,
    modules: config.modules,
  };
}

export async function assertAiModuleEnabled(moduleKey = null) {
  const config = await getActiveAiConfig();
  if (!config.enabled) {
    const err = new Error('AI capabilities are currently disabled by your CRM Administrator.');
    err.code = 'AI_DISABLED';
    err.statusCode = 503;
    throw err;
  }
  if (moduleKey && config.modules && config.modules[moduleKey] === false) {
    const err = new Error(
      `The AI "${moduleKey}" module is currently disabled in CRM Admin AI Settings.`
    );
    err.code = 'AI_MODULE_DISABLED';
    err.statusCode = 403;
    throw err;
  }

  // Enforce configurable daily request quota across workspace
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const todayCount = await AIUsageLog.countDocuments({
    created_at: { $gte: startOfDay },
    status: { $in: ['success', 'error', 'timeout'] },
  });
  if (todayCount >= (config.dailyRequestLimit || 500)) {
    const err = new Error(
      `Daily AI request limit (${config.dailyRequestLimit}) reached. Increase the limit in Admin AI Settings or try again tomorrow.`
    );
    err.code = 'AI_QUOTA_EXCEEDED';
    err.statusCode = 429;
    throw err;
  }

  const activeConfigured =
    config.provider === 'openai' ? isOpenAiConfigured() : isGeminiConfigured();
  return { config, activeConfigured };
}

export async function generateStructuredJson({
  systemInstruction,
  prompt,
  responseSchema,
  moduleKey = null,
  timeoutMs = env.ai.requestTimeoutMs,
}) {
  const { config } = await assertAiModuleEnabled(moduleKey);

  if (config.provider === 'openai') {
    const result = await generateStructuredJsonWithOpenAi({
      systemInstruction,
      prompt,
      model: config.openaiModel,
      timeoutMs,
    });
    return { ...result, provider: 'openai', model: config.openaiModel };
  }

  const result = await generateStructuredJsonWithGemini({
    systemInstruction,
    prompt,
    responseSchema,
    model: config.model,
    timeoutMs,
  });
  return { ...result, provider: 'gemini', model: config.model };
}

export async function logAiUsage({
  user,
  operation,
  intent = '',
  provider = '',
  model = '',
  toolsInvoked = [],
  usage = {},
  latencyMs = 0,
  status = 'success',
  errorMessage = '',
  conversationId = null,
}) {
  await AIUsageLog.create({
    userId: user?._id || null,
    userRole: user?.role || '',
    conversationId,
    operation,
    provider,
    model,
    intent,
    toolsInvoked,
    promptTokens: Number(usage?.promptTokens) || 0,
    completionTokens: Number(usage?.completionTokens) || 0,
    totalTokens: Number(usage?.totalTokens) || 0,
    latencyMs: Math.max(0, Math.round(Number(latencyMs) || 0)),
    status,
    errorMessage: String(errorMessage || '').slice(0, 500),
  }).catch(() => {});
}

export async function planWithTools({ systemInstruction, contents, functionDeclarations }) {
  const { config } = await assertAiModuleEnabled('assistant');

  if (config.provider === 'openai') {
    const result = await planToolCallsWithOpenAi({
      systemInstruction,
      contents,
      functionDeclarations,
      model: config.openaiModel,
    });
    return { ...result, provider: 'openai', model: config.openaiModel };
  }

  const result = await planToolCallsWithGemini({
    systemInstruction,
    contents,
    functionDeclarations,
    model: config.model,
  });
  return { ...result, provider: 'gemini', model: config.model };
}

export async function streamGroundedAnswer({ systemInstruction, contents, signal, onChunk }) {
  const { config } = await assertAiModuleEnabled('assistant');

  if (config.provider === 'openai') {
    const result = await streamTextWithOpenAi({
      systemInstruction,
      contents,
      model: config.openaiModel,
      signal,
      onChunk,
    });
    return { ...result, provider: 'openai', model: config.openaiModel };
  }

  const result = await streamTextWithGemini({
    systemInstruction,
    contents,
    model: config.model,
    signal,
    onChunk,
  });
  return { ...result, provider: 'gemini', model: config.model };
}

export async function embedTexts(texts) {
  const config = await getActiveAiConfig();
  if (config.provider === 'openai') {
    return embedTextsWithOpenAi({ texts, model: config.openaiEmbeddingModel });
  }
  return embedTextsWithGemini({ texts, model: config.embeddingModel });
}
