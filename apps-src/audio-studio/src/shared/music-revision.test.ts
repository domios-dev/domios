import { describe, expect, it } from 'vitest';
import { classifyHistoricalKinds, isMusicRevision } from './music-revision';

describe('historical music revisions', () => {
  it('recognises an unambiguous question-only record', () => {
    expect(isMusicRevision({ kinds: classifyHistoricalKinds({ diff: { added: ['ask1'], updated: [], removed: [] }, touchedIds: ['ask1'] }) })).toBe(false);
  });
  it('keeps mixed records', () => {
    expect(isMusicRevision({ kinds: classifyHistoricalKinds({ diff: { added: [], updated: ['ask1', 'clip1'], removed: [] }, touchedIds: ['ask1', 'clip1'] }) })).toBe(true);
  });
  it('classifies analysis only with actor and precise paths', () => {
    const diff = { added: [], updated: ['smp1'], removed: [], paths: [['samples', 0, 'analysisId']] as Array<Array<string | number>> };
    expect(isMusicRevision({ kinds: classifyHistoricalKinds({ actor: { label: 'analysis' }, diff, touchedIds: ['smp1'] }) })).toBe(false);
    expect(isMusicRevision({ kinds: classifyHistoricalKinds({ actor: { label: 'analysis' }, diff: { ...diff, paths: undefined }, touchedIds: ['smp1'] }) })).toBe(true);
    expect(isMusicRevision({ kinds: classifyHistoricalKinds({ actor: { label: 'Composer' }, diff, touchedIds: ['smp1'] }) })).toBe(true);
  });
  it('keeps records without enough evidence', () => {
    expect(isMusicRevision({ kinds: classifyHistoricalKinds({}) })).toBe(true);
  });
});
