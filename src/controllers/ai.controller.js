import mongoose from 'mongoose';
import {
  AIAutomationLog,
  AIAutomationRule,
  AIConversation,
  AIKnowledgeChunk,
  AIKnowledgeDocument,
  AIMessage,
  AIUsageLog,
} from '../models/index.js';
import { sendError, sendSuccess } from '../utils/apiResponse.js';
import { writeAuditLog } from '../services/audit.service.js';
import {
  getActiveAiConfig,
  getProviderStatus,
  saveAiConfig,
} from '../services/ai/provider/llmProvider.js';
import {
  deleteKnowledgeDocument,
  ensureDefaultKnowledgeDocs,
  reindexAllCrmKnowledge,
  upsertKnowledgeDocument,
} from '../services/ai/rag/documentIngestionService.js';
import { executeConfirmedAction } from '../services/ai/tools/actionTools.js';
import { runAiChatTurn } from '../services/ai/chatbot/answerGenerator.js';
import {
  analyzeLeadIntelligence,
  getNextContactRecommendations,
} from '../services/ai/intelligence/leadIntelligenceService.js';
import { generateLeadCommunication } from '../services/ai/intelligence/communicationGeneratorService.js';
import { executeNaturalLeadSearch } from '../services/ai/intelligence/naturalSearchService.js';
import {
  generateSalesAnalyticsInsights,
  getDailyWorkBrief,
} from '../services/ai/intelligence/analyticsAndBriefService.js';
import {
  ensureDefaultAutomationRules,
  runAutomationRuleManually,
} from '../services/ai/intelligence/automationEngineService.js';

function isValidObjectId(id) {
  return mongoose.Types.ObjectId.isValid(String(id || ''));
}

export async function postAiChat(req, res) {
  try {
    const { message, conversationId, contextPage, contextEntity } = req.body;
    const result = await runAiChatTurn({
      user: req.user,
      message,
      conversationId: conversationId || null,
      contextPage: contextPage || 'dashboard',
      contextEntity: contextEntity || null,
      operation: 'chat',
    });
    return sendSuccess(res, result);
  } catch (error) {
    return sendError(
      res,
      error?.message || 'AI Assistant could not process your request.',
      error?.statusCode || 500
    );
  }
}

