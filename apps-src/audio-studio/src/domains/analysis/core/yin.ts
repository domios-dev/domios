import FFT from 'fft.js';
import type { PitchPoint, PitchSummary } from './types';

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;

export function hzToMidi(hz: number): number {
  return 69 + 12 * Math.log2(hz / 440);
}

export function midiToNoteName(midi: number): string {
  const rounded = Math.round(midi);
  const pc = ((rounded % 12) + 12) % 12;
  const octave = Math.floor(rounded / 12) - 1;
  return `${NOTE_NAMES[pc]}${octave}`;
}

export function hzToNoteAndCents(hz: number): { note: string; midi: number; cents: number } {
  const midiFloat = hzToMidi(hz);
  const midi = Math.round(midiFloat);
  const cents = Math.round((midiFloat - midi) * 100);
  return { note: midiToNoteName(midi), midi, cents };
}

export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >>> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

export interface YinOptions {
  hopSize?: number;
  minFreqHz?: number;
  maxFreqHz?: number;
  threshold?: number;
}

/**
 * YIN fundamental frequency estimator with FFT-accelerated difference function
 * and parabolic interpolation on the cumulative mean normalized difference (CMNDF).
 */
export function computeYin(
  mono: Float32Array,
  sampleRate: number,
  opts: YinOptions = {},
): PitchSummary {
  const hopSize = opts.hopSize ?? 512;
  const minFreqHz = opts.minFreqHz ?? 40;
  const maxFreqHz = opts.maxFreqHz ?? 2000;
  const threshold = opts.threshold ?? 0.15;

  const len = mono.length;
  if (len === 0 || sampleRate <= 0) {
    return {
      medianHz: null,
      note: null,
      midi: null,
      cents: null,
      confidence: 0,
      voiced: 0,
      driftCents: null,
      vibrato: null,
      track: [],
    };
  }

  const maxLag = Math.min(Math.floor(sampleRate / minFreqHz), 1536);
  const minLag = Math.max(2, Math.floor(sampleRate / maxFreqHz));
  // Integration window W = maxLag so window length = W + maxLag <= 3072 <= 4096
  const W = maxLag;
  const winLen = W + maxLag;
  let fftSize = 1;
  while (fftSize < winLen) fftSize <<= 1;

  // Global peak for silence gating
  let globalPeak = 0;
  for (let i = 0; i < len; i++) {
    const a = Math.abs(mono[i]);
    if (a > globalPeak) globalPeak = a;
  }
  const minFrameRms = Math.max(1e-4, globalPeak * 0.005); // -46 dB re global peak

  const fft = new FFT(fftSize);
  const bufA = new Float64Array(fftSize);
  const bufB = new Float64Array(fftSize);
  const specA = fft.createComplexArray();
  const specB = fft.createComplexArray();
  const specC = fft.createComplexArray();
  const corrOut = fft.createComplexArray();
  const prefixSq = new Float64Array(winLen + 1);
  const diff = new Float64Array(maxLag + 1);
  const cmndf = new Float64Array(maxLag + 1);

  const numFrames = Math.floor((len - 1) / hopSize) + 1;
  const halfWin = winLen >>> 1;
  const track: PitchPoint[] = new Array(numFrames);

  for (let f = 0; f < numFrames; f++) {
    const center = f * hopSize;
    const t = center / sampleRate;
    const start = center - halfWin;

    // Extract frame and build prefix sum of squares
    bufA.fill(0);
    bufB.fill(0);
    prefixSq[0] = 0;
    let sumSqW = 0;

    for (let i = 0; i < winLen; i++) {
      const idx = start + i;
      const v = idx >= 0 && idx < len ? mono[idx] : 0;
      bufB[i] = v;
      if (i < W) {
        bufA[i] = v;
        sumSqW += v * v;
      }
      prefixSq[i + 1] = prefixSq[i] + v * v;
    }

    const frameRms = Math.sqrt(sumSqW / W);
    if (frameRms < minFrameRms) {
      track[f] = { t, hz: null, confidence: 0, voiced: false };
      continue;
    }

    // Cross-correlation r(tau) = sum_{j=0}^{W-1} x[j] * x[j + tau]
    fft.realTransform(specA, bufA as unknown as number[]);
    fft.completeSpectrum(specA);
    fft.realTransform(specB, bufB as unknown as number[]);
    fft.completeSpectrum(specB);

    for (let k = 0; k < fftSize; k++) {
      const i2 = k << 1;
      const aRe = specA[i2];
      const aIm = specA[i2 + 1];
      const bRe = specB[i2];
      const bIm = specB[i2 + 1];
      // conj(A) * B
      specC[i2] = aRe * bRe + aIm * bIm;
      specC[i2 + 1] = aRe * bIm - aIm * bRe;
    }

    fft.inverseTransform(corrOut, specC);

    // Difference function d(tau) = E(0) + E(tau) - 2*r(tau)
    const e0 = prefixSq[W];
    diff[0] = 0;
    cmndf[0] = 1;
    let runningSum = 0;

    for (let tau = 1; tau <= maxLag; tau++) {
      const eTau = prefixSq[tau + W] - prefixSq[tau];
      const rTau = corrOut[tau << 1];
      const d = Math.max(0, e0 + eTau - 2 * rTau);
      diff[tau] = d;
      runningSum += d;
      cmndf[tau] = runningSum > 0 ? (d * tau) / runningSum : 1;
    }

    // Step 4: absolute threshold — first dip below threshold, then walk to local minimum
    let bestTau = -1;
    for (let tau = minLag; tau < maxLag; tau++) {
      if (cmndf[tau] < threshold) {
        while (tau + 1 < maxLag && cmndf[tau + 1] < cmndf[tau]) {
          tau++;
        }
        bestTau = tau;
        break;
      }
    }

    let voiced = false;
    let minVal = 1;
    if (bestTau !== -1) {
      voiced = true;
      minVal = cmndf[bestTau];
    } else {
      // Fall back to global min for confidence reporting, but unvoiced
      let gTau = minLag;
      for (let tau = minLag; tau <= maxLag; tau++) {
        if (cmndf[tau] < minVal) {
          minVal = cmndf[tau];
          gTau = tau;
        }
      }
      bestTau = gTau;
    }

    const confidence = Math.max(0, Math.min(1, 1 - minVal));

    if (!voiced) {
      track[f] = { t, hz: null, confidence, voiced: false };
      continue;
    }

    // Step 5: parabolic interpolation on raw difference function d(tau) (per YIN paper §II.E),
    // avoiding the slope bias introduced by cmndf's tau/sum(d) factor.
    let diffTau = bestTau;
    if (diffTau > minLag && diff[diffTau - 1] < diff[diffTau]) {
      diffTau -= 1;
    } else if (diffTau < maxLag && diff[diffTau + 1] < diff[diffTau]) {
      diffTau += 1;
    }
    let refinedTau = diffTau;
    if (diffTau > minLag && diffTau < maxLag) {
      const y0 = diff[diffTau - 1];
      const y1 = diff[diffTau];
      const y2 = diff[diffTau + 1];
      const denom = y0 - 2 * y1 + y2;
      if (Math.abs(denom) > 1e-12) {
        const delta = Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denom));
        refinedTau = diffTau + delta;
      }
    }

    const hz = sampleRate / refinedTau;
    track[f] = { t, hz, confidence, voiced: true };
  }

  const voicedPoints = track.filter((p): p is PitchPoint & { hz: number } => p.voiced && p.hz !== null);
  const voicedFraction = track.length > 0 ? voicedPoints.length / track.length : 0;

  if (voicedPoints.length === 0) {
    const meanConf =
      track.length > 0 ? track.reduce((acc, p) => acc + p.confidence, 0) / track.length : 0;
    return {
      medianHz: null,
      note: null,
      midi: null,
      cents: null,
      confidence: meanConf,
      voiced: 0,
      driftCents: null,
      vibrato: null,
      track,
    };
  }

  // Prefer high-confidence frames (>= 0.90) for median f0 when enough exist, so noisy tail frames don't bias pitch
  const highConfPoints = voicedPoints.filter((p) => p.confidence >= 0.9);
  const pitchSource = highConfPoints.length >= 3 ? highConfPoints : voicedPoints;
  const medianHz = median(pitchSource.map((p) => p.hz));
  const meanConfidence =
    voicedPoints.reduce((acc, p) => acc + p.confidence, 0) / voicedPoints.length;
  const { note, midi, cents } = hzToNoteAndCents(medianHz);

  // Pitch drift: difference between last 25% and first 25% high-confidence voiced frames
  let driftCents: number | null = null;
  if (pitchSource.length >= 4) {
    const q = Math.max(1, Math.floor(pitchSource.length * 0.25));
    const earlyHz = median(pitchSource.slice(0, q).map((p) => p.hz));
    const lateHz = median(pitchSource.slice(pitchSource.length - q).map((p) => p.hz));
    driftCents = Math.round(1200 * Math.log2(lateHz / earlyHz));
  }

  // Vibrato detection on contiguous voiced region (3..12 Hz modulation, depth >= 5 cents)
  const vibrato = detectVibrato(track, sampleRate / hopSize, medianHz);

  return {
    medianHz,
    note,
    midi,
    cents,
    confidence: meanConfidence,
    voiced: voicedFraction,
    driftCents,
    vibrato,
    track,
  };
}

