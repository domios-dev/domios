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
