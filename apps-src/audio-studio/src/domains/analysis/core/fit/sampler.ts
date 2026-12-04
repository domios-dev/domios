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
 * Fit a `sampler` engine patch using only TEXT-FORMATS §2.3 param paths:
 * sample reference, root note from measured f0, play range, and loop from stable sustain region.
 */
export function fitSampler(analysis: AnalysisResult): FitPatch {
  const { sound, f0, envelope } = analysis;

  const rootNote = f0.note ?? 'C4';
  const tuneCents = f0.cents !== null ? clamp(Math.round(-f0.cents), -1200, 1200) : 0;
  const sustainRegion = envelope.sustainRegion;

  const attackSec = round(clamp(Math.min(0.005, envelope.attackMs / 1000), 0, 30), 4);
  const releaseSec = round(clamp(Math.max(0.05, Math.min(envelope.releaseTailSec, 2.0)), 0.01, 30), 3);

  const params: Record<string, ParamValue> = {
    'amp.gain': 0,
    'amp.env': { a: attackSec, d: 0, s: 1, r: releaseSec, curve: 'exp' },
    'amp.velocity': 0.8,
    'pitch.tune': tuneCents,
    sample: sound.sampleId,
    'sample.root': rootNote,
    'sample.range': { lo: 0, hi: round(sound.durationSec, 4) },
    'sample.loop': sustainRegion ? 'forward' : 'off',
    ...(sustainRegion
      ? {
          'loop.range': {
            lo: round(clamp(sustainRegion.startSec, 0, sound.durationSec), 4),
            hi: round(clamp(sustainRegion.endSec, sustainRegion.startSec, sound.durationSec), 4),
          },
        }
      : {}),
    'filter.type': 'off',
  };

  return { engine: 'sampler', params };
}
