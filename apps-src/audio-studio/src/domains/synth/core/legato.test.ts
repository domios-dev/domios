import { describe, expect, it } from 'vitest';
import type { Instrument } from '../../../shared/contract';
import { createVoiceFromGraph } from './graph';
import { BUILT_IN_ENGINE_MAP, defaultParamsForEngine } from './registry';
import { renderNotes } from './render-notes';

const engine = BUILT_IN_ENGINE_MAP.get('subtractive')!;
const instrument: Instrument = { id: 'x', name: 'x', engine: 'subtractive', version: 1,
  params: { ...defaultParamsForEngine(engine), 'voice.mode': 'legato', 'pitch.glide': 0.06 } };

describe('legato', () => {
  it('moves linearly in semitones over exactly the glide duration', () => {
    const voice = createVoiceFromGraph(engine, instrument, { pitch: 60, velocity: 1, seed: 1 }, 1000, () => undefined) as ReturnType<typeof createVoiceFromGraph> & { pitch: number; setPitch(p: number, seconds: number): void };
    voice.setPitch(72, 0.06);
    const l = new Float32Array(60), r = new Float32Array(60);
    voice.render(l, r, 0, 30);
    expect(voice.pitch).toBeCloseTo(66, 8);
    voice.render(l, r, 30, 30);
    expect(voice.pitch).toBe(72);
  });

  it('keeps the glide state independent from an external pitch offset', () => {
    const voice = createVoiceFromGraph(engine, instrument, { pitch: 60, velocity: 1, seed: 1 }, 8000, () => undefined) as ReturnType<typeof createVoiceFromGraph> & { pitch: number; setPitch(p: number, seconds: number): void };
    voice.setPitch(72, 0.1);
    voice.setPitchOffset?.(-12);
    const left = new Float32Array(800), right = new Float32Array(800);
    voice.render(left, right, 0, 400);
    expect(voice.pitch).toBeCloseTo(66, 6);
    voice.setPitchOffset?.(0);
    voice.render(left, right, 400, 400);
    expect(voice.pitch).toBe(72);
  });

  it('preserves the envelope across overlaps and ignores release of the replaced key', () => {
    const a = renderNotes(instrument, [{ pitch: 60, startSec: 0, durSec: 0.3, seed: 1 }], { sampleRate: 8000, durationSec: 0.3 });
    const b = renderNotes(instrument, [{ pitch: 60, startSec: 0, durSec: 0.15, seed: 1 }, { pitch: 60, startSec: 0.1, durSec: 0.2, seed: 2 }], { sampleRate: 8000, durationSec: 0.3 });
    expect(b.left).toEqual(a.left);
  });
});
