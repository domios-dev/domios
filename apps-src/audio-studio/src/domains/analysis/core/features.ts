import type { OctaveBand, SpectralFeatures, StftResult } from './types';

export const MIN_DB = -96;
const EPS = 1e-12;

export const OCTAVE_BAND_DEFS: ReadonlyArray<{ label: string; lowHz: number; highHz: number }> = [
  { label: '31-63Hz', lowHz: 31.25, highHz: 62.5 },
  { label: '63-125', lowHz: 62.5, highHz: 125 },
  { label: '125-250', lowHz: 125, highHz: 250 },
  { label: '250-500', lowHz: 250, highHz: 500 },
  { label: '500-1k', lowHz: 500, highHz: 1000 },
  { label: '1k-2k', lowHz: 1000, highHz: 2000 },
  { label: '2k-4k', lowHz: 2000, highHz: 4000 },
  { label: '4k-8k', lowHz: 4000, highHz: 8000 },
  { label: '8k-16k', lowHz: 8000, highHz: 16000 },
];

export function ampToDb(amp: number, floor = MIN_DB): number {
  if (amp <= 0 || !Number.isFinite(amp)) return floor;
  const db = 20 * Math.log10(amp);
  return db < floor ? floor : db;
}

export function powerToDb(power: number, floor = MIN_DB): number {
  if (power <= 0 || !Number.isFinite(power)) return floor;
  const db = 10 * Math.log10(power);
  return db < floor ? floor : db;
}

/**
 * Compute time-domain and spectral features from mono PCM and its STFT.
 */
export function computeFeatures(mono: Float32Array, stft: StftResult): SpectralFeatures {
  const len = mono.length;
  let peak = 0;
  let sumSq = 0;
  let zeroCrossings = 0;

  for (let i = 0; i < len; i++) {
    const s = mono[i];
    const abs = Math.abs(s);
    if (abs > peak) peak = abs;
    sumSq += s * s;
    if (i > 0) {
      const prev = mono[i - 1];
      if ((prev >= 0 && s < 0) || (prev < 0 && s >= 0)) {
        zeroCrossings++;
      }
    }
  }

  const rms = len > 0 ? Math.sqrt(sumSq / len) : 0;
  const peakDbfs = ampToDb(peak);
  const rmsDbfs = ampToDb(rms);
  const zcr = len > 1 ? zeroCrossings / (len - 1) : 0;

  const { numFrames, numBins, sampleRate, frameSize, magnitudes, powers, times } = stft;
  const binHz = sampleRate / frameSize;

  // Compute per-frame total power to select active frames
  const framePowers = new Float64Array(numFrames);
  let maxFramePower = 0;
  for (let f = 0; f < numFrames; f++) {
    const pwr = powers[f];
    let p = 0;
    for (let k = 0; k < numBins; k++) p += pwr[k];
    framePowers[f] = p;
    if (p > maxFramePower) maxFramePower = p;
  }

  // Active frames: within -50 dB of peak frame power
  const activePowerThresh = maxFramePower * 1e-5;

  let weightedCentroid = 0;
  let weightedRolloff = 0;
  let weightedFlatness = 0;
  let totalWeight = 0;

  const centroidTrack: Array<{ t: number; hz: number }> = [];
  const bandPowerSums = new Float64Array(OCTAVE_BAND_DEFS.length);
  const bandBinRanges = OCTAVE_BAND_DEFS.map((b) => ({
    lo: Math.max(1, Math.ceil(b.lowHz / binHz)),
    hi: Math.min(numBins - 1, Math.floor(b.highHz / binHz)),
  }));

  for (let f = 0; f < numFrames; f++) {
    const mag = magnitudes[f];
    const pwr = powers[f];
    const fp = framePowers[f];

    // Accumulate octave band power across all frames for mean-square band level
    for (let b = 0; b < bandBinRanges.length; b++) {
      const { lo, hi } = bandBinRanges[b];
      let bp = 0;
      for (let k = lo; k <= hi; k++) bp += pwr[k];
      bandPowerSums[b] += bp;
    }

    // Per-frame centroid, power-weighted (same weighting as rolloff; magnitude weighting let the noise floor inflate it)
    let magSum = 0;
    let freqMagSum = 0;
    for (let k = 1; k < numBins; k++) {
      const m = pwr[k];
      magSum += m;
      freqMagSum += k * binHz * m;
    }
    const frameCentroid = magSum > EPS ? freqMagSum / magSum : 0;
    centroidTrack.push({ t: times[f], hz: frameCentroid });

    if (fp <= activePowerThresh || fp <= EPS) continue;

    // 85% spectral rolloff (energy-based)
    const target85 = 0.85 * fp;
    let cumPwr = 0;
    let rolloffHz = (numBins - 1) * binHz;
    for (let k = 0; k < numBins; k++) {
      cumPwr += pwr[k];
      if (cumPwr >= target85) {
        rolloffHz = k * binHz;
        break;
      }
    }

    // Spectral flatness (geometric mean / arithmetic mean of power over k=1..numBins-1)
    let logSum = 0;
    let arithSum = 0;
    const count = numBins - 1;
    for (let k = 1; k < numBins; k++) {
      const v = pwr[k] + EPS;
      logSum += Math.log(v);
      arithSum += v;
    }
    const geoMean = Math.exp(logSum / count);
    const arithMean = arithSum / count;
    const flatness = arithMean > EPS ? Math.min(1, Math.max(0, geoMean / arithMean)) : 0;

    // Energy-weighted summary (sqrt(fp) = RMS weight gives balanced summary across decay)
    const weight = Math.sqrt(fp);
    weightedCentroid += frameCentroid * weight;
    weightedRolloff += rolloffHz * weight;
    weightedFlatness += flatness * weight;
    totalWeight += weight;
  }

  const centroidHz = totalWeight > 0 ? weightedCentroid / totalWeight : 0;
  const rolloff85Hz = totalWeight > 0 ? weightedRolloff / totalWeight : 0;
  const flatness = totalWeight > 0 ? weightedFlatness / totalWeight : 0;

  const octaveBands: OctaveBand[] = OCTAVE_BAND_DEFS.map((def, i) => {
    const meanPwr = numFrames > 0 ? bandPowerSums[i] / numFrames : 0;
    return {
      label: def.label,
      lowHz: def.lowHz,
      highHz: def.highHz,
      db: powerToDb(meanPwr),
    };
  });

  return {
    centroidHz,
    rolloff85Hz,
    flatness,
    zcr,
    peakDbfs,
    rmsDbfs,
    octaveBands,
    centroidTrack,
  };
}