function detectVibrato(
  track: PitchPoint[],
  frameRateHz: number,
  medianHz: number,
): { rateHz: number; depthCents: number } | null {
  // Find longest contiguous voiced run
  let bestStart = 0;
  let bestLen = 0;
  let curStart = 0;
  let curLen = 0;
  for (let i = 0; i < track.length; i++) {
    if (track[i].voiced && track[i].hz !== null) {
      if (curLen === 0) curStart = i;
      curLen++;
      if (curLen > bestLen) {
        bestLen = curLen;
        bestStart = curStart;
      }
    } else {
      curLen = 0;
    }
  }

  // Need at least ~0.4 s of contiguous voiced frames
  if (bestLen < Math.max(24, Math.ceil(frameRateHz * 0.4))) return null;

  const centsArr = new Float64Array(bestLen);
  let meanC = 0;
  for (let i = 0; i < bestLen; i++) {
    const hz = track[bestStart + i].hz as number;
    const c = 1200 * Math.log2(hz / medianHz);
    centsArr[i] = c;
    meanC += c;
  }
  meanC /= bestLen;

  // Remove linear trend
  let sumSq = 0;
  for (let i = 0; i < bestLen; i++) {
    centsArr[i] -= meanC;
    sumSq += centsArr[i] * centsArr[i];
  }
  const rmsCents = Math.sqrt(sumSq / bestLen);
  if (rmsCents < 4) return null; // Too flat to have vibrato

  // Autocorrelation in lag range for 3..12 Hz
  const minLag = Math.max(2, Math.floor(frameRateHz / 12));
  const maxLag = Math.min(Math.floor(bestLen / 2), Math.ceil(frameRateHz / 3));
  if (maxLag <= minLag) return null;

  let bestCorr = 0;
  let bestLag = -1;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let num = 0;
    let d1 = 0;
    let d2 = 0;
    for (let i = 0; i < bestLen - lag; i++) {
      num += centsArr[i] * centsArr[i + lag];
      d1 += centsArr[i] * centsArr[i];
      d2 += centsArr[i + lag] * centsArr[i + lag];
    }
    const corr = d1 > 0 && d2 > 0 ? num / Math.sqrt(d1 * d2) : 0;
    if (corr > bestCorr) {
      bestCorr = corr;
      bestLag = lag;
    }
  }

  if (bestLag < 0 || bestCorr < 0.65) return null;
  const rateHz = frameRateHz / bestLag;
  const depthCents = Math.round(rmsCents * Math.SQRT2);
  if (depthCents < 5) return null;
  return { rateHz: Math.round(rateHz * 10) / 10, depthCents };
}
