import { describe, expect, it } from 'vitest';
import type { DriveMode, Instrument, NoteEvent, ProjectDoc, Voice, VoiceFactory } from '../../../../shared/contract';
import { analysePcm } from '../../../analysis/core/analyse';
import { decodeWav } from '../../../library/core/wav';
import { runMixKernelInWorker, sha256Hex } from '../contract-writer';
import { renderProject } from '../mix';
import {
  applyDriveStereo,
  applyResonantFilterStereo,
  crushBitsForAmount,
  evalAutomationAtBeat,
} from './index';

/**
 * Deterministic xorshift32 PRNG + Voss-McCartney pink noise generator.
 */
function makePinkNoiseStereo(frames: number, targetRms = 0.2, seed = 0x12345678): { l: Float64Array; r: Float64Array } {
  let state = seed >>> 0;
  const rand = (): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return ((state >>> 0) / 0xffffffff) * 2 - 1;
  };

  const makeChannel = (): Float64Array => {
    const out = new Float64Array(frames);
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
    let sq = 0;
    for (let i = 0; i < frames; i++) {
      const w = rand();
      b0 = 0.99886 * b0 + w * 0.0555179;
      b1 = 0.99332 * b1 + w * 0.0750759;
      b2 = 0.96900 * b2 + w * 0.1538520;
      b3 = 0.86650 * b3 + w * 0.3104856;
      b4 = 0.55000 * b4 + w * 0.5329522;
      b5 = -0.7616 * b5 - w * 0.0168980;
      const p = b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362;
      b6 = w * 0.115926;
      out[i] = p;
      sq += p * p;
    }
    const rms = Math.sqrt(sq / frames);
    const scale = rms > 0 ? targetRms / rms : 1;
    for (let i = 0; i < frames; i++) out[i] *= scale;
    return out;
  };

  return { l: makeChannel(), r: makeChannel() };
}

function rmsOf(buf: Float64Array, start = 0): number {
  let sq = 0;
  const n = buf.length - start;
  for (let i = start; i < buf.length; i++) sq += buf[i] * buf[i];
  return Math.sqrt(sq / Math.max(1, n));
}

/**
 * Measure exact Total Harmonic Distortion (THD = sqrt(sum(H2..Hk^2)) / H1)
 * via coherent DFT on an integer number of sine periods after settling.
 */
function measureSineThd(
  freqHz: number,
  sampleRate: number,
  amp: number,
  process: (l: Float64Array, r: Float64Array) => void,
): number {
  // Exact bin-aligned DFT window of length 4800 (0.1 s at 48 kHz => 10 Hz bin spacing)
  const settle = 4800;
  const win = 4800;
  const total = settle + win;
  const l = new Float64Array(total);
  const r = new Float64Array(total);
  for (let i = 0; i < total; i++) {
    const s = amp * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
    l[i] = s;
    r[i] = s;
  }
  process(l, r);

  const dftMagSq = (hz: number): number => {
    let re = 0;
    let im = 0;
    const w = (2 * Math.PI * hz) / sampleRate;
    for (let i = 0; i < win; i++) {
      const s = l[settle + i];
      re += s * Math.cos(w * i);
      im -= s * Math.sin(w * i);
    }
    return re * re + im * im;
  };

  const f1Sq = dftMagSq(freqHz);
  let harmSq = 0;
  for (let h = 2; h * freqHz < sampleRate * 0.45 && h <= 15; h++) {
    harmSq += dftMagSq(h * freqHz);
  }
  return Math.sqrt(harmSq / Math.max(1e-30, f1Sq));
}

function measureSineGainDb(
  freqHz: number,
  sampleRate: number,
  process: (l: Float64Array, r: Float64Array) => void,
  durationSec = 0.5,
): number {
  const n = Math.round(sampleRate * durationSec);
  const l = new Float64Array(n);
  const r = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const s = 0.25 * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
    l[i] = s;
    r[i] = s;
  }
  const half = Math.floor(n / 2);
  let inSq = 0;
  for (let i = half; i < n; i++) inSq += l[i] * l[i];

  process(l, r);

  let outSq = 0;
  for (let i = half; i < n; i++) outSq += l[i] * l[i];
  return 10 * Math.log10(Math.max(1e-30, outSq) / Math.max(1e-30, inSq));
}

