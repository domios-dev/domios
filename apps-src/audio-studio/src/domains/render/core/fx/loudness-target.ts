import { makeTelemetrySeries, summarizeTelemetry, type MasterTelemetrySeries, type MasterTelemetryBlock, type FrameRange } from './master-telemetry';
import { applyMultibandStereo } from './master-multiband';
import { applyMasterClipStereo } from './master-clip';
import { applyAutomatedWidth } from './master-width-auto';
import { applyMasterPump } from './master-pump';
import { applyPunchStereo } from './master-punch';
import { applyParallelCompressionStereo } from './master-parallel';
import { applyAutomatedGlue } from './master-glue-auto';
import type { MasterBus } from '../../../../shared/contract';
import type { LoudnessResult } from '../loudness';
import type { Eq3BandParams } from './biquad';
import type { GlueCompParams } from './compressor';
import { applyTape, applyWidth, seededNoise } from './space-pump';

export interface MasterBusResult {
  /** Pre-limiter float peak in dBFS (-120 for silence). */
  prePeakDbfs: number;
  /** Applied pre-limiter target loudness gain in dB (0 when target is unset). */
  targetGainDb: number;
  /** Number of loudness-target passes executed (0 when target is unset, 1..3 when set). */
  passes: number;
  telemetry?: Array<{ pumpDepth: number | null; limiterAvgDb: number; limiterMaxDb: number }>;
  telemetrySeries?: MasterTelemetrySeries;
}

/**
 * Apply the master bus chain in-place:
 *   gain -> eq -> punch -> multiband -> glue/parallel -> pump -> tape -> width -> clip -> target/limiter
 * Legacy chains without new effects retain tape-before-glue ordering.
 *
 * When `master.targetLufs` is set, iteratively solves for the pre-limiter gain
 * using BS.1770 integrated loudness within ±0.5 LU in at most 3 passes.
 *
 * The module worker imports the same implementation as direct rendering.
 */
