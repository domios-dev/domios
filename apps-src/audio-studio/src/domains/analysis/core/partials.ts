import { ampToDb, MIN_DB } from './features';
import { median } from './yin';
import type { PartialInfo, PartialTrackPoint, PitchSummary, StftResult } from './types';

interface FramePeak {
  bin: number;
  freqHz: number;
  amp: number;
  db: number;
  snrDb: number;
}

interface RawTrack {
  points: Array<{ frame: number; t: number; freqHz: number; amp: number; db: number; snrDb: number }>;
  lastFrame: number;
  lastFreqHz: number;
  maxAmp: number;
}

export interface PartialsOptions {
  maxPartials?: number;
  peakAtSec?: number;
}

/**
 * Spectral peak picking with parabolic log-magnitude interpolation,
 * nearest-frequency track continuation, ratio to median f0 (or p1),
 * level dB re p1, and t60 estimation by linear regression of dB decay.
 */
export function computePartials(
  stft: StftResult,
  f0: PitchSummary,
  opts: PartialsOptions = {},
): PartialInfo[] {
  const maxPartials = opts.maxPartials ?? 64;
  const { numFrames, numBins, sampleRate, frameSize, magnitudes, times, durationSec } = stft;
  if (numFrames === 0 || numBins < 8) return [];

  const binHz = sampleRate / frameSize;

  // Global max magnitude for relative floor gating
  let globalMaxMag = 0;
  for (let f = 0; f < numFrames; f++) {
    const mag = magnitudes[f];
    for (let k = 1; k < numBins - 1; k++) {
      if (mag[k] > globalMaxMag) globalMaxMag = mag[k];
    }
  }
  if (globalMaxMag <= 1e-9) return [];

  const globalFloorMag = globalMaxMag * 1e-3; // -60 dB below global max peak
  const logBuf = new Float64Array(numBins);

  // Step 1: Pick spectral peaks per frame
  const framePeaks: FramePeak[][] = new Array(numFrames);

  for (let f = 0; f < numFrames; f++) {
    const mag = magnitudes[f];
    for (let k = 0; k < numBins; k++) {
      logBuf[k] = ampToDb(mag[k], -120);
    }

    const peaks: FramePeak[] = [];
    for (let k = 2; k < numBins - 2; k++) {
      const m = mag[k];
      if (m < globalFloorMag) continue;
      if (!(m > mag[k - 1] && m >= mag[k + 1])) continue;

      // Local spectral median excluding the Hann main lobe (±3 bins)
      const neighbors: number[] = [];
      for (let j = Math.max(1, k - 14); j <= Math.min(numBins - 2, k + 14); j++) {
        if (Math.abs(j - k) >= 4) {
          neighbors.push(logBuf[j]);
        }
      }
      const localFloorDb = neighbors.length > 0 ? median(neighbors) : -120;
      const snrDb = logBuf[k] - localFloorDb;
      if (snrDb < 14) continue;

      // Parabolic interpolation in dB
      const y0 = logBuf[k - 1];
      const y1 = logBuf[k];
      const y2 = logBuf[k + 1];
      const denom = y0 - 2 * y1 + y2;
      let delta = 0;
      if (Math.abs(denom) > 1e-9) {
        delta = Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denom));
      }
      const exactBin = k + delta;
      const freqHz = exactBin * binHz;
      if (freqHz < 20) continue;

      const exactDb = y1 - 0.25 * (y0 - y2) * delta;
      const amp = Math.pow(10, exactDb / 20);
      peaks.push({ bin: exactBin, freqHz, amp, db: exactDb, snrDb });
    }

    peaks.sort((a, b) => b.amp - a.amp);
    framePeaks[f] = peaks.slice(0, 80);
  }

  // Step 2: Track continuation across frames by nearest frequency
  const active: RawTrack[] = [];
  const finished: RawTrack[] = [];
  const maxGapFrames = 2;

  for (let f = 0; f < numFrames; f++) {
    const t = times[f];
    const peaks = framePeaks[f];
    const usedPeak = new Uint8Array(peaks.length);

    // Match louder/established tracks first
    active.sort((a, b) => b.maxAmp - a.maxAmp);

    for (let ti = active.length - 1; ti >= 0; ti--) {
      const tr = active[ti];
      if (f - tr.lastFrame > maxGapFrames + 1) {
        finished.push(tr);
        active.splice(ti, 1);
        continue;
      }

      const tolHz = Math.max(18, tr.lastFreqHz * 0.03);
      let bestIdx = -1;
      let bestDist = Infinity;
      for (let pi = 0; pi < peaks.length; pi++) {
        if (usedPeak[pi]) continue;
        const dist = Math.abs(peaks[pi].freqHz - tr.lastFreqHz);
        if (dist <= tolHz && dist < bestDist) {
          bestDist = dist;
          bestIdx = pi;
        }
      }

      if (bestIdx !== -1) {
        const pk = peaks[bestIdx];
        usedPeak[bestIdx] = 1;
        tr.points.push({ frame: f, t, freqHz: pk.freqHz, amp: pk.amp, db: pk.db, snrDb: pk.snrDb });
        tr.lastFrame = f;
        tr.lastFreqHz = pk.freqHz;
        if (pk.amp > tr.maxAmp) tr.maxAmp = pk.amp;
      }
    }

    // Spawn new tracks for unmatched peaks
    for (let pi = 0; pi < peaks.length; pi++) {
      if (usedPeak[pi]) continue;
      const pk = peaks[pi];
      active.push({
        points: [{ frame: f, t, freqHz: pk.freqHz, amp: pk.amp, db: pk.db, snrDb: pk.snrDb }],
        lastFrame: f,
        lastFreqHz: pk.freqHz,
        maxAmp: pk.amp,
      });
    }
  }

  const allTracks = [...finished, ...active];

  // Step 3: Filter out transient noise spikes (require minimum track persistence)
  const minTrackFrames = numFrames >= 8 ? 4 : Math.max(2, Math.floor(numFrames * 0.5));
  const kept = allTracks.filter((tr) => tr.points.length >= minTrackFrames);
  if (kept.length === 0) return [];

  // Merge tracks that represent the same partial frequency (split by a longer gap)
  interface SummarizedTrack {
    freqHz: number;
    points: RawTrack['points'];
    maxAmp: number;
  }

  const summarized: SummarizedTrack[] = kept
    .map((tr) => {
      // Amplitude-weighted frequency using the strongest half of points
      const sortedByAmp = [...tr.points].sort((a, b) => b.amp - a.amp);
      const topHalf = sortedByAmp.slice(0, Math.max(1, Math.ceil(sortedByAmp.length * 0.6)));
      const freqHz = median(topHalf.map((p) => p.freqHz));
      return { freqHz, points: tr.points, maxAmp: tr.maxAmp };
    })
    .sort((a, b) => a.freqHz - b.freqHz);

  const merged: SummarizedTrack[] = [];
  for (const tr of summarized) {
    const prev = merged[merged.length - 1];
    if (prev && Math.abs(tr.freqHz - prev.freqHz) <= Math.max(12, prev.freqHz * 0.025)) {
      // Merge into prev
      const byFrame = new Map<number, RawTrack['points'][number]>();
      for (const p of prev.points) byFrame.set(p.frame, p);
      for (const p of tr.points) {
        const ex = byFrame.get(p.frame);
        if (!ex || p.amp > ex.amp) byFrame.set(p.frame, p);
      }
      prev.points = Array.from(byFrame.values()).sort((a, b) => a.frame - b.frame);
      prev.maxAmp = Math.max(prev.maxAmp, tr.maxAmp);
      prev.freqHz = median(prev.points.map((p) => p.freqHz));
    } else {
      merged.push(tr);
    }
  }

  // Filter tracks below -42 dB relative to loudest track
  let maxTrackAmp = 0;
  for (const m of merged) {
    if (m.maxAmp > maxTrackAmp) maxTrackAmp = m.maxAmp;
  }
  const ampCutoff = maxTrackAmp * Math.pow(10, -42 / 20);
  const strong = merged.filter((m) => m.maxAmp >= ampCutoff);
  if (strong.length === 0) return [];

  // Step 4: Compute t60 and initial amplitude (extrapolated to onset/peak time when decaying)
  const halfFrameSec = (frameSize * 0.5) / sampleRate;
  const onsetRefSec = opts.peakAtSec ?? 0;

  interface ComputedPartial {
    freqHz: number;
    initialAmp: number;
    initialDb: number;
    t60Sec: number | null;
    rawPoints: RawTrack['points'];
  }

  const computed: ComputedPartial[] = strong.map((tr) => {
    const pts = tr.points;
    // Find peak point inside the interior (avoiding half-padded frame 0 if frame 1..3 is stronger)
    let peakIdx = 0;
    let peakDb = -Infinity;
    for (let i = 0; i < pts.length; i++) {
      if (pts[i].db > peakDb) {
        peakDb = pts[i].db;
        peakIdx = i;
      }
    }

    // Collect decay segment from peak onwards, staying inside [halfFrameSec, durationSec - halfFrameSec]
    // and well above local noise floor (snrDb >= 14 and within 35 dB of peak)
    const decayPts: Array<{ t: number; db: number }> = [];
    let startIdx = peakIdx;
    // If peak is right at t < halfFrameSec (zero-padded boundary), start decay fit at first interior frame
    while (startIdx < pts.length - 1 && pts[startIdx].t < halfFrameSec * 0.9) {
      startIdx++;
    }
    const fitStartDb = pts[startIdx]?.db ?? peakDb;

    let stallCount = 0;
    let runningMinDb = fitStartDb;
    for (let i = startIdx; i < pts.length; i++) {
      const p = pts[i];
      if (p.t > durationSec - halfFrameSec * 0.9) break;
      if (p.db < fitStartDb - 36) break;
      if (p.snrDb < 14 && decayPts.length >= 4) break;
      if (p.db > runningMinDb + 2.5 && decayPts.length >= 5) {
        stallCount++;
        if (stallCount >= 3) break;
      } else {
        stallCount = 0;
        if (p.db < runningMinDb) runningMinDb = p.db;
      }
      decayPts.push({ t: p.t, db: p.db });
    }

    let t60Sec: number | null = null;
    let initialDb = peakDb;

    if (decayPts.length >= 4) {
      const span = decayPts[decayPts.length - 1].t - decayPts[0].t;
      if (span >= 0.04) {
        const reg = linearRegression(decayPts);
        // Require genuinely decaying slope (< -2 dB/s, i.e., t60 < 30s) and decent linearity
        if (reg.slope < -2.0 && reg.r2 >= 0.65) {
          t60Sec = -60 / reg.slope;
          // Extrapolate back to sound onset/peak time if the partial starts right at the attack
          const dtBack = decayPts[0].t - onsetRefSec;
          if (dtBack >= 0 && dtBack <= 0.08 && reg.r2 >= 0.85) {
            const extrapolated = reg.intercept + reg.slope * onsetRefSec;
            // Guard against wild extrapolation (cap boost at +6 dB)
            initialDb = Math.min(peakDb + 6, Math.max(peakDb, extrapolated));
          }
        }
      }
    }

    return {
      freqHz: tr.freqHz,
      initialAmp: Math.pow(10, initialDb / 20),
      initialDb,
      t60Sec,
      rawPoints: pts,
    };
  });

  // Sort by ascending frequency (cap to maxPartials by keeping loudest if > maxPartials)
  let selected = computed;
  if (selected.length > maxPartials) {
    selected = [...selected]
      .sort((a, b) => b.initialAmp - a.initialAmp)
      .slice(0, maxPartials)
      .sort((a, b) => a.freqHz - b.freqHz);
  } else {
    selected.sort((a, b) => a.freqHz - b.freqHz);
  }

  // Determine reference fundamental frequency (refFreq) and reference partial p1
  // p1 is the lowest prominent partial (within 15 dB of the loudest partial)
  let maxInitialDb = -Infinity;
  for (const c of selected) {
    if (c.initialDb > maxInitialDb) maxInitialDb = c.initialDb;
  }
  const p1Candidate = selected.find((c) => c.initialDb >= maxInitialDb - 15) ?? selected[0];

  let refFreq = p1Candidate.freqHz;
  if (f0.medianHz !== null && f0.voiced >= 0.4 && f0.confidence >= 0.8) {
    // Check whether the top partials are harmonic w.r.t. f0.medianHz
    const topForCheck = [...selected]
      .sort((a, b) => b.initialAmp - a.initialAmp)
      .slice(0, Math.min(4, selected.length));
    const maxHarmonicDev = Math.max(
      ...topForCheck.map((c) => {
        const r = c.freqHz / f0.medianHz!;
        return Math.abs(r - Math.round(r));
      }),
    );
    // Use YIN median f0 when the partials are reasonably harmonic (or close to f0);
    // for strongly inharmonic bells, YIN can be biased by sidebands so p1.freqHz is exact.
    if (maxHarmonicDev <= 0.08) {
      refFreq = f0.medianHz;
    }
  }

  const p1Db = p1Candidate.initialDb;
  const p1Amp = p1Candidate.initialAmp > 0 ? p1Candidate.initialAmp : 1;

  return selected.map((c, idx): PartialInfo => {
    const levelDb = c.initialDb - p1Db;
    const amp = c.initialAmp / p1Amp;
    const track: PartialTrackPoint[] = c.rawPoints.map((p) => ({
      t: p.t,
      hz: p.freqHz,
      db: Math.max(MIN_DB, p.db - p1Db),
      amp: p.amp / p1Amp,
    }));
    return {
      index: idx + 1,
      freqHz: c.freqHz,
      ratio: refFreq > 0 ? c.freqHz / refFreq : 1,
      levelDb,
      amp,
      t60Sec: c.t60Sec,
      track,
    };
  });
}

function linearRegression(pts: Array<{ t: number; db: number }>): {
  slope: number;
  intercept: number;
  r2: number;
} {
  const n = pts.length;
  let sumT = 0;
  let sumY = 0;
  for (let i = 0; i < n; i++) {
    sumT += pts[i].t;
    sumY += pts[i].db;
  }
  const meanT = sumT / n;
  const meanY = sumY / n;

  let ssTT = 0;
  let ssTY = 0;
  let ssYY = 0;
  for (let i = 0; i < n; i++) {
    const dt = pts[i].t - meanT;
    const dy = pts[i].db - meanY;
    ssTT += dt * dt;
    ssTY += dt * dy;
    ssYY += dy * dy;
  }

  if (ssTT <= 1e-12) return { slope: 0, intercept: meanY, r2: 0 };
  const slope = ssTY / ssTT;
  const intercept = meanY - slope * meanT;
  const r2 = ssYY > 1e-12 ? (ssTY * ssTY) / (ssTT * ssYY) : 0;
  return { slope, intercept, r2 };
}
