import type { MasterTelemetryBlock } from './master-telemetry';
/**
 * Pure TypeScript float64 look-ahead (5 ms) brickwall limiter with 4x oversampled
 * true-peak detection (deterministic, sample-rate aware, zero latency offline).
 *
 * Self-contained with zero outer lexical dependencies for `node:worker_threads`.
 */

/**
 * Measure 4x oversampled linear true peak using a 48-tap (4 polyphase branches x 12 taps)
 * Kaiser-windowed (beta = 6.0) sinc interpolator. Phase 0 passes exact sample values so
 * true peak is guaranteed >= sample peak.
 *
 * Self-contained for direct and `node:worker_threads` execution.
 */
export function measureTruePeak4x(channels: ReadonlyArray<ArrayLike<number>>): number {
  const numChannels = channels.length;
  const n = numChannels > 0 ? channels[0].length : 0;
  if (numChannels === 0 || n === 0) return 0;

  // Modified Bessel function I0(x) for Kaiser window
  const besselI0 = (x: number): number => {
    let sum = 1;
    let term = 1;
    const halfX = x * 0.5;
    for (let k = 1; k <= 20; k++) {
      const r = halfX / k;
      term *= r * r;
      sum += term;
      if (term < 1e-15 * sum) break;
    }
    return sum;
  };

  const beta = 6.0;
  const invI0Beta = 1 / besselI0(beta);
  const taps = 12;
  const halfSpan = 24; // 48 / 2

  // Build 3 fractional polyphase branches (p = 1 -> +0.25, p = 2 -> +0.50, p = 3 -> +0.75)
  const h1 = new Float64Array(taps);
  const h2 = new Float64Array(taps);
  const h3 = new Float64Array(taps);
  const branches = [h1, h2, h3];

  for (let p = 1; p <= 3; p++) {
    const h = branches[p - 1];
    let sum = 0;
    for (let m = 0; m < taps; m++) {
      const u = m - 5 - p * 0.25;
      const sinc = Math.abs(u) < 1e-12 ? 1 : Math.sin(Math.PI * u) / (Math.PI * u);
      const pos = (4 * m + p - halfSpan) / halfSpan;
      const arg = Math.max(0, 1 - pos * pos);
      const win = besselI0(beta * Math.sqrt(arg)) * invI0Beta;
      h[m] = sinc * win;
      sum += h[m];
    }
    for (let m = 0; m < taps; m++) {
      h[m] /= sum;
    }
  }

  let maxTp = 0;
  for (let ch = 0; ch < numChannels; ch++) {
    const buf = channels[ch];
    for (let i = 0; i < n; i++) {
      const p0 = Math.abs(buf[i]);
      if (p0 > maxTp) maxTp = p0;

      // Fast path for interior samples (no bounds checks)
      if (i >= 5 && i + 6 < n) {
        let s1 = 0, s2 = 0, s3 = 0;
        const base = i - 5;
        for (let m = 0; m < 12; m++) {
          const v = buf[base + m];
          s1 += h1[m] * v;
          s2 += h2[m] * v;
          s3 += h3[m] * v;
        }
        const a1 = s1 < 0 ? -s1 : s1;
        const a2 = s2 < 0 ? -s2 : s2;
        const a3 = s3 < 0 ? -s3 : s3;
        if (a1 > maxTp) maxTp = a1;
        if (a2 > maxTp) maxTp = a2;
        if (a3 > maxTp) maxTp = a3;
      } else {
        let s1 = 0, s2 = 0, s3 = 0;
        const base = i - 5;
        for (let m = 0; m < 12; m++) {
          const idx = base + m;
          const v = idx >= 0 && idx < n ? buf[idx] : 0;
          s1 += h1[m] * v;
          s2 += h2[m] * v;
          s3 += h3[m] * v;
        }
        const a1 = s1 < 0 ? -s1 : s1;
        const a2 = s2 < 0 ? -s2 : s2;
        const a3 = s3 < 0 ? -s3 : s3;
        if (a1 > maxTp) maxTp = a1;
        if (a2 > maxTp) maxTp = a2;
        if (a3 > maxTp) maxTp = a3;
      }
    }
  }
  return maxTp;
}

/**
 * Look-ahead (5 ms) brickwall limiter with 4x oversampled true-peak detection.
 * Operates in-place on stereo Float64 buffers with zero timing latency.
 * Guarantees 4x oversampled true peak <= ceilingDb (including quantization margin).
 *
 * Self-contained for direct and `node:worker_threads` execution.
 */
