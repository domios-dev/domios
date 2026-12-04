import { isInsertAutoParam } from '../../../shared/plugin-param.mjs';
import type {
  AutoCurve,
  AutomationLane,
  AutoParam,
  AutoPoint,
  DriveMode,
  FilterMode,
  Lane,
  LaneDrive,
  LaneFilter,
  MasterBus,
  ProjectDoc,
} from '../../../shared/contract';

export const EPS = 1e-9;

export function beatsPerBar(sig: readonly [number, number]): number {
  return sig[0];
}

export function totalProjectBeats(doc: Pick<ProjectDoc, 'bars' | 'tempo'>): number {
  return doc.bars * beatsPerBar(doc.tempo.sig);
}

export function secondsPerBeat(tempo: { bpm: number; sig: readonly [number, number] }): number {
  return (60 / tempo.bpm) * (4 / tempo.sig[1]);
}

export function beatsToSec(beats: number, tempo: { bpm: number; sig: readonly [number, number] }): number {
  return beats * secondsPerBeat(tempo);
}

export function secToBeats(sec: number, tempo: { bpm: number; sig: readonly [number, number] }): number {
  return sec / secondsPerBeat(tempo);
}

export function cleanNumber(n: number): number {
  if (Math.abs(n) < EPS) return 0;
  const rounded = Math.round(n * 1e6) / 1e6;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function formatDecimal(n: number, maxDecimals = 4): string {
  const cleaned = cleanNumber(n);
  if (Math.abs(cleaned - Math.round(cleaned)) < EPS) {
    return String(Math.round(cleaned));
  }
  return Number(cleaned.toFixed(maxDecimals)).toString();
}

export function beatsToBarBeat(beats: number, sig: readonly [number, number]): { bar: number; beat: number } {
  const bpb = beatsPerBar(sig);
  const safeBeats = cleanNumber(beats);
  const barIndex = Math.floor((safeBeats + EPS) / bpb);
  const bar = barIndex + 1;
  const beat = cleanNumber(safeBeats - barIndex * bpb + 1);
  return { bar, beat };
}

export function formatBarBeat(beats: number, sig: readonly [number, number]): string {
  const { bar, beat } = beatsToBarBeat(beats, sig);
  return `${bar}:${formatDecimal(beat)}`;
}

export function formatPos(beats: number, sig: readonly [number, number]): string {
  return `@${formatBarBeat(beats, sig)}`;
}

export interface UnitParseError {
  ok: false;
  rule: 'invalid_value' | 'out_of_range';
  message: string;
}

export type UnitParseResult<T> = { ok: true; value: T } | UnitParseError;

/**
 * Parses `<bar>:<beat>` (without leading `@`) into 0-based beats.
 */
export function parseBarBeat(raw: string, sig: readonly [number, number]): UnitParseResult<number> {
  const m = /^(\d+):(\d+(?:\.\d+)?)$/.exec(raw);
  if (!m) {
    return { ok: false, rule: 'invalid_value', message: `Invalid musical position "${raw}"; expected <bar>:<beat>.` };
  }
  const bar = Number(m[1]);
  const beat = Number(m[2]);
  const bpb = beatsPerBar(sig);
  if (!Number.isInteger(bar) || bar < 1) {
    return { ok: false, rule: 'out_of_range', message: `Bar must be >= 1 (got ${bar}).` };
  }
  if (!Number.isFinite(beat) || beat < 1 || beat >= bpb + 1 - EPS) {
    return {
      ok: false,
      rule: 'out_of_range',
      message: `Beat must be in [1, ${bpb + 1}) for sig ${sig[0]}/${sig[1]} (got ${beat}).`,
    };
  }
  return { ok: true, value: cleanNumber((bar - 1) * bpb + (beat - 1)) };
}

/**
 * Parses `@<bar>:<beat>` or `<bar>:<beat>` into 0-based beats.
 */
export function parsePos(raw: string, sig: readonly [number, number]): UnitParseResult<number> {
  const body = raw.startsWith('@') ? raw.slice(1) : raw;
  return parseBarBeat(body, sig);
}

/**
 * Canonical duration printing: whole bars (> 0) as `<N>bar`, everything else in `b`.
 */
export function formatDuration(beats: number, sig: readonly [number, number]): string {
  const cleaned = cleanNumber(beats);
  const bpb = beatsPerBar(sig);
  if (cleaned > EPS) {
    const bars = cleaned / bpb;
    const roundedBars = Math.round(bars);
    if (roundedBars >= 1 && Math.abs(bars - roundedBars) < EPS) {
      return `${roundedBars}bar`;
    }
  }
  return `${formatDecimal(cleaned)}b`;
}

/**
 * Parses `<n>b` or `<n>bar` into beats.
 */
export function parseDuration(raw: string, sig: readonly [number, number]): UnitParseResult<number> {
  const m = /^(-?\d+(?:\.\d+)?)(bar|b)$/.exec(raw);
  if (!m) {
    return { ok: false, rule: 'invalid_value', message: `Invalid duration "${raw}"; expected <n>b or <n>bar.` };
  }
  const num = Number(m[1]);
  if (!Number.isFinite(num)) {
    return { ok: false, rule: 'invalid_value', message: `Invalid duration number "${raw}".` };
  }
  const unit = m[2];
  const beats = unit === 'bar' ? num * beatsPerBar(sig) : num;
  return { ok: true, value: cleanNumber(beats) };
}

const NOTE_NAMES_SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;
const LETTER_TO_SEMITONE: Record<string, number> = {
  C: 0,
  D: 2,
  E: 4,
  F: 5,
  G: 7,
  A: 9,
  B: 11,
};

/**
 * Canonical pitch name: C4 = MIDI 60, sharps canonical (C-1..G9 = 0..127).
 */
export function midiToPitch(midi: number): string {
  const m = Math.round(midi);
  const note = NOTE_NAMES_SHARP[((m % 12) + 12) % 12];
  const octave = Math.floor(m / 12) - 1;
  return `${note}${octave}`;
}

/**
 * Parses scientific pitch name (sharps or flats, C4=60) or MIDI form `m61`.
 */
export function parsePitch(raw: string): UnitParseResult<number> {
  const midiMatch = /^m(-?\d+)$/.exec(raw);
  if (midiMatch) {
    const num = Number(midiMatch[1]);
    if (!Number.isInteger(num) || num < 0 || num > 127) {
      return { ok: false, rule: 'out_of_range', message: `MIDI pitch "${raw}" must be between m0 and m127.` };
    }
    return { ok: true, value: num };
  }
  const nameMatch = /^([A-G])(#|b)?(-?\d+)$/.exec(raw);
  if (!nameMatch) {
    return { ok: false, rule: 'invalid_value', message: `Invalid pitch "${raw}"; expected e.g. C4, C#4, Db4, or m61.` };
  }
  const letter = nameMatch[1];
  const accidental = nameMatch[2] ?? '';
  const octave = Number(nameMatch[3]);
  let semi = LETTER_TO_SEMITONE[letter];
  if (accidental === '#') semi += 1;
  else if (accidental === 'b') semi -= 1;
  const midi = (octave + 1) * 12 + semi;
  if (midi < 0 || midi > 127) {
    return { ok: false, rule: 'out_of_range', message: `Pitch "${raw}" (MIDI ${midi}) is outside C-1..G9 (0..127).` };
  }
  return { ok: true, value: midi };
}

export function formatDb(db: number): string {
  const cleaned = cleanNumber(db);
  if (cleaned > 0) return `+${formatDecimal(cleaned, 2)}dB`;
  return `${formatDecimal(cleaned, 2)}dB`;
}

export function parseDb(raw: string): UnitParseResult<number> {
  const m = /^([+-]?\d+(?:\.\d+)?)dB$/.exec(raw);
  if (!m) {
    return { ok: false, rule: 'invalid_value', message: `Invalid dB value "${raw}"; expected e.g. -3dB or +1.5dB.` };
  }
  const val = Number(m[1]);
  if (!Number.isFinite(val)) {
    return { ok: false, rule: 'invalid_value', message: `Invalid dB number "${raw}".` };
  }
  return { ok: true, value: cleanNumber(val) };
}

export function formatSec(sec: number): string {
  return `${cleanNumber(sec).toFixed(3)}s`;
}

export function formatHz(hz: number): string {
  const cleaned = cleanNumber(hz);
  if (Math.abs(cleaned - Math.round(cleaned)) < EPS) {
    return `${Math.round(cleaned)}Hz`;
  }
  return `${formatDecimal(cleaned, 2)}Hz`;
}

export function formatVelocity(vel: number): string {
  return cleanNumber(vel).toFixed(2);
}

export function quoteString(s: string): string {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function unquoteString(raw: string): UnitParseResult<string> {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) {
    return { ok: false, rule: 'invalid_value', message: `Expected double-quoted string, got ${raw}.` };
  }
  let out = '';
  for (let i = 1; i < raw.length - 1; i++) {
    const ch = raw[i];
    if (ch === '\\') {
      if (i + 1 >= raw.length - 1) {
        return { ok: false, rule: 'invalid_value', message: `Unterminated escape in string ${raw}.` };
      }
      const next = raw[++i];
      if (next === '"' || next === '\\') out += next;
      else if (next === 'n') out += '\n';
      else if (next === 't') out += '\t';
      else out += next;
    } else if (ch === '"') {
      return { ok: false, rule: 'invalid_value', message: `Unescaped quote in string ${raw}.` };
    } else {
      out += ch;
    }
  }
  return { ok: true, value: out };
}

// ---------- Mix processing (TEXT-FORMATS §7, A13-A16) ----------

export type Eq3Band = NonNullable<Lane['eq']>;
export type LaneComp = NonNullable<Lane['comp']>;
export type MasterGlue = NonNullable<MasterBus['glue']>;
export type MasterLimit = NonNullable<MasterBus['limit']>;

export const LANE_COMP_DEFAULT_ATTACK_MS = 10;
export const LANE_COMP_DEFAULT_RELEASE_MS = 120;

export function isZeroEq(eq: Eq3Band): boolean {
  return Math.abs(eq.lowDb) <= EPS && Math.abs(eq.midDb) <= EPS && Math.abs(eq.highDb) <= EPS;
}

export function formatSignedDecimal(n: number, maxDecimals = 2): string {
  const c = cleanNumber(n);
  if (c > 0) return `+${formatDecimal(c, maxDecimals)}`;
  return formatDecimal(c, maxDecimals);
}

/**
 * Canonical A13 EQ formatting: e.g. `0/-3/+2dB`.
 */
export function formatEq(eq: Eq3Band): string {
  return `${formatSignedDecimal(eq.lowDb, 2)}/${formatSignedDecimal(eq.midDb, 2)}/${formatSignedDecimal(eq.highDb, 2)}dB`;
}

/**
 * Parse `eq=<l>/<m>/<h>[dB]` or `eq=off`. Returns `null` when explicitly off or `0/0/0`.
 */
export function parseEqAttr(raw: string): UnitParseResult<Eq3Band | null> {
  if (raw.toLowerCase() === 'off') {
    return { ok: true, value: null };
  }
  const stripped = raw.replace(/dB$/i, '');
  const parts = stripped.split('/');
  if (parts.length !== 3) {
    return { ok: false, rule: 'invalid_value', message: `Invalid eq "${raw}"; expected <low>/<mid>/<high>dB or off.` };
  }
  const nums: number[] = [];
  for (const part of parts) {
    const p = part.replace(/dB$/i, '');
    if (!/^[+-]?\d+(?:\.\d+)?$/.test(p)) {
      return { ok: false, rule: 'invalid_value', message: `Invalid eq band "${part}" in "${raw}".` };
    }
    const v = Number(p);
    if (!Number.isFinite(v)) {
      return { ok: false, rule: 'invalid_value', message: `Invalid eq band "${part}" in "${raw}".` };
    }
    if (v < -18 - EPS || v > 12 + EPS) {
      return { ok: false, rule: 'out_of_range', message: `EQ band ${v}dB is out of range (-18..+12 dB).` };
    }
    nums.push(cleanNumber(v));
  }
  const eq: Eq3Band = { lowDb: nums[0], midDb: nums[1], highDb: nums[2] };
  return { ok: true, value: isZeroEq(eq) ? null : eq };
}

/**
 * Parse `hpf=<Hz>` (accepts bare Hz, `Hz`, `kHz`) or `hpf=off`. Range: 20..1000 Hz.
 */
export function parseHpfAttr(raw: string): UnitParseResult<number | null> {
  if (raw.toLowerCase() === 'off') {
    return { ok: true, value: null };
  }
  const m = /^([+-]?\d+(?:\.\d+)?)(kHz|Hz)?$/i.exec(raw);
  if (!m) {
    return { ok: false, rule: 'invalid_value', message: `Invalid hpf "${raw}"; expected <Hz> (20..1000) or off.` };
  }
  let hz = Number(m[1]);
  if (m[2] && m[2].toLowerCase() === 'khz') {
    hz *= 1000;
  }
  if (!Number.isFinite(hz)) {
    return { ok: false, rule: 'invalid_value', message: `Invalid hpf number "${raw}".` };
  }
  if (hz < 20 - EPS || hz > 1000 + EPS) {
    return { ok: false, rule: 'out_of_range', message: `HPF ${hz}Hz is out of range (20..1000 Hz).` };
  }
  return { ok: true, value: cleanNumber(hz) };
}

/**
 * Canonical A15 lane compressor formatting: `-24:3` or `-24:3:5:200`.
 */
export function formatComp(comp: LaneComp): string {
  const thr = formatDecimal(comp.thresholdDb, 2);
  const ratio = formatDecimal(comp.ratio, 2);
  const att = comp.attackMs ?? LANE_COMP_DEFAULT_ATTACK_MS;
  const rel = comp.releaseMs ?? LANE_COMP_DEFAULT_RELEASE_MS;
  if (Math.abs(att - LANE_COMP_DEFAULT_ATTACK_MS) <= EPS && Math.abs(rel - LANE_COMP_DEFAULT_RELEASE_MS) <= EPS) {
    return `${thr}:${ratio}`;
  }
  return `${thr}:${ratio}:${formatDecimal(att, 2)}:${formatDecimal(rel, 2)}`;
}

/**
 * Parse `comp=<thrDb>:<ratio>[:<attMs>:<relMs>]` or `comp=off`.
 */
export function parseCompAttr(raw: string): UnitParseResult<LaneComp | null> {
  if (raw.toLowerCase() === 'off') {
    return { ok: true, value: null };
  }
  const parts = raw.split(':');
  if (parts.length !== 2 && parts.length !== 4) {
    return {
      ok: false,
      rule: 'invalid_value',
      message: `Invalid comp "${raw}"; expected <thrDb>:<ratio>[:<attMs>:<relMs>] or off.`,
    };
  }
  const thrStr = parts[0].replace(/dB$/i, '');
  const ratioStr = parts[1];
  if (!/^[+-]?\d+(?:\.\d+)?$/.test(thrStr) || !/^[+-]?\d+(?:\.\d+)?$/.test(ratioStr)) {
    return { ok: false, rule: 'invalid_value', message: `Invalid comp "${raw}".` };
  }
  const thresholdDb = Number(thrStr);
  const ratio = Number(ratioStr);
  if (thresholdDb < -60 - EPS || thresholdDb > 0 + EPS) {
    return { ok: false, rule: 'out_of_range', message: `Compressor threshold ${thresholdDb}dB is out of range (-60..0 dB).` };
  }
  if (ratio < 1 - EPS || ratio > 20 + EPS) {
    return { ok: false, rule: 'out_of_range', message: `Compressor ratio ${ratio} is out of range (1..20).` };
  }

  if (parts.length === 2) {
    return { ok: true, value: { thresholdDb: cleanNumber(thresholdDb), ratio: cleanNumber(ratio) } };
  }

  const attStr = parts[2].replace(/ms$/i, '');
  const relStr = parts[3].replace(/ms$/i, '');
  if (!/^[+-]?\d+(?:\.\d+)?$/.test(attStr) || !/^[+-]?\d+(?:\.\d+)?$/.test(relStr)) {
    return { ok: false, rule: 'invalid_value', message: `Invalid comp attack/release in "${raw}".` };
  }
  const attackMs = Number(attStr);
  const releaseMs = Number(relStr);
  if (attackMs < 0.1 - EPS || attackMs > 200 + EPS) {
    return { ok: false, rule: 'out_of_range', message: `Compressor attack ${attackMs}ms is out of range (0.1..200 ms).` };
  }
  if (releaseMs < 10 - EPS || releaseMs > 2000 + EPS) {
    return { ok: false, rule: 'out_of_range', message: `Compressor release ${releaseMs}ms is out of range (10..2000 ms).` };
  }
  return {
    ok: true,
    value: {
      thresholdDb: cleanNumber(thresholdDb),
      ratio: cleanNumber(ratio),
      attackMs: cleanNumber(attackMs),
      releaseMs: cleanNumber(releaseMs),
    },
  };
}

export function formatGlue(glue: MasterGlue): string {
  return `${formatDecimal(glue.thresholdDb, 2)}:${formatDecimal(glue.ratio, 2)}`;
}

export function parseGlueAttr(raw: string): UnitParseResult<MasterGlue | null> {
  if (raw.toLowerCase() === 'off') {
    return { ok: true, value: null };
  }
  const parts = raw.split(':');
  if (parts.length !== 2) {
    return { ok: false, rule: 'invalid_value', message: `Invalid glue "${raw}"; expected <thrDb>:<ratio> or off.` };
  }
  const thrStr = parts[0].replace(/dB$/i, '');
  const ratioStr = parts[1];
  if (!/^[+-]?\d+(?:\.\d+)?$/.test(thrStr) || !/^[+-]?\d+(?:\.\d+)?$/.test(ratioStr)) {
    return { ok: false, rule: 'invalid_value', message: `Invalid glue "${raw}".` };
  }
  const thresholdDb = Number(thrStr);
  const ratio = Number(ratioStr);
  if (thresholdDb < -60 - EPS || thresholdDb > 0 + EPS) {
    return { ok: false, rule: 'out_of_range', message: `Glue threshold ${thresholdDb}dB is out of range (-60..0 dB).` };
  }
  if (ratio < 1 - EPS || ratio > 20 + EPS) {
    return { ok: false, rule: 'out_of_range', message: `Glue ratio ${ratio} is out of range (1..20).` };
  }
  return { ok: true, value: { thresholdDb: cleanNumber(thresholdDb), ratio: cleanNumber(ratio) } };
}

export function parseLimitAttr(raw: string): UnitParseResult<MasterLimit | null> {
  if (raw.toLowerCase() === 'off') {
    return { ok: true, value: null };
  }
  const cleaned = raw.replace(/dBFS$/i, '').replace(/dB$/i, '');
  if (!/^[+-]?\d+(?:\.\d+)?$/.test(cleaned)) {
    return { ok: false, rule: 'invalid_value', message: `Invalid limit "${raw}"; expected ceiling dBFS (-6..0) or off.` };
  }
  const ceilingDb = Number(cleaned);
  if (ceilingDb < -6 - EPS || ceilingDb > 0 + EPS) {
    return { ok: false, rule: 'out_of_range', message: `Limiter ceiling ${ceilingDb}dBFS is out of range (-6..0 dBFS).` };
  }
  return { ok: true, value: { ceilingDb: cleanNumber(ceilingDb) } };
}

export function parseTargetAttr(raw: string): UnitParseResult<number | null> {
  if (raw.toLowerCase() === 'off') {
    return { ok: true, value: null };
  }
  const cleaned = raw.replace(/LUFS$/i, '');
  if (!/^[+-]?\d+(?:\.\d+)?$/.test(cleaned)) {
    return { ok: false, rule: 'invalid_value', message: `Invalid target "${raw}"; expected LUFS (-30..-6) or off.` };
  }
  const lufs = Number(cleaned);
  if (lufs < -30 - EPS || lufs > -6 + EPS) {
    return { ok: false, rule: 'out_of_range', message: `Target loudness ${lufs} LUFS is out of range (-30..-6 LUFS).` };
  }
  return { ok: true, value: cleanNumber(lufs) };
}

export function parseMasterGainAttr(raw: string): UnitParseResult<number | null> {
  if (raw.toLowerCase() === 'off') {
    return { ok: true, value: null };
  }
  const cleaned = raw.replace(/dB$/i, '');
  if (!/^[+-]?\d+(?:\.\d+)?$/.test(cleaned)) {
    return { ok: false, rule: 'invalid_value', message: `Invalid master gain "${raw}"; expected dB (-60..+12) or off.` };
  }
  const db = Number(cleaned);
  if (db < -60 - EPS || db > 12 + EPS) {
    return { ok: false, rule: 'out_of_range', message: `Master gain ${db}dB is out of range (-60..+12 dB).` };
  }
  return { ok: true, value: Math.abs(db) <= EPS ? null : cleanNumber(db) };
}

// ---------- Grit & movement (TEXT-FORMATS §7, A18-A20) ----------

export const DRIVE_MODES: readonly DriveMode[] = ['tanh', 'hard', 'fold', 'crush'];
export const FILTER_MODES: readonly FilterMode[] = ['lp', 'hp', 'bp'];
export const AUTO_CURVES: readonly AutoCurve[] = ['lin', 'exp', 'step', 'expression'];
export const AUTO_PARAMS: readonly AutoParam[] = [
  'filter.cutoff',
  'filter.res',
  'drive.amount',
  'gain',
  'pan',
  'pitch',
  'master.gain',
  'master.pump.depth', 'master.punch.attack', 'master.glue.threshold', 'master.mb.low.threshold', 'master.width',
];

function parseHzToken(raw: string): UnitParseResult<number> {
  const m = /^([+-]?\d+(?:\.\d+)?)(kHz|Hz)?$/i.exec(raw.trim());
  if (!m) {
    return { ok: false, rule: 'invalid_value', message: `Invalid frequency "${raw}"; expected Hz or kHz.` };
  }
  let hz = Number(m[1]);
  if (m[2] && m[2].toLowerCase() === 'khz') hz *= 1000;
  if (!Number.isFinite(hz)) {
    return { ok: false, rule: 'invalid_value', message: `Invalid frequency "${raw}".` };
  }
  return { ok: true, value: cleanNumber(hz) };
}

/**
 * Canonical A18 lane drive formatting: e.g. `tanh:0.6`, `tanh:0.6:4000Hz`, `crush:0.5:x4`.
 */
export function formatDrive(drive: LaneDrive): string {
  let out = `${drive.mode}:${formatDecimal(drive.amount, 2)}`;
  if (drive.toneHz !== undefined) {
    out += `:${formatHz(drive.toneHz)}`;
  }
  if (drive.mode === 'crush' && drive.downsample !== undefined && drive.downsample > 1 + EPS) {
    out += `:x${formatDecimal(drive.downsample, 2)}`;
  }
  return out;
}

/**
 * Parse `drive=<mode>:<amount>[:<toneHz>][:x<downsample>]` or `drive=off`.
 */
export function parseDriveAttr(raw: string): UnitParseResult<LaneDrive | null> {
  if (raw.toLowerCase() === 'off') {
    return { ok: true, value: null };
  }
  const parts = raw.split(':');
  if (parts.length < 2 || parts.length > 4) {
    return {
      ok: false,
      rule: 'invalid_value',
      message: `Invalid drive "${raw}"; expected <tanh|hard|fold|crush>:<amount>[:<toneHz>][:x<ds>] or off.`,
    };
  }
  const modeRaw = parts[0].toLowerCase();
  if (!DRIVE_MODES.includes(modeRaw as DriveMode)) {
    return {
      ok: false,
      rule: 'invalid_value',
      message: `Invalid drive mode "${parts[0]}"; expected tanh, hard, fold, or crush.`,
    };
  }
  const mode = modeRaw as DriveMode;

  if (!/^[+-]?\d+(?:\.\d+)?$/.test(parts[1])) {
    return { ok: false, rule: 'invalid_value', message: `Invalid drive amount "${parts[1]}".` };
  }
  const amount = Number(parts[1]);
  if (!Number.isFinite(amount) || amount < -EPS || amount > 1 + EPS) {
    return { ok: false, rule: 'out_of_range', message: `Drive amount ${amount} is out of range (0..1).` };
  }

  let toneHz: number | undefined;
  let downsample: number | undefined;

  for (let i = 2; i < parts.length; i++) {
    const tok = parts[i].trim();
    if (!tok) {
      return { ok: false, rule: 'invalid_value', message: `Empty drive parameter in "${raw}".` };
    }
    const dsMatch = /^(?:x(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)x)$/i.exec(tok);
    if (dsMatch) {
      if (mode !== 'crush') {
        return {
          ok: false,
          rule: 'invalid_value',
          message: `Downsample factor "${tok}" is only valid for crush drive mode.`,
        };
      }
      const ds = Number(dsMatch[1] ?? dsMatch[2]);
      if (!Number.isFinite(ds) || ds < 1 - EPS || ds > 64 + EPS) {
        return { ok: false, rule: 'out_of_range', message: `Crush downsample factor ${ds} is out of range (1..64).` };
      }
      downsample = cleanNumber(ds);
      continue;
    }

    // For crush, a bare number <= 64 without Hz/kHz unit is treated as downsample factor
    if (mode === 'crush' && downsample === undefined && /^[+-]?\d+(?:\.\d+)?$/.test(tok)) {
      const num = Number(tok);
      if (num >= 1 - EPS && num <= 64 + EPS) {
        downsample = cleanNumber(num);
        continue;
      }
    }

    const hzRes = parseHzToken(tok);
    if (!hzRes.ok) {
      return { ok: false, rule: hzRes.rule, message: `Invalid drive tone "${tok}" in "${raw}".` };
    }
    if (hzRes.value < 200 - EPS || hzRes.value > 20000 + EPS) {
      return {
        ok: false,
        rule: 'out_of_range',
        message: `Drive tone ${hzRes.value}Hz is out of range (200..20000 Hz).`,
      };
    }
    toneHz = hzRes.value;
  }

  return {
    ok: true,
    value: {
      mode,
      amount: cleanNumber(amount),
      ...(toneHz !== undefined ? { toneHz } : {}),
      ...(downsample !== undefined && downsample > 1 + EPS ? { downsample } : {}),
    },
  };
}

/**
 * Canonical A19 lane resonant filter formatting: e.g. `lp:180Hz:0.6`.
 */
export function formatFilter(filter: LaneFilter): string {
  return `${filter.mode}:${formatHz(filter.cutoffHz)}:${formatDecimal(filter.res, 2)}`;
}

/**
 * Parse `filter=<lp|hp|bp>:<cutoffHz>:<res>` or `filter=off`.
 */
export function parseFilterAttr(raw: string): UnitParseResult<LaneFilter | null> {
  if (raw.toLowerCase() === 'off') {
    return { ok: true, value: null };
  }
  const parts = raw.split(':');
  if (parts.length !== 3) {
    return {
      ok: false,
      rule: 'invalid_value',
      message: `Invalid filter "${raw}"; expected <lp|hp|bp>:<cutoffHz>:<res 0..1> or off.`,
    };
  }
  const modeRaw = parts[0].toLowerCase();
  if (!FILTER_MODES.includes(modeRaw as FilterMode)) {
    return {
      ok: false,
      rule: 'invalid_value',
      message: `Invalid filter mode "${parts[0]}"; expected lp, hp, or bp.`,
    };
  }
  const hzRes = parseHzToken(parts[1]);
  if (!hzRes.ok) {
    return { ok: false, rule: hzRes.rule, message: `Invalid filter cutoff "${parts[1]}".` };
  }
  if (hzRes.value < 20 - EPS || hzRes.value > 20000 + EPS) {
    return {
      ok: false,
      rule: 'out_of_range',
      message: `Filter cutoff ${hzRes.value}Hz is out of range (20..20000 Hz).`,
    };
  }
  if (!/^[+-]?\d+(?:\.\d+)?$/.test(parts[2])) {
    return { ok: false, rule: 'invalid_value', message: `Invalid filter resonance "${parts[2]}".` };
  }
  const res = Number(parts[2]);
  if (!Number.isFinite(res) || res < -EPS || res > 1 + EPS) {
    return { ok: false, rule: 'out_of_range', message: `Filter resonance ${res} is out of range (0..1).` };
  }
  return {
    ok: true,
    value: {
      mode: modeRaw as FilterMode,
      cutoffHz: hzRes.value,
      res: cleanNumber(res),
    },
  };
}

export function parseChorusAttr(raw: string): UnitParseResult<{ rateHz: number; depthMs: number; mix: number } | null> {
  if (raw.toLowerCase() === 'off') return { ok: true, value: null };
  const p = raw.split(':').map(Number);
  if (p.length !== 3 || p.some((n) => !Number.isFinite(n))) return { ok: false, rule: 'invalid_value', message: `Invalid chorus "${raw}"; expected <rateHz>:<depthMs>:<mix> or off.` };
  if (p[0] < 0.01 || p[0] > 8 || p[1] < 0 || p[1] > 20 || p[2] < 0 || p[2] > 1) return { ok: false, rule: 'out_of_range', message: 'Chorus rate must be 0.01..8 Hz, depth 0..20 ms, and mix 0..1.' };
  return { ok: true, value: { rateHz: p[0], depthMs: p[1], mix: p[2] } };
}

export function formatChorus(chorus: { rateHz: number; depthMs: number; mix: number }): string {
  return `${formatDecimal(chorus.rateHz, 2)}:${formatDecimal(chorus.depthMs, 2)}:${formatDecimal(chorus.mix, 2)}`;
}

export function isAutoParam(raw: string): raw is AutoParam {
  return (AUTO_PARAMS as readonly string[]).includes(raw) || isInsertAutoParam(raw);
}

export function autoParamRange(param: AutoParam): [number, number] {
  switch (param) {
    case 'filter.cutoff':
      return [20, 20000];
    case 'filter.res':
    case 'drive.amount':
    case 'master.pump.depth':
      return [0, 1];
    case 'master.punch.attack': return [-1, 1];
    case 'master.glue.threshold':
    case 'master.mb.low.threshold': return [-60, 0];
    case 'master.width': return [0, 2];
    case 'gain':
    case 'master.gain':
      return [-60, 12];
    case 'pan':
      return [-1, 1];
    case 'pitch':
      return [-96, 96];
    default: return [-Number.MAX_VALUE, Number.MAX_VALUE];
  }
}

export function formatAutoParamValue(param: AutoParam, value: number): string {
  switch (param) {
    case 'filter.cutoff':
      return formatHz(value);
    case 'gain':
    case 'master.gain':
      return formatDb(value);
    case 'filter.res':
    case 'drive.amount':
    case 'pan':
    case 'master.pump.depth':
    case 'master.punch.attack':
    case 'master.glue.threshold':
    case 'master.mb.low.threshold':
    case 'master.width':
      return formatDecimal(value, 3);
    default: return formatDecimal(value, 3);
  }
}

export function parseAutoParamValue(param: AutoParam, raw: string): UnitParseResult<number> {
  const s = raw.trim();
  const [min, max] = autoParamRange(param);
  let val: number;
  if (param === 'filter.cutoff') {
    const hzRes = parseHzToken(s);
    if (!hzRes.ok) return hzRes;
    val = hzRes.value;
  } else if (param === 'gain' || param === 'master.gain') {
    const stripped = s.replace(/dB$/i, '');
    if (!/^[+-]?\d+(?:\.\d+)?$/.test(stripped)) {
      return { ok: false, rule: 'invalid_value', message: `Invalid ${param} value "${raw}"; expected dB.` };
    }
    val = Number(stripped);
  } else {
    if (!/^[+-]?\d+(?:\.\d+)?$/.test(s)) {
      return { ok: false, rule: 'invalid_value', message: `Invalid ${param} value "${raw}".` };
    }
    val = Number(s);
  }
  if (!Number.isFinite(val)) {
    return { ok: false, rule: 'invalid_value', message: `Invalid ${param} value "${raw}".` };
  }
  if (val < min - EPS || val > max + EPS) {
    return {
      ok: false,
      rule: 'out_of_range',
      message: `Automation ${param} value ${val} is out of range (${min}..${max}).`,
    };
  }
  return { ok: true, value: cleanNumber(val) };
}

/**
 * Parse one A20 automation breakpoint token: `[@]<bar>:<beat>=<val>[:<lin|exp|step>]`.
 */
export function parseAutoPointToken(
  raw: string,
  param: AutoParam,
  sig: readonly [number, number],
): UnitParseResult<AutoPoint> {
  const eqIdx = raw.indexOf('=');
  if (eqIdx <= 0 || eqIdx === raw.length - 1) {
    return {
      ok: false,
      rule: 'invalid_value',
      message: `Invalid automation point "${raw}"; expected <bar>:<beat>=<val>[:<lin|exp|step>].`,
    };
  }
  const posPart = raw.slice(0, eqIdx);
  const rhs = raw.slice(eqIdx + 1);

  const posRes = parsePos(posPart, sig);
  if (!posRes.ok) return posRes;

  let valPart = rhs;
  let curve: AutoCurve | undefined;
  let expression: string | undefined;
  const colonIdx = rhs.lastIndexOf(':');
  if (colonIdx !== -1) {
    valPart = rhs.slice(0, colonIdx);
    const rawCurve = rhs.slice(colonIdx + 1);
    const exprMatch = /^expression\((.*)\)$/.exec(rawCurve);
    const curveRaw = exprMatch ? 'expression' : rawCurve.toLowerCase();
    if (!AUTO_CURVES.includes(curveRaw as AutoCurve) || (curveRaw === 'expression' && !exprMatch)) {
      return {
        ok: false,
        rule: 'invalid_value',
        message: `Invalid automation curve "${rhs.slice(colonIdx + 1)}"; expected lin, exp, or step.`,
      };
    }
    curve = curveRaw as AutoCurve;
    if (exprMatch) {
      try { expression = decodeURIComponent(exprMatch[1]); }
      catch { return { ok: false, rule: 'invalid_value', message: 'Invalid encoded automation expression.' }; }
    }
  }

  const valRes = parseAutoParamValue(param, valPart);
  if (!valRes.ok) return valRes;

  return {
    ok: true,
    value: {
      beat: posRes.value,
      value: valRes.value,
      ...(curve !== undefined ? { curve } : {}),
      ...(expression !== undefined ? { expression } : {}),
    },
  };
}

/**
 * Canonical A20 automation line formatting:
 * e.g. `auto lane2 filter.cutoff 1:1=180Hz 9:1=6000Hz:exp 13:1=400Hz:lin`.
 */
export function formatAutoLine(lane: AutomationLane, sig: readonly [number, number]): string {
  const pts = lane.points.map((pt, idx) => {
    const pos = formatBarBeat(pt.beat, sig);
    const val = formatAutoParamValue(lane.param, pt.value);
    if (idx === 0) return `${pos}=${val}`;
    return `${pos}=${val}:${pt.curve === 'expression' ? `expression(${encodeURIComponent(pt.expression ?? '')})` : pt.curve ?? 'lin'}`;
  });
  return `auto ${lane.target} ${lane.param} ${pts.join(' ')}`;
}

/**
 * Compact human/agent transition summary for `aus describe` and `aus listen`:
 * e.g. `lane2 filter.cutoff 180→6000Hz bars 1–9 exp`.
 */
export function formatAutoSummary(lane: AutomationLane, sig: readonly [number, number]): string {
  const fmtBarPos = (beat: number): string => {
    const bb = beatsToBarBeat(beat, sig);
    if (Math.abs(bb.beat - 1) <= EPS) return String(bb.bar);
    return `${bb.bar}:${formatDecimal(bb.beat, 2)}`;
  };
  const fmtStartVal = (v: number): string => {
    if (lane.param === 'gain' || lane.param === 'master.gain') return formatSignedDecimal(v, 2);
    return formatDecimal(v, 2);
  };

  if (lane.points.length === 0) return `${lane.target} ${lane.param}`;
  if (lane.points.length === 1) {
    const p0 = lane.points[0];
    return `${lane.target} ${lane.param} ${formatAutoParamValue(lane.param, p0.value)} bar ${fmtBarPos(p0.beat)}`;
  }

  const segs: string[] = [];
  for (let i = 1; i < lane.points.length; i++) {
    const p0 = lane.points[i - 1];
    const p1 = lane.points[i];
    const vRange = `${fmtStartVal(p0.value)}→${formatAutoParamValue(lane.param, p1.value)}`;
    const bRange = `bars ${fmtBarPos(p0.beat)}–${fmtBarPos(p1.beat)}`;
    const curve = p1.curve ?? 'lin';
    segs.push(`${vRange} ${bRange} ${curve}`);
  }
  return `${lane.target} ${lane.param} ${segs.join(', ')}`;
}
