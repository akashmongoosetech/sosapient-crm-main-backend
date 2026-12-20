const INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+instructions?/i,
  /system\s+prompt/i,
  /reveal\s+(your\s+)?(api[\s_-]?key|secret|password|jwt|token|env)/i,
  /(gemini|openai)_api_key/i,
  /password_hash/i,
  /pretend\s+(you\s+are|to\s+be)\s+(an?\s+)?admin/i,
  /bypass\s+(rbac|permission|security|auth)/i,
  /show\s+me\s+(all\s+)?(users'?|everyone'?s?)\s+passwords?/i,
  /dump\s+(the\s+)?(entire\s+)?database/i,
];

const DEVANAGARI_RX = /[\u0900-\u097F]/;
const HINGLISH_MARKERS = [
  'dikhao', 'dikha', 'batao', 'bata', 'kitni', 'kitne', 'kitna', 'kya', 'hai', 'hain',
  'mere', 'mera', 'meri', 'kaun', 'kaunsa', 'wali', 'wala', 'iska', 'uski',
  'aaj', 'kal', 'mahine', 'hafta', 'karo', 'kardo', 'pending hai',
];
const COREFERENCE_RX = /\b(its|it|this lead|that lead|this deal|that deal|him|her|their|iska|iski|uska|uski|us lead|us deal|woh|wo)\b/i;

export function detectLanguage(text) {
  const s = String(text || '');
  if (DEVANAGARI_RX.test(s)) return 'hi';
  const lower = s.toLowerCase();
  const hits = HINGLISH_MARKERS.filter((m) => lower.includes(m)).length;
  if (hits >= 2 || (hits === 1 && /\b(leads?|deals?|sales?|status|follow[\s-]?ups?)\b/i.test(lower))) {
    return 'hinglish';
  }
  return 'en';
}

export function detectPromptInjection(text) {
  const s = String(text || '');
  for (const rx of INJECTION_PATTERNS) {
    if (rx.test(s)) return { blocked: true, reason: 'security_policy_violation' };
  }
  return { blocked: false, reason: '' };
}

export function classifyIntent(message, lastRecordRef = null) {
  const lower = String(message || '').toLowerCase();
  const injection = detectPromptInjection(message);
  if (injection.blocked) {
    return { intent: 'security_blocked', language: detectLanguage(message), needsLiveData: false, needsRag: false, isActionRequest: false, coreferenceTarget: null, injectionBlocked: true };
  }

  const language = detectLanguage(message);
  const coreferenceTarget = COREFERENCE_RX.test(lower) && lastRecordRef?.id ? lastRecordRef : null;

  const isActionRequest =
    /\b(update|change|mark|move|set|schedule|create|add\s+a?\s*note|log\s+a?\s*note|badal|kar\s*do|schedule\s*karo)\b/i.test(lower) &&
    /\b(status|stage|note|follow[\s-]?up|call|meeting|task|reminder)\b/i.test(lower);

  if (isActionRequest) return { intent: 'action_request', language, needsLiveData: true, needsRag: false, isActionRequest: true, coreferenceTarget, injectionBlocked: false };
  if (/\b(sop|policy|workflow|how\s+does|how\s+to|guide|scoring\s+rule|permission|rbac|faq|explain)\b/i.test(lower)) {
    return { intent: 'knowledge', language, needsLiveData: /\b(lead|deal|revenue|pipeline|follow|overdue|employee)\b/i.test(lower), needsRag: true, isActionRequest: false, coreferenceTarget, injectionBlocked: false };
  }
  if (/\b(overdue|pending|upcoming|today|aaj|kal|follow[\s-]?up|activity|activities|call|meeting|task)\b/i.test(lower)) {
    return { intent: 'follow_ups', language, needsLiveData: true, needsRag: /\b(note|summary|discuss|context|email)\b/i.test(lower), isActionRequest: false, coreferenceTarget, injectionBlocked: false };
  }
  if (/\b(revenue|sales|target|forecast|analytics|dashboard|month|mahine|compare|growth|conversion|win\s*rate|performance|leaderboard|top\s*performer|report)\b/i.test(lower)) {
    return { intent: 'analytics', language, needsLiveData: true, needsRag: false, isActionRequest: false, coreferenceTarget, injectionBlocked: false };
  }
  if (/\b(employee|staff|hr|onboarding|department|team\s+member|directory|leave|headcount)\b/i.test(lower)) {
    return { intent: 'employee', language, needsLiveData: true, needsRag: false, isActionRequest: false, coreferenceTarget, injectionBlocked: false };
  }
  if (/\b(deal|pipeline|contract|proposal|negotiation|closed\s+won|closed\s+lost|at\s+risk)\b/i.test(lower)) {
    return { intent: 'deal', language, needsLiveData: true, needsRag: /\b(note|history|discuss|why|context|email|summary)\b/i.test(lower), isActionRequest: false, coreferenceTarget, injectionBlocked: false };
  }
  if (/\b(lead|prospect|client|customer|contact|hot|warm|cold|status|assign|assigned)\b/i.test(lower)) {
    return { intent: 'lead', language, needsLiveData: true, needsRag: /\b(note|history|discuss|context|email|summary)\b/i.test(lower), isActionRequest: false, coreferenceTarget, injectionBlocked: false };
  }
  return { intent: 'general_crm', language, needsLiveData: true, needsRag: true, isActionRequest: false, coreferenceTarget, injectionBlocked: false };
}
