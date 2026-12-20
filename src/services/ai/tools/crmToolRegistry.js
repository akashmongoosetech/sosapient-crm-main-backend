import { Type } from '@google/genai';
import { getLeadConversionStats, getLeadDetails, getLeadsByAssignee, getOverdueLeads, searchLeads } from './leadTools.js';
import { getDealDetails, getDealPipelineStats, getUpcomingDeals, searchDeals } from './dealTools.js';
import { getCustomerInteractionHistory, getFollowUps } from './activityTools.js';
import { getEmployeeDirectory, getTeamOrExecutivePerformance } from './employeeTools.js';
import { getDashboardOverview, getMonthlySalesComparison } from './analyticsTools.js';
import { prepareCrmAction } from './actionTools.js';
import { retrieveRelevantKnowledge } from '../rag/retrievalService.js';

const SALES_ROLES = ['Admin', 'Manager', 'Sales Executive'];
const ALL_ROLES = ['Admin', 'Manager', 'Sales Executive', 'HR'];

const TOOL_DEFINITIONS = [
  {
    name: 'searchLeads',
    allowedRoles: SALES_ROLES,
    description: 'Search live CRM leads by person name, company, lead code, email, status, priority, scoreTier (Hot/Warm/Cold), or source.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: { type: Type.STRING, description: 'Name, company, email, phone, or lead code' },
        status: { type: Type.STRING, description: 'Lead status filter' },
        priority: { type: Type.STRING, description: 'Low, Medium, High, Urgent' },
        scoreTier: { type: Type.STRING, description: 'Hot, Warm, Cold' },
        source: { type: Type.STRING, description: 'Lead source' },
        limit: { type: Type.NUMBER, description: 'Max records (1-20)' },
      },
    },
    jsonSchema: { type: 'object', properties: { query: { type: 'string' }, status: { type: 'string' }, priority: { type: 'string' }, scoreTier: { type: 'string' }, source: { type: 'string' }, limit: { type: 'number' } } },
    execute: searchLeads,
  },
  {
    name: 'getLeadDetails',
    allowedRoles: SALES_ROLES,
    description: 'Fetch complete live details, notes, activities, assignment history, and emails for a specific lead.',
    parameters: { type: Type.OBJECT, properties: { query: { type: Type.STRING } }, required: ['query'] },
    jsonSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    execute: getLeadDetails,
  },
  {
    name: 'getLeadsByAssignee',
    allowedRoles: SALES_ROLES,
    description: 'Fetch leads assigned to a specific sales executive by name, or current user if omitted.',
    parameters: { type: Type.OBJECT, properties: { assigneeName: { type: Type.STRING } } },
    jsonSchema: { type: 'object', properties: { assigneeName: { type: 'string' } } },
    execute: getLeadsByAssignee,
  },
  {
    name: 'getOverdueLeads',
    allowedRoles: SALES_ROLES,
    description: 'Fetch active leads whose next follow-up date is overdue.',
    parameters: { type: Type.OBJECT, properties: {} },
    jsonSchema: { type: 'object', properties: {} },
    execute: getOverdueLeads,
  },
  {
    name: 'getLeadConversionStats',
    allowedRoles: SALES_ROLES,
    description: 'Get live lead counts by status, source breakdown, and conversion rates.',
    parameters: { type: Type.OBJECT, properties: {} },
    jsonSchema: { type: 'object', properties: {} },
    execute: getLeadConversionStats,
  },
  {
    name: 'searchDeals',
    allowedRoles: SALES_ROLES,
    description: 'Search live deals by title, company, deal code, stage, status (Open/Won/Lost), healthStatus, or assignee name.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: { type: Type.STRING },
        stage: { type: Type.STRING },
        status: { type: Type.STRING },
        healthStatus: { type: Type.STRING },
        assigneeName: { type: Type.STRING },
        limit: { type: Type.NUMBER },
      },
    },
    jsonSchema: { type: 'object', properties: { query: { type: 'string' }, stage: { type: 'string' }, status: { type: 'string' }, healthStatus: { type: 'string' }, assigneeName: { type: 'string' }, limit: { type: 'number' } } },
    execute: searchDeals,
  },
  {
    name: 'getDealDetails',
    allowedRoles: SALES_ROLES,
    description: 'Get full live details, notes, and stage history for a specific deal.',
    parameters: { type: Type.OBJECT, properties: { query: { type: Type.STRING } }, required: ['query'] },
    jsonSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    execute: getDealDetails,
  },
  {
    name: 'getUpcomingDeals',
    allowedRoles: SALES_ROLES,
    description: 'Fetch open deals expected to close within the next N days (default 30).',
    parameters: { type: Type.OBJECT, properties: { days: { type: Type.NUMBER } } },
    jsonSchema: { type: 'object', properties: { days: { type: 'number' } } },
    execute: getUpcomingDeals,
  },
  {
    name: 'getDealPipelineStats',
    allowedRoles: SALES_ROLES,
    description: 'Get live deal pipeline totals by stage, won revenue, open pipeline value, forecast, and win rate.',
    parameters: { type: Type.OBJECT, properties: {} },
    jsonSchema: { type: 'object', properties: {} },
    execute: getDealPipelineStats,
  },
  {
    name: 'getFollowUps',
    allowedRoles: SALES_ROLES,
    description: 'Get pending, overdue, or upcoming CRM follow-up activities, calls, meetings, and tasks.',
    parameters: { type: Type.OBJECT, properties: { mode: { type: Type.STRING }, query: { type: Type.STRING } } },
    jsonSchema: { type: 'object', properties: { mode: { type: 'string' }, query: { type: 'string' } } },
    execute: getFollowUps,
  },
  {
    name: 'getCustomerInteractionHistory',
    allowedRoles: SALES_ROLES,
    description: 'Fetch combined customer info, activities, and email history for a company or contact.',
    parameters: { type: Type.OBJECT, properties: { query: { type: Type.STRING } }, required: ['query'] },
    jsonSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    execute: getCustomerInteractionHistory,
  },
  {
    name: 'getEmployeeDirectory',
    allowedRoles: ALL_ROLES,
    description: 'Search employees by name, code, department, designation, or employment status.',
    parameters: { type: Type.OBJECT, properties: { query: { type: Type.STRING }, department: { type: Type.STRING }, status: { type: Type.STRING } } },
    jsonSchema: { type: 'object', properties: { query: { type: 'string' }, department: { type: 'string' }, status: { type: 'string' } } },
    execute: getEmployeeDirectory,
  },
  {
    name: 'getTeamOrExecutivePerformance',
    allowedRoles: SALES_ROLES,
    description: 'Get live sales executive or team performance metrics.',
    parameters: { type: Type.OBJECT, properties: { employeeName: { type: Type.STRING } } },
    jsonSchema: { type: 'object', properties: { employeeName: { type: 'string' } } },
    execute: getTeamOrExecutivePerformance,
  },
  {
    name: 'getDashboardOverview',
    allowedRoles: ALL_ROLES,
    description: 'Get live KPI overview: Sales KPIs for sales roles, or HR workforce KPIs for HR role.',
    parameters: { type: Type.OBJECT, properties: { scope: { type: Type.STRING }, range: { type: Type.STRING } } },
    jsonSchema: { type: 'object', properties: { scope: { type: 'string' }, range: { type: 'string' } } },
    execute: getDashboardOverview,
  },
  {
    name: 'getMonthlySalesComparison',
    allowedRoles: SALES_ROLES,
    description: 'Compare current month vs previous month revenue and 6-month sales trend.',
    parameters: { type: Type.OBJECT, properties: {} },
    jsonSchema: { type: 'object', properties: {} },
    execute: getMonthlySalesComparison,
  },
  {
    name: 'searchCrmKnowledge',
    allowedRoles: ALL_ROLES,
    description: 'Retrieve relevant unstructured context from the RAG vector store (SOPs, FAQs, notes, email summaries).',
    parameters: { type: Type.OBJECT, properties: { query: { type: Type.STRING }, topK: { type: Type.NUMBER } }, required: ['query'] },
    jsonSchema: { type: 'object', properties: { query: { type: 'string' }, topK: { type: 'number' } }, required: ['query'] },
    execute: async (user, args = {}) => {
      const res = await retrieveRelevantKnowledge({ user, query: String(args.query || ''), topK: Math.min(8, Math.max(1, Number(args.topK) || 5)) });
      return {
        data: {
          retrievalMode: res.mode,
          chunksCount: res.chunks.length,
          chunks: res.chunks.map((c) => ({ title: c.title, sourceType: c.sourceType, score: c.score, excerpt: c.text })),
        },
        sources: res.sources,
      };
    },
  },
  {
    name: 'prepareCrmAction',
    allowedRoles: SALES_ROLES,
    description: 'Prepare a user-confirmed CRM write action (update_lead_status, add_lead_note, create_follow_up, update_deal_stage).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        actionType: { type: Type.STRING },
        targetQuery: { type: Type.STRING },
        newStatus: { type: Type.STRING },
        newStage: { type: Type.STRING },
        noteText: { type: Type.STRING },
        title: { type: Type.STRING },
        dueDate: { type: Type.STRING },
        activityType: { type: Type.STRING },
      },
      required: ['actionType'],
    },
    jsonSchema: {
      type: 'object',
      properties: {
        actionType: { type: 'string' },
        targetQuery: { type: 'string' },
        newStatus: { type: 'string' },
        newStage: { type: 'string' },
        noteText: { type: 'string' },
        title: { type: 'string' },
        dueDate: { type: 'string' },
        activityType: { type: 'string' },
      },
      required: ['actionType'],
    },
    execute: prepareCrmAction,
  },
];

