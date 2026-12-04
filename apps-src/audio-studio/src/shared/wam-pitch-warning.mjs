export const WAM_PITCH_WARNING = 'pitch expressions are not supported on WAM instruments; note rendered at fixed pitch';

/** Whether a pattern can sound through a WAM in the current arrangement. */
export function patternUsesWam(doc, patternId) {
  const pattern = (doc.patterns ?? []).find(item => item.id === patternId);
  if (!pattern) return false;
  const clips = (doc.clips ?? []).filter(clip => clip.source?.kind === 'pattern' && clip.source.patternId === patternId);
  const isWam = id => (doc.instruments ?? []).some(instrument => instrument.id === id && instrument.engine === 'wam');
  if (!clips.length) return isWam(pattern.instrumentId);
  return clips.some(clip => {
    const lane = (doc.lanes ?? []).find(item => item.id === clip.laneId);
    return isWam(lane?.instrumentId ?? pattern.instrumentId);
  });
}

export function hasWamPitchExpressions(doc) {
  return (doc.patterns ?? []).some(pattern => pattern.notes?.some(note => note.pitchExpression !== undefined) && patternUsesWam(doc, pattern.id));
}
