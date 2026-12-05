/**
 * Pure TypeScript float64 lane drive/distortion processor (TEXT-FORMATS §7, A18).
 *
 * Modes:
 *   - `tanh`:  warm saturation (2x oversampled, level-compensated)
 *   - `hard`:  hard clipper (2x oversampled, level-compensated)
 *   - `fold`:  triangle-reflection wavefolder (2x oversampled, level-compensated)
 *   - `crush`: bit-depth reduction (amount 0..1 -> 16..4 bits) + optional sample-rate downsample
 *
 * Optional post-drive `toneHz` applies a 1-pole TPT LPF (200..20000 Hz).
 * Supports per-block (<= 64 samples) deterministic automation of `drive.amount`.
 *
 * Automation is sampled by the shared evaluator in both render paths.
 */

import { sampleAutomation } from './automation';
import type { AutoPoint, LaneDrive } from '../../../../shared/contract';

export interface DriveAutoSpec {
  amountPoints: ReadonlyArray<AutoPoint>;
  fromBeat: number;
  bpm: number;
  beatsPerBar?: number;
}

/**
 * Compute bit depth for `crush` mode: amount in [0, 1] maps linearly to 16..4 bits.
 */
export function crushBitsForAmount(amount: number): number {
  const a = amount < 0 ? 0 : amount > 1 ? 1 : amount;
  return 16 - 12 * a;
}

/**
 * Apply lane drive in-place to stereo Float64 buffers.
 * Used directly and in `node:worker_threads`.
 */
