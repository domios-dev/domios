import FFT from 'fft.js';
import { BLOCK_SIZE, centsToRatio, clamp, midiToHz, parseWaveScan } from '../dsp-math';
import type { BlockInput, DspBlock } from './types';

export type HarmonicTuple = [number, number] | [number, number, number];

const TABLE_SIZE = 2048;
const fftInstance = new FFT(TABLE_SIZE);

// Pure deterministic memo cache for single-cycle wavetable frames
const frameCache = new Map<string, Float64Array>();
const MAX_CACHE_ENTRIES = 256;

/**
 * Build a single-cycle wavetable frame of TABLE_SIZE samples via inverse DFT (FFT.js).
 * Each entry [harmonic, amp] contributes amp * sin(2 * pi * harmonic * i / N).
 */
export function buildWavetableFrame(harmonics: HarmonicTuple[], maxHarmonic: number): Float64Array {
  const cap = Math.min(Math.floor(maxHarmonic), TABLE_SIZE / 2 - 1);
  const key = `${cap}|${harmonics.map((h) => `${h[0]}:${h[1]}`).join(',')}`;
  const cached = frameCache.get(key);
  if (cached) return cached;

  const spectrum = fftInstance.createComplexArray();
  const timeDomain = fftInstance.createComplexArray();

  // For real signal x[n] = sum_k a_k sin(2*pi*k*n/N):
  // X[k] = -j * (N/2) * a_k, X[N-k] = +j * (N/2) * a_k
  // fft.js inverseTransform divides by N internally, so scale by N/2.
  const halfN = TABLE_SIZE / 2;
  let hasNonInteger = false;
  for (let i = 0; i < harmonics.length && i < 128; i++) {
    const h = harmonics[i][0];
    const amp = harmonics[i][1];
    if (h < 1 || h > cap || amp === 0) continue;
    if (Number.isInteger(h)) {
      const k = h;
      spectrum[2 * k + 1] += -halfN * amp;
      spectrum[2 * (TABLE_SIZE - k) + 1] += halfN * amp;
    } else {
      hasNonInteger = true;
    }
  }

  fftInstance.inverseTransform(timeDomain, spectrum);

  const table = new Float64Array(TABLE_SIZE);
  let maxAbs = 0;
  for (let n = 0; n < TABLE_SIZE; n++) {
    const v = timeDomain[2 * n];
    table[n] = v;
    const av = Math.abs(v);
    if (av > maxAbs) maxAbs = av;
  }

  if (hasNonInteger) {
    maxAbs = 0;
    const twoPiOverN = (2.0 * Math.PI) / TABLE_SIZE;
    for (let i = 0; i < harmonics.length && i < 128; i++) {
      const h = harmonics[i][0];
      const amp = harmonics[i][1];
      if (h < 1 || h > cap || amp === 0 || Number.isInteger(h)) continue;
      for (let n = 0; n < TABLE_SIZE; n++) {
        table[n] += amp * Math.sin(twoPiOverN * h * n);
      }
    }
    for (let n = 0; n < TABLE_SIZE; n++) {
      const av = Math.abs(table[n]);
      if (av > maxAbs) maxAbs = av;
    }
  }

  // Only normalize down if peak exceeds 1.0 so intentional quiet frames keep their gain
  if (maxAbs > 1.0) {
    const inv = 1.0 / maxAbs;
    for (let n = 0; n < TABLE_SIZE; n++) {
      table[n] *= inv;
    }
  }

  if (frameCache.size >= MAX_CACHE_ENTRIES) {
    const firstKey = frameCache.keys().next().value;
    if (firstKey !== undefined) frameCache.delete(firstKey);
  }
  frameCache.set(key, table);
  return table;
}

/**
 * Wavetable oscillator: builds up to 8 single-cycle frames from harmonic spectra
 * via inverse DFT and morphs linearly across active frames by `wave.scan`.
 */
export class OscWavetableBlock implements DspBlock {
  readonly outL = new Float64Array(BLOCK_SIZE);
  readonly outR = null;
  readonly finished = false;

  private readonly tables: Float64Array[];
  private readonly scanStart: number;
  private readonly scanEnd: number;
  private readonly scanTimeSamples: number;
  private readonly baseFreqHz: number;
  private readonly sampleRate: number;
  private phase = 0;
  private elapsedSamples = 0;

  constructor(
    frames: HarmonicTuple[][],
    scanRaw: unknown,
    pitch: number,
    tuneCents: number,
    sampleRate: number,
  ) {
    this.baseFreqHz = midiToHz(pitch) * centsToRatio(tuneCents);
    this.sampleRate = sampleRate;
    const maxHarmonic = Math.max(1, Math.floor((sampleRate * 0.48) / Math.max(1, this.baseFreqHz)));

    this.tables = [];
    for (let i = 0; i < frames.length; i++) {
      const spec = frames[i];
      if (Array.isArray(spec) && spec.length > 0) {
        this.tables.push(buildWavetableFrame(spec, maxHarmonic));
      }
    }

    const scan = parseWaveScan(scanRaw) ?? { start: 0, end: 1, time: 1 };
    this.scanStart = clamp(scan.start, 0, 1);
    this.scanEnd = clamp(scan.end, 0, 1);
    this.scanTimeSamples = Math.max(0, scan.time * sampleRate);
  }

  noteOff(): void {
    // Runs through release
  }

  process(frames: number, inputs: Record<string, BlockInput | BlockInput[]>): void {
    const out = this.outL;
    const numTables = this.tables.length;
    if (numTables === 0) {
      out.fill(0, 0, frames);
      return;
    }

    const pitchMod = (inputs.pitchMod as BlockInput | undefined)?.L;
    const invSr = 1.0 / this.sampleRate;
    const baseFreq = this.baseFreqHz;
    const scanStart = this.scanStart;
    const scanDelta = this.scanEnd - scanStart;
    const scanSamples = this.scanTimeSamples;
    const mask = TABLE_SIZE - 1;
    let ph = this.phase;
    let elapsed = this.elapsedSamples;

    for (let i = 0; i < frames; i++) {
      const freq =
        pitchMod && pitchMod[i] !== 0
          ? baseFreq * Math.pow(2.0, (pitchMod[i] * 2.0) / 12.0)
          : baseFreq;
      const dt = clamp(freq * invSr, 0, 0.49);

      const pos = ph * TABLE_SIZE;
      const idx0 = Math.floor(pos) & mask;
      const idx1 = (idx0 + 1) & mask;
      const frac = pos - Math.floor(pos);

      if (numTables === 1) {
        const t = this.tables[0];
        out[i] = t[idx0] + (t[idx1] - t[idx0]) * frac;
      } else {
        const u = scanSamples <= 0 ? 1.0 : clamp(elapsed / scanSamples, 0, 1);
        const morph = clamp(scanStart + scanDelta * u, 0, 1) * (numTables - 1);
        const f0 = Math.floor(morph);
        const f1 = Math.min(numTables - 1, f0 + 1);
        const alpha = morph - f0;
        const t0 = this.tables[f0];
        const t1 = this.tables[f1];
        const s0 = t0[idx0] + (t0[idx1] - t0[idx0]) * frac;
        const s1 = t1[idx0] + (t1[idx1] - t1[idx0]) * frac;
        out[i] = s0 + (s1 - s0) * alpha;
      }

      ph += dt;
      if (ph >= 1.0) ph -= Math.floor(ph);
      elapsed += 1;
    }

    this.phase = ph;
    this.elapsedSamples = elapsed;
  }
}
