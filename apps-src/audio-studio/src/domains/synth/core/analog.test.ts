import { describe, expect, it } from 'vitest';
import { BUILT_IN_ENGINE_MAP, defaultParamsForEngine } from './registry';
import { renderNotes } from './render-notes';
import { FilterSvfBlock } from './blocks/filter-svf';
import type { Instrument, ParamValue } from '../../../shared/contract';

const engine = BUILT_IN_ENGINE_MAP.get('subtractive')!;
const note = [{ pitch: 60, startSec: 0, durSec: 0.45, velocity: 0.9, seed: 457 }];
function render(overrides: Record<string, ParamValue> = {}) {
  const instrument: Instrument = { id: 'analog', name: 'Analog', engine: 'subtractive', version: 1, params: { ...defaultParamsForEngine(engine), 'amp.gain': 0, 'amp.env': { a: 0.001, d: 0, s: 1, r: 0.02 }, 'filter.type': 'off', 'osc1.wave': 'saw', 'osc1.level': 1, ...overrides } };
  return renderNotes(instrument, note, { sampleRate: 48000, durationSec: 0.45 });
}
function energy(buf: Float32Array) { return buf.reduce((sum, v) => sum + v * v, 0); }

describe('analog subtractive controls', () => {
  it('unison spread increases side energy while retaining audible mid energy', () => {
    const mono = render();
    const wide = render({ 'unison.voices': 7, 'unison.detune': 22, 'unison.spread': 0.9 });
    let mid = 0, side = 0;
    for (let i = 0; i < wide.left.length; i++) {
      mid += ((wide.left[i] + wide.right[i]) * 0.5) ** 2;
      side += ((wide.left[i] - wide.right[i]) * 0.5) ** 2;
    }
    expect(energy(mono.left)).toBeGreaterThan(1);
    expect(side).toBeGreaterThan(mid * 0.001);
    const detuned = render({ 'unison.voices': 7, 'unison.detune': 22 });
    const centered = render({ 'unison.voices': 7, 'unison.detune': 0 });
    let detuneResidual = 0;
    for (let i = 0; i < detuned.left.length; i++) detuneResidual += (detuned.left[i] - centered.left[i]) ** 2;
    expect(detuneResidual).toBeGreaterThan(1);
  });

  it('seeded drift renders byte-identically', () => {
    const a = render({ drift: 0.65 });
    const b = render({ drift: 0.65 });
    expect(Array.from(a.left)).toEqual(Array.from(b.left));
    expect(Array.from(a.right)).toEqual(Array.from(b.right));
  });

  it('pitch envelope shifts the onset frequency relative to its sustain', () => {
    const bent = render({ 'pitch.env': { a: 0, d: 0.15, s: 0, r: 0 }, 'pitch.env_amount': 12 });
    const estimate = (start: number, end: number) => {
      let crossings = 0;
      const lo = Math.floor(start * 48000), hi = Math.floor(end * 48000);
      for (let i = lo + 1; i < hi; i++) if (bent.left[i - 1] <= 0 && bent.left[i] > 0) crossings++;
      return crossings / (end - start);
    };
    expect(estimate(0.002, 0.022)).toBeGreaterThan(estimate(0.25, 0.4) * 1.2);
  });

  it('oscillator hard sync changes the second oscillator waveform', () => {
    const synced = render({ 'osc2.level': 0.75, 'osc2.octave': 1, 'osc2.ratio': 2.1, 'osc2.sync': true });
    const free = render({ 'osc2.level': 0.75, 'osc2.octave': 1, 'osc2.ratio': 2.1 });
    let delta = 0;
    for (let i = 0; i < synced.left.length; i++) delta += Math.abs(synced.left[i] - free.left[i]);
    expect(delta).toBeGreaterThan(1);
    const period = Math.round(48000 / 261.625565);
    const periodicity = (signal: Float32Array) => {
      let cross = 0, aa = 0, bb = 0;
      for (let i = 7200; i < 18000; i++) {
        const a = signal[i], b = signal[i + period];
        cross += a * b; aa += a * a; bb += b * b;
      }
      return cross / Math.sqrt(aa * bb);
    };
    expect(periodicity(synced.left)).toBeGreaterThan(periodicity(free.left));
  });

  it('ladder remains finite at maximum resonance and drive and has a four-pole rolloff', () => {
    const filter = new FilterSvfBlock('ladder', 1000, 20, 0, 0, 60, 48000, 1);
    const input = new Float64Array(32);
    let peak = 0;
    for (let b = 0; b < 100; b++) {
      for (let i = 0; i < 32; i++) input[i] = Math.sin(2 * Math.PI * 1500 * (b * 32 + i) / 48000);
      filter.process(32, { in: { L: input, R: null } });
      for (const x of filter.outL) { expect(Number.isFinite(x)).toBe(true); peak = Math.max(peak, Math.abs(x)); }
    }
    expect(peak).toBeLessThan(2.1);

    const response = (hz: number) => {
      const f = new FilterSvfBlock('ladder', 1000, 0.707, 0, 0, 60, 48000);
      let sum = 0;
      for (let b = 0; b < 30; b++) {
        for (let i = 0; i < 32; i++) input[i] = Math.sin(2 * Math.PI * hz * (b * 32 + i) / 48000);
        f.process(32, { in: { L: input, R: null } });
        if (b > 20) for (let i = 0; i < 32; i++) sum += f.outL[i] * f.outL[i];
      }
      return Math.sqrt(sum / (9 * 32));
    };
    const dropDb = 20 * Math.log10(response(1000) / response(2000));
    expect(dropDb).toBeGreaterThan(18);
    expect(dropDb).toBeLessThan(27);
  });
});