export function applyDriveStereo(
  left: Float64Array,
  right: Float64Array,
  params: LaneDrive,
  sampleRate: number,
  auto?: DriveAutoSpec,
): void {
  const n = left.length;
  if (n === 0 || !(sampleRate > 0)) return;

  const mode = params.mode;
  const hasAuto = Boolean(auto && auto.amountPoints.length > 0);
  const baseAmount = params.amount < 0 ? 0 : params.amount > 1 ? 1 : params.amount;
  const toneHz = params.toneHz;
  const hasTone = toneHz !== undefined && Number.isFinite(toneHz) && toneHz > 0 && toneHz < sampleRate * 0.49;
  const downsample = params.downsample !== undefined && params.downsample > 1 ? params.downsample : 1;

  // Complete bypass when static amount is 0 and no tone/downsample is active
  if (!hasAuto && baseAmount <= 1e-12 && !hasTone && (mode !== 'crush' || downsample <= 1)) {
    return;
  }

  const autoScratch = new Float64Array(1);
  const autoTiming = { bpm: auto?.bpm ?? 120, beatsPerBar: auto?.beatsPerBar ?? 4 };

  const beatsPerFrame = hasAuto ? auto!.bpm / (60 * sampleRate) : 0;
  const fromBeat = hasAuto ? auto!.fromBeat : 0;
  const amountPts = hasAuto ? auto!.amountPoints : [];

  // Optional post-drive 1-pole TPT LPF tone state
  let toneG = 0;
  if (hasTone) {
    const fc = toneHz! < 200 ? 200 : toneHz! > sampleRate * 0.45 ? sampleRate * 0.45 : toneHz!;
    const g = Math.tan((Math.PI * fc) / sampleRate);
    toneG = g / (1 + g);
  }
  let toneStateL = 0;
  let toneStateR = 0;

  if (mode === 'crush') {
    const BLOCK = 32;
    let holdPhase = downsample - 1; // trigger immediate sample capture on sample 0, then hold for `downsample` samples
    let holdL = 0;
    let holdR = 0;
    let curAmount = baseAmount;
    let halfLevels = Math.pow(2, 16 - 12 * curAmount - 1);
    let invHalf = 1 / halfLevels;

    for (let i = 0; i < n; i++) {
      if (hasAuto && (i & (BLOCK - 1)) === 0) {
        const v = sampleAutomation(amountPts, fromBeat + i * beatsPerFrame, 0, autoScratch, undefined, autoTiming)[0];
        curAmount = v < 0 ? 0 : v > 1 ? 1 : v;
        halfLevels = Math.pow(2, 16 - 12 * curAmount - 1);
        invHalf = 1 / halfLevels;
      }

      let sL = left[i];
      let sR = right[i];

      if (downsample > 1) {
        holdPhase += 1;
        if (holdPhase >= downsample) {
          holdPhase -= downsample;
          holdL = sL;
          holdR = sR;
        }
        sL = holdL;
        sR = holdR;
      }

      if (curAmount > 1e-12) {
        sL = Math.round(sL * halfLevels) * invHalf;
        sR = Math.round(sR * halfLevels) * invHalf;
      }

      if (hasTone) {
        const vL = (sL - toneStateL) * toneG;
        const yL = vL + toneStateL;
        toneStateL = yL + vL;
        sL = yL;

        const vR = (sR - toneStateR) * toneG;
        const yR = vR + toneStateR;
        toneStateR = yR + vR;
        sR = yR;
      }

      left[i] = sL;
      right[i] = sR;
    }
    return;
  }

  // 2x oversampled waveshaper for tanh, hard, fold:
  // 19-tap Blackman-windowed half-band FIR (zero-latency compensated via 9-sample flush).
  const rawOdd = new Float64Array(5);
  let oddSum = 0;
  for (let j = 0; j < 5; j++) {
    const k = 2 * j + 1; // 1, 3, 5, 7, 9
    const sinc = ((j & 1) === 0 ? 1 : -1) * (2 / (Math.PI * k));
    const win = 0.42 + 0.5 * Math.cos((Math.PI * k) / 10) + 0.08 * Math.cos((2 * Math.PI * k) / 10);
    const val = sinc * win;
    rawOdd[j] = val;
    oddSum += val;
  }
  // Normalize so sum(2 * h_j) = 0.5 => upsample c_j = 2 * h_j has sum(2 * c_j) = 1.0
  const scaleOdd = 0.25 / oddSum;
  const h0 = rawOdd[0] * scaleOdd;
  const h1 = rawOdd[1] * scaleOdd;
  const h2 = rawOdd[2] * scaleOdd;
  const h3 = rawOdd[3] * scaleOdd;
  const h4 = rawOdd[4] * scaleOdd;
  const c0 = h0 * 2;
  const c1 = h1 * 2;
  const c2 = h2 * 2;
  const c3 = h3 * 2;
  const c4 = h4 * 2;

  const shapeSample = (x: number, amt: number): number => {
    if (amt <= 1e-12) return x;
    if (mode === 'tanh') {
      const g = 1 + 14 * amt * amt + 2 * amt;
      return Math.tanh(x * g);
    }
    if (mode === 'hard') {
      const g = 1 + 14 * amt;
      const ceil = 1 - 0.65 * amt;
      const u = x * g;
      return u > ceil ? ceil : u < -ceil ? -ceil : u;
    }
    // fold: exact O(1) periodic triangle reflection onto [-thresh, thresh]
    const g = 1 + 12 * amt;
    const thresh = 1 - 0.55 * amt;
    const u = (x * g) / thresh;
    const p = (u + 1) * 0.25;
    const frac = p - Math.floor(p);
    const folded = 1 - 4 * Math.abs(frac - 0.5);
    return folded * thresh;
  };

  const staticCompFor = (amt: number): number => {
    if (amt <= 1e-12) return 1;
    const ref = 0.25;
    if (mode === 'tanh') {
      const g = 1 + 14 * amt * amt + 2 * amt;
      const out = Math.tanh(ref * g);
      return out > 1e-6 ? ref / out : 1;
    }
    if (mode === 'hard') {
      const g = 1 + 14 * amt;
      const ceil = 1 - 0.65 * amt;
      const out = Math.min(ref * g, ceil);
      return out > 1e-6 ? ref / out : 1;
    }
    // fold
    const g = 1 + 12 * amt;
    const thresh = 1 - 0.55 * amt;
    const est = Math.min(ref * g, thresh * 0.65);
    return est > 1e-6 ? ref / est : 1;
  };

  const xHistL = new Float64Array(10);
  const xHistR = new Float64Array(10);
  const dHistL = new Float64Array(19);
  const dHistR = new Float64Array(19);

  // Smooth stereo-linked RMS gain compensation (level-fair A/B within +-1 dB across input levels)
  const alphaRms = Math.exp(-1 / (0.04 * sampleRate));
  const oneMinusAlphaRms = 1 - alphaRms;
  const alphaGain = Math.exp(-1 / (0.02 * sampleRate));
  const oneMinusAlphaGain = 1 - alphaGain;

  const initAmt = hasAuto
    ? Math.max(0, Math.min(1, sampleAutomation(amountPts, fromBeat, 0, autoScratch, undefined, autoTiming)[0]))
    : baseAmount;
  let staticComp = staticCompFor(initAmt);
  let compGain = staticComp;
  let inRmsSq = 0;
  let outRmsSq = 0;

  const BLOCK = 32;
  let curAmount = initAmt;
  const DELAY = 9;
  const totalSteps = n + DELAY;

  for (let step = 0; step < totalSteps; step++) {
    const inL = step < n ? left[step] : 0;
    const inR = step < n ? right[step] : 0;

    // Shift 1x input history
    for (let k = 9; k > 0; k--) {
      xHistL[k] = xHistL[k - 1];
      xHistR[k] = xHistR[k - 1];
    }
    xHistL[0] = inL;
    xHistR[0] = inR;

    // Upsample 1x -> two 2x samples centered at (step - 5.0) and (step - 4.5)
    const u0L = xHistL[5];
    const u1L =
      c0 * (xHistL[4] + xHistL[5]) +
      c1 * (xHistL[3] + xHistL[6]) +
      c2 * (xHistL[2] + xHistL[7]) +
      c3 * (xHistL[1] + xHistL[8]) +
      c4 * (xHistL[0] + xHistL[9]);

    const u0R = xHistR[5];
    const u1R =
      c0 * (xHistR[4] + xHistR[5]) +
      c1 * (xHistR[3] + xHistR[6]) +
      c2 * (xHistR[2] + xHistR[7]) +
      c3 * (xHistR[1] + xHistR[8]) +
      c4 * (xHistR[0] + xHistR[9]);

    // Update automated drive amount every <= 32 samples aligned to waveshaper position
    if (hasAuto) {
      const wsIdx = step >= 5 ? (step - 5 < n ? step - 5 : n - 1) : 0;
      if ((wsIdx & (BLOCK - 1)) === 0 || step === 0) {
        const v = sampleAutomation(amountPts, fromBeat + wsIdx * beatsPerFrame, 0, autoScratch, undefined, autoTiming)[0];
        curAmount = v < 0 ? 0 : v > 1 ? 1 : v;
        staticComp = staticCompFor(curAmount);
      }
    }

    // Nonlinear waveshaping at 2x rate
    const w0L = shapeSample(u0L, curAmount);
    const w1L = shapeSample(u1L, curAmount);
    const w0R = shapeSample(u0R, curAmount);
    const w1R = shapeSample(u1R, curAmount);

    // Shift 2x downsampler history by 2
    for (let k = 18; k >= 2; k--) {
      dHistL[k] = dHistL[k - 2];
      dHistR[k] = dHistR[k - 2];
    }
    dHistL[1] = w0L;
    dHistL[0] = w1L;
    dHistR[1] = w0R;
    dHistR[0] = w1R;

    if (step >= DELAY) {
      const outIdx = step - DELAY;

      const yL =
        0.5 * dHistL[9] +
        h0 * (dHistL[8] + dHistL[10]) +
        h1 * (dHistL[6] + dHistL[12]) +
        h2 * (dHistL[4] + dHistL[14]) +
        h3 * (dHistL[2] + dHistL[16]) +
        h4 * (dHistL[0] + dHistL[18]);

      const yR =
        0.5 * dHistR[9] +
        h0 * (dHistR[8] + dHistR[10]) +
        h1 * (dHistR[6] + dHistR[12]) +
        h2 * (dHistR[4] + dHistR[14]) +
        h3 * (dHistR[2] + dHistR[16]) +
        h4 * (dHistR[0] + dHistR[18]);

      // Aligned dry sample for level-fair gain compensation
      const dryL = left[outIdx];
      const dryR = right[outIdx];
      const dryPow = 0.5 * (dryL * dryL + dryR * dryR);
      const wetPow = 0.5 * (yL * yL + yR * yR);

      inRmsSq = alphaRms * inRmsSq + oneMinusAlphaRms * dryPow;
      outRmsSq = alphaRms * outRmsSq + oneMinusAlphaRms * wetPow;

      let targetComp: number;
      if (inRmsSq > 1e-10 && outRmsSq > 1e-12) {
        const raw = Math.sqrt(inRmsSq / outRmsSq);
        targetComp = raw < 0.05 ? 0.05 : raw > 8 ? 8 : raw;
      } else {
        targetComp = staticComp;
      }
      compGain = alphaGain * compGain + oneMinusAlphaGain * targetComp;

      let sL = yL * compGain;
      let sR = yR * compGain;

      if (hasTone) {
        const vL = (sL - toneStateL) * toneG;
        const fL = vL + toneStateL;
        toneStateL = fL + vL;
        sL = fL;

        const vR = (sR - toneStateR) * toneG;
        const fR = vR + toneStateR;
        toneStateR = fR + vR;
        sR = fR;
      }

      left[outIdx] = sL;
      right[outIdx] = sR;
    }
  }
}
