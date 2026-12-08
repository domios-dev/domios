import type {
  EnvelopeInfo,
  NoiseInfo,
  OnsetsInfo,
  PartialInfo,
  PitchSummary,
  SoundClass,
  SpectralFeatures,
  SuggestInfo,
} from './types';

export interface ClassifyInput {
  features: SpectralFeatures;
  f0: PitchSummary;
  partials: PartialInfo[];
  envelope: EnvelopeInfo;
  noise: NoiseInfo;
  onsets: OnsetsInfo;
  durationSec: number;
}

export interface ClassifyOutput {
  soundClass: SoundClass;
  suggest: SuggestInfo;
}

/**
 * Classify sound into TEXT-FORMATS §3.2 S4 classes and suggest the best-fitting built-in engine.
 */
export function classifyAndSuggest(input: ClassifyInput): ClassifyOutput {
  const { features, f0, partials, envelope, noise, onsets, durationSec } = input;

  const isPitchedByYin = f0.medianHz !== null && f0.voiced >= 0.4 && f0.confidence >= 0.65 && noise.ratio < 0.55;
  const isPitchedByPartials =
    partials.length >= 1 && noise.ratio < 0.35 && features.flatness < 0.25 && onsets.timesSec.length < 4;
  const isPitched = isPitchedByYin || isPitchedByPartials;

  const isPercussiveEnv =
    envelope.attackMs <= 60 &&
    (envelope.sustainLevel < 0.25 ||
      (envelope.sustainRegion === null && envelope.decay20dBMs < durationSec * 900));

  let soundClass: SoundClass;
  if (isPitched) {
    soundClass = isPercussiveEnv ? 'pitched-percussive' : 'pitched-sustained';
  } else if (
    onsets.timesSec.length >= 3 ||
    (onsets.timesSec.length >= 1 && isPercussiveEnv && features.flatness < 0.7)
  ) {
    soundClass = 'unpitched-percussive';
  } else if (noise.ratio >= 0.65 || features.flatness >= 0.35) {
    soundClass = 'noise';
  } else {
    soundClass = 'mixed';
  }

  // Analyze harmonicity of top prominent partials (at least -24 dB re p1)
  const topPartials = [...partials]
    .filter((p) => p.amp >= 0.063)
    .sort((a, b) => b.amp - a.amp)
    .slice(0, Math.min(8, partials.length));

  const inharmonicPartials = topPartials.filter((p) => {
    const nearestInt = Math.max(1, Math.round(p.ratio));
    return Math.abs(p.ratio - nearestInt) > 0.08;
  });
  const isInharmonic = inharmonicPartials.length >= 1 && partials.length >= 2;

  // Check whether partials have distinct individual decay times (t60 spread)
  const finiteT60s = topPartials
    .map((p) => p.t60Sec)
    .filter((v): v is number => v !== null && Number.isFinite(v) && v > 0);
  let hasDistinctT60 = false;
  if (finiteT60s.length >= 2) {
    const minT = Math.min(...finiteT60s);
    const maxT = Math.max(...finiteT60s);
    hasDistinctT60 = maxT / Math.max(1e-3, minT) >= 1.5;
  }

  // Determine spectral evolution (for wavetable suggestion)
  const centroidValues = features.centroidTrack.map((c) => c.hz).filter((hz) => hz > 0);
  let spectralMotionRatio = 1;
  if (centroidValues.length >= 8) {
    const q = Math.floor(centroidValues.length * 0.25);
    const early = centroidValues.slice(0, q).reduce((a, b) => a + b, 0) / q;
    const late = centroidValues.slice(-q).reduce((a, b) => a + b, 0) / q;
    if (early > 0 && late > 0) {
      spectralMotionRatio = Math.max(early, late) / Math.min(early, late);
    }
  }

  const noiseDesc = noise.ratio < 0.15 ? 'low noise' : noise.ratio < 0.45 ? 'moderate noise' : 'high noise';

  let suggest: SuggestInfo;

  if (soundClass === 'unpitched-percussive' || onsets.timesSec.length >= 4) {
    suggest = {
      engine: 'sampler',
      reason: `${soundClass} with ${onsets.timesSec.length} onsets, best reproduced from the source sample`,
    };
  } else if (soundClass === 'noise') {
    suggest = {
      engine: 'subtractive',
      reason: `broadband ${noise.color} noise (${Math.round(noise.bandLoHz)}Hz..${Math.round(noise.bandHiHz)}Hz) shaped by filtering`,
    };
  } else if (soundClass === 'mixed') {
    suggest = {
      engine: 'sampler',
      reason: `mixed tonal and noisy content (${noiseDesc}), best captured by sampling`,
    };
  } else if (isInharmonic) {
    suggest = {
      engine: 'additive',
      reason: `pitched, ${partials.length} strong inharmonic partials, ${noiseDesc}`,
    };
  } else if (hasDistinctT60 || partials.length <= 6) {
    suggest = {
      engine: 'additive',
      reason: `pitched, ${partials.length} distinct harmonic partials${hasDistinctT60 ? ' with per-partial decay' : ''}, ${noiseDesc}`,
    };
  } else if (soundClass === 'pitched-sustained' && spectralMotionRatio >= 1.4) {
    suggest = {
      engine: 'wavetable',
      reason: `pitched sustained tone with evolving spectrum across ${partials.length} harmonics`,
    };
  } else {
    suggest = {
      engine: 'subtractive',
      reason: `dense harmonic spectrum (${partials.length} partials) well matched by oscillator and filter`,
    };
  }

  return { soundClass, suggest };
}
