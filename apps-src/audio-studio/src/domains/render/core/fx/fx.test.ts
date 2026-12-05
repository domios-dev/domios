import { describe, expect, it } from 'vitest';
import { measureLoudness } from '../loudness';
import {
  applyChorusStereo,
  applyEq3BandStereo,
  applyGlueCompressorStereo,
  applyHpfStereo,
  applyMasterBus,
  applyRmsCompressorStereo,
  applyTruePeakLimiterStereo,
  biquadMagnitudeDb,
  computeHighShelfCoeffs,
  computeHpfCoeffs,
  computeLaneCompMakeupDb,
  computeLowShelfCoeffs,
  computePeakingCoeffs,
  computeStaticGainReductionDb,
  EQ_HIGH_SHELF_HZ,
  EQ_LOW_SHELF_HZ,
  EQ_MID_PEAK_HZ,
  EQ_MID_PEAK_Q,
  GLUE_COMP_KNEE_DB,
  measureTruePeak4x,
} from './index';

describe('lane chorus', () => {
  it('is deterministic and creates a delayed stereo difference', () => {
    const left = new Float64Array(48000), right = new Float64Array(48000);
    for (let i = 0; i < left.length; i++) left[i] = right[i] = Math.sin(2 * Math.PI * 220 * i / 48000);
    const l2 = left.slice(), r2 = right.slice();
    const p = { rateHz: 0.8, depthMs: 5, mix: 0.35 };
    applyChorusStereo(left, right, p, 48000);
    applyChorusStereo(l2, r2, p, 48000);
    expect(Array.from(left)).toEqual(Array.from(l2));
    let difference = 0;
    for (let i = 0; i < left.length; i++) difference += Math.abs(left[i] - right[i]);
    expect(difference).toBeGreaterThan(10);
  });
});

/**
 * Measure steady-state gain in dB of a stereo filter at a single probe sine frequency,
 * discarding the first half of the buffer so filter transients have settled.
 */
function measureSineResponseDb(
  freqHz: number,
  sampleRate: number,
  process: (l: Float64Array, r: Float64Array) => void,
  durationSec = 0.5,
): number {
  const n = Math.round(sampleRate * durationSec);
  const l = new Float64Array(n);
  const r = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const s = 0.5 * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
    l[i] = s;
    r[i] = s;
  }
  const half = Math.floor(n / 2);
  let inSq = 0;
  for (let i = half; i < n; i++) inSq += l[i] * l[i];

  process(l, r);

  let outSq = 0;
  for (let i = half; i < n; i++) outSq += l[i] * l[i];
  return 10 * Math.log10(Math.max(1e-30, outSq) / Math.max(1e-30, inSq));
}

describe('mixing DSP: RBJ biquad HPF & 3-band EQ', () => {
  it('12 dB/oct HPF matches exact RBJ formula within 0.5 dB at three probe frequencies (48 kHz and 44.1 kHz)', () => {
    for (const sr of [48000, 44100]) {
      const cutoff = 120;
      const coeffs = computeHpfCoeffs(cutoff, sr);
      for (const probeHz of [60, 120, 600]) {
        const expected = biquadMagnitudeDb(coeffs, probeHz, sr);
        const measured = measureSineResponseDb(probeHz, sr, (l, r) => applyHpfStereo(l, r, cutoff, sr));
        expect(Math.abs(measured - expected)).toBeLessThanOrEqual(0.5);
      }
      // Corner frequency is -3.01 dB, one octave below is ~-12.3 dB
      expect(Math.abs(biquadMagnitudeDb(coeffs, cutoff, sr) - -3.01)).toBeLessThan(0.1);
      expect(biquadMagnitudeDb(coeffs, cutoff / 2, sr)).toBeLessThan(-11.5);
      expect(biquadMagnitudeDb(coeffs, cutoff / 2, sr)).toBeGreaterThan(-13.0);
    }
  });

  it('3-band EQ (low shelf 200 Hz, peaking 1 kHz Q 0.7, high shelf 5 kHz) matches RBJ formula within 0.5 dB at three probe frequencies', () => {
    const sr = 48000;
    const eq = { lowDb: 6, midDb: -4.5, highDb: 3.5 };
    const cLow = computeLowShelfCoeffs(EQ_LOW_SHELF_HZ, eq.lowDb, sr);
    const cMid = computePeakingCoeffs(EQ_MID_PEAK_HZ, eq.midDb, EQ_MID_PEAK_Q, sr);
    const cHigh = computeHighShelfCoeffs(EQ_HIGH_SHELF_HZ, eq.highDb, sr);

    for (const probeHz of [80, 1000, 10000]) {
      const expected =
        biquadMagnitudeDb(cLow, probeHz, sr) +
        biquadMagnitudeDb(cMid, probeHz, sr) +
        biquadMagnitudeDb(cHigh, probeHz, sr);
      const measured = measureSineResponseDb(probeHz, sr, (l, r) => applyEq3BandStereo(l, r, eq, sr));
      expect(Math.abs(measured - expected)).toBeLessThanOrEqual(0.5);
    }

    // Also verify each band individually at its characteristic frequency
    const lowMeasured = measureSineResponseDb(60, sr, (l, r) =>
      applyEq3BandStereo(l, r, { lowDb: -6, midDb: 0, highDb: 0 }, sr),
    );
    expect(Math.abs(lowMeasured - biquadMagnitudeDb(computeLowShelfCoeffs(200, -6, sr), 60, sr))).toBeLessThanOrEqual(0.5);

    const midMeasured = measureSineResponseDb(1000, sr, (l, r) =>
      applyEq3BandStereo(l, r, { lowDb: 0, midDb: -6, highDb: 0 }, sr),
    );
    expect(Math.abs(midMeasured - -6)).toBeLessThanOrEqual(0.5);

    const highMeasured = measureSineResponseDb(12000, sr, (l, r) =>
      applyEq3BandStereo(l, r, { lowDb: 0, midDb: 0, highDb: 6 }, sr),
    );
    expect(Math.abs(highMeasured - biquadMagnitudeDb(computeHighShelfCoeffs(5000, 6, sr), 12000, sr))).toBeLessThanOrEqual(0.5);
  });

  it('0/0/0 EQ leaves buffers bit-identical', () => {
    const l = new Float64Array([0.1, -0.25, 0.75, -0.5]);
    const r = new Float64Array([-0.3, 0.4, -0.1, 0.2]);
    const lOrig = l.slice();
    const rOrig = r.slice();
    applyEq3BandStereo(l, r, { lowDb: 0, midDb: 0, highDb: 0 }, 48000);
    expect(l).toEqual(lOrig);
    expect(r).toEqual(rOrig);
  });
});

