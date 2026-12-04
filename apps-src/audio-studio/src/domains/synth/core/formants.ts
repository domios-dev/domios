/**
 * Textbook acoustic phonetics formant targets (Peterson & Barney 1952 / Klatt 1980 public-domain values)
 * and syllable-to-formant-trajectory compiler for the `voice` formant/talkbox synth.
 * Pure TypeScript, deterministic, browser/AudioWorklet-safe.
 */

import { isVowelPhoneme, type Phoneme, type VowelPhoneme } from './phonemes';

export interface FormantFrame {
  /** Center frequencies for F1..F4 in Hz. */
  f: readonly [number, number, number, number];
  /** -3 dB bandwidths for F1..F4 in Hz. */
  bw: readonly [number, number, number, number];
  /** Relative linear resonator gains for F1..F4. */
  amp: readonly [number, number, number, number];
  /** Voiced carrier mix (0..1). */
  voicing: number;
  /** Consonant noise mix (0..1). */
  noise: number;
  /** Bandpass center frequency for consonant frication/burst noise (Hz). */
  noiseHz: number;
  /** Bandpass Q for consonant noise. */
  noiseQ: number;
}

/**
 * Textbook adult-neutral monophthong vowel formant targets (F1..F4, Hz).
 * Public-domain acoustic measurements used as first-principles filter targets.
 */
export const VOWEL_FORMANTS: Readonly<Record<Exclude<VowelPhoneme, 'EY' | 'AY' | 'OY' | 'AW' | 'OW'>, FormantFrame>> = {
  IY: { f: [270, 2290, 3010, 3500], bw: [55, 90, 120, 180], amp: [1.0, 0.95, 0.45, 0.22], voicing: 1.0, noise: 0.0, noiseHz: 3500, noiseQ: 2.0 },
  IH: { f: [390, 1990, 2550, 3500], bw: [60, 95, 120, 180], amp: [1.0, 0.90, 0.42, 0.20], voicing: 1.0, noise: 0.0, noiseHz: 3200, noiseQ: 2.0 },
  EH: { f: [530, 1840, 2480, 3500], bw: [65, 100, 125, 180], amp: [1.0, 0.90, 0.40, 0.20], voicing: 1.0, noise: 0.0, noiseHz: 3000, noiseQ: 2.0 },
  AE: { f: [660, 1720, 2410, 3500], bw: [70, 105, 130, 180], amp: [1.0, 0.88, 0.38, 0.20], voicing: 1.0, noise: 0.0, noiseHz: 2800, noiseQ: 2.0 },
  AA: { f: [730, 1090, 2440, 3400], bw: [75, 95, 130, 180], amp: [1.0, 0.85, 0.35, 0.18], voicing: 1.0, noise: 0.0, noiseHz: 2500, noiseQ: 2.0 },
  AO: { f: [570, 840, 2410, 3300], bw: [68, 85, 125, 180], amp: [1.0, 0.85, 0.32, 0.16], voicing: 1.0, noise: 0.0, noiseHz: 2400, noiseQ: 2.0 },
  UH: { f: [440, 1020, 2240, 3300], bw: [65, 90, 125, 180], amp: [1.0, 0.82, 0.32, 0.16], voicing: 1.0, noise: 0.0, noiseHz: 2400, noiseQ: 2.0 },
  UW: { f: [300, 870, 2240, 3300], bw: [58, 80, 120, 180], amp: [1.0, 0.85, 0.30, 0.15], voicing: 1.0, noise: 0.0, noiseHz: 2400, noiseQ: 2.0 },
  AH: { f: [640, 1190, 2390, 3400], bw: [70, 95, 125, 180], amp: [1.0, 0.86, 0.36, 0.18], voicing: 1.0, noise: 0.0, noiseHz: 2600, noiseQ: 2.0 },
  ER: { f: [490, 1350, 1690, 3300], bw: [65, 95, 115, 180], amp: [1.0, 0.85, 0.55, 0.18], voicing: 1.0, noise: 0.0, noiseHz: 2600, noiseQ: 2.0 },
};

/** Diphthong onset -> offglide vowel pairs. */
export const DIPHTHONG_TARGETS: Readonly<
  Record<'EY' | 'AY' | 'OY' | 'AW' | 'OW', readonly [keyof typeof VOWEL_FORMANTS, keyof typeof VOWEL_FORMANTS]>
> = {
  EY: ['EH', 'IY'],
  AY: ['AA', 'IY'],
  OY: ['AO', 'IY'],
  AW: ['AA', 'UW'],
  OW: ['AO', 'UW'],
};

interface ConsonantSpec {
  frame: FormantFrame;
  /** Natural duration in seconds when used as an onset or coda. */
  onsetSec: number;
  codaSec: number;
}

