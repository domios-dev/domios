/**
 * Pure TypeScript float64 2-pole TPT (Topology-Preserving Transform / Cytomic)
 * State-Variable resonant filter supporting LP, HP, and BP modes (TEXT-FORMATS §7, A19).
 *
 * - Exact -3 dB Butterworth cutoff at res = 0 (Q = 1/sqrt(2)).
 * - Self-oscillation allowed as res -> 1, with smooth OTA-style integrator and
 *   output clamping so the filter can never diverge or blow up.
 * - Supports per-block (<= 32 samples) deterministic automation of `filter.cutoff`
 *   and `filter.res` with linear coefficient ramping (zero zipper noise).
 *
 * Automation is sampled by the shared evaluator in both render paths.
 */

import { sampleAutomation } from './automation';
import type { AutoPoint, LaneFilter } from '../../../../shared/contract';

export interface FilterAutoSpec {
  cutoffPoints?: ReadonlyArray<AutoPoint>;
  resPoints?: ReadonlyArray<AutoPoint>;
  fromBeat: number;
  bpm: number;
  beatsPerBar?: number;
}

/**
 * Apply a 2-pole TPT SVF resonant filter (lp | hp | bp) in-place to stereo Float64 buffers.
 * Used directly and in `node:worker_threads`.
 */
export function applyResonantFilterStereo(
  left: Float64Array,
  right: Float64Array,
  params: LaneFilter,
  sampleRate: number,
  auto?: FilterAutoSpec,
): void {
  const n = left.length;
  if (n === 0 || !(sampleRate > 0)) return;

  const mode = params.mode;
  const maxFc = Math.min(20000, sampleRate * 0.45);
  const clampFc = (hz: number): number => (hz < 20 ? 20 : hz > maxFc ? maxFc : hz);
  const clampRes = (r: number): number => (r < 0 ? 0 : r > 1 ? 1 : r);

  const hasCutoffAuto = Boolean(auto?.cutoffPoints && auto.cutoffPoints.length > 0);
  const hasResAuto = Boolean(auto?.resPoints && auto.resPoints.length > 0);
  const hasAuto = hasCutoffAuto || hasResAuto;

  const autoScratch = new Float64Array(1);
  const autoTiming = { bpm: auto?.bpm ?? 120, beatsPerBar: auto?.beatsPerBar ?? 4 };

  // Smoothly saturate integrator states above |s| > 1.5 (hard ceiling +-3.0)
  const clampState = (s: number): number => {
    if (s > 1.5) return 1.5 + 1.5 * Math.tanh((s - 1.5) / 1.5);
    if (s < -1.5) return -1.5 + 1.5 * Math.tanh((s + 1.5) / 1.5);
    return s;
  };

  // Smoothly saturate output above |y| > 1.5 (hard ceiling +-2.0)
  const clampOut = (y: number): number => {
    if (y > 1.5) return 1.5 + 0.5 * Math.tanh((y - 1.5) * 2);
    if (y < -1.5) return -1.5 + 0.5 * Math.tanh((y + 1.5) * 2);
    return y;
  };

  const K_MIN = 0.005;
  const K_SPAN = Math.SQRT2 - K_MIN;
  const computeG = (fc: number): number => Math.tan((Math.PI * clampFc(fc)) / sampleRate);
  const computeK = (res: number): number => {
    const inv = 1 - clampRes(res);
    return K_MIN + K_SPAN * inv * inv;
  };

  let ic1L = 0;
  let ic2L = 0;
  let ic1R = 0;
  let ic2R = 0;

  if (!hasAuto) {
    const g = computeG(params.cutoffHz);
    const k = computeK(params.res);
    const a1 = 1 / (1 + g * (g + k));
    const a2 = g * a1;
    const a3 = g * a2;

    for (let i = 0; i < n; i++) {
      const xL = left[i];
      const v3L = xL - ic2L;
      const v1L = a1 * ic1L + a2 * v3L;
      const v2L = ic2L + a2 * ic1L + a3 * v3L;
      ic1L = clampState(2 * v1L - ic1L);
      ic2L = clampState(2 * v2L - ic2L);
      const rawL = mode === 'lp' ? v2L : mode === 'hp' ? xL - k * v1L - v2L : Math.SQRT2 * v1L;
      left[i] = clampOut(rawL);

      const xR = right[i];
      const v3R = xR - ic2R;
      const v1R = a1 * ic1R + a2 * v3R;
      const v2R = ic2R + a2 * ic1R + a3 * v3R;
      ic1R = clampState(2 * v1R - ic1R);
      ic2R = clampState(2 * v2R - ic2R);
      const rawR = mode === 'lp' ? v2R : mode === 'hp' ? xR - k * v1R - v2R : Math.SQRT2 * v1R;
      right[i] = clampOut(rawR);
    }
    return;
  }

  // Automated path: evaluate at 32-sample block boundaries and linearly ramp g and k inside each block.
  const BLOCK = 32;
  const fromBeat = auto!.fromBeat;
  const beatsPerFrame = auto!.bpm / (60 * sampleRate);
  const cutoffPts = auto!.cutoffPoints;
  const resPts = auto!.resPoints;

  let blockStart = 0;
  let gCur = computeG(hasCutoffAuto ? sampleAutomation(cutoffPts!, fromBeat, 0, autoScratch, undefined, autoTiming)[0] : params.cutoffHz);
  let kCur = computeK(hasResAuto ? sampleAutomation(resPts!, fromBeat, 0, autoScratch, undefined, autoTiming)[0] : params.res);

  while (blockStart < n) {
    const blockEnd = blockStart + BLOCK < n ? blockStart + BLOCK : n;
    const blockLen = blockEnd - blockStart;
    const endBeat = fromBeat + blockEnd * beatsPerFrame;
    const gNext = computeG(hasCutoffAuto ? sampleAutomation(cutoffPts!, endBeat, 0, autoScratch, undefined, autoTiming)[0] : params.cutoffHz);
    const kNext = computeK(hasResAuto ? sampleAutomation(resPts!, endBeat, 0, autoScratch, undefined, autoTiming)[0] : params.res);

    const invLen = 1 / blockLen;
    const dg = (gNext - gCur) * invLen;
    const dk = (kNext - kCur) * invLen;

    let g = gCur;
    let k = kCur;

    for (let i = blockStart; i < blockEnd; i++) {
      const a1 = 1 / (1 + g * (g + k));
      const a2 = g * a1;
      const a3 = g * a2;

      const xL = left[i];
      const v3L = xL - ic2L;
      const v1L = a1 * ic1L + a2 * v3L;
      const v2L = ic2L + a2 * ic1L + a3 * v3L;
      ic1L = clampState(2 * v1L - ic1L);
      ic2L = clampState(2 * v2L - ic2L);
      const rawL = mode === 'lp' ? v2L : mode === 'hp' ? xL - k * v1L - v2L : Math.SQRT2 * v1L;
      left[i] = clampOut(rawL);

      const xR = right[i];
      const v3R = xR - ic2R;
      const v1R = a1 * ic1R + a2 * v3R;
      const v2R = ic2R + a2 * ic1R + a3 * v3R;
      ic1R = clampState(2 * v1R - ic1R);
      ic2R = clampState(2 * v2R - ic2R);
      const rawR = mode === 'lp' ? v2R : mode === 'hp' ? xR - k * v1R - v2R : Math.SQRT2 * v1R;
      right[i] = clampOut(rawR);

      g += dg;
      k += dk;
    }

    gCur = gNext;
    kCur = kNext;
    blockStart = blockEnd;
  }
}
