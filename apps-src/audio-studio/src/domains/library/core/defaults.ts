import type { Instrument, ParamValue, Pcm, VoiceFactory } from '../../../shared/contract';
import { findBuiltInPreset } from '../../synth/core/presets';

export interface DefaultOneShotSpec {
  key: string;
  name: string;
  category: 'drum' | 'synth';
  gmNote?: string;
  presetId?: string;
  engine: string;
  params: Record<string, ParamValue>;
  /** Notes to trigger through synth.createVoice (seconds relative to 0). */
  notes: Array<{ pitch: number; velocity: number; startSec: number; durSec: number; seed: number }>;
  totalSec: number;
  rootNote?: number;
  tags: string[];
}

export interface RenderedDefaultOneShot {
  spec: DefaultOneShotSpec;
  pcm: Pcm;
}

function presetParams(presetId: string): { engine: string; params: Record<string, ParamValue> } {
  const preset = findBuiltInPreset(presetId);
  if (!preset) {
    throw new Error(`Missing built-in preset "${presetId}" for default library.`);
  }
  return { engine: preset.engine, params: preset.params };
}

export function getDefaultDrumSpecs(): DefaultOneShotSpec[] {
  const kick = presetParams('808-kick');
  const rim = presetParams('rim');
  const snare = presetParams('snare');
  const clap = presetParams('clap');
  const closedHat = presetParams('closed-hat');
  const tom = presetParams('tom');
  const openHat = presetParams('open-hat');

  return [
    {
      key: 'kick',
      name: 'Default Kick',
      category: 'drum',
      gmNote: 'C1',
      presetId: '808-kick',
      engine: kick.engine,
      params: kick.params,
      // MIDI 26 = D1 (36.7 Hz sub body) with FM pitch sweep from ~180 Hz & beater click
      notes: [{ pitch: 26, velocity: 0.95, startSec: 0, durSec: 0.17, seed: 1001 }],
      totalSec: 0.22,
      tags: ['default', 'drum', 'kick'],
    },
    {
      key: 'rim',
      name: 'Default Rim',
      category: 'drum',
      gmNote: 'C#1',
      presetId: 'rim',
      engine: rim.engine,
      params: rim.params,
      notes: [{ pitch: 69, velocity: 0.9, startSec: 0, durSec: 0.045, seed: 1002 }],
      totalSec: 0.08,
      tags: ['default', 'drum', 'rim'],
    },
    {
      key: 'snare',
      name: 'Default Snare',
      category: 'drum',
      gmNote: 'D1',
      presetId: 'snare',
      engine: snare.engine,
      params: snare.params,
      notes: [{ pitch: 55, velocity: 0.95, startSec: 0, durSec: 0.2, seed: 1003 }],
      totalSec: 0.26,
      tags: ['default', 'drum', 'snare'],
    },
    {
      key: 'clap',
      name: 'Default Clap',
      category: 'drum',
      gmNote: 'D#1',
      presetId: 'clap',
      engine: clap.engine,
      params: clap.params,
      // Multi-burst TR-808 style micro-flam through synth.createVoice
      notes: [
        { pitch: 60, velocity: 0.72, startSec: 0.0, durSec: 0.015, seed: 1004 },
        { pitch: 60, velocity: 0.82, startSec: 0.012, durSec: 0.015, seed: 1005 },
        { pitch: 60, velocity: 0.95, startSec: 0.024, durSec: 0.16, seed: 1006 },
      ],
      totalSec: 0.24,
      tags: ['default', 'drum', 'clap'],
    },
    {
      key: 'closed-hat',
      name: 'Default Closed Hat',
      category: 'drum',
      gmNote: 'F#1',
      presetId: 'closed-hat',
      engine: closedHat.engine,
      params: closedHat.params,
      notes: [{ pitch: 60, velocity: 0.9, startSec: 0, durSec: 0.06, seed: 1007 }],
      totalSec: 0.09,
      tags: ['default', 'drum', 'hat', 'closed-hat'],
    },
    {
      key: 'tom',
      name: 'Default Tom',
      category: 'drum',
      gmNote: 'G1',
      presetId: 'tom',
      engine: tom.engine,
      params: tom.params,
      notes: [{ pitch: 45, velocity: 0.92, startSec: 0, durSec: 0.22, seed: 1008 }],
      totalSec: 0.28,
      tags: ['default', 'drum', 'tom'],
    },
    {
      key: 'open-hat',
      name: 'Default Open Hat',
      category: 'drum',
      gmNote: 'A#1',
      presetId: 'open-hat',
      engine: openHat.engine,
      params: openHat.params,
      notes: [{ pitch: 60, velocity: 0.9, startSec: 0, durSec: 0.32, seed: 1009 }],
      totalSec: 0.42,
      tags: ['default', 'drum', 'hat', 'open-hat'],
    },
  ];
}

