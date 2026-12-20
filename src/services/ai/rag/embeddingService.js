import { embedTexts, getProviderStatus } from '../provider/llmProvider.js';

const BATCH_SIZE = 20;

export async function generateEmbeddings(texts = []) {
  const cleaned = texts.map((t) => String(t || '').trim()).filter(Boolean);
  if (cleaned.length === 0) {
    return { vectors: [], model: '', dimensions: 0, embedded: false };
  }

  const status = await getProviderStatus();
  const providerKeyReady =
    status.provider === 'openai'
      ? status.providersConfigured.openai
      : status.providersConfigured.gemini;

  if (!providerKeyReady) {
    return {
      vectors: cleaned.map(() => []),
      model: status.activeEmbeddingModel,
      dimensions: 0,
      embedded: false,
      reason: 'Provider API key is not configured for embeddings',
    };
  }

  const allVectors = [];
  let modelUsed = status.activeEmbeddingModel;
  let dimensions = 0;

  for (let i = 0; i < cleaned.length; i += BATCH_SIZE) {
    const batch = cleaned.slice(i, i + BATCH_SIZE);
    const result = await embedTexts(batch);
    modelUsed = result.model || modelUsed;
    dimensions = result.dimensions || dimensions;
    for (let j = 0; j < batch.length; j += 1) {
      allVectors.push(Array.isArray(result.embeddings[j]) ? result.embeddings[j] : []);
    }
  }

  return { vectors: allVectors, model: modelUsed, dimensions, embedded: dimensions > 0 };
}

export async function generateQueryEmbedding(queryText) {
  const result = await generateEmbeddings([queryText]);
  return {
    vector: result.vectors[0] || [],
    model: result.model,
    dimensions: result.dimensions,
    embedded: result.embedded,
  };
}
