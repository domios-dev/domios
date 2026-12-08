import crypto from 'node:crypto';
import FFT from 'fft.js';
import { describe, expect, it } from 'vitest';
import type { EngineDef, Instrument, Pcm } from '../../../shared/contract';
import { createVoiceFromGraph } from './graph';
import { BUILT_IN_ENGINE_MAP, defaultParamsForEngine, EngineRegistry, validateEngineDef } from './registry';
import { encodeWav24, renderNotes } from './render-notes';

const SR = 48000;

function sha256(bytes: Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function rmsDbfs(samples: Float32Array): number {
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    sumSq += samples[i] * samples[i];
  }
  const rms = Math.sqrt(sumSq / Math.max(1, samples.length));
  return rms <= 1e-12 ? -120 : 20 * Math.log10(rms);
}

/** Hann-windowed magnitude spectrum (dB) of length N/2+1. */
function magnitudeSpectrumDb(samples: Float32Array, startOffset: number, fftSize: number): Float64Array {
  const fft = new FFT(fftSize);
  const input = new Array<number>(fftSize);
  for (let i = 0; i < fftSize; i++) {
    const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (fftSize - 1)));
    input[i] = (samples[startOffset + i] ?? 0) * w;
  }
  const out = fft.createComplexArray();
  fft.realTransform(out, input);
  const bins = fftSize / 2 + 1;
  const mag = new Float64Array(bins);
  for (let k = 0; k < bins; k++) {
    const re = out[2 * k];
    const im = out[2 * k + 1];
    const m = Math.hypot(re, im) / (fftSize * 0.25);
    mag[k] = 20 * Math.log10(Math.max(m, 1e-12));
  }
  return mag;
}

function peakBinNear(mag: Float64Array, targetHz: number, sr: number, fftSize: number, radiusBins = 3): { bin: number; hz: number; db: number } {
  const center = Math.round((targetHz * fftSize) / sr);
  const lo = Math.max(1, center - radiusBins);
  const hi = Math.min(mag.length - 1, center + radiusBins);
  let bestBin = lo;
  let bestDb = mag[lo];
  for (let b = lo + 1; b <= hi; b++) {
    if (mag[b] > bestDb) {
      bestDb = mag[b];
      bestBin = b;
    }
  }
  return { bin: bestBin, hz: (bestBin * sr) / fftSize, db: bestDb };
}

function pearsonCorrelation(a: Float32Array, b: Float32Array, len: number): number {
  let meanA = 0;
  let meanB = 0;
  for (let i = 0; i < len; i++) {
    meanA += a[i];
    meanB += b[i];
  }
  meanA /= len;
  meanB /= len;
  let num = 0;
  let denA = 0;
  let denB = 0;
  for (let i = 0; i < len; i++) {
    const da = a[i] - meanA;
    const db = b[i] - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }
  return num / Math.sqrt(denA * denB);
}

function makeInstrument(kind: string, overrides: Record<string, any> = {}): Instrument {
  const engine = BUILT_IN_ENGINE_MAP.get(kind);
  if (!engine) throw new Error(`Missing built-in engine ${kind}`);
  return {
    id: `ins_${kind}`,
    name: `Test ${kind}`,
    engine: kind,
    params: { ...defaultParamsForEngine(engine), ...overrides },
    version: 1,
  };
}

function makeSyntheticTonePcm(freqHz: number, durationSec: number, sr = SR): Pcm {
  const frames = Math.round(durationSec * sr);
  const ch = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    const t = i / sr;
    ch[i] = 0.6 * Math.sin(2 * Math.PI * freqHz * t) + 0.25 * Math.sin(2 * Math.PI * freqHz * 2 * t);
  }
  return { sampleRate: sr, channels: [ch] };
}

