import { describe, expect, it } from 'vitest';
import { validateEssence } from '../src/domains/essence/schema.mjs';

const native = {
  id: 'test-bass', name: 'Test bass', tags: ['bass'], technique: 'subtractive',
  formulas: ['s(t) = sin(2πft)'], why: 'A clear fundamental anchors the sound.',
  params: { 'filter.cutoff': { min: 100, max: 1000, default: 300, unit: 'Hz' } },
  recipe: { type: 'native', engine: 'subtractive', patch: { 'filter.cutoff': 300 } },
  references: [{ source: 'Original synthesis' }], licence: 'MIT',
};

describe('essence schema', () => {
  it('accepts native and WAM recipes', () => {
    expect(validateEssence(native)).toEqual([]);
    expect(validateEssence({ ...native, recipe: { type: 'wam', plugin: 'dune-calc', state: { layer: 0 }, note: 36 } })).toEqual([]);
  });
  it('accepts licensed sampler and bounded bus recipes and rejects unsafe references', () => {
    const sampler = { ...native, licence: 'CC0-1.0', params: {}, recipe: { type: 'sampler', asset: 'piano/c4.wav', sha256: 'a'.repeat(64), root: 60, author: 'Example', sourceUrl: 'https://example.org/source', licenceUrl: 'https://example.org/license', licenceChecked: '2026-12-03', patch: {} } };
    expect(validateEssence(sampler)).toEqual([]);
    expect(validateEssence({ ...sampler, licence: 'CC-BY-NC-4.0' })).not.toEqual([]);
    expect(validateEssence({ ...sampler, recipe: { ...sampler.recipe, asset: '../outside.wav' } })).not.toEqual([]);
    const effect = { ...native, params: {}, recipe: { type: 'effect', lane: { sends: { reverb: 0.3 } }, bus: { reverb: { type: 'room', decay: 1, predelayMs: 20, damp: 0.5, hpfHz: 200, mixGainDb: -6, size: 1 } } } };
    expect(validateEssence(effect)).toEqual([]);
    expect(validateEssence({ ...effect, recipe: { ...effect.recipe, lane: { id: 'foreign', sends: { reverb: 2 } } } })).not.toEqual([]);
  });
  it('rejects invalid metadata, ranges and recipes', () => {
    const errors = validateEssence({ ...native, id: '../bad', tags: [], licence: 'unknown', params: { x: { min: 1, default: 4, max: 2 } }, recipe: { type: 'wam', plugin: '../bad', state: { gain: NaN }, note: 128 } });
    expect(errors.length).toBeGreaterThanOrEqual(7);
    expect(validateEssence(null)).toEqual(['essence must be an object']);
  });
  it('bounds composition scores and their expression segments', () => {
    const composition = { bpm: 120, beats: 4, root: 60, notes: [{ pitch: 60, startBeat: 0, durBeats: 2, velocity: 0.8, pitchExpression: 'phase' }], automation: [{ param: 'pitch', startBeat: 0, endBeat: 4, from: 0, to: 0, expression: 'phase' }] };
    expect(validateEssence({ ...native, recipe: { ...native.recipe, composition } })).toEqual([]);
    expect(validateEssence({ ...native, recipe: { ...native.recipe, composition: { ...composition, notes: [{ ...composition.notes[0], durBeats: 8 }] } } })).not.toEqual([]);
    expect(validateEssence({ ...native, recipe: { ...native.recipe, composition: { ...composition, automation: [{ ...composition.automation[0], param: 'arbitrary' }] } } })).not.toEqual([]);
  });
});