export async function postAiChatStream(req, res) {
  const { message, conversationId, contextPage, contextEntity } = req.body;
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const abortController = new AbortController();
  let closed = false;
  req.on('close', () => {
    closed = true;
    abortController.abort();
  });

  const emitEvent = (eventName, payload) => {
    if (closed || res.writableEnded) return;
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  try {
    const result = await runAiChatTurn({
      user: req.user,
      message,
      conversationId: conversationId || null,
      contextPage: contextPage || 'dashboard',
      contextEntity: contextEntity || null,
      operation: 'stream',
      signal: abortController.signal,
      onStatus: (statusText) => emitEvent('status', { text: statusText }),
      onToken: (delta) => emitEvent('token', { delta }),
    });

    emitEvent('done', {
      conversationId: result.conversationId,
      conversationTitle: result.conversationTitle,
      message: result.message,
      sources: result.sources,
      pendingAction: result.pendingAction,
      toolsUsed: result.toolsUsed,
      latencyMs: result.latencyMs,
      provider: result.provider,
      model: result.model,
    });
  } catch (error) {
    emitEvent('error', {
      error: error?.message || 'AI streaming failed.',
      code: error?.code || 'AI_STREAM_ERROR',
    });
  } finally {
    if (!res.writableEnded) res.end();
  }
}

export async function confirmAiAction(req, res) {
  const startedAt = Date.now();
  try {
    const { messageId, actionId, decision } = req.body;
    const msg = await AIMessage.findOne({ _id: messageId, userId: req.user._id, role: 'assistant' });
    if (!msg || !msg.pendingAction || msg.pendingAction.actionId !== actionId) {
      return sendError(res, 'Pending action not found or access denied.', 404);
    }
    if (msg.pendingAction.status !== 'pending') {
      return sendError(res, `This action is already ${msg.pendingAction.status}.`, 409);
    }
    if (decision === 'cancel') {
      msg.pendingAction.status = 'cancelled';
      await msg.save();
      return sendSuccess(res, {
        status: 'cancelled',
        message: 'Action cancelled. No CRM data was modified.',
      });
    }
    const result = await executeConfirmedAction(req.user, msg.pendingAction, req.ip || '');
    msg.pendingAction.status = 'executed';
    await msg.save();
    await AIUsageLog.create({
      userId: req.user._id,
      userRole: req.user.role,
      conversationId: msg.conversationId,
      operation: 'action_confirm',
      intent: msg.pendingAction.actionType,
      toolsInvoked: [msg.pendingAction.actionType],
      latencyMs: Date.now() - startedAt,
      status: 'success',
    }).catch(() => {});
    return sendSuccess(res, { status: 'executed', ...result });
  } catch (error) {
    return sendError(
      res,
      error?.message || 'Could not execute CRM action.',
      error?.statusCode || 500
    );
  }
}

export async function listConversations(req, res) {
  const conversations = await AIConversation.find({ userId: req.user._id, isArchived: false })
    .sort({ lastMessageAt: -1 })
    .limit(30)
    .lean();
  return sendSuccess(res, {
    conversations: conversations.map((c) => ({ ...c, id: String(c._id), _id: undefined })),
  });
}

export async function createConversation(req, res) {
  const { title, contextPage } = req.body;
  const conv = await AIConversation.create({
    userId: req.user._id,
    userRole: req.user.role,
    title: title || 'New CRM Conversation',
    contextPage: contextPage || 'dashboard',
    lastMessageAt: new Date(),
  });
  return sendSuccess(res, { conversation: conv.toJSON() }, { statusCode: 201 });
}

export async function getConversationMessages(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) return sendError(res, 'Invalid conversation ID.', 400);
  const conv = await AIConversation.findOne({
    _id: id,
    userId: req.user._id,
    isArchived: false,
  }).lean();
  if (!conv) return sendError(res, 'Conversation not found or access denied.', 404);
  const messages = await AIMessage.find({ conversationId: conv._id, userId: req.user._id })
    .sort({ created_at: 1 })
    .limit(100)
    .lean();
  return sendSuccess(res, {
    conversation: { ...conv, id: String(conv._id), _id: undefined },
    messages: messages.map((m) => ({ ...m, id: String(m._id), _id: undefined })),
  });
}

export async function deleteConversation(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) return sendError(res, 'Invalid conversation ID.', 400);
  const conv = await AIConversation.findOneAndUpdate(
    { _id: id, userId: req.user._id },
    { isArchived: true },
    { returnDocument: 'after' }
  );
  if (!conv) return sendError(res, 'Conversation not found or access denied.', 404);
  return sendSuccess(res, { deleted: true, id: String(conv._id) });
}

export async function submitAiFeedback(req, res) {
  const { messageId, rating, comment } = req.body;
  const updated = await AIMessage.findOneAndUpdate(
    { _id: messageId, userId: req.user._id, role: 'assistant' },
    { feedback: { rating, comment: comment || '', submittedAt: new Date() } },
    { returnDocument: 'after' }
  );
  if (!updated) return sendError(res, 'Message not found or access denied.', 404);
  return sendSuccess(res, { messageId: String(updated._id), feedback: updated.feedback });
}

export async function getAiSuggestions(req, res) {
  const page = String(req.query.page || 'dashboard').toLowerCase();
  if (req.user.role === 'HR') {
    return sendSuccess(res, {
      suggestions: [
        'Show our current HR headcount and onboarding status',
        'List active employees by department',
        'Which employees are currently in Onboarding?',
        'Explain our CRM role permissions and data access policy',
      ],
    });
  }
  const byPage = {
    leads: [
      'Show my Hot leads and their estimated budget in INR',
      'Which leads have overdue follow-ups?',
      'What is our lead conversion rate by source?',
      'Mere pending leads dikhao',
    ],
    deals: [
      'Summarize our open deal pipeline by stage',
      'Which open deals are At Risk right now?',
      'Show deals closing in the next 30 days',
      'Compare this month revenue vs last month',
    ],
    pipeline: [
      'Give me a live pipeline forecast by stage',
      'Which deals are stuck in Negotiation or Proposal?',
      'Show our Closed Won deals and win rate',
      'Top performing sales executives this period',
    ],
    activities: [
      'What follow-ups are overdue today?',
      'Show my upcoming calls and meetings for the next 7 days',
      'Schedule a follow-up call for my highest-scoring lead',
      'Aaj kaunse follow-ups pending hain?',
    ],
    analytics: [
      'Give me a live executive sales summary',
      'Compare last 30 days revenue vs previous 30 days',
      'Which lead source converts best?',
      'Is month kitni sales hui aur target achievement kitna hai?',
    ],
  };
  return sendSuccess(res, {
    suggestions: byPage[page] || [
      'Give me a live CRM dashboard summary',
      'Show my Hot leads and overdue follow-ups',
      'What is our open deal pipeline value and win rate?',
      'Is month kitni sales hui?',
    ],
  });
}

