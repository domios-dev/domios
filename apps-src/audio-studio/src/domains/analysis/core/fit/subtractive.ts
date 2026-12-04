import type { ParamValue } from '../../../../shared/contract';
import type { AnalysisResult, FitPatch } from '../types';

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function round(v: number, digits = 3): number {
  const f = Math.pow(10, digits);
  return Math.round(v * f) / f;
}

/**
 * Fit a `subtractive` engine patch using only TEXT-FORMATS §2.3 param paths:
 * waveform from odd/even harmonic balance, cutoff from rolloff85, filter env from centroid decay.
 */
export function fitSubtractive(analysis: AnalysisResult): FitPatch {
  const { partials, summary, envelope, noise, centroidTrack, sound, f0 } = analysis;

  // Choose waveform from odd/even harmonic balance
  let oddEnergy = 0;
  let evenEnergy = 0;
  let upperEnergy = 0;
  for (const p of partials) {
    const h = Math.round(p.ratio);
    if (h < 1 || Math.abs(p.ratio - h) > 0.25) continue;
    const e = p.amp * p.amp;
    if (h === 1) continue;
    upperEnergy += e;
    if (h % 2 === 1) oddEnergy += e;
    else evenEnergy += e;
  }

  let wave: 'sine' | 'triangle' | 'saw' | 'square' | 'pulse' = 'saw';
  let osc1Level = 1;
  if (summary.soundClass === 'noise') {
    wave = 'sine';
    osc1Level = 0;
  } else if (upperEnergy < 0.015) {
    wave = 'sine';
  } else if (evenEnergy < oddEnergy * 0.18) {
    // Predominantly odd harmonics: triangle (fast rolloff) vs square (strong upper odd)
    const p3 = partials.find((p) => Math.round(p.ratio) === 3);
    wave = p3 && p3.amp < 0.2 ? 'triangle' : 'square';
  } else {
    wave = 'saw';
  }

  // Filter cutoff from spectral rolloff85 (and centroid decay -> filter.env_amount)
  const cutoffHz = clamp(Math.round(summary.rolloff85Hz), 80, 20000);

  // Measure centroid decay from early to late active frames
  let filterEnvAmountSt = 0;
  let filterDecaySec = round(clamp(envelope.decay20dBMs / 1000, 0.02, 10), 3);
  const validCentroids = centroidTrack.filter((c) => c.hz > 40);
  if (validCentroids.length >= 6) {
    const q = Math.max(1, Math.floor(validCentroids.length * 0.2));
    const earlyHz = validCentroids.slice(0, q).reduce((s, c) => s + c.hz, 0) / q;
    const lateHz = validCentroids.slice(-q).reduce((s, c) => s + c.hz, 0) / q;
    if (earlyHz > lateHz * 1.15 && lateHz > 20) {
      filterEnvAmountSt = clamp(Math.round(12 * Math.log2(earlyHz / lateHz)), 0, 96);
      filterDecaySec = round(clamp(envelope.decay20dBMs / 1000, 0.05, 8), 3);
    }
  }

  const baseCutoff =
    filterEnvAmountSt > 0
      ? clamp(Math.round(cutoffHz / Math.pow(2, filterEnvAmountSt / 12)), 60, 20000)
      : cutoffHz;

  const attackSec = round(clamp(envelope.attackMs / 1000, 0, 30), 4);
  const decaySec = round(clamp(envelope.decay20dBMs / 1000, 0.01, 30), 3);
  const sustain = round(clamp(envelope.sustainLevel, 0, 1), 3);
  const releaseSec = round(clamp(Math.max(0.03, envelope.releaseTailSec), 0.01, 30), 3);
  const noiseLevel =
    summary.soundClass === 'noise'
      ? 1
      : noise.ratio > 0.01
        ? round(clamp(Math.sqrt(noise.ratio) * 0.85, 0, 1), 3)
        : 0;

  const params: Record<string, ParamValue> = {
    'amp.gain': round(clamp(sound.peakDbfs, -24, 0), 1),
    'amp.env': { a: attackSec, d: decaySec, s: sustain, r: releaseSec, curve: 'exp' },
    'amp.velocity': 0.8,
    'pitch.tune': f0.cents !== null ? clamp(Math.round(f0.cents), -1200, 1200) : 0,
    'osc1.wave': wave,
    'osc1.level': osc1Level,
    'osc1.octave': 0,
    'osc1.detune': 0,
    'osc2.wave': wave,
    'osc2.level': 0,
    'sub.level': 0,
    'filter.type': 'lowpass',
    'filter.cutoff': baseCutoff,
    'filter.q': 0.8,
    'filter.env': {
      a: attackSec,
      d: filterDecaySec,
      s: filterEnvAmountSt > 0 ? 0 : 1,
      r: releaseSec,
      curve: 'exp',
    },
    'filter.env_amount': filterEnvAmountSt,
    'filter.keytrack': 0.5,
    'noise.level': noiseLevel,
    'noise.color': noise.color,
    'noise.band': {
      lo: clamp(Math.round(noise.bandLoHz), 20, 20000),
      hi: clamp(Math.round(Math.max(noise.bandLoHz + 20, noise.bandHiHz)), 20, 20000),
    },
  };

  return { engine: 'subtractive', params };
}
