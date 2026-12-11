import { describe, expect, it } from 'vitest';
import { applyParallelCompressionStereo } from './master-parallel';

describe('master parallel compression', () => {
  it('is byte-identical to bypass at mix zero', () => {
    const left = Float64Array.of(-0.2, 0, 0.7), right = left.slice(), original = left.slice();
    applyParallelCompressionStereo(left, right, { thresholdDb: -24, ratio: 4, mix: 0 }, 48000);
    expect(left).toEqual(original);
    expect(right).toEqual(original);
  });
  it('reduces loud material at full wet', () => {
    const left = new Float64Array(48000).fill(0.8), right = left.slice();
    applyParallelCompressionStereo(left, right, { thresholdDb: -24, ratio: 4, mix: 1 }, 48000);
    expect(left[47999]).toBeLessThan(0.6);
    expect(right[47999]).toBe(left[47999]);
  });
});
