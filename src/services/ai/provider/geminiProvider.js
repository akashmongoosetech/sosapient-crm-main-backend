import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import { env } from '../../../config/env.js';

function getGeminiApiKey() {
  return env.ai.geminiApiKey || '';
}

function createGeminiClient() {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    const err = new Error(
      'GEMINI_API_KEY is not configured on the server. Add GEMINI_API_KEY in your environment secrets to enable live Gemini AI responses.'
    );
    err.code = 'AI_KEY_MISSING';
    err.statusCode = 503;
    throw err;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: { 'User-Agent': 'aistudio-build' },
    },
  });
}

function isHydrogenFamily(model) {
  return String(model || '').toLowerCase().includes('gemini-4-hydrogen');
}

function normalizeGeminiError(error) {
  const msg = String(error?.message || error || 'Unknown Gemini API error');
  if (error?.code === 'AI_KEY_MISSING') return error;
  if (/429|RESOURCE_EXHAUSTED|quota|rate limit/i.test(msg)) {
    const err = new Error('Gemini API rate limit or quota reached. Please retry in a moment.');
    err.code = 'AI_RATE_LIMITED';
    err.statusCode = 429;
    return err;
  }
  if (/401|403|API_KEY_INVALID|permission/i.test(msg)) {
    const err = new Error('Gemini API authentication failed. Verify GEMINI_API_KEY on the server.');
    err.code = 'AI_AUTH_ERROR';
    err.statusCode = 503;
    return err;
  }
  if (/abort|timeout|timed out|ETIMEDOUT/i.test(msg)) {
    const err = new Error('AI response timed out. Please try a shorter or more specific CRM question.');
    err.code = 'AI_TIMEOUT';
    err.statusCode = 504;
    return err;
  }
  const err = new Error(`Gemini provider error: ${msg.slice(0, 260)}`);
  err.code = 'AI_PROVIDER_ERROR';
  err.statusCode = 502;
  return err;
}

export function isGeminiConfigured() {
  return Boolean(getGeminiApiKey());
}

export async function planToolCallsWithGemini({
  systemInstruction,
  contents,
  functionDeclarations = [],
  model = env.ai.model || 'gemini-3.8-flash',
  timeoutMs = env.ai.requestTimeoutMs,
}) {
  // Exponential-backoff retry: max 3 attempts, initial 1s backoff ×2 per retry.
  // Transient 503s from Google are accepted and resolved with retry.
  const MAX_ATTEMPTS = 3;
  const INITIAL_BACKOFF_MS = 1000;

  let lastError;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const ai = createGeminiClient();
    const controller = new AbortController();
    const timeoutTimer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const config = {
        systemInstruction,
        maxOutputTokens: 700,
      };

      if (isHydrogenFamily(model)) {
        config.thinkingConfig = { thinkingLevel: ThinkingLevel.LOW };
      }

      if (functionDeclarations.length > 0) {
        // Registry declarations are provider-neutral and also carry an
        // OpenAI-style `jsonSchema` field. The Gemini API rejects unknown
        // fields in function declarations ("Unknown name jsonSchema"), so map
        // explicitly to the SDK shape: prefer the Type-enum `parameters`, and
        // fall back to `parametersJsonSchema` for declarations that only
        // provide a raw JSON schema.
        config.tools = [
          {
            functionDeclarations: functionDeclarations.map((fn) => ({
              name: fn.name,
              description: fn.description || '',
              ...(fn.parameters
                ? { parameters: fn.parameters }
                : fn.jsonSchema
                  ? { parametersJsonSchema: fn.jsonSchema }
                  : {}),
            })),
          },
        ];
      }

      const response = await ai.models.generateContent({
        model,
        contents,
        config,
        signal: controller.signal,
      });

      const usageMeta = response?.usageMetadata || {};
      return {
        functionCalls: Array.isArray(response?.functionCalls) ? response.functionCalls : [],
        text: response?.text || '',
        usage: {
          promptTokens: Number(usageMeta.promptTokenCount) || 0,
          completionTokens: Number(usageMeta.candidatesTokenCount) || 0,
          totalTokens: Number(usageMeta.totalTokenCount) || 0,
        },
      };
    } catch (error) {
      lastError = error;
      // Clear the timeout so the next attempt starts fresh
      clearTimeout(timeoutTimer);

      // If the error was caused by an aborted timeout, treat as timeout — don't retry
      if (error?.code === 'AI_TIMEOUT') {
        throw error;
      }

      // If this was not the last attempt, wait before retrying
      if (attempt < MAX_ATTEMPTS - 1) {
        const backoffMs = INITIAL_BACKOFF_MS * 2 ** attempt;
        // Wait before retrying
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
      }
    } finally {
      clearTimeout(timeoutTimer);
    }
  }

  // All attempts exhausted — throw the last error (will be a 503 capacity error)
  throw lastError;
}