export async function getAiHealth(_req, res) {
  const [status, docsCount, chunksCount] = await Promise.all([
    getProviderStatus(),
    AIKnowledgeDocument.countDocuments({ isActive: true }),
    AIKnowledgeChunk.countDocuments({ isActive: true }),
  ]);
  return sendSuccess(res, {
    ...status,
    knowledgeDocuments: docsCount,
    knowledgeChunks: chunksCount,
  });
}

export async function getAdminAiConfig(_req, res) {
  const [config, status] = await Promise.all([getActiveAiConfig(), getProviderStatus()]);
  return sendSuccess(res, { config, status });
}

export async function patchAdminAiConfig(req, res) {
  const previous = await getActiveAiConfig();
  const updated = await saveAiConfig(req.body, req.user._id);
  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'UPDATE_AI_CONFIG',
    module: 'AI Assistant',
    recordId: 'ai_assistant_config',
    previousValue: previous,
    newValue: updated,
    ipAddress: req.ip || '',
  });
  const status = await getProviderStatus();
  return sendSuccess(res, { config: updated, status });
}

export async function listKnowledgeSources(_req, res) {
  const count = await AIKnowledgeDocument.countDocuments({ isActive: true });
  if (count === 0) await ensureDefaultKnowledgeDocs();
  const docs = await AIKnowledgeDocument.find({ isActive: true })
    .sort({ updated_at: -1 })
    .limit(100)
    .select(
      'sourceType sourceCollection sourceId title visibility allowedRoles tags chunkCount status lastIndexedAt updated_at'
    )
    .lean();
  const [totalChunks, embeddedChunks] = await Promise.all([
    AIKnowledgeChunk.countDocuments({ isActive: true }),
    AIKnowledgeChunk.countDocuments({ isActive: true, embeddingDimensions: { $gt: 0 } }),
  ]);
  return sendSuccess(res, {
    documents: docs.map((d) => ({ ...d, id: String(d._id), _id: undefined })),
    summary: { totalDocuments: docs.length, totalChunks, embeddedChunks },
  });
}

export async function createKnowledgeSource(req, res) {
  const { title, sourceType, content, visibility, allowedRoles, tags } = req.body;
  const result = await upsertKnowledgeDocument({
    title,
    sourceType,
    sourceCollection: 'custom_docs',
    sourceId: `custom-${Date.now()}`,
    content,
    visibility,
    allowedRoles,
    tags,
    createdBy: req.user._id,
  });
  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'CREATE_AI_KNOWLEDGE_DOC',
    module: 'AI Assistant',
    recordId: String(result?.document?._id || ''),
    newValue: { title, sourceType, visibility, chunkCount: result?.chunkCount || 0 },
    ipAddress: req.ip || '',
  });
  return sendSuccess(
    res,
    {
      document: result?.document?.toJSON() || null,
      chunkCount: result?.chunkCount || 0,
      embedded: Boolean(result?.embedded),
    },
    { statusCode: 201 }
  );
}

export async function removeKnowledgeSource(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) return sendError(res, 'Invalid knowledge document ID.', 400);
  const deleted = await deleteKnowledgeDocument(id);
  if (!deleted) return sendError(res, 'Knowledge document not found.', 404);
  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'DELETE_AI_KNOWLEDGE_DOC',
    module: 'AI Assistant',
    recordId: String(deleted._id),
    previousValue: { title: deleted.title, sourceType: deleted.sourceType },
    ipAddress: req.ip || '',
  });
  return sendSuccess(res, { deleted: true, id: String(deleted._id) });
}

