import { ampToDb, MIN_DB } from './features';
import type { EnvelopeInfo, RmsPoint, StftResult, TimeRange } from './types';

/**
 * Compute amplitude envelope summary (attack, peak time, decay to -20 dB,
 * sustain level, release tail, stable sustain region) and STFT-aligned RMS track.
 */
export function computeEnvelope(mono: Float32Array, stft: StftResult): EnvelopeInfo {
  const { sampleRate, numFrames, hopSize, frameSize, times, durationSec } = stft;
  const len = mono.length;

  if (len === 0 || sampleRate <= 0) {
    return {
      attackMs: 0,
      peakAtMs: 0,
      decay20dBMs: 0,
      sustainDb: MIN_DB,
      sustainLevel: 0,
      releaseTailSec: 0,
      rmsTrack: [],
      sustainRegion: null,
    };
  }

  // 1. STFT-aligned RMS track (dBFS)
  const rmsTrack: RmsPoint[] = new Array(numFrames);
  const halfFrame = frameSize >>> 1;
  for (let f = 0; f < numFrames; f++) {
    const center = f * hopSize;
    const start = Math.max(0, center - halfFrame);
    const end = Math.min(len, center + halfFrame);
    let sumSq = 0;
    const count = end - start;
    for (let i = start; i < end; i++) {
      sumSq += mono[i] * mono[i];
    }
    const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
    rmsTrack[f] = { t: times[f], db: ampToDb(rms, MIN_DB) };
  }

  // 2. Fine-grained RMS envelope (2 ms hop, 5 ms window) for crisp attack/peak/decay timing
  const fineHop = Math.max(1, Math.round(sampleRate * 0.002));
  const fineWin = Math.max(1, Math.round(sampleRate * 0.005));
  const fineCount = Math.floor((len - 1) / fineHop) + 1;
  const fineRms = new Float64Array(fineCount);
  const fineTimes = new Float64Array(fineCount);

  let maxFineRms = 0;
  let peakFineIdx = 0;
  for (let i = 0; i < fineCount; i++) {
    const start = i * fineHop;
    const end = Math.min(len, start + fineWin);
    let sumSq = 0;
    for (let j = start; j < end; j++) {
      sumSq += mono[j] * mono[j];
    }
    const r = end > start ? Math.sqrt(sumSq / (end - start)) : 0;
    fineRms[i] = r;
    fineTimes[i] = start / sampleRate;
    if (r > maxFineRms) {
      maxFineRms = r;
      peakFineIdx = i;
    }
  }

  if (maxFineRms <= 1e-9) {
    return {
      attackMs: 0,
      peakAtMs: 0,
      decay20dBMs: 0,
      sustainDb: MIN_DB,
      sustainLevel: 0,
      releaseTailSec: 0,
      rmsTrack,
      sustainRegion: null,
    };
  }

  const peakAtSec = fineTimes[peakFineIdx];
  const peakAtMs = peakAtSec * 1000;

  // Attack: time from 10% (-20 dB) to 90% (-1 dB) of peak before peakFineIdx
  const thresh10 = maxFineRms * 0.1;
  const thresh90 = maxFineRms * 0.9;
  let idx10 = 0;
  for (let i = 0; i <= peakFineIdx; i++) {
    if (fineRms[i] >= thresh10) {
      idx10 = i;
      break;
    }
  }
  let idx90 = peakFineIdx;
  for (let i = idx10; i <= peakFineIdx; i++) {
    if (fineRms[i] >= thresh90) {
      idx90 = i;
      break;
    }
  }
  const attackMs = Math.max(0, (fineTimes[idx90] - fineTimes[idx10]) * 1000);

  // Decay to -20 dB below peak after peakFineIdx
  const threshNeg20 = maxFineRms * 0.1; // -20 dB
  let decay20Sec = Math.max(0, durationSec - peakAtSec);
  for (let i = peakFineIdx + 1; i < fineCount; i++) {
    if (fineRms[i] <= threshNeg20) {
      decay20Sec = fineTimes[i] - peakAtSec;
      break;
    }
  }
  const decay20dBMs = decay20Sec * 1000;

  // Detect a stable sustain region (at least 100 ms after peak where RMS stays within ±3 dB and above -24 dB re peak)
  const sustainRegion = findSustainRegion(fineRms, fineTimes, peakFineIdx, maxFineRms);

  // Sustain level (dB relative to peak, clamped to -60..0 dB)
  let sustainLevel = 0;
  let sustainDb = -60;
  if (sustainRegion) {
    let sum = 0;
    let cnt = 0;
    for (let i = 0; i < fineCount; i++) {
      if (fineTimes[i] >= sustainRegion.startSec && fineTimes[i] <= sustainRegion.endSec) {
        sum += fineRms[i];
        cnt++;
      }
    }
    const meanSust = cnt > 0 ? sum / cnt : 0;
    sustainLevel = Math.max(0, Math.min(1, meanSust / maxFineRms));
    sustainDb = Math.max(-60, ampToDb(sustainLevel, -60));
  } else {
    // No flat sustain plateau (e.g. decaying percussive sound): measure tail level around 85% of duration
    const tailStartIdx = Math.min(
      fineCount - 1,
      Math.max(peakFineIdx + 1, Math.floor(fineCount * 0.8)),
    );
    const tailEndIdx = Math.min(fineCount, Math.max(tailStartIdx + 1, Math.floor(fineCount * 0.92)));
    let sum = 0;
    let cnt = 0;
    for (let i = tailStartIdx; i < tailEndIdx; i++) {
      sum += fineRms[i];
      cnt++;
    }
    const tailRms = cnt > 0 ? sum / cnt : 0;
    sustainLevel = Math.max(0, Math.min(1, tailRms / maxFineRms));
    sustainDb = Math.max(-60, ampToDb(sustainLevel, -60));
  }

  // Release tail: time from end of sustain (or peak if no sustain) until level drops to -60 dB re peak
  const releaseStartSec = sustainRegion ? sustainRegion.endSec : peakAtSec;
  const threshNeg60 = maxFineRms * 1e-3; // -60 dB
  let releaseEndSec = durationSec;
  const startReleaseIdx = Math.min(fineCount - 1, Math.floor(releaseStartSec / (fineHop / sampleRate)));
  for (let i = startReleaseIdx + 1; i < fineCount; i++) {
    if (fineRms[i] <= threshNeg60) {
      releaseEndSec = fineTimes[i];
      break;
    }
  }
  const releaseTailSec = Math.max(0, releaseEndSec - releaseStartSec);

  return {
    attackMs,
    peakAtMs,
    decay20dBMs,
    sustainDb,
    sustainLevel,
    releaseTailSec,
    rmsTrack,
    sustainRegion,
  };
}

