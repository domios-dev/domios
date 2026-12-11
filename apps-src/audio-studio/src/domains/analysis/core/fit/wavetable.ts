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
 * Fit a `wavetable` engine patch using only TEXT-FORMATS §2.3 param paths:
 * extracts harmonic frames (`wave.frame.1..3`) at 3 time points (10%, 40%, 80% of duration) + `wave.scan`.
 */
export function fitWavetable(analysis: AnalysisResult): FitPatch {
  const { partials, envelope, noise, sound, f0 } = analysis;
  const dur = Math.max(0.05, sound.durationSec);
  const sampleTimes = [dur * 0.1, dur * 0.4, dur * 0.8];

  const buildFrameAt = (tTarget: number): Array<[number, number]> => {
    const byHarmonic = new Map<number, number>();
    for (const p of partials) {
      const h = Math.max(1, Math.min(128, Math.round(p.ratio)));
      // Find closest track point to tTarget
      let ampAtT = 0;
      if (p.track.length > 0) {
        let best = p.track[0];
        let bestDt = Math.abs(best.t - tTarget);
        for (let i = 1; i < p.track.length; i++) {
          const dt = Math.abs(p.track[i].t - tTarget);
          if (dt < bestDt) {
            bestDt = dt;
            best = p.track[i];
          }
        }
        // Only count if track actually covers near tTarget (within 25% of dur)
        if (bestDt <= Math.max(0.15, dur * 0.25)) {
          ampAtT = best.amp;
        }
      } else {
        ampAtT = p.amp;
      }
      if (ampAtT > 0.002) {
        byHarmonic.set(h, Math.max(byHarmonic.get(h) ?? 0, ampAtT));
      }
    }

    if (byHarmonic.size === 0) {
      return [[1, 1]];
    }

    // Normalize frame peak harmonic to 1.0
    let maxA = 0;
    for (const a of byHarmonic.values()) {
      if (a > maxA) maxA = a;
    }
    const entries: Array<[number, number]> = Array.from(byHarmonic.entries())
      .sort((a, b) => a[0] - b[0])
      .slice(0, 128)
      .map(([h, a]) => [h, round(clamp(maxA > 0 ? a / maxA : a, 0, 1), 3)]);
    return entries;
  };

  const frame1 = buildFrameAt(sampleTimes[0]);
  const frame2 = buildFrameAt(sampleTimes[1]);
  const frame3 = buildFrameAt(sampleTimes[2]);

  const scanTime = round(clamp(dur * 0.8, 0.05, 30), 2);
  const attackSec = round(clamp(envelope.attackMs / 1000, 0, 30), 4);
  const decaySec = round(clamp(envelope.decay20dBMs / 1000, 0.02, 30), 3);
  const sustain = round(clamp(envelope.sustainLevel, 0, 1), 3);
  const releaseSec = round(clamp(Math.max(0.05, envelope.releaseTailSec), 0.01, 30), 3);
  const noiseLevel = noise.ratio > 0.01 ? round(clamp(Math.sqrt(noise.ratio) * 0.85, 0, 1), 3) : 0;

  const params: Record<string, ParamValue> = {
    'amp.gain': round(clamp(sound.peakDbfs, -24, 0), 1),
    'amp.env': { a: attackSec, d: decaySec, s: sustain, r: releaseSec, curve: 'exp' },
    'amp.velocity': 0.8,
    'pitch.tune': f0.cents !== null ? clamp(Math.round(f0.cents), -1200, 1200) : 0,
    'wave.frame.1': frame1,
    'wave.frame.2': frame2,
    'wave.frame.3': frame3,
    'wave.scan': `start=0 end=1 time=${scanTime}s`,
    'noise.level': noiseLevel,
    'noise.color': noise.color,
    'noise.band': {
      lo: clamp(Math.round(noise.bandLoHz), 20, 20000),
      hi: clamp(Math.round(Math.max(noise.bandLoHz + 20, noise.bandHiHz)), 20, 20000),
    },
    'filter.type': 'off',
  };

  return { engine: 'wavetable', params };
}
