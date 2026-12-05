import { describe, expect, it } from 'vitest';
import type { EngineDef, Instrument, Pcm } from '../../../shared/contract';
import { evolveInstrument } from './evolve';
import { BUILT_IN_ENGINE_MAP, BUILT_IN_ENGINES, defaultParamsForEngine, validateParamValue } from './registry';
import { renderNotes } from './render-notes';
import { breed, mutate, VariantError } from './variants';

function makeInst(
  id: string,
  name: string,
  engineKind: string,
  overrides: Record<string, any> = {},
  lineage?: Instrument['lineage'],
): Instrument {
  const engine = BUILT_IN_ENGINE_MAP.get(engineKind)!;
  return {
    id,
    name,
    engine: engineKind,
    params: { ...defaultParamsForEngine(engine), ...overrides },
    ...(lineage ? { lineage } : {}),
    version: 1,
  };
}

describe('Variant mutation, breeding & evolution core', () => {
  it('mutate and breed are deterministic by seed and record lineage', () => {
    const engine = BUILT_IN_ENGINE_MAP.get('subtractive')!;
    const a = makeInst('ins1', 'Lead', 'subtractive', {
      'filter.type': 'lowpass',
      'filter.cutoff': 1800,
      'osc1.wave': 'saw',
      'osc2.level': 0.4,
    });
    const b = makeInst('ins2', 'Pad', 'subtractive', {
      'filter.type': 'bandpass',
      'filter.cutoff': 620,
      'osc1.wave': 'triangle',
      'osc2.level': 0.9,
    });

    const m1 = mutate(a, engine, { amount: 0.3, seed: 42 });
    const m2 = mutate(a, engine, { amount: 0.3, seed: 42 });
    const m3 = mutate(a, engine, { amount: 0.3, seed: 43 });

    expect(m1.params).toEqual(m2.params);
    expect(m1.lineage).toEqual({ op: 'mutate', parents: ['ins1'], seed: 42, amount: 0.3, generation: 1 });
    expect(m1.params).not.toEqual(m3.params);

    // Second generation increments generation counter
    const mGen2 = mutate({ ...m1, id: 'ins3' }, engine, { amount: 0.2, seed: 7 });
    expect(mGen2.lineage).toEqual({ op: 'mutate', parents: ['ins3'], seed: 7, amount: 0.2, generation: 2 });

    // Breed determinism
    const br1 = breed(a, b, engine, { seed: 99, mix: 0.5 });
    const br2 = breed(a, b, engine, { seed: 99, mix: 0.5 });
    const br3 = breed(a, b, engine, { seed: 100, mix: 0.5 });
    expect(br1.params).toEqual(br2.params);
    expect(br1.lineage).toEqual({ op: 'breed', parents: ['ins1', 'ins2'], seed: 99, amount: 0.5, generation: 1 });
    expect(br1.params).not.toEqual(br3.params);
  });

  it('produces schema-valid params across 200 random mutations of every built-in engine', () => {
    for (const engine of BUILT_IN_ENGINES) {
      const overrides: Record<string, any> =
        engine.kind === 'sampler'
          ? {
              sample: 'smp1',
              'sample.range': { lo: 0.05, hi: 0.8 },
              map: { C1: { slice: 'slc1', gainDb: -2, tuneCents: 10 } },
            }
          : {};
      const base = makeInst('ins1', `Base ${engine.kind}`, engine.kind, overrides);
      const refs = { sampleIds: new Set(['smp1']), sliceIds: new Set(['slc1']) };

      for (let i = 0; i < 200; i++) {
        const amount = ((i % 10) + 1) / 10; // 0.1 .. 1.0
        const variant = mutate(base, engine, { amount, seed: 1000 + i });
        expect(variant.lineage?.op).toBe('mutate');
        expect(variant.lineage?.parents).toEqual(['ins1']);

        for (const p of engine.params) {
          const val = variant.params[p.path];
          const err = validateParamValue(p, val, refs);
          expect(err, `${engine.kind} seed=${1000 + i} param=${p.path} val=${JSON.stringify(val)}`).toBeNull();
        }
      }

      // Also validate breeding on each built-in engine
      const mate = mutate(base, engine, { amount: 0.6, seed: 7777 });
      for (let i = 0; i < 20; i++) {
        const child = breed(base, { ...mate, id: 'ins2' }, engine, { seed: 5000 + i, mix: (i % 5) / 4 });
        expect(child.lineage?.op).toBe('breed');
        expect(child.lineage?.parents).toEqual(['ins1', 'ins2']);
        for (const p of engine.params) {
          const err = validateParamValue(p, child.params[p.path], refs);
          expect(err, `breed ${engine.kind} seed=${5000 + i} param=${p.path}`).toBeNull();
        }
      }
    }
  });

  it('moves params flagged `key` at half the amount and respects `keep`', () => {
    const customEngine: EngineDef = {
      kind: 'test_half',
      title: 'Test Half',
      builtIn: false,
      params: [
        { path: 'x', type: 'number', min: 0, max: 100, default: 50, key: false },
        { path: 'freq', type: 'number', min: 20, max: 20000, unit: 'Hz', default: 632.4555, key: false },
      ],
      graph: { nodes: [], output: 'out' },
    };
    const keyEngine: EngineDef = {
      ...customEngine,
      params: customEngine.params.map((p) => ({ ...p, key: true })),
    };

    const inst: Instrument = {
      id: 'ins1',
      name: 'Mid',
      engine: 'test_half',
      params: { x: 50, freq: 632.4555 },
      version: 1,
    };

    // Compare normalized deltas over 50 seeds (staying well inside bounds at amount=0.2)
    let linearNonKeySum = 0;
    let linearKeySum = 0;
    let logNonKeySum = 0;
    let logKeySum = 0;
    const logSpan = Math.log(20000) - Math.log(20);

    for (let s = 1; s <= 50; s++) {
      const mNonKey = mutate(inst, customEngine, { amount: 0.2, seed: s });
      const mKey = mutate(inst, keyEngine, { amount: 0.2, seed: s });

      const dxNonKey = Math.abs((mNonKey.params.x as number) - 50) / 100;
      const dxKey = Math.abs((mKey.params.x as number) - 50) / 100;
      linearNonKeySum += dxNonKey;
      linearKeySum += dxKey;

      const dfNonKey = Math.abs(Math.log(mNonKey.params.freq as number) - Math.log(632.4555)) / logSpan;
      const dfKey = Math.abs(Math.log(mKey.params.freq as number) - Math.log(632.4555)) / logSpan;
      logNonKeySum += dfNonKey;
      logKeySum += dfKey;
    }

    expect(linearNonKeySum).toBeGreaterThan(0.5);
    expect(linearKeySum / linearNonKeySum).toBeCloseTo(0.5, 2);
    expect(logKeySum / logNonKeySum).toBeCloseTo(0.5, 2);

    // Keep freezes specified paths
    const subEngine = BUILT_IN_ENGINE_MAP.get('subtractive')!;
    const sub = makeInst('ins1', 'Bass', 'subtractive', { 'filter.cutoff': 880, 'amp.gain': -4 });
    const kept = mutate(sub, subEngine, { amount: 0.8, seed: 12, keep: ['filter.cutoff', 'amp.env'] });
    expect(kept.params['filter.cutoff']).toBe(880);
    expect(kept.params['amp.env']).toEqual(sub.params['amp.env']);
    expect(kept.params['amp.gain']).not.toBe(-4);
  });

  it('breed refuses engine_mismatch when parents use different engines', () => {
    const sub = makeInst('ins1', 'Bass', 'subtractive');
    const fm = makeInst('ins2', 'Bell', 'fm');

    let caught: unknown;
    try {
      breed(sub, fm, { seed: 5, mix: 0.5 });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(VariantError);
    expect((caught as VariantError).rule).toBe('engine_mismatch');
  });

  it('evolve beats a deliberately detuned start on a synthetic target within budget 120 and creates nothing when already optimal', () => {
    const engine = BUILT_IN_ENGINE_MAP.get('subtractive')!;
    const targetInst = makeInst('ins_target', 'Target', 'subtractive', {
      'amp.gain': -6,
      'amp.env': { a: 0.01, d: 0.25, s: 0.5, r: 0.2, curve: 'exp' },
      'pitch.tune': 0,
      'osc1.wave': 'saw',
      'osc1.level': 0.9,
      'filter.type': 'lowpass',
      'filter.cutoff': 900,
      'filter.q': 1.2,
    });

    // Render synthetic 1 s target note at C4 (MIDI 60)
    const rendered = renderNotes(targetInst, [{ pitch: 60, startSec: 0, durSec: 0.7, velocity: 0.85, seed: 123 }], {
      sampleRate: 24000,
      durationSec: 1.0,
      engine,
    });
    const targetPcm: Pcm = { sampleRate: 24000, channels: [rendered.left, rendered.right] };

    // Deliberately detuned & misconfigured start
    const startInst = makeInst('ins1', 'Detuned', 'subtractive', {
      'amp.gain': -18,
      'amp.env': { a: 0.25, d: 0.6, s: 0.95, r: 0.8, curve: 'lin' },
      'pitch.tune': 220,
      'osc1.wave': 'saw',
      'osc1.level': 0.5,
      'filter.type': 'lowpass',
      'filter.cutoff': 11000,
      'filter.q': 6.0,
    });

    const progressLines: string[] = [];
    const evo = evolveInstrument(startInst, engine, {
      target: targetPcm,
      note: 60,
      budget: 120,
      population: 12,
      seed: 7,
      onProgress: (p) => progressLines.push(`gen ${p.gen} best ${p.best.toFixed(3)}`),
    });

    expect(evo.improved).toBe(true);
    expect(evo.bestInstrument).not.toBeNull();
    expect(evo.evaluations).toBeLessThanOrEqual(120);
    expect(evo.finalDistance).toBeLessThan(evo.startDistance * 0.7);
    expect(progressLines.length).toBeGreaterThan(0);
    expect(evo.bestInstrument!.lineage).toEqual({
      op: 'evolve',
      parents: ['ins1'],
      seed: 7,
      generation: 1,
    });

    // All evolved params must be schema-valid
    for (const p of engine.params) {
      expect(validateParamValue(p, evo.bestInstrument!.params[p.path])).toBeNull();
    }

    // When start already matches target (distance === 0), evolve cannot improve and creates nothing
    const noImprove = evolveInstrument(targetInst, engine, {
      target: targetPcm,
      note: 60,
      budget: 24,
      population: 6,
      seed: 7,
    });
    expect(noImprove.improved).toBe(false);
    expect(noImprove.bestInstrument).toBeNull();
    expect(noImprove.finalDistance).toBe(noImprove.startDistance);
  });
});