function findSustainRegion(
  fineRms: Float64Array,
  fineTimes: Float64Array,
  peakIdx: number,
  maxRms: number,
): TimeRange | null {
  const n = fineRms.length;
  if (n < 10) return null;

  const minSustainAmp = maxRms * Math.pow(10, -24 / 20);
  const minRegionSec = 0.1;

  // Convert to dB re peak
  const dbArr = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    dbArr[i] = ampToDb(fineRms[i] / maxRms, -96);
  }

  // Sliding window to find longest contiguous stretch after peak where max(db)-min(db) <= 4 dB and above -24 dB
  let bestStart = -1;
  let bestEnd = -1;
  let bestDur = 0;

  let i = peakIdx;
  while (i < n) {
    if (fineRms[i] < minSustainAmp) {
      i++;
      continue;
    }
    let lo = dbArr[i];
    let hi = dbArr[i];
    let j = i + 1;
    while (j < n && fineRms[j] >= minSustainAmp) {
      const nextLo = Math.min(lo, dbArr[j]);
      const nextHi = Math.max(hi, dbArr[j]);
      if (nextHi - nextLo > 4.0) break;
      lo = nextLo;
      hi = nextHi;
      j++;
    }
    const dur = fineTimes[j - 1] - fineTimes[i];
    if (dur >= minRegionSec && dur > bestDur) {
      bestDur = dur;
      bestStart = i;
      bestEnd = j - 1;
    }
    // Advance by a quarter of window or at least 1
    i = Math.max(i + 1, Math.floor((i + j) * 0.5));
  }

  if (bestStart === -1 || bestEnd <= bestStart) return null;
  return {
    startSec: fineTimes[bestStart],
    endSec: fineTimes[bestEnd],
  };
}
