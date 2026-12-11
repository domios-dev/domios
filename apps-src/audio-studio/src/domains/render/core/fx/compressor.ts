/**
 * Pure TypeScript float64 feed-forward RMS lane compressor (with §7 automatic
 * makeup) and slow soft-knee master glue compressor (deterministic, sample-rate aware).
 *
 * Top-level DSP functions (`applyRmsCompressorStereo`, `applyGlueCompressorStereo`)
 * are self-contained with zero outer lexical dependencies for `node:worker_threads`.
 */

export interface LaneCompParams {
  thresholdDb: number;
  ratio: number;
  attackMs?: number;
  releaseMs?: number;
}

export interface GlueCompParams {
  thresholdDb: number;
  ratio: number;
}

export const LANE_COMP_DEFAULT_ATTACK_MS = 10;
export const LANE_COMP_DEFAULT_RELEASE_MS = 120;
export const GLUE_COMP_ATTACK_MS = 30;
export const GLUE_COMP_RELEASE_MS = 250;
export const GLUE_COMP_KNEE_DB = 6;

/**
 * Automatic makeup gain per TEXT-FORMATS §7 A15:
 * half the static gain reduction at -18 dBFS input.
 */
export function computeLaneCompMakeupDb(thresholdDb: number, ratio: number): number {
  if (!(ratio > 1) || thresholdDb >= -18) return 0;
  return 0.5 * (-18 - thresholdDb) * (1 - 1 / ratio);
}

/**
 * Static gain reduction (in dB, >= 0) for a given RMS input level in dBFS.
 * When `kneeWidthDb > 0`, uses the C1-smooth quadratic soft knee.
 */
export function computeStaticGainReductionDb(
  levelDb: number,
  thresholdDb: number,
  ratio: number,
  kneeWidthDb: number = 0,
): number {
  if (!(ratio > 1)) return 0;
  const slope = 1 - 1 / ratio;
  const x = levelDb - thresholdDb;
  if (kneeWidthDb <= 0) {
    return x > 0 ? x * slope : 0;
  }
  const halfW = kneeWidthDb * 0.5;
  if (x <= -halfW) return 0;
  if (x >= halfW) return x * slope;
  const d = x + halfW;
  return slope * ((d * d) / (2 * kneeWidthDb));
}

/**
 * Feed-forward stereo-linked RMS compressor with automatic makeup per TEXT-FORMATS §7 A15.
 * Self-contained for direct and `node:worker_threads` execution.
 */
export function applyRmsCompressorStereo(
  left: Float64Array,
  right: Float64Array,
  params: LaneCompParams,
  sampleRate: number,
): void {
  const n = left.length;
  if (n === 0 || !(sampleRate > 0) || !(params.ratio > 1)) return;

  const thr = params.thresholdDb;
  const ratio = params.ratio;
  const attackMs = params.attackMs ?? 10;
  const releaseMs = params.releaseMs ?? 120;
  const slope = 1 - 1 / ratio;

  // Automatic makeup: half the static gain reduction at -18 dBFS input
  const makeupDb = thr < -18 ? 0.5 * (-18 - thr) * slope : 0;

  // 10 ms RMS detector window + attack/release gain-reduction ballistics
  const alphaRms = Math.exp(-1 / (0.01 * sampleRate));
  const oneMinusAlphaRms = 1 - alphaRms;
  const alphaAtt = Math.exp(-1 / (Math.max(0.0001, attackMs * 0.001) * sampleRate));
  const oneMinusAlphaAtt = 1 - alphaAtt;
  const alphaRel = Math.exp(-1 / (Math.max(0.001, releaseMs * 0.001) * sampleRate));
  const oneMinusAlphaRel = 1 - alphaRel;

  const ln10Over20 = Math.LN10 / 20;
  const tenOverLn10 = 10 / Math.LN10;

  let rmsSq = 0;
  let envGrDb = 0;

  for (let i = 0; i < n; i++) {
    const l = left[i];
    const r = right[i];
    const power = 0.5 * (l * l + r * r);
    rmsSq = alphaRms * rmsSq + oneMinusAlphaRms * power;

    const levelDb = rmsSq > 1e-24 ? Math.log(rmsSq) * tenOverLn10 : -240;
    const targetGrDb = levelDb > thr ? (levelDb - thr) * slope : 0;

    if (targetGrDb > envGrDb) {
      envGrDb = alphaAtt * envGrDb + oneMinusAlphaAtt * targetGrDb;
    } else {
      envGrDb = alphaRel * envGrDb + oneMinusAlphaRel * targetGrDb;
    }

    const gainLin = Math.exp((makeupDb - envGrDb) * ln10Over20);
    left[i] = l * gainLin;
    right[i] = r * gainLin;
  }
}

/**
 * Slow, soft-knee (6 dB knee, 30 ms attack, 250 ms release) stereo bus glue compressor.
 * Self-contained for direct and `node:worker_threads` execution.
 */
export function applyGlueCompressorStereo(
  left: Float64Array,
  right: Float64Array,
  params: GlueCompParams,
  sampleRate: number,
): void {
  const n = left.length;
  if (n === 0 || !(sampleRate > 0) || !(params.ratio > 1)) return;

  const thr = params.thresholdDb;
  const ratio = params.ratio;
  const slope = 1 - 1 / ratio;
  const kneeDb = 6;
  const halfKnee = kneeDb * 0.5;
  const invTwoKnee = 1 / (2 * kneeDb);

  // Slow bus glue ballistics: 15 ms RMS window, 30 ms attack, 250 ms release
  const alphaRms = Math.exp(-1 / (0.015 * sampleRate));
  const oneMinusAlphaRms = 1 - alphaRms;
  const alphaAtt = Math.exp(-1 / (0.03 * sampleRate));
  const oneMinusAlphaAtt = 1 - alphaAtt;
  const alphaRel = Math.exp(-1 / (0.25 * sampleRate));
  const oneMinusAlphaRel = 1 - alphaRel;

  const ln10Over20 = Math.LN10 / 20;
  const tenOverLn10 = 10 / Math.LN10;

  let rmsSq = 0;
  let envGrDb = 0;

  for (let i = 0; i < n; i++) {
    const l = left[i];
    const r = right[i];
    const power = 0.5 * (l * l + r * r);
    rmsSq = alphaRms * rmsSq + oneMinusAlphaRms * power;

    const levelDb = rmsSq > 1e-24 ? Math.log(rmsSq) * tenOverLn10 : -240;
    const x = levelDb - thr;
    let targetGrDb = 0;
    if (x >= halfKnee) {
      targetGrDb = x * slope;
    } else if (x > -halfKnee) {
      const d = x + halfKnee;
      targetGrDb = slope * d * d * invTwoKnee;
    }

    if (targetGrDb > envGrDb) {
      envGrDb = alphaAtt * envGrDb + oneMinusAlphaAtt * targetGrDb;
    } else {
      envGrDb = alphaRel * envGrDb + oneMinusAlphaRel * targetGrDb;
    }

    if (envGrDb > 1e-12) {
      const gainLin = Math.exp(-envGrDb * ln10Over20);
      left[i] = l * gainLin;
      right[i] = r * gainLin;
    }
  }
}
