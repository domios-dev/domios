import { describe, expect, it } from 'vitest';
import { applyGlueCompressorStereo } from './compressor';
import { applyAutomatedGlue } from './master-glue-auto';

describe('automated master glue', () => {
  it('matches existing glue for a constant threshold and responds to a lower threshold', () => {
    const source = Float64Array.from({ length: 48000 }, (_, i) => .8 * Math.sin(i * .1));
    const fixed = source.slice(), fixedR = source.slice();
    const automated = source.slice(), autoR = source.slice();
    const moved = source.slice(), movedR = source.slice();
    applyGlueCompressorStereo(fixed, fixedR, { thresholdDb: -18, ratio: 4 }, 48000);
    applyAutomatedGlue(automated, autoR, 4, 48000, () => -18);
    applyAutomatedGlue(moved, movedR, 4, 48000, i => i < 24000 ? -18 : -30);
    for (let i = 0; i < source.length; i++) expect(automated[i]).toBeCloseTo(fixed[i], 12);
    expect(Math.abs(moved[47000])).toBeLessThan(Math.abs(fixed[47000]));
  });
});