describe('mixing DSP: feed-forward RMS lane compressor & soft-knee glue compressor', () => {
  it('lane RMS compressor follows the static curve + §7 automatic makeup within 0.3 dB', () => {
    const sr = 48000;
    const params = { thresholdDb: -24, ratio: 4, attackMs: 5, releaseMs: 100 };
    const expectedMakeup = computeLaneCompMakeupDb(params.thresholdDb, params.ratio);
    // At -18 dBFS input: GR = (-18 - (-24)) * (1 - 1/4) = 4.5 dB => automatic makeup = +2.25 dB
    expect(expectedMakeup).toBeCloseTo(2.25, 6);
    expect(computeLaneCompMakeupDb(-12, 4)).toBe(0); // threshold >= -18 => 0 makeup

    // Measure steady-state RMS output across levels below, at, and above threshold
    const n = Math.round(sr * 0.6); // 0.6 s >> attack (5 ms) & RMS window (10 ms)
    const steadyStart = Math.round(sr * 0.3);

    for (const inRmsDb of [-34, -24, -18, -12, -6]) {
      const peakAmp = Math.pow(10, inRmsDb / 20) * Math.SQRT2;
      const l = new Float64Array(n);
      const r = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        const s = peakAmp * Math.sin((2 * Math.PI * 500 * i) / sr);
        l[i] = s;
        r[i] = s;
      }

      applyRmsCompressorStereo(l, r, params, sr);

      let sq = 0;
      for (let i = steadyStart; i < n; i++) sq += l[i] * l[i];
      const outRmsDb = 10 * Math.log10(sq / (n - steadyStart));
      const expectedGr = computeStaticGainReductionDb(inRmsDb, params.thresholdDb, params.ratio, 0);
      const expectedOutDb = inRmsDb - expectedGr + expectedMakeup;

      expect(Math.abs(outRmsDb - expectedOutDb)).toBeLessThanOrEqual(0.3);
    }
  });

  it('master glue compressor follows the 6 dB soft-knee curve within 0.3 dB', () => {
    const sr = 48000;
    const params = { thresholdDb: -18, ratio: 3 };
    const n = Math.round(sr * 0.8);
    const steadyStart = Math.round(sr * 0.5);

    for (const inRmsDb of [-30, -18, -15, -6]) {
      const peakAmp = Math.pow(10, inRmsDb / 20) * Math.SQRT2;
      const l = new Float64Array(n);
      const r = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        const s = peakAmp * Math.sin((2 * Math.PI * 400 * i) / sr);
        l[i] = s;
        r[i] = s;
      }

      applyGlueCompressorStereo(l, r, params, sr);

      let sq = 0;
      for (let i = steadyStart; i < n; i++) sq += l[i] * l[i];
      const outRmsDb = 10 * Math.log10(sq / (n - steadyStart));
      const expectedGr = computeStaticGainReductionDb(inRmsDb, params.thresholdDb, params.ratio, GLUE_COMP_KNEE_DB);
      const expectedOutDb = inRmsDb - expectedGr;

      expect(Math.abs(outRmsDb - expectedOutDb)).toBeLessThanOrEqual(0.3);
    }
  });
});

