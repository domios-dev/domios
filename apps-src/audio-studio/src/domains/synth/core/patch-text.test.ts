import { describe, expect, it } from 'vitest';
import type { Instrument, ProjectDoc } from '../../../shared/contract';
import { formatRefusal, parseAndDiffPatch, printPatch } from './patch-text';
import { BUILT_IN_ENGINE_MAP, defaultParamsForEngine } from './registry';

function makeDoc(instruments: Instrument[] = [], revision = 57): ProjectDoc {
  return {
    schema: 'aus.project/1',
    slug: 'demo',
    title: 'Demo',
    revision,
    sampleRate: 48000,
    tempo: { bpm: 120, sig: [4, 4] },
    bars: 8,
    nextId: { ins: 10 },
    samples: [
      {
        id: 'smp3',
        name: 'bell.wav',
        file: 'media/bell.wav',
        sha256: 'abc',
        durationSec: 2.0,
        sampleRate: 48000,
        channels: 1,
        slices: [
          { id: 'slc1', name: 'kick', startSec: 0, endSec: 0.2 },
          { id: 'slc2', name: 'snare', startSec: 0.2, endSec: 0.4 },
        ],
        tags: [],
      },
    ],
    instruments,
    patterns: [],
    sections: [],
    lanes: [],
    clips: [],

  };
}

function makeInst(id: string, name: string, engineKind: string, overrides: Record<string, any> = {}, version = 1): Instrument {
  const engine = BUILT_IN_ENGINE_MAP.get(engineKind)!;
  return {
    id,
    name,
    engine: engineKind,
    params: { ...defaultParamsForEngine(engine), ...overrides },
    version,
  };
}

const getEngine = (k: string) => BUILT_IN_ENGINE_MAP.get(k);

