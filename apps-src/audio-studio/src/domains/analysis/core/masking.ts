import type { OctaveBand } from './types';

export const MASKING_DOMINANT_WITHIN_DB = 6.0;
export const MASKING_DOMINANT_MIN_DB = -48.0;
/** Dominant bands overlapping strictly within < 3.0 dB (after 0.1 dB rounding) trigger masking. */
export const MASKING_OVERLAP_THRESHOLD_DB = 3.0;
export const MASKING_ACTIVE_STEM_PEAK_DBFS = -55.0;

export interface StemMaskingInput {
  laneId: string;
  stem: string;
  peakDbfs?: number;
  bands: readonly OctaveBand[];
}

export interface MaskingOverlap {
  band: string;
  stems: [string, string];
  laneIds: [string, string];
  dbA: number;
  dbB: number;
  diffDb: number;
}

export function roundMaskingDb(db: number): number {
  if (!Number.isFinite(db)) return -96;
  const r = Math.round(db * 10) / 10;
  return Object.is(r, -0) ? 0 : r;
}

export function findDominantOctaveBands(bands: readonly OctaveBand[]): OctaveBand[] {
  if (bands.length === 0) return [];
  let maxDb = -Infinity;
  for (const b of bands) {
    if (b.db > maxDb) maxDb = b.db;
  }
  if (maxDb < MASKING_DOMINANT_MIN_DB) return [];
  return bands.filter(
    (b) => b.db >= maxDb - MASKING_DOMINANT_WITHIN_DB && b.db >= MASKING_DOMINANT_MIN_DB,
  );
}

/**
 * Shared masking rule used by both `aus describe` and `aus listen`:
 * active stems whose dominant octave bands overlap within strictly `< 3.0 dB`
 * (using identical 0.1 dB rounding).
 */
export function detectStemMasking(stems: readonly StemMaskingInput[]): MaskingOverlap[] {
  const dominantByStem: Array<{
    laneId: string;
    stem: string;
    bands: Map<string, number>;
  }> = [];

  for (const s of stems) {
    if (s.peakDbfs !== undefined && s.peakDbfs <= MASKING_ACTIVE_STEM_PEAK_DBFS) {
      continue;
    }
    const domBands = findDominantOctaveBands(s.bands);
    if (domBands.length === 0) continue;
    const domMap = new Map<string, number>();
    for (const b of domBands) {
      domMap.set(b.label, b.db);
    }
    dominantByStem.push({ laneId: s.laneId, stem: s.stem, bands: domMap });
  }

  const overlaps: MaskingOverlap[] = [];
  for (let i = 0; i < dominantByStem.length; i += 1) {
    for (let j = i + 1; j < dominantByStem.length; j += 1) {
      const a = dominantByStem[i];
      const b = dominantByStem[j];
      for (const [bandLabel, rawDbA] of a.bands.entries()) {
        const rawDbB = b.bands.get(bandLabel);
        if (rawDbB === undefined) continue;
        const dbA = roundMaskingDb(rawDbA);
        const dbB = roundMaskingDb(rawDbB);
        const diffDb = roundMaskingDb(Math.abs(dbA - dbB));
        if (diffDb < MASKING_OVERLAP_THRESHOLD_DB) {
          overlaps.push({
            band: bandLabel,
            stems: [a.stem, b.stem],
            laneIds: [a.laneId, b.laneId],
            dbA,
            dbB,
            diffDb,
          });
        }
      }
    }
  }

  return overlaps;
}
