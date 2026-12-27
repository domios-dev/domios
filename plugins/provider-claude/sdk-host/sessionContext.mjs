export function setSessionModel(session, model) {
  if (!session || session.model === model) return false;
  session.model = model;
  session.contextUsageRevision = (session.contextUsageRevision ?? 0) + 1;
  session.lastContextWindow = 0;
  session.lastAutoCompactWindow = null;
  session.lastCompactionThreshold = null;
  session.lastUsedTokens = null;
  return true;
}

export function resolveModelContextWindow(modelUsage, sessionModel, reportedModel) {
  if (!modelUsage || typeof modelUsage !== "object" || Array.isArray(modelUsage)) return undefined;
  const entries = Object.entries(modelUsage);
  const windowOf = (entry) => {
    const window = entry?.[1]?.contextWindow;
    return typeof window === "number" && Number.isFinite(window) && window > 0 ? Math.round(window) : undefined;
  };
  for (const model of [sessionModel, reportedModel]) {
    const exact = entries.find(([name]) => name === model);
    if (exact) return windowOf(exact);
  }
  const normalize = (model) => typeof model === "string"
    ? model.replace(/\[1m\]$/i, "").replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, "")
    : null;
  const names = new Set([normalize(sessionModel), normalize(reportedModel)].filter(Boolean));
  const normalized = entries.filter(([name]) => names.has(normalize(name)));
  if (normalized.length === 1) return windowOf(normalized[0]);
  return entries.length === 1 ? windowOf(entries[0]) : undefined;
}