const CONSONANT_SPECS: Readonly<Record<Exclude<Phoneme, VowelPhoneme>, ConsonantSpec>> = {
  // Voiceless stops (brief burst)
  P: { frame: { f: [300, 900, 2200, 3300], bw: [120, 180, 220, 250], amp: [0.3, 0.25, 0.15, 0.1], voicing: 0.08, noise: 0.70, noiseHz: 1400, noiseQ: 1.4 }, onsetSec: 0.024, codaSec: 0.028 },
  T: { frame: { f: [300, 1800, 2700, 3600], bw: [120, 180, 220, 250], amp: [0.25, 0.3, 0.25, 0.15], voicing: 0.05, noise: 0.85, noiseHz: 3900, noiseQ: 1.8 }, onsetSec: 0.026, codaSec: 0.032 },
  K: { frame: { f: [300, 1600, 2400, 3400], bw: [120, 180, 220, 250], amp: [0.25, 0.3, 0.2, 0.12], voicing: 0.05, noise: 0.80, noiseHz: 2400, noiseQ: 1.8 }, onsetSec: 0.026, codaSec: 0.032 },

  // Voiced stops (low voice bar + soft burst)
  B: { frame: { f: [250, 850, 2200, 3300], bw: [90, 140, 200, 240], amp: [0.7, 0.3, 0.15, 0.1], voicing: 0.55, noise: 0.30, noiseHz: 1200, noiseQ: 1.4 }, onsetSec: 0.026, codaSec: 0.028 },
  D: { frame: { f: [260, 1750, 2650, 3500], bw: [90, 140, 200, 240], amp: [0.7, 0.35, 0.2, 0.1], voicing: 0.55, noise: 0.35, noiseHz: 3200, noiseQ: 1.6 }, onsetSec: 0.026, codaSec: 0.028 },
  G: { frame: { f: [260, 1550, 2350, 3400], bw: [90, 140, 200, 240], amp: [0.7, 0.35, 0.2, 0.1], voicing: 0.55, noise: 0.30, noiseHz: 2200, noiseQ: 1.6 }, onsetSec: 0.026, codaSec: 0.028 },

  // Voiceless fricatives
  F: { frame: { f: [350, 1100, 2300, 3400], bw: [140, 200, 240, 260], amp: [0.2, 0.2, 0.15, 0.1], voicing: 0.05, noise: 0.72, noiseHz: 4600, noiseQ: 1.2 }, onsetSec: 0.038, codaSec: 0.045 },
  TH: { frame: { f: [350, 1500, 2500, 3500], bw: [140, 200, 240, 260], amp: [0.2, 0.2, 0.15, 0.1], voicing: 0.05, noise: 0.68, noiseHz: 5000, noiseQ: 1.3 }, onsetSec: 0.036, codaSec: 0.042 },
  S: { frame: { f: [320, 1700, 2600, 3600], bw: [140, 200, 240, 260], amp: [0.15, 0.2, 0.2, 0.15], voicing: 0.04, noise: 0.95, noiseHz: 6200, noiseQ: 2.2 }, onsetSec: 0.042, codaSec: 0.050 },
  SH: { frame: { f: [320, 1900, 2600, 3500], bw: [130, 190, 220, 250], amp: [0.18, 0.25, 0.22, 0.15], voicing: 0.04, noise: 0.90, noiseHz: 2900, noiseQ: 2.0 }, onsetSec: 0.044, codaSec: 0.050 },
  HH: { frame: { f: [500, 1500, 2500, 3500], bw: [120, 180, 220, 260], amp: [0.4, 0.35, 0.2, 0.1], voicing: 0.25, noise: 0.55, noiseHz: 2200, noiseQ: 1.0 }, onsetSec: 0.032, codaSec: 0.030 },

  // Voiced fricatives
  V: { frame: { f: [300, 1100, 2300, 3400], bw: [90, 140, 200, 240], amp: [0.75, 0.4, 0.2, 0.1], voicing: 0.65, noise: 0.45, noiseHz: 4200, noiseQ: 1.4 }, onsetSec: 0.034, codaSec: 0.040 },
  DH: { frame: { f: [320, 1500, 2500, 3500], bw: [90, 140, 200, 240], amp: [0.75, 0.45, 0.22, 0.1], voicing: 0.65, noise: 0.40, noiseHz: 4400, noiseQ: 1.4 }, onsetSec: 0.032, codaSec: 0.038 },
  Z: { frame: { f: [300, 1650, 2600, 3600], bw: [90, 140, 200, 240], amp: [0.7, 0.45, 0.25, 0.15], voicing: 0.65, noise: 0.65, noiseHz: 5800, noiseQ: 2.0 }, onsetSec: 0.038, codaSec: 0.045 },
  ZH: { frame: { f: [300, 1850, 2600, 3500], bw: [90, 140, 200, 240], amp: [0.7, 0.48, 0.25, 0.15], voicing: 0.65, noise: 0.62, noiseHz: 2800, noiseQ: 1.8 }, onsetSec: 0.038, codaSec: 0.045 },

  // Affricates
  CH: { frame: { f: [300, 1900, 2600, 3500], bw: [120, 180, 220, 250], amp: [0.2, 0.25, 0.2, 0.12], voicing: 0.05, noise: 0.92, noiseHz: 3100, noiseQ: 2.0 }, onsetSec: 0.040, codaSec: 0.045 },
  JH: { frame: { f: [280, 1850, 2600, 3500], bw: [95, 150, 200, 240], amp: [0.65, 0.45, 0.25, 0.12], voicing: 0.55, noise: 0.60, noiseHz: 2900, noiseQ: 1.8 }, onsetSec: 0.038, codaSec: 0.042 },

  // Nasals (strong low nasal murmur, damped upper formants)
  M: { frame: { f: [250, 1000, 2200, 3300], bw: [70, 140, 200, 240], amp: [0.90, 0.30, 0.15, 0.08], voicing: 0.85, noise: 0.0, noiseHz: 2000, noiseQ: 1.5 }, onsetSec: 0.036, codaSec: 0.045 },
  N: { frame: { f: [260, 1450, 2400, 3300], bw: [70, 140, 200, 240], amp: [0.90, 0.35, 0.18, 0.08], voicing: 0.85, noise: 0.0, noiseHz: 2400, noiseQ: 1.5 }, onsetSec: 0.034, codaSec: 0.045 },
  NG: { frame: { f: [260, 1200, 2200, 3200], bw: [70, 140, 200, 240], amp: [0.90, 0.32, 0.15, 0.08], voicing: 0.85, noise: 0.0, noiseHz: 2200, noiseQ: 1.5 }, onsetSec: 0.034, codaSec: 0.045 },

  // Liquids & glides (fully voiced smooth formant transitions)
  L: { frame: { f: [360, 1050, 2650, 3400], bw: [65, 110, 150, 200], amp: [0.95, 0.65, 0.30, 0.15], voicing: 0.95, noise: 0.0, noiseHz: 2500, noiseQ: 1.5 }, onsetSec: 0.034, codaSec: 0.040 },
  R: { frame: { f: [420, 1300, 1650, 3300], bw: [70, 110, 130, 190], amp: [0.95, 0.70, 0.50, 0.15], voicing: 0.95, noise: 0.0, noiseHz: 2400, noiseQ: 1.5 }, onsetSec: 0.034, codaSec: 0.045 },
  W: { frame: { f: [300, 620, 2200, 3300], bw: [65, 95, 140, 200], amp: [0.95, 0.65, 0.25, 0.12], voicing: 0.95, noise: 0.0, noiseHz: 2000, noiseQ: 1.5 }, onsetSec: 0.034, codaSec: 0.030 },
  Y: { frame: { f: [270, 2250, 3000, 3500], bw: [60, 95, 130, 190], amp: [0.95, 0.80, 0.40, 0.18], voicing: 0.95, noise: 0.0, noiseHz: 3200, noiseQ: 1.5 }, onsetSec: 0.034, codaSec: 0.030 },
};

