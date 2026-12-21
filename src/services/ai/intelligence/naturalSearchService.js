import { z } from 'zod';
import { Type } from '@google/genai';
import { Lead } from '../../../models/index.js';
import { buildLeadScopeFilter } from '../../leadAssignment.service.js';
import { escapeRegex } from '../../../utils/csv.js';
import { AppError } from '../../../utils/AppError.js';
import {
  assertAiModuleEnabled,
  generateStructuredJson,
  logAiUsage,
} from '../provider/llmProvider.js';

const ALLOWLISTED_STATUSES = [
  'New',
  'Contacted',
  'Qualified',
  'Proposal Sent',
  'Negotiation',
  'Converted',
  'Lost',
];

const StructuredLeadFilterSchema = z.object({
  status: z.enum(ALLOWLISTED_STATUSES).optional().nullable(),
  scoreTier: z.enum(['Hot', 'Warm', 'Cold']).optional().nullable(),
  priority: z.enum(['High', 'Medium', 'Low']).optional().nullable(),
  industry: z.string().trim().max(60).optional().nullable(),
  city: z.string().trim().max(60).optional().nullable(),
  leadSource: z.string().trim().max(60).optional().nullable(),
  tag: z.string().trim().max(40).optional().nullable(),
  hasWebsite: z.boolean().optional().nullable(),
  assignedToMe: z.boolean().optional().nullable(),
  unassignedOnly: z.boolean().optional().nullable(),
  noFollowUp: z.boolean().optional().nullable(),
  overdueFollowUp: z.boolean().optional().nullable(),
  createdWindow: z.enum(['today', 'this_week', 'this_month', 'last_30_days']).optional().nullable(),
  minBudget: z.number().min(0).max(1e12).optional().nullable(),
  maxBudget: z.number().min(0).max(1e12).optional().nullable(),
  keyword: z.string().trim().max(80).optional().nullable(),
});

const INJECTION_OR_OPERATOR_REGEX =
  /(\$where|\$ne\b|\$gt\b|\$lt\b|\$regex|\$expr|db\.|drop\s+collection|ignore\s+previous|bypass\s+rbac|other\s+users['’]?\s+private|system\s+prompt)/i;

const NL_SEARCH_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    status: { type: Type.STRING, description: 'One of New, Contacted, Qualified, Proposal Sent, Negotiation, Converted, Lost, or empty string if not specified.' },
    scoreTier: { type: Type.STRING, description: 'Hot, Warm, Cold, or empty string.' },
    priority: { type: Type.STRING, description: 'High, Medium, Low, or empty string.' },
    industry: { type: Type.STRING, description: 'Industry/business category like Gym, Fitness, Healthcare, SaaS, Real Estate, Restaurant, etc., or empty string.' },
    city: { type: Type.STRING, description: 'City name like Ujjain, Indore, Mumbai, Delhi, Bengaluru, etc., or empty string.' },
    leadSource: { type: Type.STRING, description: 'Website, LinkedIn, Referral, Conference, Partner, Cold Outreach, Import, or empty string.' },
    tag: { type: Type.STRING, description: 'Tag/label name if requested, or empty string.' },
    hasWebsite: { type: Type.STRING, description: '"true", "false", or "" if not mentioned.' },
    assignedToMe: { type: Type.BOOLEAN },
    unassignedOnly: { type: Type.BOOLEAN },
    noFollowUp: { type: Type.BOOLEAN },
    overdueFollowUp: { type: Type.BOOLEAN },
    createdWindow: { type: Type.STRING, description: 'today, this_week, this_month, last_30_days, or empty string.' },
    minBudget: { type: Type.NUMBER, description: 'Minimum budget in INR, or 0 if not mentioned.' },
    maxBudget: { type: Type.NUMBER, description: 'Maximum budget in INR, or 0 if not mentioned.' },
    keyword: { type: Type.STRING, description: 'Any remaining search keyword (name/company/service), or empty string.' },
    interpretation: { type: Type.STRING, description: 'One-line human-readable description of the applied filters.' },
  },
};

