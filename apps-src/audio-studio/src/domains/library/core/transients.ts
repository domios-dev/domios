import type { Pcm } from '../../../shared/contract';

export interface TransientOptions {
  sensitivity?: number; // 0..1, default 0.5
  minGapSec?: number; // minimum gap between onsets in seconds, default 0.05
}

const FRAME_SIZE = 512;
const HOP_SIZE = 128;

// Precomputed Hann window for FRAME_SIZE
const HANN_WINDOW = new Float64Array(FRAME_SIZE);
for (let i = 0; i < FRAME_SIZE; i += 1) {
  HANN_WINDOW[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (FRAME_SIZE - 1)));
}

/** In-place iterative radix-2 Cooley-Tukey FFT. */
function fftInPlace(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) {
      j ^= bit;
    }
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }

  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const angle = (-2 * Math.PI) / len;
    const wStepRe = Math.cos(angle);
    const wStepIm = Math.sin(angle);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let j = 0; j < half; j += 1) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * wRe - im[i + j + half] * wIm;
        const vIm = re[i + j + half] * wIm + im[i + j + half] * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextWRe = wRe * wStepRe - wIm * wStepIm;
        wIm = wRe * wStepIm + wIm * wStepRe;
        wRe = nextWRe;
      }
    }
  }
}

function toMono(pcm: Pcm): Float32Array {
  const numChannels = pcm.channels.length;
  const len = pcm.channels[0]?.length ?? 0;
  if (numChannels === 0 || len === 0) return new Float32Array(0);
  if (numChannels === 1) return pcm.channels[0];
  const mono = new Float32Array(len);
  const inv = 1 / numChannels;
  for (let i = 0; i < len; i += 1) {
    let sum = 0;
    for (let ch = 0; ch < numChannels; ch += 1) {
      sum += pcm.channels[ch][i];
    }
    mono[i] = sum * inv;
  }
  return mono;
}

/**
 * Spectral-flux transient detector with left-padding so an impulse right at t=0
 * is centred in frame 0, followed by sample-accurate leading-edge refinement.
 */
