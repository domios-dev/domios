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
 * Fit an `fm` engine patch using only TEXT-FORMATS §2.3 param paths:
 * modulator ratio and index (level) inferred from dominant partial/sideband spacing.
 */
export function fitFm(analysis: AnalysisResult): FitPatch {
  const { partials, envelope, noise, sound, f0 } = analysis;

  // Carrier is op1 (ratio 1.0). Find dominant non-fundamental partial(s) for modulator ratios.
  // In FM synthesis, carrier c with modulator m produces sidebands at |c ± k*m|.
  // So dominant sideband ratio r gives modulator ratio m = |r - 1| (or r itself if r > 1 and no lower sideband).
  const nonFund = partials.filter((p) => Math.abs(p.ratio - 1) > 0.15).sort((a, b) => b.amp - a.amp);

  let mod2Ratio = 2.0;
  let mod2Level = 0.25;
  let mod2Decay = round(clamp(envelope.decay20dBMs / 1000, 0.05, 10), 3);

  let mod3Ratio = 3.0;
  let mod3Level = 0;
  let mod3Decay = mod2Decay;

  if (nonFund.length >= 1) {
    const pDom = nonFund[0];
    // Sideband spacing from carrier (ratio 1.0)
    const spacing = Math.abs(pDom.ratio - 1);
    mod2Ratio = round(clamp(spacing >= 0.25 ? spacing : pDom.ratio, 0.1, 32), 3);
    // Modulation index proxy: J1(I)/J0(I) ≈ amp => I ~ clamp(amp * 1.2, 0.05, 1)
    mod2Level = round(clamp(pDom.amp * 0.9, 0.05, 1), 3);
    if (pDom.t60Sec !== null && pDom.t60Sec > 0) {
      mod2Decay = round(clamp(pDom.t60Sec * 0.5, 0.03, 15), 3);
    }
  }

  if (nonFund.length >= 2) {
    const p2 = nonFund[1];
    const spacing2 = Math.abs(p2.ratio - 1);
    // Only engage op3 if its spacing isn't simply a harmonic multiple of mod2Ratio
    const mult = spacing2 / Math.max(0.1, mod2Ratio);
    if (Math.abs(mult - Math.round(mult)) > 0.15) {
      mod3Ratio = round(clamp(spacing2 >= 0.25 ? spacing2 : p2.ratio, 0.1, 32), 3);
      mod3Level = round(clamp(p2.amp * 0.75, 0.03, 1), 3);
      if (p2.t60Sec !== null && p2.t60Sec > 0) {
        mod3Decay = round(clamp(p2.t60Sec * 0.5, 0.03, 15), 3);
      }
    }
  }

  const attackSec = round(clamp(envelope.attackMs / 1000, 0, 30), 4);
  const decaySec = round(clamp(envelope.decay20dBMs / 1000, 0.02, 30), 3);
  const sustain = round(clamp(envelope.sustainLevel, 0, 1), 3);
  const releaseSec = round(clamp(Math.max(0.05, envelope.releaseTailSec), 0.01, 30), 3);

  const algorithm = mod3Level > 0 ? '2>1 3>1' : '2>1';
  const noiseLevel = noise.ratio > 0.01 ? round(clamp(Math.sqrt(noise.ratio) * 0.85, 0, 1), 3) : 0;

  const params: Record<string, ParamValue> = {
    'amp.gain': round(clamp(sound.peakDbfs, -24, 0), 1),
    'amp.env': { a: attackSec, d: decaySec, s: sustain, r: releaseSec, curve: 'exp' },
    'amp.velocity': 0.8,
    'pitch.tune': f0.cents !== null ? clamp(Math.round(f0.cents), -1200, 1200) : 0,
    'fm.algorithm': algorithm,
    'op1.ratio': 1,
    'op1.level': 1,
    'op1.env': { a: attackSec, d: decaySec, s: sustain, r: releaseSec, curve: 'exp' },
    'op1.feedback': 0,
    'op2.ratio': mod2Ratio,
    'op2.level': mod2Level,
    'op2.env': { a: attackSec, d: mod2Decay, s: round(sustain * 0.5, 3), r: releaseSec, curve: 'exp' },
    'op2.feedback': 0,
    'op3.ratio': mod3Ratio,
    'op3.level': mod3Level,
    'op3.env': { a: attackSec, d: mod3Decay, s: 0, r: releaseSec, curve: 'exp' },
    'op3.feedback': 0,
    'noise.level': noiseLevel,
    'noise.color': noise.color,
    'noise.band': {
      lo: clamp(Math.round(noise.bandLoHz), 20, 20000),
      hi: clamp(Math.round(Math.max(noise.bandLoHz + 20, noise.bandHiHz)), 20, 20000),
    },
    'filter.type': 'off',
  };

  return { engine: 'fm', params };
}
