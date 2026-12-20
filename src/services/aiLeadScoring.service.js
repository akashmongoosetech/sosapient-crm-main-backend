import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { AIUsageLog, Activity, EmailLog, Lead } from '../models/index.js';
import { env } from '../config/env.js';
import { getActiveAiConfig } from './ai/provider/llmProvider.js';
import { syncLeadKnowledge } from './ai/rag/documentIngestionService.js';
import { writeAuditLog } from './audit.service.js';

const HIGH_INTENT_ACTIVITIES = new Set(['Demo', 'Meeting', 'Customer Visit', 'Phone Call']);

function daysBetween(fromDate, toDate = new Date()) {
  if (!fromDate) return null;
  const parsed = new Date(fromDate);
  if (Number.isNaN(parsed.getTime())) return null;
  return Math.max(0, Math.floor((toDate.getTime() - parsed.getTime()) / 86400000));
}

/**
 * Pure deterministic engagement feature extractor computed strictly from real MongoDB records.
 * Used both as live CRM engagement telemetry and as structured input features for Gemini prediction.
 */
export function calculateEngagementMetricsFromRecords(lead, emailLogs = [], activities = [], now = new Date()) {
  const totalEmails = emailLogs.length;
  const inboundEmails = emailLogs.filter((e) => e.direction === 'Inbound').length;
  const outboundEmails = emailLogs.filter((e) => e.direction === 'Outbound').length;
  const repliedEmails = emailLogs.filter((e) => e.direction === 'Inbound' || e.status === 'Replied').length;
  const emailReplyRate =
    outboundEmails > 0
      ? Math.min(100, Math.round((inboundEmails / outboundEmails) * 100))
      : inboundEmails > 0
        ? 100
        : 0;

  const totalActivities = activities.length;
  const completedActivities = activities.filter((a) => a.status === 'Completed').length;
  const overdueActivities = activities.filter((a) => {
    if (a.status === 'Overdue') return true;
    if (a.status === 'Scheduled' && a.due_date) {
      return String(a.due_date) < now.toISOString().slice(0, 10);
    }
    return false;
  }).length;
  const highIntentActivities = activities.filter((a) => HIGH_INTENT_ACTIVITIES.has(a.activity_type)).length;
  const notesCount = Array.isArray(lead.notes) ? lead.notes.length : 0;

  // Most recent engagement timestamp across emails, activities, notes, and lead updates
  const touchDates = [];
  for (const e of emailLogs) {
    if (e.sent_at || e.created_at) touchDates.push(new Date(e.sent_at || e.created_at));
  }
  for (const a of activities) {
    if (a.updated_at || a.created_at) touchDates.push(new Date(a.updated_at || a.created_at));
  }
  for (const n of lead.notes || []) {
    if (n.created_at) touchDates.push(new Date(n.created_at));
  }
  const validTouchTimes = touchDates.map((d) => d.getTime()).filter((t) => !Number.isNaN(t));
  const lastTouchDate = validTouchTimes.length > 0 ? new Date(Math.max(...validTouchTimes)) : null;
  const daysSinceLastTouch = lastTouchDate ? daysBetween(lastTouchDate, now) : null;
  const leadAgeDays = daysBetween(lead.created_at || now, now) ?? 0;

  const todayIso = now.toISOString().slice(0, 10);
  const hasUpcomingFollowUp = Boolean(lead.next_follow_up_date && String(lead.next_follow_up_date) >= todayIso);
  const followUpOverdue = Boolean(
    lead.next_follow_up_date &&
      String(lead.next_follow_up_date) < todayIso &&
      !['Converted', 'Lost'].includes(lead.lead_status)
  );

  // Deterministic engagement intensity score (0..100) reflecting real activity + email momentum
  let rawEngagement = 0;
  rawEngagement += Math.min(28, inboundEmails * 14);
  rawEngagement += Math.min(12, outboundEmails * 4);
  rawEngagement += Math.min(24, completedActivities * 8);
  rawEngagement += Math.min(16, highIntentActivities * 8);
  rawEngagement += Math.min(10, notesCount * 4);
  if (hasUpcomingFollowUp) rawEngagement += 6;
  if (daysSinceLastTouch !== null && daysSinceLastTouch <= 7) rawEngagement += 8;
  else if (daysSinceLastTouch !== null && daysSinceLastTouch <= 14) rawEngagement += 4;
  else if (daysSinceLastTouch !== null && daysSinceLastTouch > 30) rawEngagement -= 12;
  if (overdueActivities > 0) rawEngagement -= Math.min(15, overdueActivities * 5);
  if (followUpOverdue) rawEngagement -= 6;

  const engagementScore = Math.max(0, Math.min(100, Math.round(rawEngagement)));

  return {
    total_emails: totalEmails,
    inbound_emails: inboundEmails,
    outbound_emails: outboundEmails,
    replied_emails: repliedEmails,
    email_reply_rate: emailReplyRate,
    total_activities: totalActivities,
    completed_activities: completedActivities,
    overdue_activities: overdueActivities,
    high_intent_activities: highIntentActivities,
    notes_count: notesCount,
    days_since_last_touch: daysSinceLastTouch,
    lead_age_days: leadAgeDays,
    has_upcoming_follow_up: hasUpcomingFollowUp,
    follow_up_overdue: followUpOverdue,
    engagement_score: engagementScore,
  };
}