/** Deterministic band-limited-ish sawtooth voice rich in upper harmonics for filter sweep tests. */
function createSawVoiceFactory(): VoiceFactory {
  return (_instrument: Instrument, note: NoteEvent, sampleRate: number): Voice => {
    const freq = 440 * Math.pow(2, (note.pitch - 69) / 12);
    const amp = 0.28 * Math.max(0, Math.min(1, note.velocity));
    let phase = 0;
    const phaseInc = freq / sampleRate;
    let released = false;
    let relAge = 0;
    const relFrames = Math.max(1, Math.round(0.02 * sampleRate));
    let isFinished = false;

    return {
      render(outL: Float32Array, outR: Float32Array, offset: number, frames: number): void {
        if (isFinished) return;
        for (let i = 0; i < frames; i++) {
          let env = 1;
          if (released) {
            if (relAge >= relFrames) {
              isFinished = true;
              break;
            }
            env = 1 - relAge / relFrames;
            relAge++;
          }
          // Bright additive saw up to 14 kHz (gentle 1/sqrt(h) tilt so upper harmonics stay energetic)
          let s = 0;
          const maxH = Math.min(64, Math.floor((sampleRate * 0.35) / freq));
          for (let h = 1; h <= maxH; h++) {
            s += Math.sin(2 * Math.PI * phase * h) / Math.sqrt(h);
          }
          const v = 0.25 * s * amp * env;
          outL[offset + i] += v;
          outR[offset + i] += v;
          phase += phaseInc;
          if (phase >= 1) phase -= 1;
        }
      },
      noteOff(): void {
        released = true;
      },
      get finished(): boolean {
        return isFinished;
      },
    };
  };
}

