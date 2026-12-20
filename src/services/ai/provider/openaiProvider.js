import { env } from '../../../config/env.js';

function getOpenAiApiKey() {
  return process.env.OPENAI_API_KEY?.trim() || env.ai.openaiApiKey || '';
}

function assertOpenAiKey() {
  const apiKey = getOpenAiApiKey();
  if (!apiKey) {
    const err = new Error(
      'OPENAI_API_KEY is not configured on the server. Add OPENAI_API_KEY in environment secrets or switch AI provider to Gemini.'
    );
    err.code = 'AI_KEY_MISSING';
    err.statusCode = 503;
    throw err;
  }
  return apiKey;
}

export function isOpenAiConfigured() {
  return Boolean(getOpenAiApiKey());
}

function toOpenAiTools(functionDeclarations = []) {
  return functionDeclarations.map((fn) => ({
    type: 'function',
    function: {
      name: fn.name,
      description: fn.description || '',
      parameters: fn.jsonSchema || { type: 'object', properties: {} },
    },
  }));
}

function toOpenAiMessages(systemInstruction, contents) {
  const messages = [{ role: 'system', content: systemInstruction }];
  if (typeof contents === 'string') {
    messages.push({ role: 'user', content: contents });
    return messages;
  }
  if (Array.isArray(contents)) {
    for (const item of contents) {
      const role = item.role === 'model' ? 'assistant' : 'user';
      const text = Array.isArray(item.parts)
        ? item.parts.map((p) => p.text || '').join('\n')
        : String(item.content || '');
      if (text.trim()) messages.push({ role, content: text });
    }
  }
  return messages;
}

export async function planToolCallsWithOpenAi({
  systemInstruction,
  contents,
  functionDeclarations = [],
  model = env.ai.openaiModel || 'gpt-4o-mini',
  timeoutMs = env.ai.requestTimeoutMs,
}) {
  const apiKey = assertOpenAiKey();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const payload = {
      model,
      messages: toOpenAiMessages(systemInstruction, contents),
      max_tokens: 700,
    };
    if (functionDeclarations.length > 0) {
      payload.tools = toOpenAiTools(functionDeclarations);
      payload.tool_choice = 'auto';
    }

    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data?.error?.message || `OpenAI request failed (${res.status})`);
      err.code = res.status === 429 ? 'AI_RATE_LIMITED' : 'AI_PROVIDER_ERROR';
      err.statusCode = res.status === 429 ? 429 : 502;
      throw err;
    }

    const choice = data?.choices?.[0]?.message || {};
    const toolCalls = Array.isArray(choice.tool_calls)
      ? choice.tool_calls.map((tc) => {
          let parsedArgs = {};
          try {
            parsedArgs = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
          } catch {
            parsedArgs = {};
          }
          return { name: tc.function?.name || '', args: parsedArgs };
        })
      : [];

    return {
      functionCalls: toolCalls.filter((t) => t.name),
      text: choice.content || '',
      usage: {
        promptTokens: Number(data?.usage?.prompt_tokens) || 0,
        completionTokens: Number(data?.usage?.completion_tokens) || 0,
        totalTokens: Number(data?.usage?.total_tokens) || 0,
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function streamTextWithOpenAi({
  systemInstruction,
  contents,
  model = env.ai.openaiModel || 'gpt-4o-mini',
  maxOutputTokens = env.ai.maxOutputTokens,
  timeoutMs = env.ai.requestTimeoutMs,
  signal,
  onChunk,
}) {
  const apiKey = assertOpenAiKey();
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: toOpenAiMessages(systemInstruction, contents),
        max_tokens: maxOutputTokens,
        stream: true,
      }),
      signal: controller.signal,
    });

    if (!res.ok || !res.body) {
      const errData = await res.json().catch(() => ({}));
      const err = new Error(errData?.error?.message || `OpenAI stream failed (${res.status})`);
      err.code = res.status === 429 ? 'AI_RATE_LIMITED' : 'AI_PROVIDER_ERROR';
      err.statusCode = res.status === 429 ? 429 : 502;
      throw err;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let fullText = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const payload = trimmed.slice(5).trim();
        if (payload === '[DONE]') continue;
        try {
          const parsed = JSON.parse(payload);
          const delta = parsed?.choices?.[0]?.delta?.content || '';
          if (delta) {
            fullText += delta;
            if (typeof onChunk === 'function') onChunk(delta);
          }
        } catch {
          // ignore partial frames
        }
      }
    }

    return {
      text: fullText,
      usage: {
        promptTokens: 0,
        completionTokens: Math.ceil(fullText.length / 4),
        totalTokens: Math.ceil(fullText.length / 4),
      },
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

export async function embedTextsWithOpenAi({
  texts = [],
  model = env.ai.openaiEmbeddingModel || 'text-embedding-3-small',
}) {
  if (!Array.isArray(texts) || texts.length === 0) return { embeddings: [], model, dimensions: 0 };
  const apiKey = assertOpenAiKey();

  const res = await fetch('https://api.openai.com/v1/embeddings', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ model, input: texts }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data?.error?.message || `OpenAI embeddings failed (${res.status})`);
    err.code = 'AI_PROVIDER_ERROR';
    err.statusCode = 502;
    throw err;
  }

  const vectors = Array.isArray(data?.data) ? data.data.map((item) => item.embedding || []) : [];
  return { embeddings: vectors, model, dimensions: vectors[0]?.length || 0 };
}

export async function generateStructuredJsonWithOpenAi({
  systemInstruction,
  prompt,
  model = env.ai.openaiModel || 'gpt-4o-mini',
  timeoutMs = env.ai.requestTimeoutMs,
}) {
  const apiKey = assertOpenAiKey();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: `${systemInstruction}\nReturn valid JSON only.` },
          { role: 'user', content: prompt },
        ],
      }),
      signal: controller.signal,
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data?.error?.message || `OpenAI request failed (${res.status})`);
      err.code = res.status === 429 ? 'AI_RATE_LIMITED' : 'AI_PROVIDER_ERROR';
      err.statusCode = res.status === 429 ? 429 : 502;
      throw err;
    }

    const rawText = String(data?.choices?.[0]?.message?.content || '{}').trim();
    const cleaned = rawText
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    const parsed = JSON.parse(cleaned || '{}');

    return {
      data: parsed,
      usage: {
        promptTokens: Number(data?.usage?.prompt_tokens) || 0,
        completionTokens: Number(data?.usage?.completion_tokens) || 0,
        totalTokens: Number(data?.usage?.total_tokens) || 0,
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