export function detectTransients(pcm: Pcm, opts: TransientOptions = {}): number[] {
  const sensitivity = Math.max(0, Math.min(1, opts.sensitivity ?? 0.5));
  const minGapSec = Math.max(0.01, opts.minGapSec ?? 0.05);
  const sampleRate = pcm.sampleRate;
  const mono = toMono(pcm);
  const len = mono.length;
  if (len === 0 || sampleRate <= 0) return [];

  // Check overall peak amplitude so pure silence returns 0 transients.
  let globalPeak = 0;
  for (let i = 0; i < len; i += 1) {
    const a = Math.abs(mono[i]);
    if (a > globalPeak) globalPeak = a;
  }
  if (globalPeak < 1e-4) return [];

  const halfFrame = FRAME_SIZE >> 1;
  const numFrames = Math.ceil(len / HOP_SIZE);
  const numBins = (FRAME_SIZE >> 1) + 1;

  const re = new Float64Array(FRAME_SIZE);
  const im = new Float64Array(FRAME_SIZE);
  const prevMag = new Float64Array(numBins);
  const flux = new Float64Array(numFrames);

  for (let f = 0; f < numFrames; f += 1) {
    // Center of frame f is at sample f * HOP_SIZE.
    const center = f * HOP_SIZE;
    const start = center - halfFrame;
    for (let i = 0; i < FRAME_SIZE; i += 1) {
      const idx = start + i;
      const s = idx >= 0 && idx < len ? mono[idx] : 0;
      re[i] = s * HANN_WINDOW[i];
      im[i] = 0;
    }
    fftInPlace(re, im);

    let sumFlux = 0;
    for (let b = 0; b < numBins; b += 1) {
      // Log-compressed magnitude improves robustness across dynamic ranges.
      const mag = Math.log1p(10 * Math.hypot(re[b], im[b]));
      const diff = mag - prevMag[b];
      if (diff > 0) sumFlux += diff;
      prevMag[b] = mag;
    }
    flux[f] = sumFlux;
  }

  let maxFlux = 0;
  let meanFlux = 0;
  for (let f = 0; f < numFrames; f += 1) {
    if (flux[f] > maxFlux) maxFlux = flux[f];
    meanFlux += flux[f];
  }
  meanFlux /= numFrames;
  if (maxFlux <= 1e-6) return [];

  // Adaptive local threshold + global floor scaled by sensitivity.
  // Higher sensitivity -> lower threshold multiplier.
  const localWindow = 16; // ~42 ms each side at 48kHz/128 hop
  const multiplier = 2.6 - sensitivity * 1.6; // sens=0 -> 2.6, sens=0.5 -> 1.8, sens=1 -> 1.0
  const floorFlux = Math.max(meanFlux * (0.8 - sensitivity * 0.4), maxFlux * (0.22 - sensitivity * 0.14));

  const candidates: Array<{ frame: number; strength: number }> = [];
  for (let f = 0; f < numFrames; f += 1) {
    const val = flux[f];
    if (val < floorFlux) continue;

    // Local peak check (allow frame 0 if >= frame 1).
    const prevVal = f > 0 ? flux[f - 1] : -1;
    const nextVal = f + 1 < numFrames ? flux[f + 1] : -1;
    if (val < prevVal || val < nextVal) continue;
    if (val === prevVal && f > 0) continue; // take earliest frame of a flat peak

    const wStart = Math.max(0, f - localWindow);
    const wEnd = Math.min(numFrames, f + localWindow + 1);
    let localSum = 0;
    for (let k = wStart; k < wEnd; k += 1) localSum += flux[k];
    const localMean = localSum / (wEnd - wStart);

    if (val >= localMean * multiplier) {
      candidates.push({ frame: f, strength: val });
    }
  }

  // Refine each candidate to the leading edge of the amplitude burst in mono[].
  const refineSearchBack = halfFrame;
  const refineSearchFwd = halfFrame;
  const refined: Array<{ timeSec: number; strength: number }> = [];

  for (const cand of candidates) {
    const centerSample = cand.frame * HOP_SIZE;
    const searchStart = Math.max(0, centerSample - refineSearchBack);
    const searchEnd = Math.min(len, centerSample + refineSearchFwd);

    let localPeak = 0;
    let peakSample = centerSample;
    for (let s = searchStart; s < searchEnd; s += 1) {
      const a = Math.abs(mono[s]);
      if (a > localPeak) {
        localPeak = a;
        peakSample = s;
      }
    }

    let onsetSample = Math.min(peakSample, len - 1);
    if (localPeak > 1e-4) {
      const edgeThresh = localPeak * 0.2;
      const backLimit = Math.max(searchStart, peakSample - Math.round(sampleRate * 0.004));
      for (let s = backLimit; s <= peakSample; s += 1) {
        if (Math.abs(mono[s]) >= edgeThresh) {
          onsetSample = s;
          break;
        }
      }
    }

    refined.push({ timeSec: onsetSample / sampleRate, strength: cand.strength });
  }

  // Enforce minGapSec keeping the stronger transient when two fall within minGapSec.
  refined.sort((a, b) => a.timeSec - b.timeSec);
  const selected: Array<{ timeSec: number; strength: number }> = [];
  for (const item of refined) {
    const last = selected[selected.length - 1];
    if (last && item.timeSec - last.timeSec < minGapSec) {
      if (item.strength > last.strength) {
        selected[selected.length - 1] = item;
      }
    } else {
      selected.push(item);
    }
  }

  const durationSec = len / sampleRate;
  return selected.map((s) => Math.max(0, Math.min(durationSec, Math.round(s.timeSec * 1_000_000) / 1_000_000)));
}
