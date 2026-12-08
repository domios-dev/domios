import { describe, expect, it } from 'vitest';
import { applyMasterPump } from './master-pump';

describe('master pump', () => {
  it('ducks non-key audio by the requested depth while preserving the source lane', () => {
    const n = 4800, key = new Float64Array(n).fill(1), source = new Float64Array(n).fill(.25);
    const left = new Float64Array(n).fill(1.25), right = left.slice();
    applyMasterPump(left, right, { left: key, right: key }, { left: source, right: source },
      { source: 'lane1', depth: .75, attackMs: 0, releaseMs: 100 }, 48000, 120, 0);
    expect(left[100]).toBeCloseTo(.5, 6);
    expect(right[100]).toBeCloseTo(.5, 6);
  });
  it('tracks automation at section boundaries and leaves zero-depth audio unchanged', () => {
    const n = 48000, key = new Float64Array(n).fill(1), left = new Float64Array(n).fill(1), right = left.slice();
    applyMasterPump(left, right, { left: key, right: key }, undefined,
      { source: 'lane1', depth: 0, attackMs: 0, releaseMs: 50 }, 48000, 120, 0,
      (beat) => beat >= 1 ? .5 : 0);
    expect(left[100]).toBe(1);
    expect(left[30000]).toBeCloseTo(.5, 6);
  });
  it('honors the attack time for a synced envelope', () => {
    const left = new Float64Array(4800).fill(1), right = left.slice();
    applyMasterPump(left, right, undefined, undefined,
      { source: '1/4', depth: 0.5, attackMs: 10, releaseMs: 100 }, 48000, 120, 0);
    expect(left[0]).toBe(1);
    expect(left[480]).toBeLessThan(.55);
  });
  it('syncs its envelope to quarter notes', () => {
    const left = new Float64Array(48000).fill(1), right = left.slice();
    applyMasterPump(left, right, undefined, undefined,
      { source: '1/4', depth: .5, attackMs: 0, releaseMs: 100 }, 48000, 120, 0);
    expect(left[0]).toBeCloseTo(.5, 5);
    expect(left[12000]).toBeGreaterThan(.9);
    expect(left[24000]).toBeCloseTo(.5, 5);
  });
});