export interface TimedFormantSegment {
  /** Start time in seconds relative to note-on. */
  startSec: number;
  frame: FormantFrame;
}

/**
 * Look up the primary (nucleus onset) vowel formant frame for a vowel phoneme.
 */
export function getVowelStartFrame(v: VowelPhoneme): FormantFrame {
  if (v in DIPHTHONG_TARGETS) {
    const [startKey] = DIPHTHONG_TARGETS[v as keyof typeof DIPHTHONG_TARGETS];
    return VOWEL_FORMANTS[startKey];
  }
  return VOWEL_FORMANTS[v as keyof typeof VOWEL_FORMANTS];
}

/**
 * Look up the final (sustained/offglide) vowel formant frame for a vowel phoneme.
 * Used when holding a vowel across a `-` continuation note or gliding to the next note.
 */
export function getVowelEndFrame(v: VowelPhoneme): FormantFrame {
  if (v in DIPHTHONG_TARGETS) {
    const [, endKey] = DIPHTHONG_TARGETS[v as keyof typeof DIPHTHONG_TARGETS];
    return VOWEL_FORMANTS[endKey];
  }
  return VOWEL_FORMANTS[v as keyof typeof VOWEL_FORMANTS];
}

/**
 * Return the final vowel formant frame for a phoneme sequence (for `-` holds and smooth cross-note glides).
 */
export function getFinalVowelFrame(phonemes: readonly Phoneme[]): FormantFrame {
  for (let i = phonemes.length - 1; i >= 0; i--) {
    const p = phonemes[i];
    if (isVowelPhoneme(p)) {
      return getVowelEndFrame(p);
    }
  }
  return VOWEL_FORMANTS.AA;
}