export async function triggerKnowledgeReindex(req, res) {
  const forceReembed = Boolean(req.body?.forceReembed);
  const stats = await reindexAllCrmKnowledge({ forceReembed });
  await AIUsageLog.create({
    userId: req.user._id,
    userRole: req.user.role,
    operation: 'reindex',
    latencyMs: stats.durationMs || 0,
    status: 'success',
  }).catch(() => {});
  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'REINDEX_AI_KNOWLEDGE',
    module: 'AI Assistant',
    newValue: stats,
    ipAddress: req.ip || '',
  });
  return sendSuccess(res, { stats });
}

export async function getAdminAiMetrics(_req, res) {
  const since30d = new Date(Date.now() - 30 * 86400000);
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);

  const [logs, todayRequests, totalConversations, totalMessages, feedbackStats] = await Promise.all([
    AIUsageLog.find({ created_at: { $gte: since30d } }).sort({ created_at: -1 }).limit(200).lean(),
    AIUsageLog.countDocuments({ created_at: { $gte: startOfDay } }),
    AIConversation.countDocuments({ isArchived: false }),
    AIMessage.countDocuments({}),
    AIMessage.aggregate([
      { $match: { 'feedback.rating': { $in: ['up', 'down'] } } },
      { $group: { _id: '$feedback.rating', count: { $sum: 1 } } },
    ]),
  ]);

  const totalRequests = logs.length;
  const successCount = logs.filter((l) => l.status === 'success').length;
  const errorCount = logs.filter((l) => l.status === 'error' || l.status === 'timeout').length;
  const deniedCount = logs.filter((l) => l.status === 'denied').length;
  const totalTokens = logs.reduce((s, l) => s + Number(l.totalTokens || 0), 0);
  const avgLatencyMs =
    totalRequests > 0
      ? Math.round(logs.reduce((s, l) => s + Number(l.latencyMs || 0), 0) / totalRequests)
      : 0;

  const byOperation = {};
  for (const l of logs) {
    byOperation[l.operation] = (byOperation[l.operation] || 0) + 1;
  }

  return sendSuccess(res, {
    summary: {
      totalRequests30d: totalRequests,
      todayRequests,
      successCount,
      errorCount,
      deniedCount,
      totalTokens30d: totalTokens,
      avgLatencyMs,
      totalConversations,
      totalMessages,
      thumbsUp: feedbackStats.find((f) => f._id === 'up')?.count || 0,
      thumbsDown: feedbackStats.find((f) => f._id === 'down')?.count || 0,
      byOperation,
    },
    recentLogs: logs.slice(0, 25).map((l) => ({
      id: String(l._id),
      operation: l.operation,
      userRole: l.userRole,
      provider: l.provider,
      model: l.model,
      intent: l.intent,
      toolsInvoked: l.toolsInvoked || [],
      totalTokens: l.totalTokens || 0,
      latencyMs: l.latencyMs || 0,
      status: l.status,
      errorMessage: l.errorMessage || '',
      created_at: l.created_at,
    })),
  });
}

// ---------------------------------------------------------------------------
// AI INTELLIGENCE PLATFORM ENDPOINTS (Leads, Comms, Search, Analytics, Brief)
// ---------------------------------------------------------------------------

export async function postLeadIntelligence(req, res) {
  try {
    const result = await analyzeLeadIntelligence({ user: req.user, leadId: req.params.id });
    return sendSuccess(res, result);
  } catch (error) {
    return sendError(
      res,
      error?.message || 'Unable to generate AI lead intelligence.',
      error?.statusCode || 500
    );
  }
}

export async function getLeadRecommendations(req, res) {
  try {
    const limit = Number(req.query.limit) || 8;
    const result = await getNextContactRecommendations({ user: req.user, limit });
    return sendSuccess(res, result);
  } catch (error) {
    return sendError(
      res,
      error?.message || 'Unable to compute lead recommendations.',
      error?.statusCode || 500
    );
  }
}

export async function postLeadCommunication(req, res) {
  try {
    const result = await generateLeadCommunication({
      user: req.user,
      leadId: req.params.id,
      ...req.body,
    });
    return sendSuccess(res, result);
  } catch (error) {
    return sendError(
      res,
      error?.message || 'Unable to generate AI communication draft.',
      error?.statusCode || 500
    );
  }
}