export function applyMasterBus(
  mixL: Float64Array,
  mixR: Float64Array,
  master: MasterBus | undefined,
  sampleRate: number,
  applyEqFn: (l: Float64Array, r: Float64Array, eq: Eq3BandParams, sr: number) => void,
  applyGlueFn: (l: Float64Array, r: Float64Array, glue: GlueCompParams, sr: number) => void,
  applyLimiterFn: (l: Float64Array, r: Float64Array, ceilingDb: number, sr: number, telemetry?: MasterTelemetryBlock[]) => void,
  measureLoudnessFn: (channels: ReadonlyArray<ArrayLike<number>>, sr: number) => LoudnessResult,
  context?: {
    key?: { left: Float64Array; right: Float64Array };
    exempt?: { left: Float64Array; right: Float64Array };
    bpm: number; fromBeat: number;
    pumpDepth?: (beat: number) => number;
    punchAttack?: (beat: number) => number;
    glueThreshold?: (beat: number) => number;
    mbLowThreshold?: (beat: number) => number;
    width?: (beat: number) => number;
    analysisRanges?: FrameRange[];
    telemetryBoundaries?: number[];
    captureTelemetry?: boolean;
  },
): MasterBusResult {
  const MIN_DB = -120;
  const n = mixL.length;

  const peakDbfsOf = (l: Float64Array, r: Float64Array): number => {
    let maxPeak = 0;
    for (let i = 0; i < l.length; i++) {
      const al = l[i] < 0 ? -l[i] : l[i];
      if (al > maxPeak) maxPeak = al;
      const ar = r[i] < 0 ? -r[i] : r[i];
      if (ar > maxPeak) maxPeak = ar;
    }
    const raw = maxPeak > 0 ? 20 * Math.log10(maxPeak) : MIN_DB;
    return Math.round(Math.max(MIN_DB, raw) * 1000) / 1000;
  };

  if (!master || n === 0) {
    return { prePeakDbfs: peakDbfsOf(mixL, mixR), targetGainDb: 0, passes: 0 };
  }

  // Mirror the pre-pump chain on the key lane so the exemption is in the
  // same signal domain as the processed mix (including nonlinear processors).
  const exempt = context?.exempt && master.pump && master.pump.depth > 0 || context?.exempt && context.pumpDepth
    ? { left: context.exempt!.left.slice(), right: context.exempt!.right.slice() } : undefined;

  const ranges = context?.analysisRanges;
  const series = context?.telemetryBoundaries ? makeTelemetrySeries(sampleRate, context.telemetryBoundaries) : undefined;
  let limiterStats: ReturnType<typeof runLimiter> | undefined;
  const runLimiter = (l: Float64Array, r: Float64Array, ceiling: number) => {
    const blocks = series ? series.blocks.map(block => ({ ...block, limiterSum:0, limiterCount:0, limiterMax:0 })) : undefined;
    applyLimiterFn(l, r, ceiling, sampleRate, blocks);
    return blocks;
  };
  const telemetryExtras = (limiter: ReturnType<typeof runLimiter> | undefined) => {
    if (series && limiter) series.blocks.forEach((block,i) => {
      block.limiterSum=limiter[i].limiterSum; block.limiterCount=limiter[i].limiterCount; block.limiterMax=limiter[i].limiterMax;
    });
    return {
      ...(ranges && series ? {telemetry:summarizeTelemetry(series,ranges).map(t=>({
        pumpDepth:t.pumpDepth,limiterAvgDb:t.limiterAvgDb ?? 0,limiterMaxDb:t.limiterMaxDb ?? 0,
      }))} : {}),
      ...(context?.captureTelemetry && series ? {telemetrySeries:series} : {}),
    };
  };

  // 1. Master gain
  if (master.gainDb !== undefined && Math.abs(master.gainDb) > 1e-12) {
    const gLin = Math.pow(10, master.gainDb / 20);
    for (let i = 0; i < n; i++) {
      mixL[i] *= gLin;
      mixR[i] *= gLin;
      if (exempt) { exempt.left[i] *= gLin; exempt.right[i] *= gLin; }
    }
  }

  // 2. Master 3-band EQ
  if (
    master.eq &&
    (Math.abs(master.eq.lowDb) > 1e-12 ||
      Math.abs(master.eq.midDb) > 1e-12 ||
      Math.abs(master.eq.highDb) > 1e-12)
  ) {
    applyEqFn(mixL, mixR, master.eq, sampleRate);
    if (exempt) applyEqFn(exempt.left, exempt.right, master.eq, sampleRate);
  }

  const newChain = Boolean((master.pump && master.pump.depth > 0) || (master.punch && (master.punch.attack !== 0 || master.punch.sustain !== 0)) || (master.parallel && master.parallel.mix > 0 && master.parallel.ratio > 1) || master.mb || master.clip || context?.pumpDepth || context?.punchAttack || context?.glueThreshold || context?.width);
  if ((master.tape ?? 0) > 0 && !newChain) {
    applyTape(mixL, master.tape!, sampleRate);
    applyTape(mixR, master.tape!, sampleRate);
  }

  if (master.punch || context?.punchAttack) {
    applyPunchStereo(mixL, mixR, master.punch ?? { attack: 0, sustain: 0 }, sampleRate,
      context?.punchAttack ? (frame) => context.punchAttack!(context.fromBeat + frame * context.bpm / (60 * sampleRate)) : undefined);
    if (exempt) applyPunchStereo(exempt.left, exempt.right, master.punch ?? { attack: 0, sustain: 0 }, sampleRate,
      context?.punchAttack ? (frame) => context.punchAttack!(context.fromBeat + frame * context.bpm / (60 * sampleRate)) : undefined);
  }

  if (master.mb) {
    const threshold = context?.mbLowThreshold ? (frame: number) => context.mbLowThreshold!(context.fromBeat + frame * context.bpm / (60 * sampleRate)) : undefined;
    applyMultibandStereo(mixL, mixR, master.mb, sampleRate, threshold);
    if (exempt) applyMultibandStereo(exempt.left, exempt.right, master.mb, sampleRate, threshold);
  }

  // 3. Master glue compressor
  if (master.glue && master.glue.ratio > 1) {
    if (context?.glueThreshold) applyAutomatedGlue(mixL, mixR, master.glue.ratio, sampleRate,
      (frame) => context.glueThreshold!(context.fromBeat + frame * context.bpm / (60 * sampleRate)));
    else applyGlueFn(mixL, mixR, master.glue, sampleRate);
    if (exempt) {
      if (context?.glueThreshold) applyAutomatedGlue(exempt.left, exempt.right, master.glue.ratio, sampleRate,
        (frame) => context.glueThreshold!(context.fromBeat + frame * context.bpm / (60 * sampleRate)));
      else applyGlueFn(exempt.left, exempt.right, master.glue, sampleRate);
    }
  }
  if (master.parallel) {
    applyParallelCompressionStereo(mixL, mixR, master.parallel, sampleRate);
    if (exempt) applyParallelCompressionStereo(exempt.left, exempt.right, master.parallel, sampleRate);
  }
  if (master.pump && context) {
    applyMasterPump(mixL, mixR, context.key, exempt, master.pump,
      sampleRate, context.bpm, context.fromBeat, context.pumpDepth, series);
  }
  if ((master.tape ?? 0) > 0 && newChain) {
    applyTape(mixL, master.tape!, sampleRate);
    applyTape(mixR, master.tape!, sampleRate);
  }
  if (context?.width) {
    applyAutomatedWidth(mixL, mixR, sampleRate, (frame) => context.width!(context.fromBeat + frame * context.bpm / (60 * sampleRate)));
  } else if (master.width !== undefined) {
    applyWidth(mixL, mixR, master.width, sampleRate);
  }
  if (master.noiseDb !== undefined) {
    const noise = seededNoise(n, 0x415553);
    const scale = Math.pow(10, master.noiseDb / 20) / Math.pow(10, -62 / 20);
    for (let i = 0; i < n; i++) { mixL[i] += noise[i] * scale; mixR[i] += noise[i] * scale; }
  }

  if (master.clip) applyMasterClipStereo(mixL, mixR, master.clip, sampleRate);

  // 4. Loudness target (+ optional limiter)
  const hasLimit = master.limit !== undefined;
  const ceilingDb = master.limit?.ceilingDb ?? 0;

  if (master.targetLufs === undefined) {
    const prePeakDbfs = peakDbfsOf(mixL, mixR);
    if (hasLimit) {
      limiterStats = runLimiter(mixL, mixR, ceilingDb);
    }
    return { prePeakDbfs, targetGainDb: 0, passes: 0, ...telemetryExtras(limiterStats) };
  }

  const targetLufs = master.targetLufs;
  const initLoud = measureLoudnessFn([mixL, mixR], sampleRate);
  if (initLoud.loudnessLufs <= MIN_DB + 0.5) {
    // Digital silence cannot be normalized to a finite target loudness
    const prePeakDbfs = peakDbfsOf(mixL, mixR);
    if (hasLimit) {
      limiterStats = runLimiter(mixL, mixR, ceilingDb);
    }
    return { prePeakDbfs, targetGainDb: 0, passes: 1, ...telemetryExtras(limiterStats) };
  }

  const baseL = mixL.slice();
  const baseR = mixR.slice();
  const clampGain = (g: number): number => (g < -60 ? -60 : g > 48 ? 48 : g);

  const evalPass = (gainDb: number) => {
    const candL = new Float64Array(n);
    const candR = new Float64Array(n);
    const gLin = Math.pow(10, gainDb / 20);
    for (let i = 0; i < n; i++) {
      candL[i] = baseL[i] * gLin;
      candR[i] = baseR[i] * gLin;
    }
    const prePeak = peakDbfsOf(candL, candR);
    const limiter = hasLimit ? runLimiter(candL, candR, ceilingDb) : undefined;
    const loud = measureLoudnessFn([candL, candR], sampleRate);
    return { candL, candR, prePeak, lufs: loud.loudnessLufs, gainDb, limiter };
  };

  // Pass 1: initial estimate from pre-limiter integrated loudness
  const g1 = clampGain(targetLufs - initLoud.loudnessLufs);
  const r1 = evalPass(g1);
  let best = r1;
  let passes = 1;

  if (Math.abs(r1.lufs - targetLufs) > 0.5) {
    // Pass 2: closed-loop correction after limiter
    const g2 = clampGain(g1 + (targetLufs - r1.lufs));
    const r2 = evalPass(g2);
    passes = 2;
    if (Math.abs(r2.lufs - targetLufs) < Math.abs(best.lufs - targetLufs)) {
      best = r2;
    }

    if (Math.abs(r2.lufs - targetLufs) > 0.5) {
      // Pass 3: secant refinement using observed limiter loudness slope
      const dg = g2 - g1;
      const dl = r2.lufs - r1.lufs;
      const slope = Math.abs(dg) > 1e-6 ? dl / dg : 1;
      let step = slope > 0.1 && slope <= 1.5 ? (targetLufs - r2.lufs) / slope : (targetLufs - r2.lufs) * 1.5;
      if (step > 24) step = 24;
      else if (step < -24) step = -24;
      const g3 = clampGain(g2 + step);
      const r3 = evalPass(g3);
      passes = 3;
      if (Math.abs(r3.lufs - targetLufs) < Math.abs(best.lufs - targetLufs)) {
        best = r3;
      }
    }
  }

  mixL.set(best.candL);
  mixR.set(best.candR);

  return {
    prePeakDbfs: best.prePeak,
    targetGainDb: Math.round(best.gainDb * 1000) / 1000,
    passes,
    ...telemetryExtras(best.limiter),
  };
}
