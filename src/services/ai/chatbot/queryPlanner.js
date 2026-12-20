import { planWithTools } from '../provider/llmProvider.js';
import { executeCrmTool, getAuthorizedToolDeclarations } from '../tools/crmToolRegistry.js';

function buildDeterministicToolPlan(user, message, intentInfo) {
  const lower = String(message || '').toLowerCase();
  const plan = [];

  if (intentInfo.coreferenceTarget?.id) {
    if (intentInfo.coreferenceTarget.type === 'lead' && user.role !== 'HR') {
      plan.push({ name: 'getLeadDetails', args: { query: intentInfo.coreferenceTarget.id } });
    } else if (intentInfo.coreferenceTarget.type === 'deal' && user.role !== 'HR') {
      plan.push({ name: 'getDealDetails', args: { query: intentInfo.coreferenceTarget.id } });
    }
  }

  if (user.role === 'HR') {
    if (/\b(lead|deal|revenue|pipeline|sales|customer|target|follow[\s-]?up)\b/i.test(lower)) {
      plan.push({ name: 'searchLeads', args: { query: '' } });
      return plan;
    }
    if (intentInfo.intent === 'employee' || /\b(employee|staff|department|onboarding|leave)\b/i.test(lower)) {
      plan.push({ name: 'getEmployeeDirectory', args: {} });
    }
    plan.push({ name: 'getDashboardOverview', args: {} });
    if (intentInfo.needsRag) plan.push({ name: 'searchCrmKnowledge', args: { query: message, topK: 4 } });
    return plan;
  }

  if (intentInfo.intent === 'follow_ups') {
    const mode = /\b(overdue|missed|late)\b/i.test(lower) ? 'overdue' : /\b(upcoming|next|week|tomorrow|kal)\b/i.test(lower) ? 'upcoming' : 'pending';
    plan.push({ name: 'getFollowUps', args: { mode } });
    if (mode === 'overdue') plan.push({ name: 'getOverdueLeads', args: {} });
  } else if (intentInfo.intent === 'analytics') {
    plan.push({ name: 'getDashboardOverview', args: { range: /\b(month|30|mahine)\b/i.test(lower) ? '30d' : 'all' } });
    if (/\b(month|mahine|compare|growth|trend)\b/i.test(lower)) plan.push({ name: 'getMonthlySalesComparison', args: {} });
    if (/\b(performance|executive|rep|team|top|leaderboard)\b/i.test(lower)) plan.push({ name: 'getTeamOrExecutivePerformance', args: {} });
  } else if (intentInfo.intent === 'deal') {
    if (/\b(pipeline|total|value|forecast|stage|stats|summary)\b/i.test(lower)) plan.push({ name: 'getDealPipelineStats', args: {} });
    if (/\b(won|closed\s+won)\b/i.test(lower)) plan.push({ name: 'searchDeals', args: { status: 'Won' } });
    else if (/\b(lost|closed\s+lost)\b/i.test(lower)) plan.push({ name: 'searchDeals', args: { status: 'Lost' } });
    else if (/\b(risk|at\s+risk)\b/i.test(lower)) plan.push({ name: 'searchDeals', args: { status: 'Open', healthStatus: 'At Risk' } });
    else if (/\b(upcoming|closing\s+soon|this\s+month)\b/i.test(lower)) plan.push({ name: 'getUpcomingDeals', args: { days: 30 } });
    else plan.push({ name: 'searchDeals', args: {} });
  } else if (intentInfo.intent === 'lead') {
    if (/\b(conversion|source|stats|how\s+many|kitne)\b/i.test(lower)) plan.push({ name: 'getLeadConversionStats', args: {} });
    if (/\b(hot)\b/i.test(lower)) plan.push({ name: 'searchLeads', args: { scoreTier: 'Hot' } });
    else if (/\b(overdue)\b/i.test(lower)) plan.push({ name: 'getOverdueLeads', args: {} });
    else plan.push({ name: 'searchLeads', args: {} });
  } else if (intentInfo.intent === 'employee') {
    plan.push({ name: 'getEmployeeDirectory', args: {} });
  } else if (intentInfo.intent === 'knowledge') {
    plan.push({ name: 'searchCrmKnowledge', args: { query: message, topK: 5 } });
  } else {
    plan.push({ name: 'getDashboardOverview', args: {} });
    plan.push({ name: 'searchCrmKnowledge', args: { query: message, topK: 4 } });
  }

  return plan;
}

export async function planAndExecuteTools({ user, message, history = [], intentInfo, contextPage = 'dashboard', onStatus }) {
  const authorizedDeclarations = getAuthorizedToolDeclarations(user);
  const plannerSystemPrompt = [
    'You are the tool-routing planner for SoSapient CRM AI Assistant.',
    `Authenticated user: ${user.first_name} ${user.last_name} (Role: ${user.role}, Current UI page: ${contextPage}).`,
    intentInfo.coreferenceTarget?.id
      ? `Last referenced CRM record in this conversation: ${intentInfo.coreferenceTarget.type} "${intentInfo.coreferenceTarget.label}" (id: ${intentInfo.coreferenceTarget.id}).`
      : 'No active prior record reference.',
    'Rules:',
    '1. Always call live CRM tools for any factual question about leads, deals, revenue, follow-ups, activities, employees, or analytics.',
    '2. Call searchCrmKnowledge for SOPs, policies, FAQs, or unstructured notes/email summaries.',
    '3. For write requests (change status, add note, schedule follow-up, move deal stage), call prepareCrmAction — NEVER claim an update happened.',
    '4. Understand English, Hindi, and Hinglish seamlessly.',
    '5. Call at most 3 focused tools per turn.',
  ].join('\n');

  const recentTurns = history.slice(-6).map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content.slice(0, 600) }],
  }));
  recentTurns.push({ role: 'user', parts: [{ text: message }] });

  if (typeof onStatus === 'function') onStatus('Analyzing your CRM request...');

  const llmPlan = await planWithTools({
    systemInstruction: plannerSystemPrompt,
    contents: recentTurns,
    functionDeclarations: authorizedDeclarations,
  });

  const providerMeta = { provider: llmPlan.provider, model: llmPlan.model };
  const plannerUsage = llmPlan.usage || { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  let plannedCalls = (llmPlan.functionCalls || []).slice(0, 3);

  if (plannedCalls.length === 0 && (intentInfo.needsLiveData || intentInfo.needsRag)) {
    plannedCalls = buildDeterministicToolPlan(user, message, intentInfo).slice(0, 3);
  }
  if (intentInfo.needsRag && !plannedCalls.some((c) => c.name === 'searchCrmKnowledge') && plannedCalls.length < 3) {
    plannedCalls.push({ name: 'searchCrmKnowledge', args: { query: message, topK: 4 } });
  }

  if (plannedCalls.length > 0 && typeof onStatus === 'function') {
    const names = plannedCalls.map((c) => c.name);
    if (names.includes('searchCrmKnowledge') && names.length === 1) onStatus('Searching CRM knowledge base...');
    else if (names.includes('prepareCrmAction')) onStatus('Preparing confirmed CRM action...');
    else onStatus('Querying live MongoDB CRM data...');
  }

  const toolResults = await Promise.all(plannedCalls.map((call) => executeCrmTool(user, call.name, call.args || {})));
  return { toolResults, toolsUsed: plannedCalls.map((c) => c.name), plannerUsage, providerMeta };
}