export async function postNaturalLeadSearch(req, res) {
  try {
    const result = await executeNaturalLeadSearch({
      user: req.user,
      query: req.body.query,
      limit: req.body.limit,
    });
    return sendSuccess(res, result);
  } catch (error) {
    return sendError(
      res,
      error?.message || 'Unable to execute AI natural language search.',
      error?.statusCode || 500
    );
  }
}

export async function postAnalyticsInsights(req, res) {
  try {
    const result = await generateSalesAnalyticsInsights({
      user: req.user,
      range: req.body.range || 'all',
    });
    return sendSuccess(res, result);
  } catch (error) {
    return sendError(
      res,
      error?.message || 'Unable to generate AI analytics insights.',
      error?.statusCode || 500
    );
  }
}

export async function getWorkspaceDailyBrief(req, res) {
  try {
    const result = await getDailyWorkBrief({ user: req.user });
    return sendSuccess(res, result);
  } catch (error) {
    return sendError(
      res,
      error?.message || 'Unable to load daily AI work brief.',
      error?.statusCode || 500
    );
  }
}

// ---------------------------------------------------------------------------
// AI WORKFLOW AUTOMATION ENGINE ENDPOINTS (Admin settings:manage)
// ---------------------------------------------------------------------------

export async function listAiAutomations(_req, res) {
  await ensureDefaultAutomationRules();
  const rules = await AIAutomationRule.find().sort({ created_at: -1 }).lean();
  return sendSuccess(res, {
    rules: rules.map((r) => ({ ...r, id: String(r._id), _id: undefined })),
  });
}

export async function createAiAutomation(req, res) {
  const created = await AIAutomationRule.create({
    ...req.body,
    created_by: req.user._id,
    updated_by: req.user._id,
  });
  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'CREATE_AI_AUTOMATION',
    module: 'AI Assistant',
    recordId: String(created._id),
    newValue: { name: created.name, trigger: created.trigger, action: created.action },
    ipAddress: req.ip || '',
  });
  return sendSuccess(res, { rule: created.toJSON() }, { statusCode: 201 });
}

export async function updateAiAutomation(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) return sendError(res, 'Invalid automation rule ID.', 400);
  const updated = await AIAutomationRule.findByIdAndUpdate(
    id,
    { ...req.body, updated_by: req.user._id },
    { returnDocument: 'after' }
  );
  if (!updated) return sendError(res, 'Automation rule not found.', 404);
  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'UPDATE_AI_AUTOMATION',
    module: 'AI Assistant',
    recordId: String(updated._id),
    newValue: req.body,
    ipAddress: req.ip || '',
  });
  return sendSuccess(res, { rule: updated.toJSON() });
}

export async function deleteAiAutomation(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) return sendError(res, 'Invalid automation rule ID.', 400);
  const deleted = await AIAutomationRule.findByIdAndDelete(id);
  if (!deleted) return sendError(res, 'Automation rule not found.', 404);
  await writeAuditLog({
    userId: req.user._id,
    userName: `${req.user.first_name} ${req.user.last_name}`,
    userRole: req.user.role,
    action: 'DELETE_AI_AUTOMATION',
    module: 'AI Assistant',
    recordId: String(deleted._id),
    previousValue: { name: deleted.name, trigger: deleted.trigger },
    ipAddress: req.ip || '',
  });
  return sendSuccess(res, { deleted: true, id: String(deleted._id) });
}

export async function runAiAutomation(req, res) {
  try {
    const result = await runAutomationRuleManually({
      ruleId: req.params.id,
      targetId: req.body?.targetId || null,
      user: req.user,
    });
    return sendSuccess(res, result);
  } catch (error) {
    return sendError(
      res,
      error?.message || 'Automation test run failed.',
      error?.statusCode || 500
    );
  }
}

export async function listAiAutomationLogs(_req, res) {
  const logs = await AIAutomationLog.find().sort({ created_at: -1 }).limit(40).lean();
  return sendSuccess(res, {
    logs: logs.map((l) => ({ ...l, id: String(l._id), _id: undefined })),
  });
}
