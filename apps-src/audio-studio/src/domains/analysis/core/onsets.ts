import { median } from './yin';
import type { OnsetsInfo, StftResult } from './types';

/**
 * Spectral-flux onset detector with adaptive median threshold,
 * sub-frame time-domain onset refinement (< 1 ms accuracy on transients),
 * and inter-onset-interval (IOI) histogram tempo estimator (when >= 4 onsets and >= 1 s).
 */
export function computeOnsets(mono: Float32Array, stft: StftResult): OnsetsInfo {
  const { numFrames, numBins, sampleRate, hopSize, magnitudes, times, durationSec } = stft;
  const len = mono.length;
  if (numFrames === 0 || len === 0) {
    return { timesSec: [], tempo: null };
  }

  // Global peak for silence gate
  let globalPeak = 0;
  for (let i = 0; i < len; i++) {
    const a = Math.abs(mono[i]);
    if (a > globalPeak) globalPeak = a;
  }
  if (globalPeak <= 1e-6) {
    return { timesSec: [], tempo: null };
  }

  // Step 1: Log-compressed half-wave rectified spectral flux
  const flux = new Float64Array(numFrames);
  const gamma = 100;
  let prevLog = new Float64Array(numBins);

  for (let f = 0; f < numFrames; f++) {
    const mag = magnitudes[f];
    const curLog = new Float64Array(numBins);
    let fl = 0;
    for (let k = 1; k < numBins; k++) {
      const lv = Math.log1p(gamma * mag[k]);
      curLog[k] = lv;
      const d = lv - prevLog[k];
      if (d > 0) fl += d;
    }
    flux[f] = fl;
    prevLog = curLog;
  }

  let maxFlux = 0;
  for (let f = 0; f < numFrames; f++) {
    if (flux[f] > maxFlux) maxFlux = flux[f];
  }
  if (maxFlux <= 1e-9) {
    return { timesSec: [], tempo: null };
  }

  // Step 2: Adaptive median threshold + local peak picking
  const medHalfWin = Math.max(3, Math.round((0.08 * sampleRate) / hopSize)); // ±80 ms
  const minGapFrames = Math.max(2, Math.round((0.045 * sampleRate) / hopSize)); // 45 ms refractory
  const delta = 0.12 * maxFlux;

  const candFrames: number[] = [];
  for (let f = 0; f < numFrames; f++) {
    const cur = flux[f];
    if (cur <= delta) continue;

    // Local peak check (allow frame 0 if it exceeds frame 1 or is an initial transient)
    const prev = f > 0 ? flux[f - 1] : 0;
    const next = f + 1 < numFrames ? flux[f + 1] : 0;
    if (!(cur >= prev && cur >= next && (cur > prev || cur > next))) continue;

    // Local median of flux in neighborhood
    const winVals: number[] = [];
    const lo = Math.max(0, f - medHalfWin);
    const hi = Math.min(numFrames - 1, f + medHalfWin);
    for (let j = lo; j <= hi; j++) winVals.push(flux[j]);
    const localMed = median(winVals);

    if (cur <= localMed + delta) continue;

    // Enforce minimum gap between onsets (keep stronger flux peak if within gap)
    if (candFrames.length > 0) {
      const prevCand = candFrames[candFrames.length - 1];
      if (f - prevCand < minGapFrames) {
        if (cur > flux[prevCand]) {
          candFrames[candFrames.length - 1] = f;
        }
        continue;
      }
    }
    candFrames.push(f);
  }

  // Step 3: Refine each onset timestamp in the time domain for < 1 ms accuracy
  const refineRadiusSamples = Math.round(hopSize * 1.5);
  const envWin = Math.max(1, Math.round(sampleRate * 0.001)); // 1 ms short energy window
  const rawTimes: number[] = [];

  for (const f of candFrames) {
    const centerSample = f * hopSize;
    const searchStart = Math.max(0, centerSample - refineRadiusSamples);
    const searchEnd = Math.min(len - 1, centerSample + refineRadiusSamples);

    // Find peak absolute amplitude in the search window
    let localPeak = 0;
    let localPeakIdx = searchStart;
    for (let i = searchStart; i <= searchEnd; i++) {
      const a = Math.abs(mono[i]);
      if (a > localPeak) {
        localPeak = a;
        localPeakIdx = i;
      }
    }

    if (localPeak < globalPeak * 0.02) continue;

    // Walk backward from peak to find the leading edge (where amplitude first rises above 20% of local peak)
    const edgeThresh = localPeak * 0.2;
    let onsetSample = localPeakIdx;
    const walkStart = Math.max(searchStart, localPeakIdx - Math.round(sampleRate * 0.015));
    for (let i = walkStart; i <= localPeakIdx; i++) {
      // Check tiny window max so zero-crossings don't fool us
      let wMax = 0;
      const wEnd = Math.min(localPeakIdx, i + envWin);
      for (let j = i; j <= wEnd; j++) {
        const a = Math.abs(mono[j]);
        if (a > wMax) wMax = a;
      }
      if (wMax >= edgeThresh) {
        onsetSample = i;
        break;
      }
    }

    const tSec = onsetSample / sampleRate;
    if (rawTimes.length === 0 || tSec - rawTimes[rawTimes.length - 1] >= 0.04) {
      rawTimes.push(tSec);
    }
  }

  // Step 4: Tempo estimation from IOI histogram when >= 4 onsets and duration >= 1 s
  const tempo =
    rawTimes.length >= 4 && durationSec >= 1.0 ? estimateTempo(rawTimes) : null;

  return {
    timesSec: rawTimes,
    tempo,
  };
}