export async function computeLeadEngagementMetrics(lead) {
  const [emailLogs, activities] = await Promise.all([
    EmailLog.find({ lead_id: lead._id })
      .sort({ sent_at: -1 })
      .limit(25)
      .select('direction status subject sent_at created_at')
      .lean(),
    Activity.find({ lead_id: lead._id })
      .sort({ due_date: -1, created_at: -1 })
      .limit(25)
      .select('activity_type title status priority due_date outcome created_at updated_at')
      .lean(),
  ]);

  const metrics = calculateEngagementMetricsFromRecords(lead, emailLogs, activities);
  return { metrics, emailLogs, activities };
}

async function computeHistoricalConversionBenchmarks(leadSource) {
  const [totalClosed, totalConverted, sourceClosed, sourceConverted] = await Promise.all([
    Lead.countDocuments({ is_deleted: false, lead_status: { $in: ['Converted', 'Lost'] } }),
    Lead.countDocuments({ is_deleted: false, lead_status: 'Converted' }),
    Lead.countDocuments({ is_deleted: false, lead_source: leadSource, lead_status: { $in: ['Converted', 'Lost'] } }),
    Lead.countDocuments({ is_deleted: false, lead_source: leadSource, lead_status: 'Converted' }),
  ]);

  return {
    crmClosedSampleSize: totalClosed,
    crmOverallConversionRatePct: totalClosed > 0 ? Math.round((totalConverted / totalClosed) * 100) : null,
    sourceClosedSampleSize: sourceClosed,
    sourceConversionRatePct: sourceClosed > 0 ? Math.round((sourceConverted / sourceClosed) * 100) : null,
  };
}

const LEAD_PREDICTION_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    conversion_probability: {
      type: Type.INTEGER,
      description: 'Predicted conversion probability percentage from 0 to 100.',
    },
    confidence: {
      type: Type.STRING,
      description: 'Prediction confidence level based on available engagement signal density: High, Medium, or Low.',
    },
    predicted_days_to_close: {
      type: Type.INTEGER,
      description: 'Estimated calendar days until conversion, or 0 if already Converted or Lost.',
    },
    summary: {
      type: Type.STRING,
      description: 'Concise 1-2 sentence explanation citing specific real engagement metrics.',
    },
    positive_factors: {
      type: Type.ARRAY,
      description: '2 to 4 concrete positive signals increasing conversion likelihood.',
      items: {
        type: Type.OBJECT,
        properties: {
          factor: { type: Type.STRING },
          impact: { type: Type.STRING, description: 'high, medium, or low' },
          evidence: { type: Type.STRING },
        },
        required: ['factor', 'impact', 'evidence'],
      },
    },
    risk_factors: {
      type: Type.ARRAY,
      description: '1 to 3 concrete risks or missing signals reducing conversion likelihood.',
      items: {
        type: Type.OBJECT,
        properties: {
          factor: { type: Type.STRING },
          impact: { type: Type.STRING, description: 'high, medium, or low' },
          evidence: { type: Type.STRING },
        },
        required: ['factor', 'impact', 'evidence'],
      },
    },
    next_best_action: {
      type: Type.STRING,
      description: 'Single concrete, immediately actionable next step for the assigned sales executive.',
    },
  },
  required: [
    'conversion_probability',
    'confidence',
    'predicted_days_to_close',
    'summary',
    'positive_factors',
    'risk_factors',
    'next_best_action',
  ],
};

