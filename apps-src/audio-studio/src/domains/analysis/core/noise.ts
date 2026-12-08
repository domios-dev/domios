import { median } from './yin';
import type { NoiseColor, NoiseInfo, PartialInfo, StftResult } from './types';

/**
 * Estimate residual noise energy, frequency band, and spectral colour
 * after removing tracked partials from the STFT power spectrum.
 */
export function computeNoise(stft: StftResult, partials: PartialInfo[]): NoiseInfo {
  const { numFrames, numBins, sampleRate, frameSize, powers } = stft;
  if (numFrames === 0 || numBins < 8) {
    return {
      ratio: 0,
      bandLoHz: 20,
      bandHiHz: Math.min(20000, sampleRate / 2),
      color: 'white',
      slopeDbPerOct: 0,
    };
  }

  const binHz = sampleRate / frameSize;
  // Hann main-lobe + first sidelobe half-width = 4 bins
  const maskRadius = 4;

  // Precompute per-frame list of partial center bins
  const framePartialBins: number[][] = Array.from({ length: numFrames }, () => []);
  for (const p of partials) {
    if (p.track.length === 0) continue;
    const defaultBin = Math.round(p.freqHz / binHz);
    let minF = numFrames - 1;
    let maxF = 0;
    const pointMap = new Map<number, number>();
    for (const pt of p.track) {
      const fIdx = Math.round((pt.t * sampleRate) / stft.hopSize);
      if (fIdx >= 0 && fIdx < numFrames) {
        if (fIdx < minF) minF = fIdx;
        if (fIdx > maxF) maxF = fIdx;
        pointMap.set(fIdx, Math.round(pt.hz / binHz));
      }
    }
    for (let f = minF; f <= maxF; f++) {
      framePartialBins[f].push(pointMap.get(f) ?? defaultBin);
    }
  }

  let totalEnergy = 0;
  let residualEnergy = 0;
  const meanResidualPsd = new Float64Array(numBins);
  const masked = new Uint8Array(numBins);

  const halfFrameFrames = Math.ceil((frameSize * 0.5) / stft.hopSize);
  const useInterior = numFrames > halfFrameFrames * 2 + 2;
  const fStart = useInterior ? halfFrameFrames : 0;
  const fEnd = useInterior ? numFrames - halfFrameFrames : numFrames;
  const countedFrames = Math.max(1, fEnd - fStart);

  for (let f = fStart; f < fEnd; f++) {
    const pwr = powers[f];
    masked.fill(0);

    const pBins = framePartialBins[f];
    for (let i = 0; i < pBins.length; i++) {
      const cb = pBins[i];
      const lo = Math.max(1, cb - maskRadius);
      const hi = Math.min(numBins - 2, cb + maskRadius);
      for (let k = lo; k <= hi; k++) {
        masked[k] = 1;
      }
    }

    // Sum total energy (k = 1..numBins-1, ignoring DC bin 0)
    for (let k = 1; k < numBins; k++) {
      totalEnergy += pwr[k];
    }

    // Compute residual power per bin: unmasked bins directly; masked regions interpolated from local unmasked neighbors
    let k = 1;
    while (k < numBins) {
      if (masked[k] === 0) {
        const v = pwr[k];
        residualEnergy += v;
        meanResidualPsd[k] += v;
        k++;
      } else {
        const regStart = k;
        while (k < numBins && masked[k] === 1) k++;
        const regEnd = k - 1;

        const sideSamples: number[] = [];
        for (let j = Math.max(1, regStart - 5); j < regStart; j++) {
          if (masked[j] === 0) sideSamples.push(pwr[j]);
        }
        for (let j = regEnd + 1; j <= Math.min(numBins - 1, regEnd + 5); j++) {
          if (masked[j] === 0) sideSamples.push(pwr[j]);
        }
        const floorEst = sideSamples.length > 0 ? median(sideSamples) : 0;

        for (let j = regStart; j <= regEnd; j++) {
          const est = Math.min(pwr[j], floorEst);
          residualEnergy += est;
          meanResidualPsd[j] += est;
        }
      }
    }
  }

  const ratio = totalEnergy > 1e-18 ? Math.max(0, Math.min(1, residualEnergy / totalEnergy)) : 0;

  // Normalize meanResidualPsd per counted frame
  for (let k = 1; k < numBins; k++) {
    meanResidualPsd[k] /= countedFrames;
  }

  // Band and colour from octave-averaged residual PSD (20 Hz .. min(20000, Nyquist))
  const nyquist = Math.min(20000, sampleRate / 2);
  const octEdges = [20, 40, 80, 160, 315, 630, 1250, 2500, 5000, 10000, nyquist].filter(
    (f, i, arr) => f <= nyquist && (i === 0 || f > arr[i - 1]),
  );

  interface BandPsd {
    lo: number;
    hi: number;
    center: number;
    meanPsd: number;
    db: number;
  }

  const bandStats: BandPsd[] = [];
  let peakBandPsd = 0;
  for (let i = 0; i < octEdges.length - 1; i++) {
    const lo = octEdges[i];
    const hi = octEdges[i + 1];
    const kLo = Math.max(1, Math.ceil(lo / binHz));
    const kHi = Math.min(numBins - 1, Math.floor(hi / binHz));
    if (kHi < kLo) continue;
    const vals: number[] = [];
    for (let k = kLo; k <= kHi; k++) vals.push(meanResidualPsd[k]);
    // Median PSD across bins in the octave band resists residual Hann sidelobe leakage near loud partials
    const bandPsd = median(vals);
    if (bandPsd > peakBandPsd) peakBandPsd = bandPsd;
    bandStats.push({
      lo,
      hi,
      center: Math.sqrt(lo * hi),
      meanPsd: bandPsd,
      db: bandPsd > 1e-20 ? 10 * Math.log10(bandPsd) : -120,
    });
  }

  let bandLoHz = 20;
  let bandHiHz = Math.round(nyquist);
  if (peakBandPsd > 1e-18 && bandStats.length > 0) {
    const peakDb = 10 * Math.log10(peakBandPsd);
    const activeBands = bandStats.filter((b) => b.db >= peakDb - 12);
    if (activeBands.length > 0) {
      bandLoHz = Math.max(20, Math.round(activeBands[0].lo));
      bandHiHz = Math.min(20000, Math.round(activeBands[activeBands.length - 1].hi));
    }
  }

  // Spectral slope (dB/octave) across bands with measurable residual PSD (> -24 dB re peak)
  const slopePts =
    peakBandPsd > 1e-18
      ? bandStats
          .filter((b) => b.meanPsd > peakBandPsd * 1e-2 && b.center >= 60 && b.center <= nyquist * 0.9)
          .map((b) => ({ x: Math.log2(b.center), y: b.db }))
      : [];

  let slopeDbPerOct = 0;
  if (slopePts.length >= 2) {
    const meanX = slopePts.reduce((s, p) => s + p.x, 0) / slopePts.length;
    const meanY = slopePts.reduce((s, p) => s + p.y, 0) / slopePts.length;
    let num = 0;
    let den = 0;
    for (const p of slopePts) {
      num += (p.x - meanX) * (p.y - meanY);
      den += (p.x - meanX) * (p.x - meanX);
    }
    if (den > 1e-9) {
      slopeDbPerOct = num / den;
    }
  }

  let color: NoiseColor = 'white';
  if (slopeDbPerOct < -4.5) {
    color = 'brown';
  } else if (slopeDbPerOct < -1.5) {
    color = 'pink';
  }

  return {
    ratio,
    bandLoHz,
    bandHiHz: Math.max(bandLoHz, bandHiHz),
    color,
    slopeDbPerOct,
  };
}