describe('Synth DSP core & built-in engines', () => {
  it('renders C4 for 1 s at 48 kHz byte-identically twice with RMS > -40 dBFS for all 5 built-in engines', () => {
    const syntheticPcm = makeSyntheticTonePcm(261.625565, 1.2, SR);
    const pcmLookup = (id: string) => (id === 'smp1' ? syntheticPcm : undefined);

    const kinds = ['additive', 'wavetable', 'fm', 'subtractive', 'sampler'] as const;
    const hashes: Record<string, { sha256: string; rmsDb: number }> = {};

    for (const kind of kinds) {
      const inst = makeInstrument(kind, kind === 'sampler' ? { sample: 'smp1', 'sample.root': 60 } : {});
      const notes = [{ pitch: 60, startSec: 0, durSec: 1.0, velocity: 0.9, seed: 42 }];

      const r1 = renderNotes(inst, notes, { sampleRate: SR, durationSec: 1.0, pcm: pcmLookup });
      const r2 = renderNotes(inst, notes, { sampleRate: SR, durationSec: 1.0, pcm: pcmLookup });

      expect(r1.frames).toBe(SR);
      const wav1 = encodeWav24(r1.left, r1.right, SR);
      const wav2 = encodeWav24(r2.left, r2.right, SR);

      const h1 = sha256(wav1);
      const h2 = sha256(wav2);
      expect(h1).toBe(h2);

      const rms = rmsDbfs(r1.left);
      expect(rms).toBeGreaterThan(-40);
      hashes[kind] = { sha256: h1, rmsDb: Number(rms.toFixed(2)) };
    }

    expect(Object.keys(hashes)).toHaveLength(5);
  });

  it('osc.basic sine at A4 has FFT peak at 440 Hz ± 1 bin', () => {
    const inst = makeInstrument('subtractive', {
      'osc1.wave': 'sine',
      'osc1.level': 1,
      'osc2.level': 0,
      'amp.env': { a: 0, d: 0, s: 1, r: 0, curve: 'lin' },
      'amp.gain': 0,
    });
    const res = renderNotes(inst, [{ pitch: 69, startSec: 0, durSec: 0.5, velocity: 1 }], { sampleRate: SR });
    const fftSize = 16384;
    const mag = magnitudeSpectrumDb(res.left, 2048, fftSize);

    let peakBin = 1;
    for (let b = 2; b < mag.length; b++) {
      if (mag[b] > mag[peakBin]) peakBin = b;
    }
    const expectedBin = (440 * fftSize) / SR;
    expect(Math.abs(peakBin - expectedBin)).toBeLessThanOrEqual(1);
  });

  it('additive patch 1:1 2:0.5 3:0.25 shows 3 partials at right ratios within 1% and levels within 1 dB', () => {
    const inst = makeInstrument('additive', {
      partials: [
        [1, 1],
        [2, 0.5],
        [3, 0.25],
      ],
      'partials.phase': 'zero',
      'amp.env': { a: 0, d: 0, s: 1, r: 0, curve: 'lin' },
      'amp.gain': -6,
    });
    const f0 = 440;
    const res = renderNotes(inst, [{ pitch: 69, startSec: 0, durSec: 0.5, velocity: 1 }], { sampleRate: SR });
    const fftSize = 16384;
    const mag = magnitudeSpectrumDb(res.left, 2048, fftSize);

    const p1 = peakBinNear(mag, f0 * 1, SR, fftSize, 3);
    const p2 = peakBinNear(mag, f0 * 2, SR, fftSize, 3);
    const p3 = peakBinNear(mag, f0 * 3, SR, fftSize, 3);

    // Ratios within 1%
    expect(Math.abs(p2.hz / p1.hz - 2) / 2).toBeLessThan(0.01);
    expect(Math.abs(p3.hz / p1.hz - 3) / 3).toBeLessThan(0.01);

    // Relative levels: 0.5 = -6.02 dB, 0.25 = -12.04 dB, within 1 dB
    expect(Math.abs(p2.db - p1.db - -6.02)).toBeLessThan(1.0);
    expect(Math.abs(p3.db - p1.db - -12.04)).toBeLessThan(1.0);
  });

  it('subtractive lowpass at 500 Hz attenuates 4 kHz content by > 24 dB vs filter off', () => {
    const baseOverrides = {
      'osc1.wave': 'saw',
      'osc1.level': 1,
      'osc2.level': 0,
      'amp.env': { a: 0, d: 0, s: 1, r: 0, curve: 'lin' },
      'amp.gain': -6,
    };
    const instOff = makeInstrument('subtractive', { ...baseOverrides, 'filter.type': 'off' });
    const instLp = makeInstrument('subtractive', {
      ...baseOverrides,
      'filter.type': 'lowpass',
      'filter.cutoff': 500,
      'filter.q': 0.707,
    });

    // C3 = 130.81 Hz sawtooth has dense harmonics across 4 kHz
    const rOff = renderNotes(instOff, [{ pitch: 48, startSec: 0, durSec: 0.5, velocity: 1 }], { sampleRate: SR });
    const rLp = renderNotes(instLp, [{ pitch: 48, startSec: 0, durSec: 0.5, velocity: 1 }], { sampleRate: SR });

    const fftSize = 16384;
    const magOff = magnitudeSpectrumDb(rOff.left, 4096, fftSize);
    const magLp = magnitudeSpectrumDb(rLp.left, 4096, fftSize);

    const bandOff = peakBinNear(magOff, 4000, SR, fftSize, 60);
    const bandLp = peakBinNear(magLp, 4000, SR, fftSize, 60);
    const attenuationDb = bandOff.db - bandLp.db;
    expect(attenuationDb).toBeGreaterThan(24);
  });

  it('FM 2>1 with op2.ratio 2 shows sidebands at f0 ± 2f0', () => {
    const f0 = 440;
    const inst = makeInstrument('fm', {
      'fm.algorithm': '2>1',
      'op1.ratio': 1,
      'op1.level': 1,
      'op1.env': { a: 0, d: 0, s: 1, r: 0, curve: 'lin' },
      'op2.ratio': 2,
      'op2.level': 0.4,
      'op2.env': { a: 0, d: 0, s: 1, r: 0, curve: 'lin' },
      'amp.env': { a: 0, d: 0, s: 1, r: 0, curve: 'lin' },
      'amp.gain': -6,
    });
    const res = renderNotes(inst, [{ pitch: 69, startSec: 0, durSec: 0.5, velocity: 1 }], { sampleRate: SR });
    const fftSize = 16384;
    const mag = magnitudeSpectrumDb(res.left, 2048, fftSize);

    // f0 = 440 Hz, f0 + 2*f0 = 1320 Hz, f0 - 2*f0 = -440 Hz (folds to 440 Hz)
    const pCarrier = peakBinNear(mag, f0, SR, fftSize, 3);
    const pUpperSideband = peakBinNear(mag, f0 * 3, SR, fftSize, 3);
    expect(pCarrier.db).toBeGreaterThan(-30);
    expect(pUpperSideband.db).toBeGreaterThan(-25);

    // Also test symmetric non-folded sidebands: carrier at 5*f0 (2200 Hz), mod at 2*f0 (880 Hz) -> 1320 Hz and 3080 Hz
    const instSym = makeInstrument('fm', {
      'fm.algorithm': '2>1',
      'op1.ratio': 5,
      'op1.level': 1,
      'op1.env': { a: 0, d: 0, s: 1, r: 0, curve: 'lin' },
      'op2.ratio': 2,
      'op2.level': 0.4,
      'op2.env': { a: 0, d: 0, s: 1, r: 0, curve: 'lin' },
      'amp.env': { a: 0, d: 0, s: 1, r: 0, curve: 'lin' },
      'amp.gain': -6,
    });
    const resSym = renderNotes(instSym, [{ pitch: 69, startSec: 0, durSec: 0.5, velocity: 1 }], { sampleRate: SR });
    const magSym = magnitudeSpectrumDb(resSym.left, 2048, fftSize);
    const lowerSb = peakBinNear(magSym, f0 * (5 - 2), SR, fftSize, 3);
    const upperSb = peakBinNear(magSym, f0 * (5 + 2), SR, fftSize, 3);
    expect(lowerSb.db).toBeGreaterThan(-25);
    expect(upperSb.db).toBeGreaterThan(-25);
    expect(Math.abs(lowerSb.db - upperSb.db)).toBeLessThan(1.5);
  });

  it('sampler kit map.C1: slcX plays exact slice samples (correlation > 0.999) regardless of pitch', () => {
    // Build a complex synthetic drum-like slice (transient click + decaying pitched body)
    const sliceLen = Math.round(0.25 * SR);
    const sliceData = new Float32Array(sliceLen);
    for (let i = 0; i < sliceLen; i++) {
      const t = i / SR;
      const env = Math.exp(-t * 14);
      sliceData[i] = env * (0.7 * Math.sin(2 * Math.PI * (140 * Math.exp(-t * 6) + 55) * t) + 0.3 * Math.sin(2 * Math.PI * 1120 * t));
    }
    const slicePcm: Pcm = { sampleRate: SR, channels: [sliceData] };
    const pcmLookup = (id: string) => (id === 'slcX' ? slicePcm : undefined);

    // Map same slice to C1 (MIDI 24) and C6 (MIDI 84) to verify pitch-independence
    const inst = makeInstrument('sampler', {
      map: {
        C1: { slice: 'slcX' },
        C6: { slice: 'slcX' },
      },
    });

    const rC1 = renderNotes(inst, [{ pitch: 24, startSec: 0, durSec: 0.3, velocity: 1 }], { sampleRate: SR, pcm: pcmLookup });
    const rC6 = renderNotes(inst, [{ pitch: 84, startSec: 0, durSec: 0.3, velocity: 1 }], { sampleRate: SR, pcm: pcmLookup });

    const corrC1 = pearsonCorrelation(rC1.left, sliceData, sliceLen);
    const corrC6 = pearsonCorrelation(rC6.left, sliceData, sliceLen);
    expect(corrC1).toBeGreaterThan(0.999);
    expect(corrC6).toBeGreaterThan(0.999);
    // Bit-identical across pitches
    expect(rC1.left.slice(0, sliceLen)).toEqual(rC6.left.slice(0, sliceLen));
  });

  it('wavetable morphs across frames via wave.scan', () => {
    const inst = makeInstrument('wavetable', {
      'wave.frame.1': [[1, 1]],
      'wave.frame.2': [[3, 1]],
      'wave.scan': 'start=0 end=1 time=0.5s',
      'amp.env': { a: 0, d: 0, s: 1, r: 0, curve: 'lin' },
      'amp.gain': -6,
    });
    const res = renderNotes(inst, [{ pitch: 69, startSec: 0, durSec: 0.7, velocity: 1 }], { sampleRate: SR });
    const fftSize = 4096;
    const earlyMag = magnitudeSpectrumDb(res.left, 0, fftSize);
    const lateMag = magnitudeSpectrumDb(res.left, Math.round(0.55 * SR), fftSize);

    // Early: 440 Hz dominates over 1320 Hz; Late: 1320 Hz dominates over 440 Hz
    expect(peakBinNear(earlyMag, 440, SR, fftSize).db).toBeGreaterThan(peakBinNear(earlyMag, 1320, SR, fftSize).db + 15);
    expect(peakBinNear(lateMag, 1320, SR, fftSize).db).toBeGreaterThan(peakBinNear(lateMag, 440, SR, fftSize).db + 15);
  });

  it('validates custom agent-written engine JSON and refuses unknown_block', () => {
    const customEngineJson = {
      kind: 'dual_bp',
      title: 'Dual Detuned Bandpass',
      params: [
        { path: 'amp.gain', type: 'number', min: -60, max: 12, unit: 'dB', default: -6, key: true },
        { path: 'amp.env', type: 'envelope', default: { a: 0.005, d: 0.2, s: 0.7, r: 0.2, curve: 'exp' }, key: true },
        { path: 'detune', type: 'number', min: -100, max: 100, unit: 'c', default: 12, key: true },
        { path: 'bp.cutoff', type: 'number', min: 20, max: 20000, unit: 'Hz', default: 1000, key: true },
        { path: 'bp.q', type: 'number', min: 0.1, max: 20, default: 2 },
      ],
      graph: {
        nodes: [
          { id: 'env', type: 'env.adsr', params: { env: 'amp.env' } },
          { id: 'o1', type: 'osc.basic', params: { wave: { const: 'saw' }, level: { const: 0.5 }, detune: { const: 0 } } },
          { id: 'o2', type: 'osc.basic', params: { wave: { const: 'saw' }, level: { const: 0.5 }, detune: 'detune' } },
          { id: 'm', type: 'mix', inputs: { in: ['o1', 'o2'] } },
          { id: 'bp', type: 'filter.svf', params: { type: { const: 'bandpass' }, cutoff: 'bp.cutoff', q: 'bp.q' }, inputs: { in: 'm' } },
          { id: 'out', type: 'vca', params: { gain: 'amp.gain', velocity: { const: 0.8 } }, inputs: { in: 'bp', env: 'env' } },
        ],
        output: 'out',
        doneWhen: ['env'],
      },
    };

    const registry = new EngineRegistry();
    const regRes = registry.register(customEngineJson, 'demo');
    expect(regRes.ok).toBe(true);

    const engineDef = registry.getSync('dual_bp', 'demo') as EngineDef;
    const inst: Instrument = {
      id: 'ins9',
      name: 'Custom BP',
      engine: 'dual_bp',
      params: defaultParamsForEngine(engineDef),
      version: 1,
    };

    const voice = createVoiceFromGraph(engineDef, inst, { pitch: 60, velocity: 0.9, seed: 7 }, SR, () => undefined);
    const L = new Float32Array(SR);
    const R = new Float32Array(SR);
    voice.render(L, R, 0, SR);
    expect(rmsDbfs(L)).toBeGreaterThan(-40);

    // Unknown block type must be refused with unknown_block
    const badEngine = {
      ...customEngineJson,
      kind: 'bad_engine',
      graph: {
        nodes: [{ id: 'x', type: 'osc.magic_quantum' }],
        output: 'x',
      },
    };
    const badRes = validateEngineDef(badEngine);
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) {
      expect(badRes.refusal.rule).toBe('unknown_block');
    }
  });
});
