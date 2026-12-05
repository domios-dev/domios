/**
 * Pure DSP math & musical pitch utilities (no DOM/Node APIs).
 */

export const BLOCK_SIZE = 128;

export function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

export function midiToHz(pitch: number): number {
  return 440.0 * Math.pow(2.0, (pitch - 69.0) / 12.0);
}

export function dbToGain(db: number): number {
  if (db <= -120) return 0;
  return Math.pow(10.0, db / 20.0);
}

export function centsToRatio(cents: number): number {
  return Math.pow(2.0, cents / 1200.0);
}

export function semitonesToRatio(semitones: number): number {
  return Math.pow(2.0, semitones / 12.0);
}

const NOTE_NAMES_SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;

const NOTE_LETTER_TO_SEMITONE: Record<string, number> = {
  C: 0,
  D: 2,
  E: 4,
  F: 5,
  G: 7,
  A: 9,
  B: 11,
};

/**
 * Parse scientific pitch (C4 = 60, C#4, Db4) or MIDI form (m60).
 * Range: C-1 (0) .. G9 (127). Returns null if invalid or out of MIDI range.
 */
export function parsePitch(input: string): number | null {
  const s = input.trim();
  if (!s) return null;
  const midiMatch = /^[mM](\d+)$/.exec(s);
  if (midiMatch) {
    const n = Number(midiMatch[1]);
    return Number.isInteger(n) && n >= 0 && n <= 127 ? n : null;
  }
  const match = /^([A-Ga-g])([#b]?)(-?\d+)$/.exec(s);
  if (!match) return null;
  const letter = match[1].toUpperCase();
  const accidental = match[2];
  const octave = Number(match[3]);
  if (!Number.isInteger(octave)) return null;
  let semi = NOTE_LETTER_TO_SEMITONE[letter];
  if (semi === undefined) return null;
  if (accidental === '#') semi += 1;
  else if (accidental === 'b') semi -= 1;
  const midi = (octave + 1) * 12 + semi;
  return midi >= 0 && midi <= 127 ? midi : null;
}

/** Format a MIDI note (0..127) to canonical sharp pitch name (C4 = 60). */
export function formatPitch(midi: number): string {
  const clamped = Math.round(clamp(midi, 0, 127));
  const semi = ((clamped % 12) + 12) % 12;
  const octave = Math.floor(clamped / 12) - 1;
  return `${NOTE_NAMES_SHARP[semi]}${octave}`;
}

export interface WaveScan {
  start: number;
  end: number;
  time: number;
}

/** Parse wave.scan string ("start=0 end=1 time=1s") or object into numeric fields. */
export function parseWaveScan(val: unknown): WaveScan | null {
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    const o = val as Record<string, unknown>;
    if (typeof o.start === 'number' && typeof o.end === 'number' && typeof o.time === 'number') {
      if (o.start >= 0 && o.start <= 1 && o.end >= 0 && o.end <= 1 && o.time >= 0) {
        return { start: o.start, end: o.end, time: o.time };
      }
    }
    return null;
  }
  if (typeof val !== 'string') return null;
  const tokens = val.trim().split(/\s+/).filter(Boolean);
  let start: number | undefined;
  let end: number | undefined;
  let time: number | undefined;
  for (const tok of tokens) {
    const eq = tok.indexOf('=');
    if (eq < 0) return null;
    const k = tok.slice(0, eq);
    const raw = tok.slice(eq + 1);
    if (k === 'start' || k === 'end') {
      const n = Number(raw);
      if (!Number.isFinite(n)) return null;
      if (k === 'start') start = n;
      else end = n;
    } else if (k === 'time') {
      const t = parseTimeSeconds(raw);
      if (t === null) return null;
      time = t;
    } else {
      return null;
    }
  }
  if (start === undefined || end === undefined || time === undefined) return null;
  return { start, end, time };
}

/** Parse a time string ("12ms", "0.35s", "0") into seconds. */
export function parseTimeSeconds(raw: string): number | null {
  const s = raw.trim();
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+))(ms|s)?$/.exec(s);
  if (!m) return null;
  const num = Number(m[1]);
  if (!Number.isFinite(num)) return null;
  const unit = m[2] ?? 's';
  return unit === 'ms' ? num / 1000 : num;
}

export interface FmEdge {
  mod: number; // 1-based operator index
  car: number; // 1-based operator index
}

/** Parse an FM algorithm string like "2>1 3>1" (or "none" / "") into edges. */
export function parseFmAlgorithm(raw: unknown, maxOp = 4): FmEdge[] | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === 'none') return [];
  const tokens = trimmed.split(/\s+/);
  const edges: FmEdge[] = [];
  for (const tok of tokens) {
    const m = /^(\d+)>(\d+)$/.exec(tok);
    if (!m) return null;
    const mod = Number(m[1]);
    const car = Number(m[2]);
    if (!Number.isInteger(mod) || !Number.isInteger(car) || mod < 1 || mod > maxOp || car < 1 || car > maxOp) {
      return null;
    }
    edges.push({ mod, car });
  }
  return edges;
}