function normalizeImpact(val) {
  const lower = String(val || '').toLowerCase();
  if (lower === 'high' || lower === 'medium' || lower === 'low') return lower;
  return 'medium';
}

function normalizeConfidence(val) {
  const lower = String(val || '').toLowerCase();
  if (lower === 'high') return 'High';
  if (lower === 'low') return 'Low';
  return 'Medium';
}

async function callGeminiLeadScoring(payload, model) {
  const apiKey = process.env.GEMINI_API_KEY?.trim() || env.ai.geminiApiKey || '';
  if (!apiKey) {
    const err = new Error(
      'GEMINI_API_KEY is not configured on the server. Add GEMINI_API_KEY in Settings > Secrets to run AI conversion predictions.'
    );
    err.code = 'AI_KEY_MISSING';
    err.statusCode = 503;
    throw err;
  }

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: { 'User-Agent': 'aistudio-build' },
    },
  });

  const systemInstruction = [
    'You are an enterprise B2B sales conversion analyst for SoSapient CRM.',
    'Predict a calibrated conversion probability (0-100) using ONLY the real engagement metrics, interaction logs, lead profile, and historical benchmarks provided.',
    'Calibration guidelines:',
    '- If lead_status is "Converted", conversion_probability MUST be 100 and predicted_days_to_close 0.',
    '- If lead_status is "Lost", conversion_probability MUST be between 0 and 10 and predicted_days_to_close 0.',
    '- Weight two-way email engagement (inbound replies, reply rate), high-intent completed activities (demos, meetings, calls), recency of touchpoints, and overdue follow-ups heavily.',
    '- When engagement history is sparse (0 emails and 0 activities), set confidence to "Low" and keep probability conservative.',
    '- Never invent interactions, calls, emails, or budgets that are not present in the input JSON.',
    'Return strictly valid JSON matching the schema.',
  ].join('\n');

  const config = {
    systemInstruction,
    responseMimeType: 'application/json',
    responseSchema: LEAD_PREDICTION_SCHEMA,
  };

  if (String(model || '').toLowerCase().includes('gemini-4-hydrogen')) {
    config.thinkingConfig = { thinkingLevel: ThinkingLevel.LOW };
  }

  try {
    const response = await ai.models.generateContent({
      model,
      contents: `Analyze this CRM lead and predict conversion probability:\n${JSON.stringify(payload)}`,
      config,
    });

    const rawText = String(response?.text || '').trim();
    if (!rawText) {
      const err = new Error('Gemini returned an empty scoring response.');
      err.code = 'AI_EMPTY_RESPONSE';
      err.statusCode = 502;
      throw err;
    }

    const parsed = JSON.parse(rawText);
    const usageMeta = response?.usageMetadata || {};
    return {
      parsed,
      usage: {
        promptTokens: Number(usageMeta.promptTokenCount) || 0,
        completionTokens: Number(usageMeta.candidatesTokenCount) || 0,
        totalTokens: Number(usageMeta.totalTokenCount) || 0,
      },
    };
  } catch (error) {
    if (error?.statusCode) throw error;
    const msg = String(error?.message || error || 'Gemini scoring error');
    if (/429|RESOURCE_EXHAUSTED|quota|rate limit/i.test(msg)) {
      const err = new Error('Gemini API rate limit or quota reached. Please retry shortly.');
      err.code = 'AI_RATE_LIMITED';
      err.statusCode = 429;
      throw err;
    }
    if (/401|403|API_KEY_INVALID|permission/i.test(msg)) {
      const err = new Error('Gemini API key was rejected. Check GEMINI_API_KEY in Settings > Secrets.');
      err.code = 'AI_AUTH_ERROR';
      err.statusCode = 503;
      throw err;
    }
    const err = new Error(`AI lead scoring failed: ${msg.slice(0, 240)}`);
    err.code = 'AI_PROVIDER_ERROR';
    err.statusCode = 502;
    throw err;
  }
}

