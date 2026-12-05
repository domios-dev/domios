/**
 * Pure TypeScript float64 RBJ Audio EQ Cookbook biquads (deterministic, sample-rate aware).
 *
 * Top-level DSP entry functions (`applyHpfStereo`, `applyEq3BandStereo`) are
 * self-contained with zero outer lexical dependencies so they execute verbatim
 * both directly and inside a `node:worker_threads` Worker.
 */

export interface BiquadCoeffs {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

export interface Eq3BandParams {
  lowDb: number;
  midDb: number;
  highDb: number;
}

export const EQ_LOW_SHELF_HZ = 200;
export const EQ_MID_PEAK_HZ = 1000;
export const EQ_MID_PEAK_Q = 0.7;
export const EQ_HIGH_SHELF_HZ = 5000;

/**
 * RBJ 2nd-order (12 dB/oct) Butterworth high-pass filter (Q = 1/sqrt(2)).
 */
export function computeHpfCoeffs(cutoffHz: number, sampleRate: number): BiquadCoeffs {
  const f0 = Math.max(1, Math.min(cutoffHz, sampleRate * 0.49));
  const w0 = (2 * Math.PI * f0) / sampleRate;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const alpha = sinW0 / Math.SQRT2; // sin(w0) / (2 * Q) where Q = 1/sqrt(2)

  const a0 = 1 + alpha;
  return {
    b0: ((1 + cosW0) * 0.5) / a0,
    b1: -(1 + cosW0) / a0,
    b2: ((1 + cosW0) * 0.5) / a0,
    a1: (-2 * cosW0) / a0,
    a2: (1 - alpha) / a0,
  };
}

/**
 * RBJ low-shelf biquad (slope S = 1.0 default).
 */
export function computeLowShelfCoeffs(
  freqHz: number,
  gainDb: number,
  sampleRate: number,
  slope: number = 1.0,
): BiquadCoeffs {
  if (Math.abs(gainDb) <= 1e-12) {
    return { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 };
  }
  const f0 = Math.max(1, Math.min(freqHz, sampleRate * 0.49));
  const A = Math.pow(10, gainDb / 40);
  const w0 = (2 * Math.PI * f0) / sampleRate;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const alpha = (sinW0 * 0.5) * Math.sqrt((A + 1 / A) * (1 / slope - 1) + 2);
  const twoSqrtAAlpha = 2 * Math.sqrt(A) * alpha;

  const a0 = (A + 1) + (A - 1) * cosW0 + twoSqrtAAlpha;
  return {
    b0: (A * ((A + 1) - (A - 1) * cosW0 + twoSqrtAAlpha)) / a0,
    b1: (2 * A * ((A - 1) - (A + 1) * cosW0)) / a0,
    b2: (A * ((A + 1) - (A - 1) * cosW0 - twoSqrtAAlpha)) / a0,
    a1: (-2 * ((A - 1) + (A + 1) * cosW0)) / a0,
    a2: ((A + 1) + (A - 1) * cosW0 - twoSqrtAAlpha) / a0,
  };
}

/**
 * RBJ peaking EQ biquad.
 */
export function computePeakingCoeffs(
  freqHz: number,
  gainDb: number,
  q: number,
  sampleRate: number,
): BiquadCoeffs {
  if (Math.abs(gainDb) <= 1e-12) {
    return { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 };
  }
  const f0 = Math.max(1, Math.min(freqHz, sampleRate * 0.49));
  const A = Math.pow(10, gainDb / 40);
  const w0 = (2 * Math.PI * f0) / sampleRate;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const alpha = sinW0 / (2 * q);

  const a0 = 1 + alpha / A;
  return {
    b0: (1 + alpha * A) / a0,
    b1: (-2 * cosW0) / a0,
    b2: (1 - alpha * A) / a0,
    a1: (-2 * cosW0) / a0,
    a2: (1 - alpha / A) / a0,
  };
}

/**
 * RBJ high-shelf biquad (slope S = 1.0 default).
 */
export function computeHighShelfCoeffs(
  freqHz: number,
  gainDb: number,
  sampleRate: number,
  slope: number = 1.0,
): BiquadCoeffs {
  if (Math.abs(gainDb) <= 1e-12) {
    return { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 };
  }
  const f0 = Math.max(1, Math.min(freqHz, sampleRate * 0.49));
  const A = Math.pow(10, gainDb / 40);
  const w0 = (2 * Math.PI * f0) / sampleRate;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const alpha = (sinW0 * 0.5) * Math.sqrt((A + 1 / A) * (1 / slope - 1) + 2);
  const twoSqrtAAlpha = 2 * Math.sqrt(A) * alpha;

  const a0 = (A + 1) - (A - 1) * cosW0 + twoSqrtAAlpha;
  return {
    b0: (A * ((A + 1) + (A - 1) * cosW0 + twoSqrtAAlpha)) / a0,
    b1: (-2 * A * ((A - 1) + (A + 1) * cosW0)) / a0,
    b2: (A * ((A + 1) + (A - 1) * cosW0 - twoSqrtAAlpha)) / a0,
    a1: (2 * ((A - 1) - (A + 1) * cosW0)) / a0,
    a2: ((A + 1) - (A - 1) * cosW0 - twoSqrtAAlpha) / a0,
  };
}

/**
 * Exact analytical magnitude response |H(e^{jw})| in dB for a normalized biquad.
 */
export function biquadMagnitudeDb(
  coeffs: BiquadCoeffs,
  freqHz: number,
  sampleRate: number,
): number {
  const w = (2 * Math.PI * freqHz) / sampleRate;
  const cosW = Math.cos(w);
  const sinW = Math.sin(w);
  const cos2W = Math.cos(2 * w);
  const sin2W = Math.sin(2 * w);

  const numRe = coeffs.b0 + coeffs.b1 * cosW + coeffs.b2 * cos2W;
  const numIm = -(coeffs.b1 * sinW + coeffs.b2 * sin2W);
  const denRe = 1 + coeffs.a1 * cosW + coeffs.a2 * cos2W;
  const denIm = -(coeffs.a1 * sinW + coeffs.a2 * sin2W);

  const magSq = (numRe * numRe + numIm * numIm) / Math.max(1e-30, denRe * denRe + denIm * denIm);
  return 10 * Math.log10(Math.max(1e-30, magSq));
}

/**
 * Apply a 12 dB/oct Butterworth RBJ HPF in-place to stereo Float64 buffers.
 * Self-contained for direct and `node:worker_threads` execution.
 */
export function applyHpfStereo(
  left: Float64Array,
  right: Float64Array,
  cutoffHz: number,
  sampleRate: number,
): void {
  const n = left.length;
  if (n === 0 || !(cutoffHz > 0) || !(sampleRate > 0)) return;

  const f0 = Math.max(1, Math.min(cutoffHz, sampleRate * 0.49));
  const w0 = (2 * Math.PI * f0) / sampleRate;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const alpha = sinW0 / Math.SQRT2;
  const a0 = 1 + alpha;

  const b0 = ((1 + cosW0) * 0.5) / a0;
  const b1 = -(1 + cosW0) / a0;
  const b2 = b0;
  const a1 = (-2 * cosW0) / a0;
  const a2 = (1 - alpha) / a0;

  let z1L = 0, z2L = 0;
  let z1R = 0, z2R = 0;
  for (let i = 0; i < n; i++) {
    const xL = left[i];
    const yL = b0 * xL + z1L;
    z1L = b1 * xL - a1 * yL + z2L;
    z2L = b2 * xL - a2 * yL;
    left[i] = yL;

    const xR = right[i];
    const yR = b0 * xR + z1R;
    z1R = b1 * xR - a1 * yR + z2R;
    z2R = b2 * xR - a2 * yR;
    right[i] = yR;
    // Keep silent tails out of the CPU's slow subnormal range. Checking at
    // block boundaries avoids touching the normal signal path per sample.
    if ((i & 511) === 511) {
      if (Math.abs(z1L) < 1e-25) z1L = 0;
      if (Math.abs(z2L) < 1e-25) z2L = 0;
      if (Math.abs(z1R) < 1e-25) z1R = 0;
      if (Math.abs(z2R) < 1e-25) z2R = 0;
    }
  }
}

/**
 * Apply the 3-band RBJ EQ (low shelf 200 Hz, peaking 1 kHz Q 0.7, high shelf 5 kHz)
 * in-place to stereo Float64 buffers. Bands at 0 dB are bypassed completely.
 * Self-contained for direct and `node:worker_threads` execution.
 */
export function applyEq3BandStereo(
  left: Float64Array,
  right: Float64Array,
  eq: Eq3BandParams,
  sampleRate: number,
): void {
  const n = left.length;
  if (n === 0 || !(sampleRate > 0)) return;

  const runStage = (b0: number, b1: number, b2: number, a1: number, a2: number): void => {
    let z1L = 0, z2L = 0;
    let z1R = 0, z2R = 0;
    for (let i = 0; i < n; i++) {
      const xL = left[i];
      const yL = b0 * xL + z1L;
      z1L = b1 * xL - a1 * yL + z2L;
      z2L = b2 * xL - a2 * yL;
      left[i] = yL;

      const xR = right[i];
      const yR = b0 * xR + z1R;
      z1R = b1 * xR - a1 * yR + z2R;
      z2R = b2 * xR - a2 * yR;
      right[i] = yR;
      if ((i & 511) === 511) {
        if (Math.abs(z1L) < 1e-25) z1L = 0;
        if (Math.abs(z2L) < 1e-25) z2L = 0;
        if (Math.abs(z1R) < 1e-25) z1R = 0;
        if (Math.abs(z2R) < 1e-25) z2R = 0;
      }
    }
  };

  // Band 1: Low shelf 200 Hz (S = 1.0)
  if (Math.abs(eq.lowDb) > 1e-12) {
    const f0 = Math.max(1, Math.min(200, sampleRate * 0.49));
    const A = Math.pow(10, eq.lowDb / 40);
    const w0 = (2 * Math.PI * f0) / sampleRate;
    const cosW0 = Math.cos(w0);
    const sinW0 = Math.sin(w0);
    const alpha = sinW0 / Math.SQRT2;
    const twoSqrtAAlpha = 2 * Math.sqrt(A) * alpha;
    const a0 = (A + 1) + (A - 1) * cosW0 + twoSqrtAAlpha;
    runStage(
      (A * ((A + 1) - (A - 1) * cosW0 + twoSqrtAAlpha)) / a0,
      (2 * A * ((A - 1) - (A + 1) * cosW0)) / a0,
      (A * ((A + 1) - (A - 1) * cosW0 - twoSqrtAAlpha)) / a0,
      (-2 * ((A - 1) + (A + 1) * cosW0)) / a0,
      ((A + 1) + (A - 1) * cosW0 - twoSqrtAAlpha) / a0,
    );
  }

  // Band 2: Peaking 1000 Hz, Q = 0.7
  if (Math.abs(eq.midDb) > 1e-12) {
    const f0 = Math.max(1, Math.min(1000, sampleRate * 0.49));
    const A = Math.pow(10, eq.midDb / 40);
    const w0 = (2 * Math.PI * f0) / sampleRate;
    const cosW0 = Math.cos(w0);
    const sinW0 = Math.sin(w0);
    const alpha = sinW0 / (2 * 0.7);
    const a0 = 1 + alpha / A;
    runStage(
      (1 + alpha * A) / a0,
      (-2 * cosW0) / a0,
      (1 - alpha * A) / a0,
      (-2 * cosW0) / a0,
      (1 - alpha / A) / a0,
    );
  }

  // Band 3: High shelf 5000 Hz (S = 1.0)
  if (Math.abs(eq.highDb) > 1e-12) {
    const f0 = Math.max(1, Math.min(5000, sampleRate * 0.49));
    const A = Math.pow(10, eq.highDb / 40);
    const w0 = (2 * Math.PI * f0) / sampleRate;
    const cosW0 = Math.cos(w0);
    const sinW0 = Math.sin(w0);
    const alpha = sinW0 / Math.SQRT2;
    const twoSqrtAAlpha = 2 * Math.sqrt(A) * alpha;
    const a0 = (A + 1) - (A - 1) * cosW0 + twoSqrtAAlpha;
    runStage(
      (A * ((A + 1) + (A - 1) * cosW0 + twoSqrtAAlpha)) / a0,
      (-2 * A * ((A - 1) + (A + 1) * cosW0)) / a0,
      (A * ((A + 1) + (A - 1) * cosW0 - twoSqrtAAlpha)) / a0,
      (2 * ((A - 1) - (A + 1) * cosW0)) / a0,
      ((A + 1) - (A - 1) * cosW0 - twoSqrtAAlpha) / a0,
    );
  }
}