export function applyTruePeakLimiterStereo(
  left: Float64Array,
  right: Float64Array,
  ceilingDb: number,
  sampleRate: number,
  telemetry?: MasterTelemetryBlock[],
): void {
  const n = left.length;
  if (n === 0 || !(sampleRate > 0)) return;

  const ceilingLin = Math.pow(10, ceilingDb / 20);
  // 0.00043 dB headroom margin keeps 4x true peak & 16/24-bit quantized peak strictly <= ceilingDb
  const targetLin = ceilingLin * 0.99995;

  // Build 4x polyphase Kaiser-windowed (beta = 6.0) sinc interpolator (3 fractional branches x 12 taps)
  const besselI0 = (x: number): number => {
    let sum = 1;
    let term = 1;
    const halfX = x * 0.5;
    for (let k = 1; k <= 20; k++) {
      const r = halfX / k;
      term *= r * r;
      sum += term;
      if (term < 1e-15 * sum) break;
    }
    return sum;
  };

  const beta = 6.0;
  const invI0Beta = 1 / besselI0(beta);
  const taps = 12;
  const halfSpan = 24;
  const h1 = new Float64Array(taps);
  const h2 = new Float64Array(taps);
  const h3 = new Float64Array(taps);
  const branches = [h1, h2, h3];

  for (let p = 1; p <= 3; p++) {
    const h = branches[p - 1];
    let sum = 0;
    for (let m = 0; m < taps; m++) {
      const u = m - 5 - p * 0.25;
      const sinc = Math.abs(u) < 1e-12 ? 1 : Math.sin(Math.PI * u) / (Math.PI * u);
      const pos = (4 * m + p - halfSpan) / halfSpan;
      const arg = Math.max(0, 1 - pos * pos);
      const win = besselI0(beta * Math.sqrt(arg)) * invI0Beta;
      h[m] = sinc * win;
      sum += h[m];
    }
    for (let m = 0; m < taps; m++) {
      h[m] /= sum;
    }
  }

  const tp = new Float64Array(n);
  const computeStereoTruePeakEnvelope = (countSignal = false): number => {
    let globalMax = 0, blockIndex = 0;
    for (let i = 0; i < n; i++) {
      let pk = Math.abs(left[i]);
      const pR0 = Math.abs(right[i]);
      if (pR0 > pk) pk = pR0;
      if (countSignal && telemetry) {
        while (blockIndex < telemetry.length && i >= telemetry[blockIndex].end) blockIndex++;
        const samplePeak = Math.max(Math.abs(left[i]), Math.abs(right[i]));
        if (!(samplePeak < 1e-8) && blockIndex < telemetry.length) telemetry[blockIndex].limiterCount++;
      }

      if (i >= 5 && i + 6 < n) {
        let l1 = 0, l2 = 0, l3 = 0;
        let r1 = 0, r2 = 0, r3 = 0;
        const base = i - 5;
        for (let m = 0; m < 12; m++) {
          const vl = left[base + m];
          const vr = right[base + m];
          const c1 = h1[m], c2 = h2[m], c3 = h3[m];
          l1 += c1 * vl; l2 += c2 * vl; l3 += c3 * vl;
          r1 += c1 * vr; r2 += c2 * vr; r3 += c3 * vr;
        }
        const al1 = l1 < 0 ? -l1 : l1; if (al1 > pk) pk = al1;
        const al2 = l2 < 0 ? -l2 : l2; if (al2 > pk) pk = al2;
        const al3 = l3 < 0 ? -l3 : l3; if (al3 > pk) pk = al3;
        const ar1 = r1 < 0 ? -r1 : r1; if (ar1 > pk) pk = ar1;
        const ar2 = r2 < 0 ? -r2 : r2; if (ar2 > pk) pk = ar2;
        const ar3 = r3 < 0 ? -r3 : r3; if (ar3 > pk) pk = ar3;
      } else {
        let l1 = 0, l2 = 0, l3 = 0;
        let r1 = 0, r2 = 0, r3 = 0;
        const base = i - 5;
        for (let m = 0; m < 12; m++) {
          const idx = base + m;
          const vl = idx >= 0 && idx < n ? left[idx] : 0;
          const vr = idx >= 0 && idx < n ? right[idx] : 0;
          const c1 = h1[m], c2 = h2[m], c3 = h3[m];
          l1 += c1 * vl; l2 += c2 * vl; l3 += c3 * vl;
          r1 += c1 * vr; r2 += c2 * vr; r3 += c3 * vr;
        }
        const al1 = l1 < 0 ? -l1 : l1; if (al1 > pk) pk = al1;
        const al2 = l2 < 0 ? -l2 : l2; if (al2 > pk) pk = al2;
        const al3 = l3 < 0 ? -l3 : l3; if (al3 > pk) pk = al3;
        const ar1 = r1 < 0 ? -r1 : r1; if (ar1 > pk) pk = ar1;
        const ar2 = r2 < 0 ? -r2 : r2; if (ar2 > pk) pk = ar2;
        const ar3 = r3 < 0 ? -r3 : r3; if (ar3 > pk) pk = ar3;
      }
      tp[i] = pk;
      if (pk > globalMax) globalMax = pk;
    }
    return globalMax;
  };

  // Fast exit when signal is already strictly below ceiling
  const initMax = computeStereoTruePeakEnvelope(Boolean(telemetry));
  if (initMax <= targetLin) return;

  // Stage A: 5 ms look-ahead smooth brickwall gain envelope
  const lookahead = Math.max(1, Math.round(0.005 * sampleRate));
  const alphaRel = Math.exp(-1 / (0.05 * sampleRate));
  const oneMinusAlphaRel = 1 - alphaRel;

  // 1. Instantaneous required gain + smooth 50 ms release (always <= gReq)
  const gRel = new Float64Array(n);
  let prevG = tp[0] > targetLin ? targetLin / tp[0] : 1.0;
  gRel[0] = prevG;
  for (let i = 1; i < n; i++) {
    const req = tp[i] > targetLin ? targetLin / tp[i] : 1.0;
    if (req < prevG) {
      prevG = req;
    } else {
      prevG = alphaRel * prevG + oneMinusAlphaRel * req;
      if (prevG > req) prevG = req;
    }
    gRel[i] = prevG;
  }

  // 2. O(N) sliding-window minimum over [i, min(n - 1, i + lookahead)] via monotonic deque
  const gHold = new Float64Array(n);
  const deque = new Int32Array(n);
  let head = 0;
  let tail = 0;

  // Seed initial window [0, min(n - 1, lookahead)]
  const initEnd = Math.min(n - 1, lookahead);
  for (let k = 0; k <= initEnd; k++) {
    const v = gRel[k];
    while (tail > head && gRel[deque[tail - 1]] >= v) tail--;
    deque[tail++] = k;
  }
  for (let i = 0; i < n; i++) {
    while (head < tail && deque[head] < i) head++;
    const nextIdx = i + lookahead;
    if (i > 0 && nextIdx < n) {
      const v = gRel[nextIdx];
      while (tail > head && gRel[deque[tail - 1]] >= v) tail--;
      deque[tail++] = nextIdx;
    }
    gHold[i] = gRel[deque[head]];
  }

  // 3. Causal moving average of width (lookahead + 1): ramps smoothly over 5 ms and satisfies gEnv[i] <= gRel[i]
  const winLen = lookahead + 1;
  const invWin = 1 / winLen;
  let winSum = gHold[0] * winLen;
  for (let i = 0; i < n; i++) {
    const entering = gHold[i];
    const leaving = i >= winLen ? gHold[i - winLen] : gHold[0];
    winSum += entering - leaving;
    let g = winSum * invWin;
    if (g > gRel[i]) g = gRel[i];
    if (g < 0) g = 0;
    // The release envelope is no longer needed after this sample; reuse it for
    // the pre-limiter peak instead of allocating a whole-song telemetry copy.
    if (telemetry) gRel[i] = Math.max(Math.abs(left[i]), Math.abs(right[i]));
    left[i] *= g;
    right[i] *= g;
  }

  // Stage B: Post-gain 4x true-peak verification & micro-trim (eliminates any FIR-transition residual overshoot)
  const trimTargetLin = ceilingLin * 0.9999;
  const trimRadius = 6; // covers full 12-tap polyphase FIR support
  for (let pass = 0; pass < 3; pass++) {
    const maxPost = computeStereoTruePeakEnvelope();
    if (maxPost <= ceilingLin * 0.99998) break;

    const gTrimReq = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      gTrimReq[i] = tp[i] > trimTargetLin ? trimTargetLin / tp[i] : 1.0;
    }

    // Centered sliding minimum over [i - trimRadius, i + trimRadius]
    head = 0;
    tail = 0;
    const seedEnd = Math.min(n - 1, trimRadius);
    for (let k = 0; k <= seedEnd; k++) {
      const v = gTrimReq[k];
      while (tail > head && gTrimReq[deque[tail - 1]] >= v) tail--;
      deque[tail++] = k;
    }
    for (let i = 0; i < n; i++) {
      const leftBound = i - trimRadius;
      while (head < tail && deque[head] < leftBound) head++;
      const rightBound = i + trimRadius;
      if (i > 0 && rightBound < n) {
        const v = gTrimReq[rightBound];
        while (tail > head && gTrimReq[deque[tail - 1]] >= v) tail--;
        deque[tail++] = rightBound;
      }
      const g = gTrimReq[deque[head]];
      if (g < 1.0) {
        left[i] *= g;
        right[i] *= g;
      }
    }
  }

  // Final hard sample-peak guard
  const hardCeiling = ceilingLin * 0.99998;
  let telemetryIndex = 0;
  for (let i = 0; i < n; i++) {
    if (left[i] > hardCeiling) left[i] = hardCeiling;
    else if (left[i] < -hardCeiling) left[i] = -hardCeiling;
    if (right[i] > hardCeiling) right[i] = hardCeiling;
    else if (right[i] < -hardCeiling) right[i] = -hardCeiling;
    if (telemetry) {
      while (telemetryIndex < telemetry.length && i >= telemetry[telemetryIndex].end) telemetryIndex++;
      const pre=gRel[i];
      if (!(pre < 1e-8) && telemetryIndex < telemetry.length) {
        const post=Math.max(Math.abs(left[i]),Math.abs(right[i]));
        const db=Math.max(0,20*Math.log10(pre/Math.max(post,1e-12)));
        const block=telemetry[telemetryIndex]; block.limiterSum+=db; block.limiterMax=Math.max(block.limiterMax,db);
      }
    }
  }
}
