import type { Clip, Instrument, Lane, Pattern, ProjectDoc } from '../../../shared/contract';

export const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;
export const NOTE_NAMES_FLAT = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'] as const;

// Circle-of-fifths flat keys:
// Major flat keys: F(5), Bb(10), Eb(3), Ab(8), Db(1), Gb(6)
// Minor flat keys: D(2), G(7), C(0), F(5), Bb(10), Eb(3)
const FLAT_MAJOR_PCS = new Set([5, 10, 3, 8, 1, 6]);
const FLAT_MINOR_PCS = new Set([2, 7, 0, 5, 10, 3]);

export function usesFlatSpelling(tonicPc: number, mode: 'major' | 'minor'): boolean {
  const pc = ((tonicPc % 12) + 12) % 12;
  return mode === 'major' ? FLAT_MAJOR_PCS.has(pc) : FLAT_MINOR_PCS.has(pc);
}

export function pitchClassName(pc: number, useFlats = false): string {
  const idx = ((pc % 12) + 12) % 12;
  return useFlats ? NOTE_NAMES_FLAT[idx] : NOTE_NAMES[idx];
}

export function midiToNoteName(midi: number, useFlats = false): string {
  const m = Math.max(0, Math.min(127, Math.round(midi)));
  const pc = ((m % 12) + 12) % 12;
  const oct = Math.floor(m / 12) - 1;
  return `${pitchClassName(pc, useFlats)}${oct}`;
}

export interface ExpandedNote {
  laneId: string;
  clipId: string;
  patternId: string;
  pitch: number;
  startBeat: number;
  endBeat: number;
  durBeats: number;
  velocity: number;
  isDrum: boolean;
}

export interface KeyEstimate {
  tonic: string;
  tonicPc: number;
  mode: 'major' | 'minor';
  confidence: number;
  scalePcs: ReadonlySet<number>;
  useFlats: boolean;
  candidates: Array<{ tonic: string; mode: 'major' | 'minor'; confidence: number }>;
}

export type LaneRole = 'bass' | 'lead' | 'pad' | 'chords' | 'drums' | 'perc' | 'texture' | 'fx';

export interface LaneRoleEstimate {
  role: LaneRole;
  uncertain: boolean;
}

// Krumhansl-Schmuckler pitch-class profiles (1990)
const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88] as const;
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17] as const;

const MAJOR_SCALE_OFFSETS = [0, 2, 4, 5, 7, 9, 11] as const;
const MINOR_SCALE_OFFSETS = [0, 2, 3, 5, 7, 8, 10] as const;

const DRUM_NAME_RE = /\b(drum|drums|kit|kick|snare|hat|hihat|clap|cymbal|808|909)\b/i;
const PERC_NAME_RE = /\b(perc|percussion|shaker|conga|bongo|rim|tom|clave|cowbell|tambourine)\b/i;
const BASS_NAME_RE = /\b(bass|sub|808\s*bass)\b/i;
const PAD_NAME_RE = /\b(pad|string|strings|choir|ambient|drone|atmo)\b/i;
const CHORD_NAME_RE = /\b(chord|chords|keys|piano|epiano|organ|rhodes|synth\s*comp)\b/i;
const LEAD_NAME_RE = /\b(lead|melody|bell|pluck|arp|flute|solo|brass)\b/i;
const FX_NAME_RE = /\b(fx|sfx|sweep|riser|noise|impact|downlifter|transition)\b/i;

export function isKitInstrument(inst: Instrument | undefined): boolean {
  if (!inst || inst.engine !== 'sampler') return false;
  const map = inst.params?.map;
  return Boolean(map && typeof map === 'object' && !Array.isArray(map) && Object.keys(map).length > 0);
}