async function callOpenAiLeadScoring(payload, model) {
  const apiKey = process.env.OPENAI_API_KEY?.trim() || env.ai.openaiApiKey || '';
  if (!apiKey) {
    const err = new Error('OPENAI_API_KEY is not configured on the server.');
    err.code = 'AI_KEY_MISSING';
    err.statusCode = 503;
    throw err;
  }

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
        {
          role: 'system',
          content:
            'You are an enterprise B2B sales conversion analyst. Return JSON with keys: conversion_probability (0-100 int), confidence ("High"|"Medium"|"Low"), predicted_days_to_close (int), summary (string), positive_factors ([{factor,impact,evidence}]), risk_factors ([{factor,impact,evidence}]), next_best_action (string). Use only provided CRM data.',
        },
        { role: 'user', content: JSON.stringify(payload) },
      ],
    }),
  });

  if (!res.ok) {
    const err = new Error(`OpenAI lead scoring error (${res.status})`);
    err.statusCode = res.status === 429 ? 429 : 502;
    throw err;
  }

  const json = await res.json();
  const parsed = JSON.parse(json.choices?.[0]?.message?.content || '{}');
  return {
    parsed,
    usage: {
      promptTokens: Number(json.usage?.prompt_tokens) || 0,
      completionTokens: Number(json.usage?.completion_tokens) || 0,
      totalTokens: Number(json.usage?.total_tokens) || 0,
    },
  };
}

/**
 * Predicts lead conversion probability using live MongoDB engagement metrics + configured LLM,
 * persists the structured prediction onto Lead.ai_prediction, and logs usage + audit records.
 */