const TOOL_MAP = new Map(TOOL_DEFINITIONS.map((t) => [t.name, t]));

export function getAuthorizedToolDeclarations(user) {
  return TOOL_DEFINITIONS.filter((tool) => tool.allowedRoles.includes(user.role)).map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    jsonSchema: tool.jsonSchema,
  }));
}

export async function executeCrmTool(user, toolName, args = {}) {
  const tool = TOOL_MAP.get(toolName);
  if (!tool) {
    return { ok: false, toolName, error: `Unknown CRM tool: ${toolName}`, data: null, sources: [], pendingAction: null };
  }
  if (!tool.allowedRoles.includes(user.role)) {
    return { ok: false, toolName, denied: true, error: `Access denied: Your role (${user.role}) is not authorized to access ${toolName}.`, data: null, sources: [], pendingAction: null };
  }
  try {
    const result = await tool.execute(user, args || {});
    return {
      ok: true,
      toolName,
      denied: false,
      data: result?.data ?? null,
      sources: Array.isArray(result?.sources) ? result.sources : [],
      pendingAction: result?.pendingAction || null,
    };
  } catch (err) {
    return {
      ok: false,
      toolName,
      denied: err?.code === 'RBAC_DENIED' || err?.statusCode === 403,
      error: err?.message || 'Tool execution error',
      data: null,
      sources: [],
      pendingAction: null,
    };
  }
}
