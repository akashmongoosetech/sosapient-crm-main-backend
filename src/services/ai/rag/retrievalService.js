import { AIKnowledgeDocument } from '../../../models/index.js';
import { generateQueryEmbedding } from './embeddingService.js';
import { ensureDefaultKnowledgeDocs } from './documentIngestionService.js';
import { searchVectorChunks } from './vectorSearchService.js';

export async function retrieveRelevantKnowledge({ user, query, topK = 5, sourceTypes = [] }) {
  const existingDocsCount = await AIKnowledgeDocument.countDocuments({ isActive: true });
  if (existingDocsCount === 0) {
    await ensureDefaultKnowledgeDocs();
  }

  let queryVector = [];
  try {
    const embedded = await generateQueryEmbedding(query);
    if (embedded.embedded && embedded.vector.length > 0) queryVector = embedded.vector;
  } catch (err) {
    console.warn('[AI Retrieval] Query embedding unavailable, using RBAC lexical search:', err.message);
  }

  const searchResult = await searchVectorChunks({ user, query, queryVector, topK, sourceTypes });

  return {
    mode: searchResult.mode,
    chunks: searchResult.chunks,
    sources: searchResult.chunks.map((chunk) => ({
      type: 'knowledge',
      id: chunk.sourceId || chunk.documentId,
      code: chunk.metadata?.leadCode || chunk.metadata?.dealCode || chunk.sourceType.toUpperCase(),
      title: chunk.title,
      subtitle: chunk.text.slice(0, 120) + (chunk.text.length > 120 ? '...' : ''),
      status: chunk.sourceType.replace('_', ' '),
      metric: `Match ${Math.round(chunk.score * 100)}%`,
      route: chunk.metadata?.route || '/app/dashboard',
      searchQuery: chunk.metadata?.searchQuery || '',
    })),
  };
}