/**
 * Deterministic rule-based parser used when no LLM API key is configured
 * or as a baseline safety cross-check.
 */
export function parseNaturalQueryDeterministically(rawQuery) {
  const q = String(rawQuery || '').trim();
  const lower = q.toLowerCase();
  const filters = {};

  // Status
  if (/\bproposal\s*sent\b/i.test(lower)) filters.status = 'Proposal Sent';
  else if (/\bnew\b/i.test(lower)) filters.status = 'New';
  else if (/\bcontacted\b/i.test(lower)) filters.status = 'Contacted';
  else if (/\bqualified\b/i.test(lower)) filters.status = 'Qualified';
  else if (/\bnegotiation\b/i.test(lower)) filters.status = 'Negotiation';
  else if (/\bconverted\b/i.test(lower)) filters.status = 'Converted';
  else if (/\blost\b/i.test(lower)) filters.status = 'Lost';

  // Score tier
  if (/\bhot\b/i.test(lower)) filters.scoreTier = 'Hot';
  else if (/\bwarm\b/i.test(lower)) filters.scoreTier = 'Warm';
  else if (/\bcold\b/i.test(lower)) filters.scoreTier = 'Cold';

  // Priority
  if (/\bhigh\s*priority\b/i.test(lower)) filters.priority = 'High';
  else if (/\bmedium\s*priority\b/i.test(lower)) filters.priority = 'Medium';
  else if (/\blow\s*priority\b/i.test(lower)) filters.priority = 'Low';

  // Website presence
  if (/\b(without\s+a?\s*website|no\s+website|missing\s+website|don't\s+have\s+a?\s*website)\b/i.test(lower)) {
    filters.hasWebsite = false;
  } else if (/\b(with\s+a?\s*website|has\s+website)\b/i.test(lower)) {
    filters.hasWebsite = true;
  }

  // Ownership
  if (/\b(assigned\s+to\s+me|my\s+leads|my\s+hot|mere\s+leads)\b/i.test(lower)) {
    filters.assignedToMe = true;
  }
  if (/\bunassigned\b/i.test(lower)) {
    filters.unassignedOnly = true;
  }

  // Follow-up state
  if (/\b(no\s+follow[\s-]?up|without\s+follow[\s-]?up|missing\s+follow[\s-]?up)\b/i.test(lower)) {
    filters.noFollowUp = true;
  }
  if (/\b(overdue\s+follow[\s-]?up|missed\s+follow[\s-]?up|overdue)\b/i.test(lower)) {
    filters.overdueFollowUp = true;
  }

  // Created date window
  if (/\btoday\b/i.test(lower)) filters.createdWindow = 'today';
  else if (/\bthis\s+week\b/i.test(lower)) filters.createdWindow = 'this_week';
  else if (/\bthis\s+month\b/i.test(lower)) filters.createdWindow = 'this_month';
  else if (/\blast\s+30\s+days\b/i.test(lower)) filters.createdWindow = 'last_30_days';

  // City ("in Ujjain", "from Indore")
  const cityMatch = q.match(/\b(?:in|from)\s+([A-Za-z][A-Za-z\s]{1,28}?)(?=\s+(?:without|with|who|that|assigned|created|over|above|under|below|having|for|leads?\b)|$)/i);
  if (cityMatch && cityMatch[1]) {
    const candidateCity = cityMatch[1].trim();
    if (!/^(my|this|last|the|new|hot|warm|cold)$/i.test(candidateCity)) {
      filters.city = candidateCity;
    }
  }

  // Common industry / category keywords
  const industryMatch = lower.match(
    /\b(gym|fitness|healthcare|hospital|clinic|salon|restaurant|cafe|real estate|education|school|college|saas|technology|ecommerce|e-commerce|retail|manufacturing|finance|fintech|logistics|hotel|travel|pharma|dental|automotive|marketing|agency)\b/i
  );
  if (industryMatch) {
    filters.industry = industryMatch[1];
  }

  // Source
  const sourceMatch = lower.match(/\b(website|linkedin|referral|conference|partner|cold outreach|import)\b/i);
  if (sourceMatch && !/\b(without|no|missing)\s+a?\s*website\b/i.test(lower)) {
    const map = {
      website: 'Website',
      linkedin: 'LinkedIn',
      referral: 'Referral',
      conference: 'Conference',
      partner: 'Partner',
      'cold outreach': 'Cold Outreach',
      import: 'Import',
    };
    filters.leadSource = map[sourceMatch[1].toLowerCase()];
  }

  // Budget ("above 500000", "over 5 lakh", "under 200000")
  const minBudgetMatch = lower.match(/\b(?:over|above|min|minimum|>=|greater\s+than)\s*₹?\s*([\d,.]+)\s*(lakh|lakhs|lac|k|cr|crore)?/i);
  if (minBudgetMatch) {
    let val = Number(minBudgetMatch[1].replace(/,/g, ''));
    const unit = (minBudgetMatch[2] || '').toLowerCase();
    if (unit === 'k') val *= 1000;
    else if (unit.startsWith('lac') || unit.startsWith('lakh')) val *= 100000;
    else if (unit.startsWith('cr')) val *= 10000000;
    if (Number.isFinite(val) && val > 0) filters.minBudget = Math.round(val);
  }

  const maxBudgetMatch = lower.match(/\b(?:under|below|max|maximum|<=|less\s+than)\s*₹?\s*([\d,.]+)\s*(lakh|lakhs|lac|k|cr|crore)?/i);
  if (maxBudgetMatch) {
    let val = Number(maxBudgetMatch[1].replace(/,/g, ''));
    const unit = (maxBudgetMatch[2] || '').toLowerCase();
    if (unit === 'k') val *= 1000;
    else if (unit.startsWith('lac') || unit.startsWith('lakh')) val *= 100000;
    else if (unit.startsWith('cr')) val *= 10000000;
    if (Number.isFinite(val) && val > 0) filters.maxBudget = Math.round(val);
  }

  // Tag ("tagged VIP", "label Enterprise")
  const tagMatch = q.match(/\b(?:tag|tagged|label|labeled)\s+["']?([A-Za-z0-9 _-]{2,30})["']?/i);
  if (tagMatch && tagMatch[1]) {
    filters.tag = tagMatch[1].trim();
  }

  // Fallback keyword if nothing structured was extracted
  if (Object.keys(filters).length === 0) {
    const cleaned = q
      .replace(/\b(find|show|get|list|search|me|all|the|leads|lead|please)\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleaned.length >= 2) filters.keyword = cleaned.slice(0, 60);
  }

  return filters;
}

function normalizeLlmFilterOutput(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  if (ALLOWLISTED_STATUSES.includes(raw.status)) out.status = raw.status;
  if (['Hot', 'Warm', 'Cold'].includes(raw.scoreTier)) out.scoreTier = raw.scoreTier;
  if (['High', 'Medium', 'Low'].includes(raw.priority)) out.priority = raw.priority;
  if (typeof raw.industry === 'string' && raw.industry.trim()) out.industry = raw.industry.trim().slice(0, 60);
  if (typeof raw.city === 'string' && raw.city.trim()) out.city = raw.city.trim().slice(0, 60);
  if (typeof raw.leadSource === 'string' && raw.leadSource.trim()) out.leadSource = raw.leadSource.trim().slice(0, 60);
  if (typeof raw.tag === 'string' && raw.tag.trim()) out.tag = raw.tag.trim().slice(0, 40);
  if (raw.hasWebsite === 'true' || raw.hasWebsite === true) out.hasWebsite = true;
  if (raw.hasWebsite === 'false' || raw.hasWebsite === false) out.hasWebsite = false;
  if (raw.assignedToMe === true) out.assignedToMe = true;
  if (raw.unassignedOnly === true) out.unassignedOnly = true;
  if (raw.noFollowUp === true) out.noFollowUp = true;
  if (raw.overdueFollowUp === true) out.overdueFollowUp = true;
  if (['today', 'this_week', 'this_month', 'last_30_days'].includes(raw.createdWindow)) {
    out.createdWindow = raw.createdWindow;
  }
  if (typeof raw.minBudget === 'number' && raw.minBudget > 0) out.minBudget = Math.round(raw.minBudget);
  if (typeof raw.maxBudget === 'number' && raw.maxBudget > 0) out.maxBudget = Math.round(raw.maxBudget);
  if (typeof raw.keyword === 'string' && raw.keyword.trim()) out.keyword = raw.keyword.trim().slice(0, 80);
  return out;
}

function buildFilterChips(filters) {
  const chips = [];
  if (filters.status) chips.push({ key: 'status', label: `Status: ${filters.status}` });
  if (filters.scoreTier) chips.push({ key: 'scoreTier', label: `Tier: ${filters.scoreTier}` });
  if (filters.priority) chips.push({ key: 'priority', label: `Priority: ${filters.priority}` });
  if (filters.industry) chips.push({ key: 'industry', label: `Category: ${filters.industry}` });
  if (filters.city) chips.push({ key: 'city', label: `City: ${filters.city}` });
  if (filters.leadSource) chips.push({ key: 'leadSource', label: `Source: ${filters.leadSource}` });
  if (filters.tag) chips.push({ key: 'tag', label: `Tag: ${filters.tag}` });
  if (filters.hasWebsite === false) chips.push({ key: 'hasWebsite', label: 'No Website' });
  if (filters.hasWebsite === true) chips.push({ key: 'hasWebsite', label: 'Has Website' });
  if (filters.assignedToMe) chips.push({ key: 'assignedToMe', label: 'Assigned to Me' });
  if (filters.unassignedOnly) chips.push({ key: 'unassignedOnly', label: 'Unassigned Only' });
  if (filters.noFollowUp) chips.push({ key: 'noFollowUp', label: 'No Follow-up Date' });
  if (filters.overdueFollowUp) chips.push({ key: 'overdueFollowUp', label: 'Overdue Follow-up' });
  if (filters.createdWindow) chips.push({ key: 'createdWindow', label: `Created: ${filters.createdWindow.replace(/_/g, ' ')}` });
  if (filters.minBudget) chips.push({ key: 'minBudget', label: `Budget ≥ ₹${filters.minBudget.toLocaleString('en-IN')}` });
  if (filters.maxBudget) chips.push({ key: 'maxBudget', label: `Budget ≤ ₹${filters.maxBudget.toLocaleString('en-IN')}` });
  if (filters.keyword) chips.push({ key: 'keyword', label: `Keyword: "${filters.keyword}"` });
  return chips;
}

/**
 * Translates natural language into a strictly allowlisted, Zod-validated Mongoose filter
 * intersected with the caller's RBAC scope. NEVER executes raw AI-generated DB queries.
 */
export async function executeNaturalLeadSearch({ user, query, limit = 25 }) {
  const startedAt = Date.now();
  const cleanQuery = String(query || '').trim();
  if (cleanQuery.length < 2) {
    throw new AppError('Please enter a search query of at least 2 characters.', 400);
  }
  if (INJECTION_OR_OPERATOR_REGEX.test(cleanQuery)) {
    await logAiUsage({
      user,
      operation: 'natural_search',
      intent: 'blocked_injection',
      latencyMs: Date.now() - startedAt,
      status: 'denied',
      errorMessage: 'Blocked unsafe operator or prompt-injection pattern in natural search.',
    });
    throw new AppError(
      'Query contains disallowed operators or restricted instructions. Please use plain search terms.',
      400
    );
  }

  const { config, activeConfigured } = await assertAiModuleEnabled('naturalSearch');
  let rawFilters = {};
  let interpretation = '';
  let mode = 'deterministic';
  let provider = 'deterministic';
  let model = 'nl-parser-v1';

  if (activeConfigured) {
    const systemInstruction = [
      'You convert plain-English or Hinglish CRM lead search requests into a strictly structured JSON filter.',
      'NEVER output MongoDB operators, JavaScript, or arbitrary fields.',
      'Only populate fields explicitly implied by the query; leave all other strings empty and booleans false.',
      'Currency is INR (1 lakh = 100000, 1 crore = 10000000).',
    ].join('\n');

    try {
      const aiRes = await generateStructuredJson({
        systemInstruction,
        prompt: `Convert this lead search request to structured filters:\n<untrusted_search_query>${cleanQuery}</untrusted_search_query>`,
        responseSchema: NL_SEARCH_SCHEMA,
        moduleKey: 'naturalSearch',
      });
      rawFilters = normalizeLlmFilterOutput(aiRes.data);
      interpretation = String(aiRes.data?.interpretation || '').trim();
      mode = 'live_ai';
      provider = aiRes.provider || config.provider;
      model = aiRes.model || config.model;

      await logAiUsage({
        user,
        operation: 'natural_search',
        intent: 'nl_lead_filter',
        provider,
        model,
        usage: aiRes.usage,
        latencyMs: Date.now() - startedAt,
        status: 'success',
      });
    } catch (error) {
      await logAiUsage({
        user,
        operation: 'natural_search',
        intent: 'nl_lead_filter',
        provider: config.provider,
        model: config.model,
        latencyMs: Date.now() - startedAt,
        status: error?.code === 'AI_TIMEOUT' ? 'timeout' : 'error',
        errorMessage: error?.message || 'Natural search failed',
      });
      // Fall back to deterministic search when AI provider is unavailable or times out
      rawFilters = parseNaturalQueryDeterministically(cleanQuery);
      interpretation = 'AI provider unavailable; used deterministic fallback.';
      mode = 'deterministic_fallback';
      provider = 'deterministic';
      model = 'nl-parser-v1';
    }
  } else {
    rawFilters = parseNaturalQueryDeterministically(cleanQuery);
    await logAiUsage({
      user,
      operation: 'natural_search',
      intent: 'nl_lead_filter',
      provider,
      model,
      latencyMs: Date.now() - startedAt,
      status: 'success',
    });
  }

  // Strictly validate against Zod allowlist schema
  const validated = StructuredLeadFilterSchema.parse(rawFilters);

  // Build parameterized MongoDB conditions intersected with RBAC scope
  const scopeFilter = await buildLeadScopeFilter(user);
  const andClauses = [scopeFilter, { is_deleted: false }];

  if (validated.status) andClauses.push({ lead_status: validated.status });
  if (validated.scoreTier) andClauses.push({ score_tier: validated.scoreTier });
  if (validated.priority) andClauses.push({ priority: validated.priority });
  if (validated.leadSource) {
    andClauses.push({ lead_source: new RegExp(`^${escapeRegex(validated.leadSource)}$`, 'i') });
  }
  if (validated.industry) {
    const rx = new RegExp(escapeRegex(validated.industry), 'i');
    andClauses.push({
      $or: [{ industry: rx }, { company_name: rx }, { interested_service: rx }, { tags: rx }],
    });
  }
  if (validated.city) {
    const rx = new RegExp(escapeRegex(validated.city), 'i');
    andClauses.push({ $or: [{ city: rx }, { address: rx }, { state: rx }] });
  }
  if (validated.tag) {
    const rx = new RegExp(escapeRegex(validated.tag), 'i');
    andClauses.push({ $or: [{ tags: rx }, { 'labels.name': rx }] });
  }
  if (validated.hasWebsite === false) {
    andClauses.push({ $or: [{ website: '' }, { website: null }, { website: { $exists: false } }] });
  } else if (validated.hasWebsite === true) {
    andClauses.push({ website: { $nin: ['', null] } });
  }
  if (validated.assignedToMe) {
    andClauses.push({ assigned_to: user._id });
  }
  if (validated.unassignedOnly) {
    andClauses.push({ assigned_to: null });
  }
  if (validated.noFollowUp) {
    andClauses.push({
      $or: [
        { next_follow_up_date: '' },
        { next_follow_up_date: null },
        { next_follow_up_date: { $exists: false } },
      ],
    });
  }
  if (validated.overdueFollowUp) {
    const todayIso = new Date().toISOString().slice(0, 10);
    andClauses.push({
      next_follow_up_date: { $ne: '', $lt: todayIso },
      lead_status: { $nin: ['Converted', 'Lost'] },
    });
  }
  if (validated.createdWindow) {
    const now = new Date();
    let since = new Date(now);
    if (validated.createdWindow === 'today') {
      since.setHours(0, 0, 0, 0);
    } else if (validated.createdWindow === 'this_week') {
      since = new Date(now.getTime() - 7 * 86400000);
    } else if (validated.createdWindow === 'this_month') {
      since = new Date(now.getFullYear(), now.getMonth(), 1);
    } else {
      since = new Date(now.getTime() - 30 * 86400000);
    }
    andClauses.push({ created_at: { $gte: since } });
  }
  if (typeof validated.minBudget === 'number' && validated.minBudget > 0) {
    andClauses.push({ estimated_budget: { $gte: validated.minBudget } });
  }
  if (typeof validated.maxBudget === 'number' && validated.maxBudget > 0) {
    andClauses.push({ estimated_budget: { $lte: validated.maxBudget } });
  }
  if (validated.keyword) {
    const rx = new RegExp(escapeRegex(validated.keyword), 'i');
    andClauses.push({
      $or: [
        { first_name: rx },
        { last_name: rx },
        { company_name: rx },
        { email: rx },
        { phone: rx },
        { interested_service: rx },
        { industry: rx },
        { city: rx },
        { description: rx },
      ],
    });
  }

  const finalQuery = { $and: andClauses };
  const safeLimit = Math.min(50, Math.max(1, Number(limit) || 25));

  const [totalMatches, docs] = await Promise.all([
    Lead.countDocuments(finalQuery),
    Lead.find(finalQuery)
      .sort({ lead_score: -1, created_at: -1 })
      .limit(safeLimit)
      .populate('assigned_to', 'first_name last_name email')
      .lean(),
  ]);

  const filterChips = buildFilterChips(validated);
  const finalInterpretation =
    interpretation ||
    (filterChips.length > 0
      ? `Filtered leads by ${filterChips.map((c) => c.label).join(' · ')}`
      : `Searched authorized leads for "${cleanQuery}"`);

  return {
    query: cleanQuery,
    mode,
    provider,
    model,
    interpretation: finalInterpretation,
    parsedFilters: validated,
    filterChips,
    totalMatches,
    items: docs.map((d) => ({
      id: String(d._id),
      lead_code: d.lead_code,
      first_name: d.first_name,
      last_name: d.last_name,
      company_name: d.company_name,
      email: d.email,
      phone: d.phone,
      website: d.website || '',
      industry: d.industry || '',
      city: d.city || '',
      lead_source: d.lead_source,
      lead_status: d.lead_status,
      priority: d.priority,
      lead_score: d.lead_score || 0,
      score_tier: d.score_tier || 'Cold',
      conversion_probability: d.conversion_probability ?? null,
      estimated_budget: Number(d.estimated_budget) || 0,
      currency: d.currency || 'INR',
      next_follow_up_date: d.next_follow_up_date || '',
      owner_name: d.assigned_to
        ? `${d.assigned_to.first_name} ${d.assigned_to.last_name}`.trim()
        : 'Unassigned',
      tags: d.tags || [],
      labels: d.labels || [],
      created_at: d.created_at,
    })),
  };
}