describe('mixing DSP: look-ahead 4x true-peak brickwall limiter & loudness target', () => {
  it('holds 4x true peak strictly <= ceiling on a +12 dB overdriven fixture with transients', () => {
    const sr = 48000;
    const n = sr * 2; // 2 s
    const driveLin = Math.pow(10, 12 / 20); // +12 dB (~3.981)
    const l = new Float64Array(n);
    const r = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      const pulse = Math.exp(-((t % 0.25) * 30));
      l[i] = driveLin * (0.7 * Math.sin(2 * Math.PI * 220 * t) + 0.5 * pulse * Math.sin(2 * Math.PI * 1100 * t));
      r[i] = driveLin * (0.7 * Math.sin(2 * Math.PI * 330 * t + 0.4) + 0.5 * pulse * Math.cos(2 * Math.PI * 950 * t));
    }

    const preTpDb = 20 * Math.log10(measureTruePeak4x([l, r]));
    expect(preTpDb).toBeGreaterThan(10); // genuinely overdriven > +10 dBTP

    const ceilingDb = -1.0;
    applyTruePeakLimiterStereo(l, r, ceilingDb, sr);

    const postTpLin = measureTruePeak4x([l, r]);
    const postTpDb = 20 * Math.log10(postTpLin);
    expect(postTpDb).toBeLessThanOrEqual(ceilingDb);
    expect(postTpDb).toBeGreaterThan(ceilingDb - 0.5);
  });

  it('catches intersample peaks (fs/4 shifted by pi/4) so 4x true peak stays <= ceiling', () => {
    const sr = 48000;
    const n = sr; // 1 s
    // Samples are +/- 0.7071 * amp while intersample true peak is 1.0 * amp (+3.01 dB above sample peak!)
    const ceilingDb = -1.0;
    const ceilingLin = Math.pow(10, ceilingDb / 20);
    // Make sample peak = ceilingLin * 0.99 (below ceiling!), true peak = ceilingLin * 1.40 (+2.9 dB above ceiling!)
    const amp = ceilingLin * 0.99 * Math.SQRT2;
    const l = new Float64Array(n);
    const r = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const s = amp * Math.sin((Math.PI / 2) * i + Math.PI / 4);
      l[i] = s;
      r[i] = s;
    }

    expect(20 * Math.log10(measureTruePeak4x([l, r]))).toBeGreaterThan(ceilingDb + 2.5);
    applyTruePeakLimiterStereo(l, r, ceilingDb, sr);
    expect(20 * Math.log10(measureTruePeak4x([l, r]))).toBeLessThanOrEqual(ceilingDb);
  });

  it('loudness target hits -14 ± 0.5 LUFS in <= 3 passes for both quiet and +12 dB overdriven mixes with true peak <= -1 dBFS', () => {
    const sr = 48000;
    const n = sr * 3; // 3 s (plenty of 400 ms BS.1770 gating blocks)

    for (const gainDb of [-14, +12]) {
      const scale = Math.pow(10, gainDb / 20);
      const l = new Float64Array(n);
      const r = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        const t = i / sr;
        const beatEnv = 0.4 + 0.6 * Math.exp(-((t % 0.5) * 12));
        l[i] = scale * beatEnv * (0.4 * Math.sin(2 * Math.PI * 110 * t) + 0.3 * Math.sin(2 * Math.PI * 660 * t));
        r[i] = scale * beatEnv * (0.4 * Math.sin(2 * Math.PI * 110 * t) + 0.3 * Math.sin(2 * Math.PI * 880 * t));
      }

      const res = applyMasterBus(
        l,
        r,
        { limit: { ceilingDb: -1 }, targetLufs: -14 },
        sr,
        applyEq3BandStereo,
        applyGlueCompressorStereo,
        applyTruePeakLimiterStereo,
        measureLoudness,
      );

      expect(res.passes).toBeGreaterThanOrEqual(1);
      expect(res.passes).toBeLessThanOrEqual(3);
      const loud = measureLoudness([l, r], sr);
      expect(Math.abs(loud.loudnessLufs - -14)).toBeLessThanOrEqual(0.5);
      expect(20 * Math.log10(measureTruePeak4x([l, r]))).toBeLessThanOrEqual(-1.0);
    }
  });
});
