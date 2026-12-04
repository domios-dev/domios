import { describe, expect, it } from 'vitest';
import type { Instrument, Pcm } from '../../../shared/contract';
import { BLOCK_SIZE } from '../core/dsp-math';
import { BUILT_IN_ENGINE_MAP, defaultParamsForEngine } from '../core/registry';
import { deterministicNoteSeed, renderNotes, type RenderNote } from '../core/render-notes';
import { registerAusVoiceProcessor, type WorkletMessage } from './aus-voice-processor';

const SR = 48000;

function makeSyntheticPcm(sr = SR): Pcm {
  const frames = Math.round(1.5 * sr);
  const chL = new Float32Array(frames);
  const chR = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    const t = i / sr;
    chL[i] = 0.55 * Math.sin(2 * Math.PI * 261.625565 * t) + 0.2 * Math.sin(2 * Math.PI * 523.25113 * t);
    chR[i] = 0.5 * Math.sin(2 * Math.PI * 261.625565 * t + 0.2) + 0.2 * Math.sin(2 * Math.PI * 523.25113 * t);
  }
  return { sampleRate: sr, channels: [chL, chR] };
}

describe('AudioWorklet parity with render-notes', () => {
  it.each([[1, 'poly'], [8, 'poly'], [1, 'mono'], [1, 'legato']] as const)('matches render-notes with voice limit %i and mode %s', (voiceLimit, mode) => {
    // Build a fake AudioWorkletGlobalScope
    let registeredCtor: (new () => {
      port: { onmessage: ((ev: { data: WorkletMessage }) => void) | null; postMessage: (m: unknown) => void };
      process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean;
    }) | null = null;

    class FakeAudioWorkletProcessor {
      port = {
        onmessage: null as ((ev: { data: WorkletMessage }) => void) | null,
        postMessage: (_m: unknown) => {},
      };
    }

    const fakeScope = {
      AudioWorkletProcessor: FakeAudioWorkletProcessor,
      registerProcessor: (name: string, ctor: any) => {
        if (name === 'aus-voice-processor') registeredCtor = ctor;
      },
      sampleRate: SR,
    };

    registerAusVoiceProcessor(fakeScope);
    expect(registeredCtor).not.toBeNull();

    const syntheticPcm = makeSyntheticPcm(SR);
    const pcmLookup = (id: string) => (id === 'smp1' ? syntheticPcm : undefined);

    // 3-note phrase including non-128-aligned frame start times & polyphonic overlap
    const phrase: RenderNote[] = [
      { pitch: 60, startSec: 0.0, durSec: 0.35, velocity: 0.9, seed: 101 },
      { pitch: 64, startSec: 0.251, durSec: 0.4, velocity: 0.8, seed: 202 },
      { pitch: 67, startSec: 0.553, durSec: 0.45, velocity: 0.95, seed: 303 },
    ];
    const durationSec = 1.2;
    const totalFrames = Math.round(durationSec * SR);

    const kinds = ['additive', 'wavetable', 'fm', 'subtractive', 'sampler', 'voice'] as const;

    for (const kind of kinds) {
      const engine = BUILT_IN_ENGINE_MAP.get(kind)!;
      const inst: Instrument = {
        id: `ins_${kind}`,
        name: `Parity ${kind}`,
        engine: kind,
        params: {
          ...defaultParamsForEngine(engine),
          voices: voiceLimit,
          'voice.mode': mode,
          'pitch.glide': 0.06,
          ...(kind === 'sampler' ? { sample: 'smp1', 'sample.root': 60 } : {}),
          ...(kind === 'subtractive' ? { 'unison.voices': 5, 'unison.detune': 13, 'unison.spread': 0.6, drift: 0.4, 'pitch.env': { a: 0, d: 0.12, s: 0, r: 0.03 }, 'pitch.env_amount': 5, 'osc2.ratio': 2.1, 'osc2.sync': true, 'osc2.sync_env': 6, 'filter.type': 'ladder', 'filter.drive': 0.2 } : {}),
          'noise.level': 0.05,
        },
        version: 1,
      };

      const offline = renderNotes(inst, phrase, {
        sampleRate: SR,
        durationSec,
        pcm: pcmLookup,
      });

      const proc = new registeredCtor!();
      const post = (msg: WorkletMessage) => {
        proc.port.onmessage?.({ data: msg });
      };

      if (kind === 'sampler') {
        post({ type: 'loadPcm', id: 'smp1', pcm: syntheticPcm });
      }

      for (let i = 0; i < phrase.length; i++) {
        const n = phrase[i];
        const startFrame = Math.round(n.startSec * SR);
        const endFrame = Math.round((n.startSec + n.durSec) * SR);
        const seed = deterministicNoteSeed(n, i);
        post({
          type: 'noteOn',
          frame: startFrame,
          noteId: i,
          pitch: n.pitch,
          velocity: n.velocity ?? 0.85,
          seed,
          instrument: inst,
        });
        post({
          type: 'noteOff',
          frame: endFrame,
          noteId: i,
          pitch: n.pitch,
        });
      }

      const workletL = new Float32Array(totalFrames);
      const workletR = new Float32Array(totalFrames);
      const blockL = new Float32Array(BLOCK_SIZE);
      const blockR = new Float32Array(BLOCK_SIZE);

      for (let pos = 0; pos < totalFrames; pos += BLOCK_SIZE) {
        const len = Math.min(BLOCK_SIZE, totalFrames - pos);
        proc.process([], [[blockL, blockR]]);
        workletL.set(blockL.subarray(0, len), pos);
        workletR.set(blockR.subarray(0, len), pos);
      }

      let maxDiff = 0;
      for (let i = 0; i < totalFrames; i++) {
        const dL = Math.abs(offline.left[i] - workletL[i]);
        const dR = Math.abs(offline.right[i] - workletR[i]);
        if (dL > maxDiff) maxDiff = dL;
        if (dR > maxDiff) maxDiff = dR;
      }

      expect(maxDiff, `Engine ${kind} max |offline - worklet|`).toBeLessThanOrEqual(1e-6);
    }
  });
});
