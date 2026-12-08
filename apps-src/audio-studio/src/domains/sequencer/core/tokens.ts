const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;
const LETTER_SEMITONES: Record<string, number> = {
  C: 0,
  D: 2,
  E: 4,
  F: 5,
  G: 7,
  A: 9,
  B: 11,
};

function formatCleanNumber(n: number): string {
  const rounded = Math.round(n * 1_000_000) / 1_000_000;
  return Number.isInteger(rounded) ? String(rounded) : String(rounded);
}

/**
 * Parse pitch token (`C4` = MIDI 60, `C#4`, `Db4`, `C-1` = 0, `G9` = 127, or `m61`).
 */
export function parsePitch(token: string): number {
  const s = token.trim();
  const midiMatch = /^m(\d+)$/i.exec(s);
  if (midiMatch) {
    const midi = Number(midiMatch[1]);
    if (!Number.isInteger(midi) || midi < 0 || midi > 127) {
      throw new Error(`Pitch "${token}" is outside MIDI range 0..127`);
    }
    return midi;
  }

  const nameMatch = /^([A-Ga-g])([#b]?)(-?\d+)$/.exec(s);
  if (!nameMatch) {
    throw new Error(`Invalid pitch "${token}"`);
  }
  const letter = nameMatch[1].toUpperCase();
  const accidental = nameMatch[2];
  const octave = Number(nameMatch[3]);
  let semitone = LETTER_SEMITONES[letter];
  if (accidental === '#') semitone += 1;
  else if (accidental === 'b') semitone -= 1;

  const midi = (octave + 1) * 12 + semitone;
  if (!Number.isInteger(midi) || midi < 0 || midi > 127) {
    throw new Error(`Pitch "${token}" (MIDI ${midi}) is outside range C-1..G9 (0..127)`);
  }
  return midi;
}

/**
 * Format MIDI pitch (0..127) as canonical sharp scientific name (`C4` = 60, `E1` = 28).
 */
export function formatPitch(midi: number): string {
  const clamped = Math.max(0, Math.min(127, Math.round(midi)));
  const name = NOTE_NAMES[clamped % 12];
  const octave = Math.floor(clamped / 12) - 1;
  return `${name}${octave}`;
}

/**
 * Parse musical position `@<bar>:<beat>` (1-based) to 0-based beats.
 */
export function parsePosition(token: string, beatsPerBar: number = 4): number {
  const s = token.trim();
  const m = /^@?(\d+):(\d+(?:\.\d+)?)$/.exec(s);
  if (!m) {
    throw new Error(`Invalid musical position "${token}" (expected @<bar>:<beat>)`);
  }
  const bar = Number(m[1]);
  const beat = Number(m[2]);
  if (!Number.isInteger(bar) || bar < 1 || !Number.isFinite(beat) || beat < 1) {
    throw new Error(`Musical position "${token}" must have bar >= 1 and beat >= 1`);
  }
  return (bar - 1) * beatsPerBar + (beat - 1);
}

/**
 * Format 0-based beat position as `@<bar>:<beat>` (1-based).
 */
export function formatPosition(beatPos: number, beatsPerBar: number = 4): string {
  const safe = Math.max(0, Math.round(beatPos * 1_000_000) / 1_000_000);
  const bar = Math.floor(safe / beatsPerBar) + 1;
  const beatInBar = safe - (bar - 1) * beatsPerBar + 1;
  return `@${bar}:${formatCleanNumber(beatInBar)}`;
}

/**
 * Parse musical duration `<n>b` or `<n>bar` to beats (> 0).
 */
export function parseDuration(token: string, beatsPerBar: number = 4): number {
  const s = token.trim();
  const m = /^(\d+(?:\.\d+)?)(bar|b)$/i.exec(s);
  if (!m) {
    throw new Error(`Invalid duration "${token}" (expected <n>b or <n>bar)`);
  }
  const value = Number(m[1]);
  const unit = m[2].toLowerCase();
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Duration "${token}" must be positive`);
  }
  return unit === 'bar' ? value * beatsPerBar : value;
}

/**
 * Format duration in beats canonically: whole bars as `<n>bar`, else `<n>b`.
 */
export function formatDuration(durBeats: number, beatsPerBar: number = 4): string {
  const bars = durBeats / beatsPerBar;
  if (bars >= 1 && Math.abs(bars - Math.round(bars)) < 1e-6) {
    return `${Math.round(bars)}bar`;
  }
  return `${formatCleanNumber(durBeats)}b`;
}

/**
 * Format duration in human-readable form for accessible labels
 * (e.g. `0.5` -> `half beat`, `1` -> `1 beat`, `2` -> `2 beats`).
 */
export function formatDurationAccessible(durBeats: number): string {
  const r = Math.round(durBeats * 1000) / 1000;
  if (Math.abs(r - 0.5) < 1e-6) return 'half beat';
  if (Math.abs(r - 0.25) < 1e-6) return 'quarter beat';
  if (Math.abs(r - 1) < 1e-6) return '1 beat';
  return `${formatCleanNumber(r)} beats`;
}

/**
 * Parse velocity token `v<0..1>` or plain `<0..1>`.
 */
export function parseVelocity(token: string): number {
  const s = token.trim();
  const m = /^v?(\d+(?:\.\d+)?)$/i.exec(s);
  if (!m) {
    throw new Error(`Invalid velocity "${token}" (expected v0.00..v1.00)`);
  }
  const v = Number(m[1]);
  if (!Number.isFinite(v) || v < 0 || v > 1) {
    throw new Error(`Velocity "${token}" must be in range 0..1`);
  }
  return v;
}

export interface ParsedNoteSpec {
  pitch: number;
  startBeat: number;
  durBeats: number;
  velocity: number;
}

/**
 * Parse CLI note spec:
 * - compact: `"E1@1:1/0.5b v0.9"` or `"E1@1:1/0.5b"`
 * - spaced:  `"E1 @1:1 0.5b v0.9"`
 */
export function parseNoteSpec(spec: string, beatsPerBar: number = 4): ParsedNoteSpec {
  const trimmed = spec.trim();
  if (!trimmed) {
    throw new Error('Empty note specification');
  }

  // Compact form: <pitch>@<bar>:<beat>/<dur>[ v<vel>]
  const compact = /^([^\s@/]+)@([^\s/]+)\/([^\s]+)(?:\s+([^\s]+))?$/.exec(trimmed);
  if (compact) {
    const [, pitchTok, posTok, durTok, velTok] = compact;
    return {
      pitch: parsePitch(pitchTok),
      startBeat: parsePosition(`@${posTok}`, beatsPerBar),
      durBeats: parseDuration(durTok, beatsPerBar),
      velocity: velTok !== undefined ? parseVelocity(velTok) : 0.8,
    };
  }

  // Spaced form: <pitch> @<bar>:<beat> <dur>[ v<vel>]
  const parts = trimmed.split(/\s+/);
  if (parts.length === 3 || parts.length === 4) {
    const [pitchTok, posTok, durTok, velTok] = parts;
    return {
      pitch: parsePitch(pitchTok),
      startBeat: parsePosition(posTok, beatsPerBar),
      durBeats: parseDuration(durTok, beatsPerBar),
      velocity: velTok !== undefined ? parseVelocity(velTok) : 0.8,
    };
  }

  throw new Error(
    `Invalid note spec "${spec}" (expected "<pitch>@<bar>:<beat>/<dur> [v<vel>]", e.g. "E1@1:1/0.5b v0.9")`,
  );
}