function estimateTempo(onsets: number[]): { bpm: number; confidence: number } | null {
  if (onsets.length < 4) return null;

  const minBpm = 45;
  const maxBpm = 220;
  const binStep = 0.5;
  const numBins = Math.floor((maxBpm - minBpm) / binStep) + 1;
  const hist = new Float64Array(numBins);

  // Collect adjacent and skip-1 IOIs
  const adjacentIois: number[] = [];
  for (let i = 0; i < onsets.length - 1; i++) {
    const dt1 = onsets[i + 1] - onsets[i];
    if (dt1 > 0.05 && dt1 < 2.5) {
      adjacentIois.push(dt1);
      addBpmVote(hist, 60 / dt1, 1.0, minBpm, maxBpm, binStep);
    }
    if (i + 2 < onsets.length) {
      const dt2 = onsets[i + 2] - onsets[i];
      if (dt2 > 0.1 && dt2 < 3.0) {
        addBpmVote(hist, 60 / dt2, 0.25, minBpm, maxBpm, binStep);
      }
    }
  }

  if (adjacentIois.length === 0) return null;

  // Find peak bin in histogram
  let bestBin = -1;
  let bestScore = 0;
  for (let b = 0; b < numBins; b++) {
    if (hist[b] > bestScore) {
      bestScore = hist[b];
      bestBin = b;
    }
  }
  if (bestBin < 0 || bestScore <= 0) return null;

  const approxBpm = minBpm + bestBin * binStep;
  const approxPeriod = 60 / approxBpm;

  // Refine tempo using mean of adjacent IOIs (folded by octave if needed) within ±4% of peak period
  const matchedPeriods: number[] = [];
  for (const dt of adjacentIois) {
    let folded = dt;
    while (folded < approxPeriod * 0.65) folded *= 2;
    while (folded > approxPeriod * 1.45) folded *= 0.5;
    if (Math.abs(folded - approxPeriod) / approxPeriod <= 0.05) {
      matchedPeriods.push(folded);
    }
  }

  if (matchedPeriods.length < 2) return null;

  const meanPeriod = matchedPeriods.reduce((s, v) => s + v, 0) / matchedPeriods.length;
  const bpm = 60 / meanPeriod;
  const confidence = Math.max(0, Math.min(1, matchedPeriods.length / adjacentIois.length));

  return {
    bpm: Math.round(bpm * 10) / 10,
    confidence,
  };
}

function addBpmVote(
  hist: Float64Array,
  rawBpm: number,
  weight: number,
  minBpm: number,
  maxBpm: number,
  binStep: number,
): void {
  let bpm = rawBpm;
  while (bpm < 65 && bpm * 2 <= maxBpm) bpm *= 2;
  while (bpm > 190 && bpm * 0.5 >= minBpm) bpm *= 0.5;
  if (bpm < minBpm || bpm > maxBpm) return;

  // Gaussian kernel smoothing (sigma = 1.0 BPM)
  const sigma = 1.0;
  const centerIdx = (bpm - minBpm) / binStep;
  const lo = Math.max(0, Math.floor(centerIdx - 4 / binStep));
  const hi = Math.min(hist.length - 1, Math.ceil(centerIdx + 4 / binStep));
  for (let b = lo; b <= hi; b++) {
    const bBpm = minBpm + b * binStep;
    const d = (bBpm - bpm) / sigma;
    hist[b] += weight * Math.exp(-0.5 * d * d);
  }
}
