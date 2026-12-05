import { describe, expect, it } from 'vitest';
import { applyPunchStereo } from './master-punch';

function crest(samples: Float64Array): number {
  let peak = 0, sum = 0;
  for (const x of samples) { peak = Math.max(peak, Math.abs(x)); sum += x * x; }
  return peak / Math.sqrt(sum / samples.length);
}

describe('master transient shaper', () => {
  it('raises or lowers crest factor when accenting or softening repeated hits', () => {
    const source = Float64Array.from({ length: 48000 }, (_, i) => {
      const t = i % 6000;
      return (t < 240 ? Math.exp(-t / 100) : 0) + 0.1 * Math.sin(i * 0.11);
    });
    const accented = source.slice(), softened = source.slice();
    applyPunchStereo(accented, accented.slice(), { attack: 0.8, sustain: 0 }, 48000);
    applyPunchStereo(softened, softened.slice(), { attack: -0.8, sustain: 0 }, 48000);
    expect(crest(accented)).toBeGreaterThan(crest(source));
    expect(crest(softened)).toBeLessThan(crest(source));
  });
  it('leaves samples byte-identical at neutral settings', () => {
    const left = Float64Array.of(-0.2, 0, 0.7), right = left.slice(), original = left.slice();
    applyPunchStereo(left, right, { attack: 0, sustain: 0 }, 48000);
    expect(left).toEqual(original);
    expect(right).toEqual(original);
  });
});