describe('A18: lane drive (tanh, hard, fold, crush)', () => {
  it('THD strictly rises with amount for tanh, hard, and fold', () => {
    const sr = 48000;
    for (const mode of ['tanh', 'hard', 'fold'] as const) {
      const thd0 = measureSineThd(200, sr, 0.35, (l, r) =>
        applyDriveStereo(l, r, { mode, amount: 0 }, sr),
      );
      const thdLow = measureSineThd(200, sr, 0.35, (l, r) =>
        applyDriveStereo(l, r, { mode, amount: 0.25 }, sr),
      );
      const thdMid = measureSineThd(200, sr, 0.35, (l, r) =>
        applyDriveStereo(l, r, { mode, amount: 0.55 }, sr),
      );
      const thdHi = measureSineThd(200, sr, 0.35, (l, r) =>
        applyDriveStereo(l, r, { mode, amount: 0.9 }, sr),
      );

      expect(thd0, `${mode} bypass THD`).toBeLessThan(1e-4);
      expect(thdLow, `${mode} 0.25 > 0`).toBeGreaterThan(thd0 + 0.005);
      expect(thdMid, `${mode} 0.55 > 0.25`).toBeGreaterThan(thdLow);
      expect(thdHi, `${mode} 0.90 > 0.55`).toBeGreaterThan(thdMid);
    }
  });

  it('crush produces exact expected quantisation levels (16->4 bits) and optional downsample hold', () => {
    const sr = 48000;
    expect(crushBitsForAmount(0)).toBe(16);
    expect(crushBitsForAmount(0.5)).toBe(10);
    expect(crushBitsForAmount(1)).toBe(4);

    // Full-scale ramp in [-1, 1] at amount=1.0 (4 bits => halfLevels = 8, step = 1/8 = 0.125)
    const n = 2001;
    const l = new Float64Array(n);
    const r = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const v = -1 + (2 * i) / (n - 1);
      l[i] = v;
      r[i] = v;
    }
    applyDriveStereo(l, r, { mode: 'crush', amount: 1.0 }, sr);

    const unique = new Set<number>();
    for (let i = 0; i < n; i++) {
      const scaled = l[i] * 8;
      expect(Math.abs(scaled - Math.round(scaled))).toBeLessThan(1e-12);
      unique.add(Math.round(scaled) / 8);
    }
    // Mid-tread 4-bit grid across [-1, 1]: -8/8 .. +8/8 = 17 grid points (16 equal steps)
    expect(unique.size).toBe(17);

    // At amount=0.5 (10 bits => halfLevels = 512, step = 1/512)
    const l10 = new Float64Array(n);
    const r10 = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      l10[i] = -1 + (2 * i) / (n - 1);
      r10[i] = l10[i];
    }
    applyDriveStereo(l10, r10, { mode: 'crush', amount: 0.5 }, sr);
    for (let i = 0; i < n; i++) {
      const scaled = l10[i] * 512;
      expect(Math.abs(scaled - Math.round(scaled))).toBeLessThan(1e-12);
    }

    // Downsample factor x4 holds each sample for 4 frames
    const lDs = new Float64Array(16);
    const rDs = new Float64Array(16);
    for (let i = 0; i < 16; i++) {
      lDs[i] = i / 16;
      rDs[i] = i / 16;
    }
    applyDriveStereo(lDs, rDs, { mode: 'crush', amount: 0, downsample: 4 }, sr);
    expect(lDs[0]).toBe(lDs[1]);
    expect(lDs[1]).toBe(lDs[2]);
    expect(lDs[2]).toBe(lDs[3]);
    expect(lDs[4]).toBeCloseTo(4 / 16, 6);
    expect(lDs[4]).toBe(lDs[5]);
  });

  it('gain compensation stays within +-1 dB at amount 0.5 on pink noise for all modes', () => {
    const sr = 48000;
    const frames = sr; // 1.0 s
    for (const targetRms of [0.125, 0.25]) {
      for (const mode of ['tanh', 'hard', 'fold', 'crush'] as DriveMode[]) {
        const { l, r } = makePinkNoiseStereo(frames, targetRms, 0x98765432);
        const dryRms = rmsOf(l);
        applyDriveStereo(l, r, { mode, amount: 0.5 }, sr);
        const wetRms = rmsOf(l);
        const diffDb = 20 * Math.log10(wetRms / dryRms);
        expect(Math.abs(diffDb), `${mode} rms=${targetRms} diffDb=${diffDb.toFixed(3)}`).toBeLessThanOrEqual(1.0);
      }
    }
  });

  it('post-drive toneHz LPF attenuates high frequencies above toneHz', () => {
    const sr = 48000;
    const lowGain = measureSineGainDb(250, sr, (l, r) =>
      applyDriveStereo(l, r, { mode: 'tanh', amount: 0.3, toneHz: 1500 }, sr),
    );
    const highGain = measureSineGainDb(8000, sr, (l, r) =>
      applyDriveStereo(l, r, { mode: 'tanh', amount: 0.3, toneHz: 1500 }, sr),
    );
    expect(highGain).toBeLessThan(lowGain - 8);
  });
});

