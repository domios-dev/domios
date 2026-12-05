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
 * Fit an `additive` engine patch from an AnalysisResult using only TEXT-FORMATS §2.3 param paths.
 * Maps tracked partials -> `partials` (ratio:amp:t60), envelope -> `amp.env`, noise -> `noise.*`.
 */
export function fitAdditive(analysis: AnalysisResult): FitPatch {
  const { partials, envelope, noise, sound, f0 } = analysis;

  // Build up to 64 partial tuples [ratio, amp, t60]
  const partialTuples: Array<[number, number] | [number, number, number]> = [];
  const defaultDecaySec = clamp(
    Math.max(envelope.releaseTailSec, (envelope.decay20dBMs / 1000) * 3, 0.2),
    0.05,
    30,
  );

  let anyPartialT60 = false;
  let maxPartialT60 = 0;

  if (partials.length > 0) {
    const capped = partials.slice(0, 64);
    for (const p of capped) {
      const ratio = round(clamp(p.ratio, 0.1, 64), 3);
      const amp = round(clamp(p.amp, 0, 1), 3);
      if (amp <= 0) continue;
      if (p.t60Sec !== null && Number.isFinite(p.t60Sec) && p.t60Sec > 0) {
        const t60 = round(clamp(p.t60Sec, 0.02, 30), 2);
        anyPartialT60 = true;
        if (t60 > maxPartialT60) maxPartialT60 = t60;
        partialTuples.push([ratio, amp, t60]);
      } else {
        partialTuples.push([ratio, amp]);
      }
    }
  } else {
    partialTuples.push([1, 1, round(defaultDecaySec, 2)]);
  }

  const attackSec = round(clamp(envelope.attackMs / 1000, 0, 30), 4);
  const decaySec = round(
    clamp(anyPartialT60 ? Math.max(maxPartialT60, 0.2) : (envelope.decay20dBMs / 1000) * 1.5, 0.01, 30),
    3,
  );
  // If partials carry their own per-partial t60 decay, hold amp.env sustain at 1 so partials decay at their exact t60
  const sustain = anyPartialT60 ? 1 : round(clamp(envelope.sustainLevel, 0, 1), 3);
  const releaseSec = round(
    clamp(anyPartialT60 ? Math.max(0.05, Math.min(maxPartialT60 * 0.5, 2.0)) : Math.max(0.05, envelope.releaseTailSec), 0.01, 30),
    3,
  );

  // Calibrate noise.level from residual energy ratio:
  // If partial RMS sum is ~sqrt(sum(amp_k^2) / 2), white noise RMS = noiseLevel / sqrt(3) (for uniform [-1,1])
  // So E_noise / E_partials ≈ ratio / (1 - ratio) => noiseLevel ≈ sqrt(ratio) * 0.85
  const noiseLevel =
    noise.ratio > 0.005 ? round(clamp(Math.sqrt(noise.ratio) * 0.85, 0, 1), 3) : 0;

  const ampGain = round(clamp(sound.peakDbfs, -24, 0), 1);

  const params: Record<string, ParamValue> = {
    'amp.gain': ampGain,
    'amp.env': { a: attackSec, d: decaySec, s: sustain, r: releaseSec, curve: 'exp' },
    'amp.velocity': 0.8,
    'pitch.tune': f0.cents !== null ? clamp(Math.round(f0.cents), -1200, 1200) : 0,
    partials: partialTuples,
    'partials.phase': 'seeded',
    'noise.level': noiseLevel,
    'noise.color': noise.color,
    'noise.band': {
      lo: clamp(Math.round(noise.bandLoHz), 20, 20000),
      hi: clamp(Math.round(Math.max(noise.bandLoHz + 20, noise.bandHiHz)), 20, 20000),
    },
    'noise.env': {
      a: attackSec,
      d: round(clamp(sound.durationSec, 0.02, 30), 3),
      s: noiseLevel > 0 ? 1 : 0,
      r: round(clamp(releaseSec, 0.02, 5), 3),
      curve: 'exp',
    },
    'filter.type': 'off',
  };

  return { engine: 'additive', params };
}