export function getDefaultSynthOneShotSpecs(): DefaultOneShotSpec[] {
  const toneEnv = { a: 0.005, d: 0.05, s: 0.9, r: 0.1, curve: 'exp' as const };
  const makeTone = (key: string, name: string, wave: string, seed: number): DefaultOneShotSpec => ({
    key,
    name,
    category: 'synth',
    engine: 'subtractive',
    params: {
      'amp.gain': -4,
      'amp.env': toneEnv,
      'amp.velocity': 0.5,
      'osc1.wave': wave,
      'osc1.level': 0.9,
      'osc2.level': 0,
      'sub.level': 0,
      'noise.level': 0,
      'filter.type': 'off',
    },
    notes: [{ pitch: 60, velocity: 0.9, startSec: 0, durSec: 0.45, seed }],
    totalSec: 0.58,
    rootNote: 60,
    tags: ['default', 'oneshot', 'synth', wave],
  });

  return [
    makeTone('sine-c4', 'Default Sine C4', 'sine', 2001),
    makeTone('saw-c4', 'Default Saw C4', 'saw', 2002),
    makeTone('square-c4', 'Default Square C4', 'square', 2003),
    makeTone('triangle-c4', 'Default Triangle C4', 'triangle', 2004),
    {
      key: 'noise',
      name: 'Default Noise',
      category: 'synth',
      engine: 'subtractive',
      params: {
        'amp.gain': -6,
        'amp.env': { a: 0.005, d: 0.05, s: 0.85, r: 0.08, curve: 'exp' },
        'amp.velocity': 0.5,
        'osc1.level': 0,
        'osc2.level': 0,
        'sub.level': 0,
        'noise.level': 0.9,
        'noise.color': 'white',
        'noise.band': { lo: 20, hi: 20000 },
        'filter.type': 'off',
      },
      notes: [{ pitch: 60, velocity: 0.9, startSec: 0, durSec: 0.4, seed: 2005 }],
      totalSec: 0.5,
      tags: ['default', 'oneshot', 'noise'],
    },
  ];
}

/**
 * Deterministically render a one-shot spec through `synth.createVoice`.
 */
export function renderOneShotSpec(
  spec: DefaultOneShotSpec,
  createVoice: VoiceFactory,
  sampleRate: number,
): Pcm {
  const totalFrames = Math.max(1, Math.round(spec.totalSec * sampleRate));
  const outL = new Float32Array(totalFrames);
  const outR = new Float32Array(totalFrames);

  const tempInst: Instrument = {
    id: `default_${spec.key}`,
    name: spec.name,
    engine: spec.engine,
    params: spec.params,
    version: 1,
  };
  const noPcm = (): Pcm | undefined => undefined;
  const blockSize = 128;

  for (const note of spec.notes) {
    const startFrame = Math.max(0, Math.round(note.startSec * sampleRate));
    const endFrame = Math.min(totalFrames, Math.max(startFrame + 1, Math.round((note.startSec + note.durSec) * sampleRate)));
    const voice = createVoice(
      tempInst,
      { pitch: note.pitch, velocity: note.velocity, seed: note.seed },
      sampleRate,
      noPcm,
    );

    let pos = startFrame;
    let released = false;
    while (pos < totalFrames && !voice.finished) {
      let chunk = Math.min(blockSize, totalFrames - pos);
      if (!released && pos < endFrame && pos + chunk > endFrame) {
        chunk = endFrame - pos;
      }
      if (!released && pos >= endFrame) {
        voice.noteOff();
        released = true;
      }
      voice.render(outL, outR, pos, chunk);
      pos += chunk;
      if (!released && pos >= endFrame) {
        voice.noteOff();
        released = true;
      }
    }
  }

  // Clamp softly to [-1, 1] and normalize if peak exceeds 0.95 to avoid clipping
  let peak = 0;
  for (let i = 0; i < totalFrames; i++) {
    const a = Math.max(Math.abs(outL[i]), Math.abs(outR[i]));
    if (a > peak) peak = a;
  }
  if (peak > 0.95) {
    const scale = 0.95 / peak;
    for (let i = 0; i < totalFrames; i++) {
      outL[i] *= scale;
      outR[i] *= scale;
    }
  }

  // Check if stereo differs from mono; keep mono if L === R for clean compact one-shots
  let stereoDiff = 0;
  for (let i = 0; i < totalFrames; i++) {
    const d = Math.abs(outL[i] - outR[i]);
    if (d > stereoDiff) {
      stereoDiff = d;
      if (d > 1e-6) break;
    }
  }

  return {
    sampleRate,
    channels: stereoDiff > 1e-6 ? [outL, outR] : [outL],
  };
}

export function renderDefaultOneShots(
  createVoice: VoiceFactory,
  sampleRate: number,
  opts: { kit: boolean; oneshots: boolean },
): RenderedDefaultOneShot[] {
  const specs: DefaultOneShotSpec[] = [];
  if (opts.kit || opts.oneshots) {
    specs.push(...getDefaultDrumSpecs());
  }
  if (opts.oneshots) {
    specs.push(...getDefaultSynthOneShotSpecs());
  }
  return specs.map((spec) => ({
    spec,
    pcm: renderOneShotSpec(spec, createVoice, sampleRate),
  }));
}