export function isDrumLane(lane: Lane, doc: ProjectDoc): boolean {
  if (lane.kind === 'instrument') {
    const inst = doc.instruments.find((i) => i.id === lane.instrumentId);
    if (isKitInstrument(inst)) return true;
    if (DRUM_NAME_RE.test(lane.name) || (inst && DRUM_NAME_RE.test(inst.name))) return true;
    return false;
  }
  if (DRUM_NAME_RE.test(lane.name)) return true;
  // Check referenced samples on this audio lane
  const laneClips = doc.clips.filter((c) => c.laneId === lane.id && c.source.kind === 'sample');
  for (const clip of laneClips) {
    if (clip.source.kind !== 'sample') continue;
    const sampleId = clip.source.sampleId;
    const smp = doc.samples.find((s) => s.id === sampleId);
    if (smp && (DRUM_NAME_RE.test(smp.name) || smp.tags.some((t) => t === 'drum' || t === 'drums'))) {
      return true;
    }
  }
  return false;
}

/**
 * Expand all pattern clips in the document into absolute-beat note events,
 * honoring clip offsetBeats and loop repetition.
 */
export function expandProjectNotes(
  doc: ProjectDoc,
  opts: { fromBeat?: number; toBeat?: number; laneIds?: ReadonlySet<string> } = {},
): ExpandedNote[] {
  const fromBeat = opts.fromBeat ?? 0;
  const toBeat = opts.toBeat ?? Math.max(1, doc.bars) * (doc.tempo.sig[0] || 4);
  const patternById = new Map<string, Pattern>(doc.patterns.map((p) => [p.id, p]));
  const laneById = new Map<string, Lane>(doc.lanes.map((l) => [l.id, l]));
  const drumLaneCache = new Map<string, boolean>();
  const getIsDrum = (lane: Lane): boolean => {
    let v = drumLaneCache.get(lane.id);
    if (v === undefined) {
      v = isDrumLane(lane, doc);
      drumLaneCache.set(lane.id, v);
    }
    return v;
  };

  const events: ExpandedNote[] = [];

  for (const clip of doc.clips) {
    if (clip.source.kind !== 'pattern') continue;
    const lane = laneById.get(clip.laneId);
    if (!lane) continue;
    if (opts.laneIds && !opts.laneIds.has(lane.id)) continue;

    const pat = patternById.get(clip.source.patternId);
    if (!pat || pat.lengthBeats <= 0 || pat.notes.length === 0) continue;

    const clipStart = clip.startBeat;
    const clipEnd = clip.startBeat + clip.lengthBeats;
    if (clipEnd <= fromBeat || clipStart >= toBeat) continue;

    const patLen = pat.lengthBeats;
    const offset = clip.offsetBeats ?? 0;
    const isDrum = getIsDrum(lane);

    const maxCycles = clip.loop ? Math.ceil((clip.lengthBeats + offset) / patLen) : 1;
    for (let cycle = 0; cycle < maxCycles; cycle++) {
      const cycleBase = cycle * patLen - offset;
      for (const note of pat.notes) {
        const relStart = cycleBase + note.startBeat;
        const relEnd = relStart + note.durBeats;
        if (relEnd <= 0 || relStart >= clip.lengthBeats) continue;

        const absStart = clipStart + Math.max(0, relStart);
        const absEnd = clipStart + Math.min(clip.lengthBeats, relEnd);
        if (absEnd <= fromBeat || absStart >= toBeat) continue;
        if (absEnd <= absStart + 1e-6) continue;

        events.push({
          laneId: lane.id,
          clipId: clip.id,
          patternId: pat.id,
          pitch: note.pitch,
          startBeat: absStart,
          endBeat: absEnd,
          durBeats: absEnd - absStart,
          velocity: note.velocity,
          isDrum,
        });
      }
    }
  }

  events.sort((a, b) => a.startBeat - b.startBeat || a.pitch - b.pitch || a.laneId.localeCompare(b.laneId));
  return events;
}

