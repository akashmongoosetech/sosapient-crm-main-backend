import mongoose from 'mongoose';
import { env } from '../../../config/env.js';
import { AIKnowledgeChunk } from '../../../models/index.js';
import { getTeamUserIds } from '../../../middleware/auth.middleware.js';
import { getActiveAiConfig } from '../provider/llmProvider.js';

function toObjectId(id) {
  if (!id) return null;
  if (id instanceof mongoose.Types.ObjectId) return id;
  if (mongoose.Types.ObjectId.isValid(String(id))) return new mongoose.Types.ObjectId(String(id));
  return null;
}

export function cosineSimilarity(vecA, vecB) {
  if (!Array.isArray(vecA) || !Array.isArray(vecB) || vecA.length === 0 || vecA.length !== vecB.length) {
    return 0;
  }
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < vecA.length; i += 1) {
    dot += vecA[i] * vecB[i];
    magA += vecA[i] * vecA[i];
    magB += vecB[i] * vecB[i];
  }
  if (magA === 0 || magB === 0) return 0;
  return dot / (Math.sqrt(magA) * Math.sqrt(magB));
}

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u0900-\u097f\s]/gi, ' ')
    .split(/\s+/)
    .filter((token) => token.length >= 2);
}

function lexicalScore(queryTokens, text, title) {
  if (queryTokens.length === 0) return 0;
  const hayText = String(text || '').toLowerCase();
  const hayTitle = String(title || '').toLowerCase();
  let matched = 0;
  let titleHits = 0;
  for (const token of queryTokens) {
    if (hayText.includes(token)) matched += 1;
    if (hayTitle.includes(token)) titleHits += 1;
  }
  return Math.min(1, (matched / queryTokens.length) * 0.75 + Math.min(0.25, (titleHits / queryTokens.length) * 0.25));
}

export async function buildVectorAccessFilter(user, sourceTypes = []) {
  const baseFilter = { isActive: true };
  if (Array.isArray(sourceTypes) && sourceTypes.length > 0) {
    baseFilter.sourceType = { $in: sourceTypes };
  }
  if (user.role === 'Admin') return baseFilter;

  if (user.role === 'HR') {
    return {
      ...baseFilter,
      sourceType: {
        $in:
          Array.isArray(sourceTypes) && sourceTypes.length > 0
            ? sourceTypes.filter((t) => ['crm_doc', 'faq', 'sop'].includes(t))
            : ['crm_doc', 'faq', 'sop'],
      },
      $or: [{ visibility: 'public_crm' }, { visibility: 'role_scoped', allowedRoles: 'HR' }],
    };
  }

  const userObjId = toObjectId(user.id || user._id);
  if (user.role === 'Manager') {
    const teamIds = await getTeamUserIds(user.id || user._id);
    const scopedObjIds = teamIds.map(toObjectId).filter(Boolean);
    return {
      ...baseFilter,
      $or: [
        { visibility: 'public_crm' },
        { visibility: 'role_scoped', allowedRoles: 'Manager' },
        {
          visibility: 'owner_scoped',
          $or: [{ ownerId: { $in: scopedObjIds } }, { managerId: userObjId }],
        },
      ],
    };
  }

  return {
    ...baseFilter,
    $or: [
      { visibility: 'public_crm' },
      { visibility: 'role_scoped', allowedRoles: 'Sales Executive' },
      { visibility: 'owner_scoped', ownerId: userObjId },
    ],
  };
}

export async function searchVectorChunks({
  user,
  query,
  queryVector = [],
  topK = 5,
  sourceTypes = [],
  minScore = 0.12,
}) {
  const accessFilter = await buildVectorAccessFilter(user, sourceTypes);
  const config = await getActiveAiConfig();

  if (config.vectorProvider === 'mongodb_atlas' && Array.isArray(queryVector) && queryVector.length > 0) {
    try {
      const atlasPipeline = [
        {
          $vectorSearch: {
            index: env.ai.vectorIndexName || 'ai_knowledge_vector_index',
            path: 'embedding',
            queryVector,
            numCandidates: Math.max(40, topK * 10),
            limit: Math.max(topK * 3, 15),
          },
        },
        { $addFields: { vectorScore: { $meta: 'vectorSearchScore' } } },
        { $match: accessFilter },
        { $limit: topK },
      ];
      const atlasResults = await AIKnowledgeChunk.aggregate(atlasPipeline);
      if (atlasResults.length > 0) {
        return {
          mode: 'mongodb_atlas_vector',
          chunks: atlasResults.map((c) => ({
            id: String(c._id),
            documentId: String(c.documentId),
            sourceType: c.sourceType,
            sourceCollection: c.sourceCollection,
            sourceId: c.sourceId,
            title: c.title,
            text: c.text,
            score: Number(c.vectorScore || 0),
            metadata: c.metadata || {},
          })),
        };
      }
    } catch (atlasErr) {
      console.warn('[AI VectorSearch] Atlas $vectorSearch unavailable, falling back to cosine:', atlasErr.message);
    }
  }

  const candidates = await AIKnowledgeChunk.find(accessFilter)
    .select('documentId sourceType sourceCollection sourceId title text embedding metadata ownerId managerId visibility')
    .limit(400)
    .lean();

  const queryTokens = tokenize(query);
  const hasVector = Array.isArray(queryVector) && queryVector.length > 0;

  const scored = candidates
    .map((chunk) => {
      const lex = lexicalScore(queryTokens, chunk.text, chunk.title);
      const vec =
        hasVector && Array.isArray(chunk.embedding) && chunk.embedding.length === queryVector.length
          ? Math.max(0, cosineSimilarity(queryVector, chunk.embedding))
          : 0;
      const combined = hasVector && vec > 0 ? vec * 0.72 + lex * 0.28 : lex;
      return {
        id: String(chunk._id),
        documentId: String(chunk.documentId),
        sourceType: chunk.sourceType,
        sourceCollection: chunk.sourceCollection,
        sourceId: chunk.sourceId,
        title: chunk.title,
        text: chunk.text,
        score: Number(combined.toFixed(4)),
        vectorScore: Number(vec.toFixed(4)),
        lexicalScore: Number(lex.toFixed(4)),
        metadata: chunk.metadata || {},
      };
    })
    .filter((item) => item.score >= minScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);

  return {
    mode: hasVector ? 'mongodb_cosine_hybrid' : 'mongodb_lexical_hybrid',
    chunks: scored,
  };
}
