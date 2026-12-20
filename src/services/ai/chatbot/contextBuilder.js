export function buildEvidenceContext({ user, toolResults = [], intentInfo, contextPage = 'dashboard' }) {
  const verifiedToolOutputs = [];
  const rbacDenials = [];
  const allSources = [];
  const seenSourceKeys = new Set();
  let pendingAction = null;
  let retrievedChunksCount = 0;
  let ambiguousFound = false;

  for (const res of toolResults) {
    if (res.denied) {
      rbacDenials.push({ tool: res.toolName, message: res.error });
      continue;
    }
    if (!res.ok) {
      verifiedToolOutputs.push({ tool: res.toolName, error: res.error });
      continue;
    }
    if (res.toolName === 'searchCrmKnowledge' && res.data?.chunksCount) {
      retrievedChunksCount += Number(res.data.chunksCount) || 0;
    }
    if (res.data?.ambiguous) ambiguousFound = true;
    if (res.pendingAction && !pendingAction) pendingAction = res.pendingAction;

    verifiedToolOutputs.push({ tool: res.toolName, data: res.data });
    for (const card of res.sources || []) {
      const key = `${card.type}:${card.id || card.code || card.title}`;
      if (!seenSourceKeys.has(key)) {
        seenSourceKeys.add(key);
        allSources.push(card);
      }
    }
  }

  let primaryRecordRef = null;
  const singleLeadOrDeal = allSources.filter((s) => s.type === 'lead' || s.type === 'deal');
  if (singleLeadOrDeal.length === 1) {
    primaryRecordRef = {
      type: singleLeadOrDeal[0].type,
      id: singleLeadOrDeal[0].id,
      code: singleLeadOrDeal[0].code,
      label: singleLeadOrDeal[0].title,
    };
  }

  let serializedEvidence = JSON.stringify(
    {
      dataFreshnessUtc: new Date().toISOString(),
      authenticatedUser: { name: `${user.first_name} ${user.last_name}`.trim(), role: user.role, activePage: contextPage },
      intent: intentInfo.intent,
      language: intentInfo.language,
      ambiguousMatch: ambiguousFound,
      rbacDenials,
      pendingAction: pendingAction ? { summary: pendingAction.summary, status: 'awaiting_user_confirmation' } : null,
      verifiedData: verifiedToolOutputs,
    },
    null,
    2
  );

  if (serializedEvidence.length > 18000) {
    serializedEvidence = `${serializedEvidence.slice(0, 18000)}\n... [truncated to stay within context budget]`;
  }

  return {
    serializedEvidence,
    sources: allSources.slice(0, 8),
    pendingAction,
    primaryRecordRef,
    rbacDenials,
    ambiguousFound,
    retrievedChunksCount,
  };
}