function pearsonCorrelation(x: readonly number[], y: readonly number[]): number {
  const n = x.length;
  let meanX = 0;
  let meanY = 0;
  for (let i = 0; i < n; i++) {
    meanX += x[i];
    meanY += y[i];
  }
  meanX /= n;
  meanY /= n;

  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < n; i++) {
    const dx = x[i] - meanX;
    const dy = y[i] - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  const denom = Math.sqrt(denX * denY);
  return denom > 1e-12 ? num / denom : 0;
}

/**
 * Estimate musical key from pitch-class histogram using Krumhansl-Schmuckler profiles,
 * with a gentle first-bar / final-bar harmonic anchor to disambiguate relative major/minor pairs.
 */
export function estimateKey(
  notes: readonly ExpandedNote[],
  beatsPerBar = 4,
): KeyEstimate {
  const pitched = notes.filter((n) => !n.isDrum);
  if (pitched.length === 0) {
    return {
      tonic: 'C',
      tonicPc: 0,
      mode: 'major',
      confidence: 0,
      scalePcs: new Set(MAJOR_SCALE_OFFSETS),
      useFlats: false,
      candidates: [
        { tonic: 'C', mode: 'major', confidence: 0 },
        { tonic: 'A', mode: 'minor', confidence: 0 },
      ],
    };
  }

  const hist = new Array<number>(12).fill(0);
  const counts = new Array<number>(12).fill(0);
  let lowestPitch = Infinity;
  for (const n of pitched) {
    const pc = ((Math.round(n.pitch) % 12) + 12) % 12;
    const weight = Math.max(0.1, n.durBeats) * (0.4 + 0.6 * Math.max(0, Math.min(1, n.velocity)));
    hist[pc] += weight;
    counts[pc] += 1;
    lowestPitch = Math.min(lowestPitch, n.pitch);
  }

  // Find opening bar's lowest sounding pitch class and chord root to break relative major/minor ties
  const firstBeat = pitched[0].startBeat;
  const firstBarIndex = Math.floor(firstBeat / beatsPerBar);
  const firstBarStart = firstBarIndex * beatsPerBar;
  const firstBarEnd = firstBarStart + beatsPerBar;
  const firstBarNotes = pitched.filter((n) => n.startBeat < firstBarEnd && n.endBeat > firstBarStart);
  let openingBassPc: number | null = null;
  if (firstBarNotes.length > 0) {
    let minPitch = Infinity;
    for (const n of firstBarNotes) {
      if (n.pitch < minPitch) minPitch = n.pitch;
    }
    openingBassPc = ((Math.round(minPitch) % 12) + 12) % 12;
  }

  // Also check opening chord root if triad exists in first bar
  const firstBarChord = estimateChordForNotes(firstBarNotes);
  const openingRootPc = firstBarChord.rootPc ?? openingBassPc;

  const candidates: Array<{ tonicPc: number; mode: 'major' | 'minor'; score: number; confidence: number }> = [];

  for (let tonic = 0; tonic < 12; tonic++) {
    const rotHist = new Array<number>(12);
    for (let i = 0; i < 12; i++) {
      rotHist[i] = hist[(tonic + i) % 12];
    }

    for (const mode of ['major', 'minor'] as const) {
      const profile = mode === 'major' ? MAJOR_PROFILE : MINOR_PROFILE;
      const r = pearsonCorrelation(rotHist, profile);
      let bonus = 0;
      if (openingRootPc === tonic) {
        if (firstBarChord.quality === 'minor' && mode === 'minor') bonus += 0.12;
        else if (firstBarChord.quality === 'major' && mode === 'major') bonus += 0.12;
        else bonus += 0.06;
      } else if (openingBassPc === tonic) {
        bonus += 0.05;
      }

      const score = r + bonus;
      candidates.push({ tonicPc: tonic, mode, score, confidence: Math.max(0, Math.min(1, Math.round(Math.max(0, r) * 100) / 100)) });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  let best = candidates[0];
  const lowestPc = ((Math.round(lowestPitch) % 12) + 12) % 12;
  const mostFrequentPc = counts.indexOf(Math.max(...counts));
  const tonicMinor = candidates.find((candidate) =>
    candidate.mode === 'minor' && candidate.tonicPc === lowestPc && candidate.tonicPc === mostFrequentPc,
  );
  if (tonicMinor && best.score - tonicMinor.score <= 0.1) best = tonicMinor;

  const offsets = best.mode === 'major' ? MAJOR_SCALE_OFFSETS : MINOR_SCALE_OFFSETS;
  const scalePcs = new Set(offsets.map((o) => (best.tonicPc + o) % 12));
  const useFlats = usesFlatSpelling(best.tonicPc, best.mode);
  const relativeMajor = best.mode === 'minor'
    ? candidates.find((candidate) => candidate.mode === 'major' && candidate.tonicPc === (best.tonicPc + 3) % 12)
    : undefined;
  const runnerUp = relativeMajor ?? candidates.find((candidate) => candidate !== best);
  const printableCandidates = [best, ...(runnerUp ? [runnerUp] : [])]
    .slice(0, 2)
    .map((candidate) => ({
      tonic: pitchClassName(candidate.tonicPc, usesFlatSpelling(candidate.tonicPc, candidate.mode)),
      mode: candidate.mode,
      confidence: candidate.confidence,
    }));

  return {
    tonic: pitchClassName(best.tonicPc, useFlats),
    tonicPc: best.tonicPc,
    mode: best.mode,
    confidence: best.confidence,
    scalePcs,
    useFlats,
    candidates: printableCandidates,
  };
}

interface ChordTemplate {
  suffix: string;
  quality: 'major' | 'minor' | 'other';
  intervals: readonly number[];
}

const CHORD_TEMPLATES: readonly ChordTemplate[] = [
  { suffix: '', quality: 'major', intervals: [0, 4, 7] },
  { suffix: 'm', quality: 'minor', intervals: [0, 3, 7] },
  { suffix: 'dim', quality: 'other', intervals: [0, 3, 6] },
  { suffix: 'aug', quality: 'other', intervals: [0, 4, 8] },
  { suffix: '7', quality: 'major', intervals: [0, 4, 7, 10] },
  { suffix: 'maj7', quality: 'major', intervals: [0, 4, 7, 11] },
  { suffix: 'm7', quality: 'minor', intervals: [0, 3, 7, 10] },
  { suffix: 'sus2', quality: 'other', intervals: [0, 2, 7] },
  { suffix: 'sus4', quality: 'other', intervals: [0, 5, 7] },
  { suffix: '5', quality: 'other', intervals: [0, 7] },
];

function estimateChordForNotes(
  barNotes: readonly ExpandedNote[],
  barStart?: number,
  barEnd?: number,
  useFlats = false,
): { label: string; rootPc: number | null; quality: 'major' | 'minor' | 'other' | null } {
  const pitched = barNotes.filter((n) => !n.isDrum);
  if (pitched.length === 0) {
    return { label: '-', rootPc: null, quality: null };
  }

  const pcWeights = new Array<number>(12).fill(0);
  let totalWeight = 0;
  let minPitch = Infinity;
  let bassPc = 0;

  for (const n of pitched) {
    const start = barStart !== undefined ? Math.max(barStart, n.startBeat) : n.startBeat;
    const end = barEnd !== undefined ? Math.min(barEnd, n.endBeat) : n.endBeat;
    const dur = Math.max(0.05, end - start);
    const w = dur * (0.4 + 0.6 * Math.max(0, Math.min(1, n.velocity)));
    const pc = ((Math.round(n.pitch) % 12) + 12) % 12;
    pcWeights[pc] += w;
    totalWeight += w;
    if (n.pitch < minPitch) {
      minPitch = n.pitch;
      bassPc = pc;
    }
  }

  if (totalWeight <= 1e-9) {
    return { label: '-', rootPc: null, quality: null };
  }

  const distinctPcs = pcWeights.filter((w) => w > totalWeight * 0.04).length;
  if (distinctPcs < 2) {
    return { label: '?', rootPc: null, quality: null };
  }

  let bestScore = -Infinity;
  let bestLabel = '?';
  let bestRootPc: number | null = null;
  let bestQuality: 'major' | 'minor' | 'other' | null = null;

  for (let root = 0; root < 12; root++) {
    for (const tpl of CHORD_TEMPLATES) {
      let inChordWeight = 0;
      let presentCount = 0;
      for (const iv of tpl.intervals) {
        const w = pcWeights[(root + iv) % 12];
        if (w > 0) {
          inChordWeight += w;
          presentCount++;
        }
      }
      if (presentCount < 2) continue;

      const coverage = inChordWeight / totalWeight; // fraction of bar note weight inside chord
      const completeness = presentCount / tpl.intervals.length; // fraction of chord tones present
      const bassBonus = bassPc === root ? 0.14 : 0;
      // Prefer triads over 7ths/5ths when coverage is equal
      const complexityPenalty = tpl.intervals.length === 3 ? 0 : tpl.intervals.length === 4 ? 0.04 : 0.08;
      const susPenalty = tpl.suffix.startsWith('sus') ? 0.03 : 0;

      const score = coverage * 0.72 + completeness * 0.28 + bassBonus - complexityPenalty - susPenalty;
      if (score > bestScore) {
        bestScore = score;
        bestLabel = `${pitchClassName(root, useFlats)}${tpl.suffix}`;
        bestRootPc = root;
        bestQuality = tpl.quality;
      }
    }
  }

  if (bestScore < 0.62) {
    return { label: '?', rootPc: null, quality: null };
  }
  return { label: bestLabel, rootPc: bestRootPc, quality: bestQuality };
}

/**
 * Estimate chord symbol per bar (1-based bars startBar..endBar inclusive).
 */
export function estimateChordsPerBar(
  notes: readonly ExpandedNote[],
  startBar: number,
  endBar: number,
  beatsPerBar: number,
  useFlats = false,
): Array<{ bar: number; chord: string }> {
  const result: Array<{ bar: number; chord: string }> = [];
  for (let bar = startBar; bar <= endBar; bar++) {
    const bStart = (bar - 1) * beatsPerBar;
    const bEnd = bar * beatsPerBar;
    const barNotes = notes.filter((n) => !n.isDrum && n.startBeat < bEnd && n.endBeat > bStart);
    const est = estimateChordForNotes(barNotes, bStart, bEnd, useFlats);
    result.push({ bar, chord: est.label });
  }
  return result;
}

/**
 * Infer a lane's musical role from its instrument, samples, and note statistics.
 */
export function inferLaneRole(
  lane: Lane,
  doc: ProjectDoc,
  laneNotes: readonly ExpandedNote[],
  totalBars: number,
): LaneRoleEstimate {
  const inst = lane.kind === 'instrument' ? doc.instruments.find((i) => i.id === lane.instrumentId) : undefined;
  const labelText = `${lane.name} ${inst?.name ?? ''}`;

  if (isKitInstrument(inst) || DRUM_NAME_RE.test(labelText)) {
    return { role: 'drums', uncertain: false };
  }
  if (PERC_NAME_RE.test(labelText)) {
    return { role: 'perc', uncertain: false };
  }
  if (FX_NAME_RE.test(labelText)) {
    return { role: 'fx', uncertain: false };
  }

  if (lane.kind === 'audio') {
    const clips = doc.clips.filter((c) => c.laneId === lane.id && c.source.kind === 'sample');
    const sampleTags = new Set<string>();
    let sampleNames = '';
    for (const c of clips) {
      if (c.source.kind !== 'sample') continue;
      const sampleId = c.source.sampleId;
      const s = doc.samples.find((item) => item.id === sampleId);
      if (s) {
        sampleNames += ` ${s.name}`;
        for (const t of s.tags) sampleTags.add(t.toLowerCase());
      }
    }
    const audioText = `${lane.name} ${sampleNames}`;
    if (sampleTags.has('drum') || sampleTags.has('drums') || DRUM_NAME_RE.test(audioText)) {
      return { role: 'drums', uncertain: false };
    }
    if (sampleTags.has('perc') || PERC_NAME_RE.test(audioText)) {
      return { role: 'perc', uncertain: false };
    }
    if (sampleTags.has('fx') || FX_NAME_RE.test(audioText)) {
      return { role: 'fx', uncertain: false };
    }
    if (sampleTags.has('bass') || BASS_NAME_RE.test(audioText)) {
      return { role: 'bass', uncertain: false };
    }
    return { role: 'texture', uncertain: true };
  }

  // Instrument lane (pitched)
  if (laneNotes.length === 0) {
    if (BASS_NAME_RE.test(labelText)) return { role: 'bass', uncertain: true };
    if (PAD_NAME_RE.test(labelText)) return { role: 'pad', uncertain: true };
    if (CHORD_NAME_RE.test(labelText)) return { role: 'chords', uncertain: true };
    if (LEAD_NAME_RE.test(labelText)) return { role: 'lead', uncertain: true };
    return { role: 'lead', uncertain: true };
  }

  const pitches = laneNotes.map((n) => n.pitch).sort((a, b) => a - b);
  const medianPitch = pitches[pitches.length >>> 1];
  const avgDur = laneNotes.reduce((s, n) => s + n.durBeats, 0) / laneNotes.length;
  const density = totalBars > 0 ? laneNotes.length / totalBars : 0;

  // Estimate average simultaneous polyphony at each note onset
  let polySum = 0;
  for (const n of laneNotes) {
    let active = 0;
    const t = n.startBeat + 1e-4;
    for (const o of laneNotes) {
      if (o.startBeat <= t && o.endBeat > t) active++;
    }
    polySum += active;
  }
  const avgPoly = polySum / laneNotes.length;

  if (medianPitch <= 50 && avgPoly < 1.8) {
    return { role: 'bass', uncertain: false };
  }
  if (avgPoly >= 2.2) {
    if (avgDur >= 2.5 || PAD_NAME_RE.test(labelText)) {
      return { role: 'pad', uncertain: false };
    }
    return { role: 'chords', uncertain: false };
  }
  if (avgDur >= 3.0 && density <= 1.2) {
    return { role: 'pad', uncertain: !PAD_NAME_RE.test(labelText) };
  }
  if (BASS_NAME_RE.test(labelText) && medianPitch <= 55) {
    return { role: 'bass', uncertain: false };
  }
  if (medianPitch >= 52 && avgPoly < 2.2) {
    return { role: 'lead', uncertain: false };
  }
  return { role: 'lead', uncertain: true };
}

/**
 * Primary source id (insId or smpId) for a lane.
 */
export function primaryLaneSource(lane: Lane, doc: ProjectDoc): string {
  if (lane.kind === 'instrument' && lane.instrumentId) return lane.instrumentId;
  const laneClips = doc.clips.filter((c) => c.laneId === lane.id);
  for (const c of laneClips) {
    if (c.source.kind === 'sample') return c.source.sampleId;
    if (c.source.kind === 'pattern') {
      const patternId = c.source.patternId;
      const pat = doc.patterns.find((p) => p.id === patternId);
      if (pat?.instrumentId) return pat.instrumentId;
    }
  }
  return 'none';
}

/**
 * Build the bar-grid string for one lane over [startBar..endBar] inclusive.
 * Resolution: beatsPerChar = 1 (default: 1 char = 1 beat) or beatsPerBar (1 char = 1 bar).
 */
export function buildLaneGridLine(
  lane: Lane,
  role: LaneRole,
  doc: ProjectDoc,
  laneNotes: readonly ExpandedNote[],
  startBar: number,
  endBar: number,
  beatsPerBar: number,
  beatsPerChar = 1,
): string {
  const laneClips: Clip[] = doc.clips.filter((c) => c.laneId === lane.id);
  const isPercLike = role === 'drums' || role === 'perc';
  const cellsPerBar = Math.max(1, Math.round(beatsPerBar / beatsPerChar));

  const barStrings: string[] = [];
  for (let bar = startBar; bar <= endBar; bar++) {
    let barChars = '';
    const barStartBeat = (bar - 1) * beatsPerBar;

    for (let c = 0; c < cellsPerBar; c++) {
      const cellStart = barStartBeat + c * beatsPerChar;
      const cellEnd = cellStart + beatsPerChar;

      if (lane.kind === 'instrument') {
        let onsets = 0;
        let sustained = false;
        for (const n of laneNotes) {
          if (n.startBeat >= cellStart - 1e-6 && n.startBeat < cellEnd - 1e-6) {
            onsets++;
          } else if (n.startBeat < cellStart - 1e-6 && n.endBeat > cellStart + 1e-6) {
            sustained = true;
          }
        }
        if (onsets > 0) {
          if (isPercLike) {
            barChars += 'x';
          } else if (onsets / beatsPerChar >= 4) {
            barChars += 'O';
          } else {
            barChars += 'o';
          }
        } else if (sustained) {
          barChars += '-';
        } else {
          barChars += '.';
        }
      } else {
        // Audio lane
        let hasStart = false;
        let hasBody = false;
        for (const clip of laneClips) {
          const cs = clip.startBeat;
          const ce = clip.startBeat + clip.lengthBeats;
          if (cs >= cellStart - 1e-6 && cs < cellEnd - 1e-6) {
            hasStart = true;
          } else if (cs < cellEnd - 1e-6 && ce > cellStart + 1e-6) {
            hasBody = true;
          }
        }
        if (hasStart) {
          barChars += isPercLike ? 'x' : 'o';
        } else if (hasBody) {
          barChars += isPercLike ? 'x' : '-';
        } else {
          barChars += '.';
        }
      }
    }
    barStrings.push(barChars);
  }

  return `|${barStrings.join('|')}|`;
}

/**
 * Build melody contour tokens per bar (top voice, 1 token per beat, `r` for rest).
 */
export function buildLaneMelodyLine(
  laneNotes: readonly ExpandedNote[],
  startBar: number,
  endBar: number,
  beatsPerBar: number,
): string {
  const barParts: string[] = [];
  for (let bar = startBar; bar <= endBar; bar++) {
    const barStart = (bar - 1) * beatsPerBar;
    const beatTokens: string[] = [];
    for (let b = 0; b < beatsPerBar; b++) {
      const cellStart = barStart + b;
      const cellEnd = cellStart + 1;
      // Prefer highest note starting in this beat, else highest note sustaining at cellStart
      let topOnset = -1;
      let topSustain = -1;
      for (const n of laneNotes) {
        if (n.startBeat >= cellStart - 1e-6 && n.startBeat < cellEnd - 1e-6) {
          if (n.pitch > topOnset) topOnset = n.pitch;
        } else if (n.startBeat < cellStart - 1e-6 && n.endBeat > cellStart + 1e-6) {
          if (n.pitch > topSustain) topSustain = n.pitch;
        }
      }
      const chosen = topOnset >= 0 ? topOnset : topSustain;
      beatTokens.push(chosen >= 0 ? midiToNoteName(chosen) : 'r');
    }
    barParts.push(`${bar}:${beatTokens.join(',')}`);
  }
  return barParts.join(' ');
}
