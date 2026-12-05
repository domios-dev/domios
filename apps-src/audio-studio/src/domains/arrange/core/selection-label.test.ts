import { expect, it } from 'vitest';
import { formatSelectionLabel } from './selection-label';

it('formats migrated selections in the arrangement and ask views', () => {
  expect(formatSelectionLabel({ kind: 'time_range', startBeat: 32, endBeat: 48, startSec: 16, endSec: 24, laneIds: ['lane2'] })).toBe('bars 9:1..13:1 lane2');
  expect(formatSelectionLabel({ kind: 'notes', patternId: 'pat1', noteIds: ['n3', 'n4'], clipId: 'clip1' })).toBe('pat1 notes n3,n4 (via clip1)');
  expect(formatSelectionLabel({ kind: 'spectrogram_region', sampleId: 'smp3', startSec: 0.2, endSec: 0.9, lowHz: 2000, highHz: 6000 })).toBe('smp3 0.200s..0.900s 2000Hz..6000Hz');
});