describe('A19: lane resonant TPT SVF filter (lp, hp, bp)', () => {
  it('meets -3 dB cutoff within 5% for LP, HP, and BP at res = 0', () => {
    const sr = 48000;
    const fc = 1200;

    // LP: -3.01 dB at fc; check gain at 0.95*fc > -3 dB and at 1.05*fc < -3 dB
    const lpAtFc = measureSineGainDb(fc, sr, (l, r) =>
      applyResonantFilterStereo(l, r, { mode: 'lp', cutoffHz: fc, res: 0 }, sr),
    );
    const lpBelow = measureSineGainDb(fc * 0.95, sr, (l, r) =>
      applyResonantFilterStereo(l, r, { mode: 'lp', cutoffHz: fc, res: 0 }, sr),
    );
    const lpAbove = measureSineGainDb(fc * 1.05, sr, (l, r) =>
      applyResonantFilterStereo(l, r, { mode: 'lp', cutoffHz: fc, res: 0 }, sr),
    );
    expect(Math.abs(lpAtFc - -3.01)).toBeLessThan(0.35);
    expect(lpBelow).toBeGreaterThan(-3.01);
    expect(lpAbove).toBeLessThan(-3.01);

    // HP: -3.01 dB at fc; check gain at 0.95*fc < -3 dB and at 1.05*fc > -3 dB
    const hpAtFc = measureSineGainDb(fc, sr, (l, r) =>
      applyResonantFilterStereo(l, r, { mode: 'hp', cutoffHz: fc, res: 0 }, sr),
    );
    const hpBelow = measureSineGainDb(fc * 0.95, sr, (l, r) =>
      applyResonantFilterStereo(l, r, { mode: 'hp', cutoffHz: fc, res: 0 }, sr),
    );
    const hpAbove = measureSineGainDb(fc * 1.05, sr, (l, r) =>
      applyResonantFilterStereo(l, r, { mode: 'hp', cutoffHz: fc, res: 0 }, sr),
    );
    expect(Math.abs(hpAtFc - -3.01)).toBeLessThan(0.35);
    expect(hpBelow).toBeLessThan(-3.01);
    expect(hpAbove).toBeGreaterThan(-3.01);

    // BP: 0 dB center peak at fc, -3 dB corners at Butterworth BP fLo/fHi with sqrt(fLo*fHi) = fc
    const bpAtFc = measureSineGainDb(fc, sr, (l, r) =>
      applyResonantFilterStereo(l, r, { mode: 'bp', cutoffHz: fc, res: 0 }, sr),
    );
    expect(Math.abs(bpAtFc)).toBeLessThan(0.25);

    const k = Math.SQRT2;
    const fLoExact = fc * (Math.sqrt(1 + (k * k) / 4) - k / 2);
    const fHiExact = fc * (Math.sqrt(1 + (k * k) / 4) + k / 2);
    const bpLo = measureSineGainDb(fLoExact, sr, (l, r) =>
      applyResonantFilterStereo(l, r, { mode: 'bp', cutoffHz: fc, res: 0 }, sr),
    );
    const bpHi = measureSineGainDb(fHiExact, sr, (l, r) =>
      applyResonantFilterStereo(l, r, { mode: 'bp', cutoffHz: fc, res: 0 }, sr),
    );
    expect(Math.abs(bpLo - -3.01)).toBeLessThan(0.4);
    expect(Math.abs(bpHi - -3.01)).toBeLessThan(0.4);
    expect(Math.abs(Math.sqrt(fLoExact * fHiExact) - fc) / fc).toBeLessThan(0.05);
  });

  it('remains strictly finite and bounded at res = 1 under resonant and noise excitation', () => {
    const sr = 48000;
    const n = sr; // 1 s

    for (const mode of ['lp', 'hp', 'bp'] as const) {
      // Resonant sine right at cutoffHz at full scale
      const l = new Float64Array(n);
      const r = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        const s = Math.sin((2 * Math.PI * 1000 * i) / sr);
        l[i] = s;
        r[i] = s;
      }
      applyResonantFilterStereo(l, r, { mode, cutoffHz: 1000, res: 1.0 }, sr);

      let peak = 0;
      for (let i = 0; i < n; i++) {
        expect(Number.isFinite(l[i])).toBe(true);
        expect(Number.isFinite(r[i])).toBe(true);
        if (Math.abs(l[i]) > peak) peak = Math.abs(l[i]);
      }
      expect(peak).toBeGreaterThan(0.5);
      expect(peak).toBeLessThanOrEqual(2.05);
    }
  });
});