/**
 * Return the primary (onset) vowel formant frame for a phoneme sequence.
 */
export function getPrimaryVowelFrame(phonemes: readonly Phoneme[]): FormantFrame {
  for (let i = 0; i < phonemes.length; i++) {
    const p = phonemes[i];
    if (isVowelPhoneme(p)) {
      return getVowelStartFrame(p);
    }
  }
  return VOWEL_FORMANTS.AA;
}

/**
 * Compile a syllable's phoneme list into a deterministic timeline of FormantFrames.
 *
 * Timing rules:
 * - Onset consonants occupy brief natural durations, capped collectively to <= 28% of note duration
 *   (when `durSec` is known) so the vowel nucleus dominates the body of the note.
 * - Monophthongs hold their target throughout the vowel body; diphthongs transition smoothly
 *   to their offglide in the last ~40% of the vowel body.
 * - Coda consonants (if `durSec` is known and >= 120 ms) appear cleanly in the final ~15–20%
 *   of the note so the steady-state middle of the note always reflects the vowel's true F1/F2.
 */
export function compileSyllableTrajectory(
  phonemes: readonly Phoneme[],
  durSec?: number,
): TimedFormantSegment[] {
  if (phonemes.length === 0) {
    return [{ startSec: 0, frame: VOWEL_FORMANTS.AA }];
  }

  let vowelIdx = phonemes.findIndex(isVowelPhoneme);
  if (vowelIdx < 0) {
    return [{ startSec: 0, frame: VOWEL_FORMANTS.AA }];
  }

  const onset = phonemes.slice(0, vowelIdx) as Array<Exclude<Phoneme, VowelPhoneme>>;
  const vowel = phonemes[vowelIdx] as VowelPhoneme;
  const coda = phonemes.slice(vowelIdx + 1).filter((p): p is Exclude<Phoneme, VowelPhoneme> => !isVowelPhoneme(p));

  const effectiveDur = typeof durSec === 'number' && Number.isFinite(durSec) && durSec > 0 ? durSec : 0.4;

  // Compute onset durations, capped to 25% of note duration so vowel nucleus is clear
  let rawOnsetTotal = 0;
  const onsetDurs = onset.map((c) => {
    const d = CONSONANT_SPECS[c].onsetSec;
    rawOnsetTotal += d;
    return d;
  });
  const maxOnsetTotal = Math.min(0.11, effectiveDur * 0.25);
  const onsetScale = rawOnsetTotal > maxOnsetTotal && rawOnsetTotal > 0 ? maxOnsetTotal / rawOnsetTotal : 1.0;

  // Compute coda durations (only when durSec is explicitly provided and note is long enough)
  const hasExplicitDur = typeof durSec === 'number' && Number.isFinite(durSec) && durSec >= 0.14;
  let rawCodaTotal = 0;
  const codaDurs = hasExplicitDur
    ? coda.map((c) => {
        const d = CONSONANT_SPECS[c].codaSec;
        rawCodaTotal += d;
        return d;
      })
    : [];
  const maxCodaTotal = Math.min(0.08, effectiveDur * 0.18);
  const codaScale = rawCodaTotal > maxCodaTotal && rawCodaTotal > 0 ? maxCodaTotal / rawCodaTotal : 1.0;

  const segments: TimedFormantSegment[] = [];
  let t = 0;

  for (let i = 0; i < onset.length; i++) {
    segments.push({ startSec: t, frame: CONSONANT_SPECS[onset[i]].frame });
    t += onsetDurs[i] * onsetScale;
  }

  const vowelStart = t;
  const codaTotal = rawCodaTotal * codaScale;
  const vowelEnd = Math.max(vowelStart + 0.05, effectiveDur - codaTotal);

  if (vowel in DIPHTHONG_TARGETS) {
    const [startKey, endKey] = DIPHTHONG_TARGETS[vowel as keyof typeof DIPHTHONG_TARGETS];
    segments.push({ startSec: vowelStart, frame: VOWEL_FORMANTS[startKey] });
    const glideStart = vowelStart + (vowelEnd - vowelStart) * 0.55;
    segments.push({ startSec: glideStart, frame: VOWEL_FORMANTS[endKey] });
  } else {
    segments.push({ startSec: vowelStart, frame: VOWEL_FORMANTS[vowel as keyof typeof VOWEL_FORMANTS] });
  }

  if (hasExplicitDur && coda.length > 0) {
    let ct = vowelEnd;
    for (let i = 0; i < coda.length; i++) {
      segments.push({ startSec: ct, frame: CONSONANT_SPECS[coda[i]].frame });
      ct += codaDurs[i] * codaScale;
    }
  }

  return segments;
}