export async function streamTextWithGemini({
  systemInstruction,
  contents,
  model = env.ai.model || 'gemini-4-hydrogen',
  maxOutputTokens = env.ai.maxOutputTokens,
  timeoutMs = env.ai.requestTimeoutMs,
  signal,
  onChunk,
}) {
  const ai = createGeminiClient();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
  }, timeoutMs);

  try {
    const config = {
      systemInstruction,
      maxOutputTokens,
    };

    if (isHydrogenFamily(model)) {
      config.thinkingConfig = { thinkingLevel: ThinkingLevel.LOW };
    }

    const stream = await ai.models.generateContentStream({
      model,
      contents,
      config,
    });

    let fullText = '';
    let usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

    for await (const chunk of stream) {
      if (signal?.aborted) break;
      if (timedOut) {
        const timeoutErr = new Error('AI streaming timed out');
        timeoutErr.code = 'AI_TIMEOUT';
        throw timeoutErr;
      }
      const delta = chunk?.text || '';
      if (delta) {
        fullText += delta;
        if (typeof onChunk === 'function') onChunk(delta);
      }
      if (chunk?.usageMetadata) {
        usage = {
          promptTokens: Number(chunk.usageMetadata.promptTokenCount) || usage.promptTokens,
          completionTokens: Number(chunk.usageMetadata.candidatesTokenCount) || usage.completionTokens,
          totalTokens: Number(chunk.usageMetadata.totalTokenCount) || usage.totalTokens,
        };
      }
    }

    return { text: fullText, usage };
  } catch (error) {
    throw normalizeGeminiError(error);
  } finally {
    clearTimeout(timer);
  }
}

export async function embedTextsWithGemini({
  texts = [],
  model = env.ai.embeddingModel || 'gemini-embedding-2',
}) {
  if (!Array.isArray(texts) || texts.length === 0) return { embeddings: [], model, dimensions: 0 };
  const ai = createGeminiClient();

  try {
    const response = await ai.models.embedContent({
      model,
      contents: texts,
    });

    const rawEmbeddings = Array.isArray(response?.embeddings)
      ? response.embeddings
      : response?.embedding
        ? [response.embedding]
        : [];

    const vectors = rawEmbeddings.map((item) => (Array.isArray(item?.values) ? item.values : []));
    const dimensions = vectors[0]?.length || 0;
    return { embeddings: vectors, model, dimensions };
  } catch (error) {
    throw normalizeGeminiError(error);
  }
}

export async function generateStructuredJsonWithGemini({
  systemInstruction,
  prompt,
  responseSchema,
  model = env.ai.model || 'gemini-4-hydrogen',
  timeoutMs = env.ai.requestTimeoutMs,
}) {
  const ai = createGeminiClient();
  let timer = null;

  try {
    const config = {
      systemInstruction,
      responseMimeType: 'application/json',
    };

    if (responseSchema) {
      config.responseSchema = responseSchema;
    }

    if (isHydrogenFamily(model)) {
      config.thinkingConfig = { thinkingLevel: ThinkingLevel.LOW };
    }

    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const timeoutErr = new Error('AI structured generation timed out.');
        timeoutErr.code = 'AI_TIMEOUT';
        timeoutErr.statusCode = 504;
        reject(timeoutErr);
      }, timeoutMs);
    });

    const response = await Promise.race([
      ai.models.generateContent({
        model,
        contents: prompt,
        config,
      }),
      timeoutPromise,
    ]);

    const rawText = String(response?.text || '').trim();
    const cleaned = rawText
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    const parsed = JSON.parse(cleaned || '{}');
    const usageMeta = response?.usageMetadata || {};

    return {
      data: parsed,
      usage: {
        promptTokens: Number(usageMeta.promptTokenCount) || 0,
        completionTokens: Number(usageMeta.candidatesTokenCount) || 0,
        totalTokens: Number(usageMeta.totalTokenCount) || 0,
      },
    };
  } catch (error) {
    throw normalizeGeminiError(error);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

