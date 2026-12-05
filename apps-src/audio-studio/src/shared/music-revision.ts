/** Unknown historical entries stay visible until they can be classified safely. */
export function isMusicRevision(entry: { kinds?: readonly string[] }): boolean {
  return !entry.kinds?.length || entry.kinds.some((kind) => kind !== 'ask' && !kind.startsWith('ask.') && kind !== 'analysis' && !kind.startsWith('analysis.'));
}

/** Classify only records whose complete, nonempty recorded identity set is question-only. */
export function classifyHistoricalKinds(entry: { kinds?: string[]; diff?: { added?: string[]; updated?: string[]; removed?: string[]; paths?: Array<Array<string | number>> }; touchedIds?: string[]; actor?: { kind?: string; label?: string } }): string[] {
  if (entry.kinds?.length) return entry.kinds;
  if (!entry.diff || !Array.isArray(entry.touchedIds) || !Array.isArray(entry.diff.added) || !Array.isArray(entry.diff.updated) || !Array.isArray(entry.diff.removed)) return ['unknown'];
  const ids = [...entry.diff.added, ...entry.diff.updated, ...entry.diff.removed, ...entry.touchedIds];
  if (!ids.length || !entry.touchedIds.length || ids.some(id => typeof id !== 'string')) return ['unknown'];
  if (ids.every(id => /^(?:ask|cmt)\d+$/.test(id))) return ['ask'];
  const paths = entry.diff.paths;
  const analysisActor = entry.actor?.label?.toLowerCase() === 'analysis';
  if (analysisActor && !entry.diff.added.length && !entry.diff.removed.length && Array.isArray(paths) && paths.length > 0 && paths.every(path => Array.isArray(path) && path.length === 3 && path[0] === 'samples' && typeof path[1] === 'number' && (path[2] === 'analysisId' || path[2] === 'analysis'))) return ['analysis'];
  return ['unknown'];
}