describe('A20: automation evaluation, swept centroid render, stems, and byte determinism', () => {
  it('evaluates lin, exp, step, and boundary holds accurately', () => {
    const pts = [
      { beat: 0, value: 180 },
      { beat: 32, value: 6000, curve: 'exp' as const },
      { beat: 48, value: 400, curve: 'lin' as const },
      { beat: 64, value: 2000, curve: 'step' as const },
    ];

    // Hold before first / at first
    expect(evalAutomationAtBeat(pts, -4)).toBe(180);
    expect(evalAutomationAtBeat(pts, 0)).toBe(180);

    // Exp midpoint (0 -> 32): exact geometric mean sqrt(180 * 6000)
    expect(evalAutomationAtBeat(pts, 16)).toBeCloseTo(Math.sqrt(180 * 6000), 4);
    expect(evalAutomationAtBeat(pts, 32)).toBeCloseTo(6000, 6);

    // Lin midpoint (32 -> 48): exact arithmetic mean (6000 + 400) / 2 = 3200
    expect(evalAutomationAtBeat(pts, 40)).toBeCloseTo(3200, 6);
    expect(evalAutomationAtBeat(pts, 48)).toBeCloseTo(400, 6);

    // Step segment (48 -> 64): holds 400 until beat 64, then jumps to 2000
    expect(evalAutomationAtBeat(pts, 56)).toBe(400);
    expect(evalAutomationAtBeat(pts, 63.99)).toBe(400);
    expect(evalAutomationAtBeat(pts, 64)).toBe(2000);
    expect(evalAutomationAtBeat(pts, 80)).toBe(2000);

    // Exp with 0 endpoint (e.g. drive.amount 0 -> 0.8) stays finite, monotonic, and convex
    const zeroExp = [
      { beat: 0, value: 0 },
      { beat: 16, value: 0.8, curve: 'exp' as const },
    ];
    const midZero = evalAutomationAtBeat(zeroExp, 8);
    expect(Number.isFinite(midZero)).toBe(true);
    expect(midZero).toBeGreaterThan(0);
    expect(midZero).toBeLessThan(0.4); // convex: slower at start, accelerates into drop
  });

  it('swept LP filter cutoff produces a monotonically rising spectral centroid across bars, stems include automation, and renders are byte-deterministic (direct & worker)', async () => {
    const doc: ProjectDoc = {
      schema: 'aus.project/1',
      slug: 'acid-sweep',
      title: 'Acid Sweep',
      revision: 1,
      sampleRate: 48000,
      tempo: { bpm: 240, sig: [4, 4] }, // 1 bar = 1.0 s (fast deterministic render)
      bars: 4,
      nextId: { ins: 2, pat: 2, lane: 2, clip: 2 },
      samples: [],
      instruments: [{ id: 'ins1', name: 'Saw', engine: 'subtractive', params: {}, version: 1 }],
      patterns: [
        {
          id: 'pat1',
          name: 'Hold',
          instrumentId: 'ins1',
          lengthBeats: 16,
          notes: [{ id: 'n1', pitch: 57, startBeat: 0, durBeats: 16, velocity: 0.9 }],
        },
      ],
      sections: [],
      lanes: [
        {
          id: 'lane1',
          name: 'Acid Lead',
          kind: 'instrument',
          instrumentId: 'ins1',
          gainDb: 0,
          pan: 0,
          mute: false,
          solo: false,
          stem: 'acid-lead',
          drive: { mode: 'tanh', amount: 0.2, toneHz: 10000 },
          filter: { mode: 'lp', cutoffHz: 200, res: 0.4 },
        },
      ],
      clips: [
        {
          id: 'clip1',
          laneId: 'lane1',
          startBeat: 0,
          lengthBeats: 16,
          source: { kind: 'pattern', patternId: 'pat1' },
          offsetBeats: 0,
          loop: false,
          gainDb: 0,
        },
      ],

      automation: [
        {
          target: 'lane1',
          param: 'filter.cutoff',
          points: [
            { beat: 0, value: 200 },
            { beat: 16, value: 6000, curve: 'exp' },
          ],
        },
        {
          target: 'lane1',
          param: 'drive.amount',
          points: [
            { beat: 0, value: 0.1 },
            { beat: 16, value: 0.7, curve: 'lin' },
          ],
        },
        {
          target: 'master',
          param: 'master.gain',
          points: [
            { beat: 0, value: -6 },
            { beat: 16, value: 0, curve: 'lin' },
          ],
        },
      ],
    };

    const sawFactory = createSawVoiceFactory();
    const out1 = await renderProject(doc, { stems: true, bits: 24 }, { createVoice: sawFactory });
    const out2 = await renderProject(doc, { stems: true, bits: 24 }, { createVoice: sawFactory });
    const outWorker = await renderProject(
      doc,
      { stems: true, bits: 24 },
      { createVoice: sawFactory, runKernel: runMixKernelInWorker },
    );

    // Byte determinism across repeated direct renders AND worker_threads kernel
    expect(sha256Hex(out1.mix)).toBe(sha256Hex(out2.mix));
    expect(sha256Hex(out1.mix)).toBe(sha256Hex(outWorker.mix));
    expect(out1.stems).toHaveLength(1);
    expect(sha256Hex(out1.stems[0].wav)).toBe(sha256Hex(outWorker.stems[0].wav));

    const spaced: ProjectDoc = structuredClone(doc);
    spaced.lanes[0].sends = { reverb: 0.3, delay: 0.2 };
    spaced.lanes.push({ ...structuredClone(spaced.lanes[0]), id: 'lane2', stem: 'ducked', sends: { reverb: 0.1 }, duck: { sourceLaneId: 'lane1', depth: 0.6, releaseMs: 120 } });
    spaced.clips.push({ ...structuredClone(spaced.clips[0]), id: 'clip2', laneId: 'lane2' });
    spaced.buses = {
      reverb: { type: 'plate', decay: 1.6, predelayMs: 20, damp: 0.45, hpfHz: 250, mixGainDb: -6, size: 0.7 },
      delay: { division: '1/8d', feedback: 0.35, toneHz: 5000, pingpong: true },
    };
    spaced.master = { ...(spaced.master ?? {}), width: 1.2, tape: 0.3, noiseDb: -62 };
    const spacedDirect = await renderProject(spaced, { stems: true, bits: 24 }, { createVoice: sawFactory });
    const spacedWorker = await renderProject(spaced, { stems: true, bits: 24 }, { createVoice: sawFactory, runKernel: runMixKernelInWorker });
    expect(sha256Hex(spacedWorker.mix)).toBe(sha256Hex(spacedDirect.mix));


    // Spectral centroid rises across bars 1..4 on BOTH mix and stem (stems include lane automation)
    const measureBarCentroids = (wavBytes: Uint8Array): number[] => {
      const pcm = decodeWav(wavBytes).pcm;
      const sr = pcm.sampleRate;
      const centroids: number[] = [];
      for (let bar = 0; bar < 4; bar++) {
        const s0 = Math.round((bar + 0.15) * sr);
        const s1 = Math.round((bar + 0.85) * sr);
        const slice = {
          sampleRate: sr,
          channels: pcm.channels.map((ch) => ch.subarray(s0, s1)),
        };
        const ana = analysePcm(slice, { analysisId: `b${bar}`, sampleId: 's', name: 'bar' });
        centroids.push(ana.summary.centroidHz);
      }
      return centroids;
    };

    const mixCentroids = measureBarCentroids(out1.mix);
    const stemCentroids = measureBarCentroids(out1.stems[0].wav);

    for (let i = 1; i < 4; i++) {
      expect(mixCentroids[i], `mix bar ${i + 1} > bar ${i}`).toBeGreaterThan(mixCentroids[i - 1]);
      expect(stemCentroids[i], `stem bar ${i + 1} > bar ${i}`).toBeGreaterThan(stemCentroids[i - 1]);
    }
    expect(mixCentroids[3]).toBeGreaterThan(mixCentroids[0] * 2.5);
    expect(stemCentroids[3]).toBeGreaterThan(stemCentroids[0] * 2.5);

    // Master gain automation (-6 dB -> 0 dB) affects mix, NOT the pre-master stem
    const mixPcm = decodeWav(out1.mix).pcm;
    const stemPcm = decodeWav(out1.stems[0].wav).pcm;
    const bar1MixRms = rmsOf(Float64Array.from(mixPcm.channels[0].subarray(4800, 43200)));
    const bar1StemRms = rmsOf(Float64Array.from(stemPcm.channels[0].subarray(4800, 43200)));
    const ratioBar1Db = 20 * Math.log10(bar1MixRms / bar1StemRms);
    expect(ratioBar1Db).toBeLessThan(-3.5); // master.gain starts at -6 dB in bar 1
  });
});