export async function predictLeadConversionWithAi(leadId, user, ipAddress = '') {
  const startedAt = Date.now();
  const lead = await Lead.findOne({ _id: leadId, is_deleted: false });
  if (!lead) {
    const err = new Error('Lead not found.');
    err.statusCode = 404;
    throw err;
  }

  const [{ metrics, emailLogs, activities }, benchmarks, activeCfg] = await Promise.all([
    computeLeadEngagementMetrics(lead),
    computeHistoricalConversionBenchmarks(lead.lead_source),
    getActiveAiConfig(),
  ]);

  const provider = activeCfg.provider === 'openai' ? 'openai' : 'gemini';
  const model = provider === 'openai' ? activeCfg.openaiModel || 'gpt-4o-mini' : activeCfg.model || 'gemini-4-hydrogen';

  const inputPayload = {
    lead_profile: {
      lead_code: lead.lead_code,
      company_name: lead.company_name,
      industry: lead.industry,
      designation: lead.designation,
      lead_source: lead.lead_source,
      lead_status: lead.lead_status,
      priority: lead.priority,
      estimated_budget: lead.estimated_budget,
      interested_service: lead.interested_service,
      expected_closing_date: lead.expected_closing_date || null,
      next_follow_up_date: lead.next_follow_up_date || null,
      deterministic_rule_score: lead.lead_score,
      score_tier: lead.score_tier,
    },
    engagement_metrics: metrics,
    historical_crm_benchmarks: benchmarks,
    recent_emails: emailLogs.slice(0, 6).map((e) => ({
      direction: e.direction,
      status: e.status,
      subject: String(e.subject || '').slice(0, 120),
      sent_at: e.sent_at || e.created_at,
    })),
    recent_activities: activities.slice(0, 8).map((a) => ({
      type: a.activity_type,
      status: a.status,
      priority: a.priority,
      due_date: a.due_date,
      title: String(a.title || '').slice(0, 100),
      outcome: String(a.outcome || '').slice(0, 140),
    })),
    recent_notes: (lead.notes || []).slice(0, 4).map((n) => ({
      created_at: n.created_at,
      text: String(n.text || '').slice(0, 180),
    })),
  };

  let aiResult;
  try {
    aiResult =
      provider === 'openai'
        ? await callOpenAiLeadScoring(inputPayload, model)
        : await callGeminiLeadScoring(inputPayload, model);
  } catch (err) {
    await AIUsageLog.create({
      userId: user?._id || null,
      userRole: user?.role || '',
      provider,
      model,
      operation: 'lead_scoring',
      intent: 'predict_conversion',
      latencyMs: Date.now() - startedAt,
      status: 'error',
      errorMessage: String(err.message || err.code || 'AI_SCORING_FAILED').slice(0, 500),
    }).catch(() => {});
    throw err;
  }

  const raw = aiResult.parsed || {};
  let probability = Math.max(0, Math.min(100, Math.round(Number(raw.conversion_probability) || 0)));
  if (lead.lead_status === 'Converted') probability = 100;
  if (lead.lead_status === 'Lost') probability = Math.min(probability, 10);

  const predictedDays =
    lead.lead_status === 'Converted' || lead.lead_status === 'Lost'
      ? 0
      : Math.max(1, Math.min(365, Math.round(Number(raw.predicted_days_to_close) || 21)));

  const positiveFactors = (Array.isArray(raw.positive_factors) ? raw.positive_factors : [])
    .slice(0, 4)
    .map((item) => ({
      factor: String(item?.factor || 'Engagement Signal').slice(0, 120),
      impact: normalizeImpact(item?.impact),
      evidence: String(item?.evidence || '').slice(0, 220),
    }));

  const riskFactors = (Array.isArray(raw.risk_factors) ? raw.risk_factors : [])
    .slice(0, 3)
    .map((item) => ({
      factor: String(item?.factor || 'Conversion Risk').slice(0, 120),
      impact: normalizeImpact(item?.impact),
      evidence: String(item?.evidence || '').slice(0, 220),
    }));

  const prediction = {
    conversion_probability: probability,
    confidence: normalizeConfidence(raw.confidence),
    predicted_days_to_close: predictedDays,
    summary: String(raw.summary || '').slice(0, 500),
    positive_factors: positiveFactors,
    risk_factors: riskFactors,
    next_best_action: String(raw.next_best_action || '').slice(0, 260),
    model,
    provider,
    predicted_at: new Date(),
    engagement_snapshot: {
      total_emails: metrics.total_emails,
      inbound_emails: metrics.inbound_emails,
      outbound_emails: metrics.outbound_emails,
      email_reply_rate: metrics.email_reply_rate,
      total_activities: metrics.total_activities,
      completed_activities: metrics.completed_activities,
      overdue_activities: metrics.overdue_activities,
      high_intent_activities: metrics.high_intent_activities,
      notes_count: metrics.notes_count,
      days_since_last_touch: metrics.days_since_last_touch,
      lead_age_days: metrics.lead_age_days,
      engagement_score: metrics.engagement_score,
    },
  };

  lead.engagement_score = metrics.engagement_score;
  lead.conversion_probability = probability;
  lead.ai_prediction = prediction;
  await lead.save();

  await Promise.all([
    AIUsageLog.create({
      userId: user?._id || null,
      userRole: user?.role || '',
      provider,
      model,
      operation: 'lead_scoring',
      intent: 'predict_conversion',
      promptTokens: aiResult.usage.promptTokens,
      completionTokens: aiResult.usage.completionTokens,
      totalTokens: aiResult.usage.totalTokens,
      latencyMs: Date.now() - startedAt,
      status: 'success',
    }).catch(() => {}),
    user
      ? writeAuditLog({
          userId: user._id,
          userName: `${user.first_name} ${user.last_name}`,
          userRole: user.role,
          action: 'AI_PREDICT_LEAD_CONVERSION',
          module: 'Leads',
          recordId: String(lead._id),
          newValue: {
            conversion_probability: probability,
            confidence: prediction.confidence,
            engagement_score: metrics.engagement_score,
          },
          ipAddress,
        }).catch(() => {})
      : Promise.resolve(),
  ]);

  syncLeadKnowledge(lead).catch(() => {});

  return {
    lead_id: String(lead._id),
    lead_code: lead.lead_code,
    conversion_probability: probability,
    engagement_score: metrics.engagement_score,
    engagementMetrics: metrics,
    ai_prediction: prediction,
  };
}