describe('Patch text (@aus-patch 1)', () => {
  it('round-trips full print unchanged => 0 ops for all 5 built-in engines', () => {
    const instances = [
      makeInst('ins1', 'Bell', 'additive', {
        partials: [
          [1, 1, 2.1],
          [2.003, 0.48, 1.3],
        ],
      }),
      makeInst('ins2', 'Pad', 'wavetable', { 'wave.scan': 'start=0.1 end=0.9 time=1.5s' }),
      makeInst('ins3', 'EP', 'fm', { 'fm.algorithm': '2>1 3>1' }),
      makeInst('ins4', 'Bass', 'subtractive', { 'filter.type': 'lowpass', 'filter.cutoff': 380 }),
      makeInst('ins5', 'Kit', 'sampler', {
        sample: 'smp3',
        'sample.root': 60,
        map: {
          C1: { slice: 'slc1', gainDb: -2 },
          D1: { slice: 'slc2', tuneCents: 15 },
        },
      }),
    ];
    const doc = makeDoc(instances, 12);

    for (const inst of instances) {
      const engine = BUILT_IN_ENGINE_MAP.get(inst.engine)!;
      const fullText = printPatch(doc, inst, engine, { detail: 'full' });
      const res = parseAndDiffPatch(fullText, doc, getEngine);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.ops).toHaveLength(0);
      }

      // With --doc annotations also round-trips cleanly to 0 ops
      const docText = printPatch(doc, inst, engine, { detail: 'full', doc: true });
      const resDoc = parseAndDiffPatch(docText, doc, getEngine);
      expect(resDoc.ok).toBe(true);
      if (resDoc.ok) {
        expect(resDoc.ops).toHaveLength(0);
      }
    }
  });

  it('parses and diffs the exact TEXT-FORMATS §2.4 examples', () => {
    const ins4 = makeInst('ins4', 'Glass bell', 'additive', {}, 2);
    ins4.source = { sampleId: 'smp3', analysisId: 'ana1', fitError: 0.084 };
    const doc = makeDoc([ins4], 57);

    // §2.4 Example 1: Glass bell edit
    const bellPatch = [
      '@aus-patch 1',
      '@instrument ins4 "Glass bell" engine=additive rev 57 version 2',
      '# source: ana1 (smp3 "bell.wav") fit_error=0.084',
      'amp.gain: -8dB',
      'amp.env: a=3ms d=1.2s s=0.0 r=1.5s curve=exp',
      'partials: 1:1.00:2.10 2.003:0.48:1.30 3.01:0.21:0.90 4.17:0.09:0.60 5.43:0.05:0.40',
      'partials.phase: seeded',
      'noise.level: 0.04',
      'noise.band: 2000Hz..8000Hz',
      'noise.env: a=1ms d=40ms s=0 r=40ms',
      'filter.type: off',
    ].join('\n');

    const r1 = parseAndDiffPatch(bellPatch, doc, getEngine);
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect(r1.ops).toHaveLength(1);
      expect(r1.ops[0].op).toBe('instrument.set');
      expect(r1.ops[0].id).toBe('ins4');
      const params = r1.ops[0].params as Record<string, any>;
      expect(params['amp.gain']).toBe(-8);
      expect(params['amp.env']).toEqual({ a: 0.003, d: 1.2, s: 0, r: 1.5, curve: 'exp' });
      expect(params['partials']).toHaveLength(5);
      expect(params['partials.phase']).toBe('seeded');
      expect(params['noise.level']).toBe(0.04);
      expect(params['noise.band']).toEqual({ lo: 2000, hi: 8000 });
      // filter.type was already off -> omitted from diff
      expect(params['filter.type']).toBeUndefined();
    }

    // §2.4 Example 2: New Sub bass from scratch
    const subPatch = [
      '@aus-patch 1',
      '@instrument + "Sub bass" engine=subtractive',
      'osc1.wave: saw',
      'sub.level: 0.6',
      'filter.type: lowpass',
      'filter.cutoff: 380Hz',
      'filter.env_amount: 24st',
    ].join('\n');

    const r2 = parseAndDiffPatch(subPatch, doc, getEngine);
    expect(r2.ok).toBe(true);
    if (r2.ok) {
      expect(r2.ops).toHaveLength(1);
      expect(r2.ops[0].op).toBe('instrument.add');
      expect(r2.ops[0].name).toBe('Sub bass');
      expect(r2.ops[0].engine).toBe('subtractive');
      expect(r2.setCount).toBe(5);
    }
  });

  it('leaves absent lines unchanged, resets with `default`, and compares values not spelling', () => {
    const ins = makeInst('ins1', 'Synth', 'subtractive', {
      'filter.cutoff': 4200,
      'amp.gain': -12,
      'osc1.wave': 'square',
    });
    const doc = makeDoc([ins], 5);

    // 4.2kHz === 4200Hz -> no change; amp.gain: default -> resets to -6; osc1.wave absent -> untouched
    const patch = [
      '@aus-patch 1',
      '@instrument ins1 "Synth" engine=subtractive rev 5',
      'filter.cutoff: 4.2kHz',
      'amp.gain: default',
    ].join('\n');

    const res = parseAndDiffPatch(patch, doc, getEngine);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.ops).toHaveLength(1);
      const params = res.ops[0].params as Record<string, any>;
      expect(params['filter.cutoff']).toBeUndefined();
      expect(params['amp.gain']).toBe(-6);
      expect(params['osc1.wave']).toBeUndefined();
    }
  });

  it('elides long partial lists under budget and round-trips unchanged elided placeholder', () => {
    const manyPartials = Array.from({ length: 40 }, (_, i) => [i + 1, Number((1 / (i + 1)).toFixed(3))] as [number, number]);
    const ins = makeInst('ins1', 'Rich', 'additive', { partials: manyPartials });
    const doc = makeDoc([ins], 3);
    const engine = BUILT_IN_ENGINE_MAP.get('additive')!;

    const printed = printPatch(doc, ins, engine, { detail: 'full', maxChars: 650 });
    expect(printed).toContain('# degraded=');
    expect(printed).toMatch(/partials: … \d+ more elided/);

    // Re-applying unchanged elided print succeeds with 0 ops
    const rt = parseAndDiffPatch(printed, doc, getEngine);
    expect(rt.ok).toBe(true);
    if (rt.ok) {
      expect(rt.ops).toHaveLength(0);
    }
  });

  it('produces every required refusal code with line, col and rule', () => {
    const ins4 = makeInst('ins4', 'Glass bell', 'additive', {
      partials: Array.from({ length: 20 }, (_, i) => [i + 1, 0.5] as [number, number]),
    }, 2);
    const doc = makeDoc([ins4], 57);

    const cases: Array<{ name: string; text: string; expectedRule: string; expectedHttp: number; expectedLine: number }> = [
      {
        name: 'unsupported_version',
        text: '@aus-patch 99\n@instrument ins4 "Glass bell" engine=additive rev 57',
        expectedRule: 'unsupported_version',
        expectedHttp: 400,
        expectedLine: 1,
      },
      {
        name: 'readonly_form (analysis)',
        text: '@aus-analysis 1\n@sound smp3 "bell.wav"',
        expectedRule: 'readonly_form',
        expectedHttp: 400,
        expectedLine: 1,
      },
      {
        name: 'syntax_error',
        text: '@aus-patch 1\n@instrument ins4 "Glass bell" engine=additive rev 57\nnot a valid param line',
        expectedRule: 'syntax_error',
        expectedHttp: 400,
        expectedLine: 3,
      },
      {
        name: 'revision_conflict',
        text: '@aus-patch 1\n@instrument ins4 "Glass bell" engine=additive rev 56',
        expectedRule: 'revision_conflict',
        expectedHttp: 409,
        expectedLine: 2,
      },
      {
        name: 'unknown_id',
        text: '@aus-patch 1\n@instrument ins999 "Ghost" engine=additive rev 57',
        expectedRule: 'unknown_id',
        expectedHttp: 404,
        expectedLine: 2,
      },
      {
        name: 'unknown_engine',
        text: '@aus-patch 1\n@instrument + "New" engine=nonexistent_synth',
        expectedRule: 'unknown_engine',
        expectedHttp: 404,
        expectedLine: 2,
      },
      {
        name: 'engine_change',
        text: '@aus-patch 1\n@instrument ins4 "Glass bell" engine=fm rev 57',
        expectedRule: 'engine_change',
        expectedHttp: 400,
        expectedLine: 2,
      },
      {
        name: 'readonly_field (version)',
        text: '@aus-patch 1\n@instrument ins4 "Glass bell" engine=additive rev 57 version 9',
        expectedRule: 'readonly_field',
        expectedHttp: 400,
        expectedLine: 2,
      },
      {
        name: 'unknown_param',
        text: '@aus-patch 1\n@instrument ins4 "Glass bell" engine=additive rev 57\nmagic.warp: 5',
        expectedRule: 'unknown_param',
        expectedHttp: 400,
        expectedLine: 3,
      },
      {
        name: 'invalid_value',
        text: '@aus-patch 1\n@instrument ins4 "Glass bell" engine=additive rev 57\nfilter.type: superpass',
        expectedRule: 'invalid_value',
        expectedHttp: 400,
        expectedLine: 3,
      },
      {
        name: 'out_of_range',
        text: '@aus-patch 1\n@instrument ins4 "Glass bell" engine=additive rev 57\namp.gain: 40dB',
        expectedRule: 'out_of_range',
        expectedHttp: 400,
        expectedLine: 3,
      },
      {
        name: 'unknown_ref',
        text: '@aus-patch 1\n@instrument + "Sampler" engine=sampler\nsample: smp999',
        expectedRule: 'unknown_ref',
        expectedHttp: 404,
        expectedLine: 3,
      },
      {
        name: 'too_many_items',
        text: `@aus-patch 1\n@instrument ins4 "Glass bell" engine=additive rev 57\npartials: ${Array.from({ length: 65 }, (_, i) => `${i + 1}:0.1`).join(' ')}`,
        expectedRule: 'too_many_items',
        expectedHttp: 400,
        expectedLine: 3,
      },
      {
        name: 'elided_readonly',
        text: '@aus-patch 1\n@instrument ins4 "Glass bell" engine=additive rev 57\npartials: 1:0.5\npartials: … 10 more elided',
        expectedRule: 'elided_readonly',
        expectedHttp: 400,
        expectedLine: 4,
      },
    ];

    for (const c of cases) {
      const res = parseAndDiffPatch(c.text, doc, getEngine);
      expect(res.ok, `Case ${c.name} should fail`).toBe(false);
      if (!res.ok) {
        expect(res.httpStatus, `Case ${c.name} HTTP status`).toBe(c.expectedHttp);
        const ref = res.refusals[0];
        expect(ref.rule, `Case ${c.name} rule`).toBe(c.expectedRule);
        expect(ref.line, `Case ${c.name} line`).toBe(c.expectedLine);
        expect(ref.col, `Case ${c.name} col`).toBeGreaterThanOrEqual(1);
        expect(formatRefusal(ref)).toContain(c.expectedRule);
      }
    }
  });

  it('prints :slcId in # source and # lineage read-only lines, and still round-trips to 0 ops', () => {
    const engine = BUILT_IN_ENGINE_MAP.get('subtractive')!;
    const inst = makeInst('ins7', 'Glass · v1', 'subtractive', { 'filter.cutoff': 1200 }, 1);
    inst.source = { sampleId: 'smp3', sliceId: 'slc2', analysisId: 'ana1', fitError: 0.041 };
    inst.lineage = { op: 'mutate', parents: ['ins1'], seed: 7, amount: 0.2, generation: 2 };
    const doc = makeDoc([inst], 15);

    const text = printPatch(doc, inst, engine, { detail: 'full' });
    expect(text).toContain('# source: ana1 (smp3:slc2 "bell.wav") fit_error=0.041');
    expect(text).toContain('# lineage: mutate of ins1 seed=7 amount=0.20 gen=2');

    // Read-only info lines are ignored on apply => 0 ops
    const res = parseAndDiffPatch(text, doc, getEngine);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.ops).toHaveLength(0);
    }

    // Breed & evolve lineage formats
    const bred = makeInst('ins8', 'Blend', 'subtractive');
    bred.lineage = { op: 'breed', parents: ['ins1', 'ins2'], seed: 11, amount: 0.5, generation: 3 };
    expect(printPatch(makeDoc([bred], 16), bred, engine)).toContain(
      '# lineage: breed of ins1 + ins2 seed=11 amount=0.50 gen=3',
    );

    const evolved = makeInst('ins9', 'Evolved', 'subtractive');
    evolved.source = { sampleId: 'smp3', sliceId: 'slc1', fitError: 0.032 };
    evolved.lineage = { op: 'evolve', parents: ['ins1'], seed: 19, generation: 1 };
    const evoText = printPatch(makeDoc([evolved], 17), evolved, engine);
    expect(evoText).toContain('# source: (smp3:slc1 "bell.wav") fit_error=0.032');
    expect(evoText).toContain('# lineage: evolve of ins1 seed=19 gen=1');
  });
});
