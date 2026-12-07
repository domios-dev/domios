// Owner-surface formatting (design review round 1, items 2, 5, 7, 16). One place for every label the owner reads:
// names in sentence case, values with units, ids never shown inline (they go into a collapsed "IDs" details).
// Bar ranges follow the text-format convention internally (end-exclusive) and print inclusive for people.
import type { Clip, Lane, Op, OpsResult, ParamValue, ProjectDoc, Selection } from '../shared/contract';

export const MINUS = '−';
const NBSP = ' ';

/** Fixed lane hue slot (0..7) by lane order; stable while lanes keep their order. */
export function laneHueIndex(doc: Pick<ProjectDoc, 'lanes'>, laneId: string): number {
  const i = doc.lanes.findIndex((l) => l.id === laneId);
  return i < 0 ? 0 : i % 8;
}
/** CSS custom properties for a lane hue (defined in theme.css as --aus-hue-N, -fill, -fill-selected, -border). */
export function laneHueVars(index: number): { hue: string; fill: string; fillSelected: string; border: string } {
  const n = ((index % 8) + 8) % 8;
  return {
    hue: `var(--aus-hue-${n})`,
    fill: `var(--aus-hue-${n}-fill)`,
    fillSelected: `var(--aus-hue-${n}-fill-selected)`,
    border: `var(--aus-hue-${n}-border)`,
  };
}

function trimNum(n: number, digits: number): string {
  const s = n.toFixed(digits);
  return digits > 0 ? s.replace(/\.?0+$/, '') : s;
}
function signed(n: number, digits: number): string {
  const v = trimNum(Math.abs(n), digits);
  return n < 0 && v !== '0' ? `${MINUS}${v}` : v;
}
function signedFixed(n: number, digits: number): string {
  const fixed = Math.abs(n).toFixed(digits);
  const isZero = Number(fixed) === 0;
  return n < 0 && !isZero ? `${MINUS}${fixed}` : fixed;
}

/** "−2 dB", "0 dB", "+3 dB" (true minus, space before the unit). */
export function formatDb(db: number, digits = 1): string {
  const v = signed(db, digits);
  return `${db > 0 && v !== '0' ? '+' : ''}${v}${NBSP}dB`;
}
/** "−14.0 LUFS" (fixed 1 decimal place, true minus). */
export function formatLufs(lufs: number): string {
  return `${signedFixed(lufs, 1)}${NBSP}LUFS`;
}
/** "−1.0 dBFS" (fixed 1 decimal place, true minus). */
export function formatDbfs(dbfs: number, digits = 1): string {
  return `${signedFixed(dbfs, digits)}${NBSP}dBFS`;
}
/** "−14.0 LUFS · −1.0 dBFS" (true minus signs, fixed decimals). */
export function formatLoudness(lufs: number, peakDbfs: number): string {
  return `${formatLufs(lufs)} · ${formatDbfs(peakDbfs)}`;
}
export function formatBpm(bpm: number): string {
  return `${trimNum(bpm, 2)}${NBSP}BPM`;
}
export function formatSampleRate(hz: number): string {
  return hz >= 1000 ? `${trimNum(hz / 1000, 1)}${NBSP}kHz` : `${hz}${NBSP}Hz`;
}
export function formatHz(hz: number): string {
  return hz >= 1000 ? `${trimNum(hz / 1000, 2)}${NBSP}kHz` : `${trimNum(hz, 1)}${NBSP}Hz`;
}
export function formatChannels(ch: number): string {
  return ch === 1 ? 'Mono' : ch === 2 ? 'Stereo' : `${ch} channels`;
}
/** "1.50 s" under a minute, "1:05.2" above; "6 ms" under a second when asked for ms. */
export function formatSeconds(sec: number, opts: { ms?: boolean } = {}): string {
  if (opts.ms && sec < 1) return `${trimNum(sec * 1000, 0)}${NBSP}ms`;
  if (sec < 60) return `${sec.toFixed(2)}${NBSP}s`;
  const m = Math.floor(sec / 60);
  return `${m}:${(sec - m * 60).toFixed(1).padStart(4, '0')}`;
}
export function plural(n: number, one: string, many = `${one}s`): string {
  return `${trimNum(n, 2)} ${Math.abs(n) === 1 ? one : many}`;
}

function beatsPerBar(doc: Pick<ProjectDoc, 'tempo'>): number {
  const [n, d] = doc.tempo.sig;
  return n * (4 / d);
}
/** 1-based bar and beat of an absolute beat position. */
export function barBeat(doc: Pick<ProjectDoc, 'tempo'>, beat: number): { bar: number; beat: number } {
  const bpb = beatsPerBar(doc);
  const bar = Math.floor(beat / bpb + 1e-9);
  return { bar: bar + 1, beat: beat - bar * bpb + 1 };
}
/** "Bar 5" on a bar line, "Bar 5, beat 3" otherwise. */
export function formatPosition(doc: Pick<ProjectDoc, 'tempo'>, beat: number): string {
  const p = barBeat(doc, beat);
  return Math.abs(p.beat - 1) < 1e-6 ? `Bar ${p.bar}` : `Bar ${p.bar}, beat ${trimNum(p.beat, 2)}`;
}
/** "8 bars", "1 bar 2 beats", "2 beats", "0 beats". */
export function formatLength(doc: Pick<ProjectDoc, 'tempo'>, beats: number): string {
  const bpb = beatsPerBar(doc);
  const bars = Math.floor(beats / bpb + 1e-9);
  const rest = beats - bars * bpb;
  if (bars === 0) return plural(rest, 'beat');
  return Math.abs(rest) < 1e-6 ? plural(bars, 'bar') : `${plural(bars, 'bar')} ${plural(rest, 'beat')}`;
}
/** End-exclusive beat range → inclusive bars for people: "bars 2–4", "bar 5". */
export function formatBarRange(doc: Pick<ProjectDoc, 'tempo'>, startBeat: number, endBeat: number, capital = false): string {
  const a = barBeat(doc, startBeat).bar;
  const endPos = barBeat(doc, endBeat);
  const b = Math.abs(endPos.beat - 1) < 1e-6 ? endPos.bar - 1 : endPos.bar;
  const word = capital ? 'Bar' : 'bar';
  return b <= a ? `${word} ${a}` : `${word}s ${a}–${b}`;
}

export function laneName(doc: ProjectDoc, laneId: string): string {
  return doc.lanes.find((l) => l.id === laneId)?.name ?? 'Unknown track';
}
export function laneKindLabel(lane: Lane): string {
  return lane.kind === 'instrument' ? 'Instrument' : 'Audio';
}
/** "Bell motif", "Drum loop 120", "Drum loop 120 · kick". */
export function clipSourceLabel(doc: ProjectDoc, clip: Clip): string {
  if (clip.source.kind === 'pattern') {
    const id = clip.source.patternId;
    return doc.patterns.find((p) => p.id === id)?.name ?? 'Missing pattern';
  }
  const { sampleId, sliceId } = clip.source;
  const smp = doc.samples.find((s) => s.id === sampleId);
  if (!smp) return 'Missing sample';
  if (sliceId) {
    const slcIdx = smp.slices.findIndex((s) => s.id === sliceId);
    const slc = slcIdx >= 0 ? smp.slices[slcIdx] : undefined;
    return `${smp.name} · ${slc?.name ?? `slice ${slcIdx >= 0 ? slcIdx + 1 : '?'}`}`;
  }
  return smp.name;
}
export function clipName(doc: ProjectDoc, clip: Clip): string {
  return clipSourceLabel(doc, clip).split(' · ')[0];
}

/** Human label of an owner selection: "Bell motif · Lead bell · bars 1–8", "Bars 5–6 · Drums". */
export function selectionLabel(doc: ProjectDoc, sel: Selection): string {
  switch (sel.kind) {
    case 'ui_region':
      return 'UI area';
    case 'time_range': {
      const range = formatBarRange(doc, sel.startBeat, sel.endBeat, true);
      const lanes = (sel.laneIds ?? []).map((id) => laneName(doc, id));
      return lanes.length ? `${range} · ${lanes.join(', ')}` : range;
    }
    case 'clip': {
      const clip = doc.clips.find((c) => c.id === sel.clipId);
      if (!clip) return 'Removed clip';
      return `${clipName(doc, clip)} · ${laneName(doc, clip.laneId)} · ${formatBarRange(doc, clip.startBeat, clip.startBeat + clip.lengthBeats)}`;
    }
    case 'notes': {
      const pat = doc.patterns.find((p) => p.id === sel.patternId);
      return `${plural(sel.noteIds.length, 'note')} in ${pat?.name ?? 'a removed pattern'}`;
    }
    case 'spectrogram_region': {
      const smp = doc.samples.find((s) => s.id === sel.sampleId);
      return `${smp?.name ?? 'Sample'} · ${formatSeconds(sel.startSec)}–${formatSeconds(sel.endSec)} · ${formatHz(sel.lowHz)}–${formatHz(sel.highHz)}`;
    }
    case 'sample_range': {
      const smp = doc.samples.find((s) => s.id === sel.sampleId);
      return `${smp?.name ?? 'Sample'} · ${formatSeconds(sel.startSec)}–${formatSeconds(sel.endSec)}`;
    }
    case 'item':
      return itemName(doc, sel.targetId);
  }
}
/** Display name for any document id (lane, clip, pattern, instrument, sample, slice, section). */
export function itemName(doc: ProjectDoc, id: string): string {
  const named = [...doc.lanes, ...doc.patterns, ...doc.instruments, ...doc.samples, ...doc.sections].find((x) => x.id === id);
  if (named) return named.name;
  const clip = doc.clips.find((c) => c.id === id);
  if (clip) return clipName(doc, clip);
  for (const s of doc.samples) {
    const slc = s.slices.find((x) => x.id === id);
    if (slc) return `${s.name} · ${slc.name ?? `slice ${s.slices.indexOf(slc) + 1}`}`;
  }
  return 'Removed item';
}

/** Reaction tags: tokens stay in payloads; the owner reads these labels. */
export const REACTION_LABELS: Record<string, string> = {
  like: 'Like',
  dislike: 'Dislike',
  'too-loud': 'Too loud',
  'too-quiet': 'Too quiet',
  'too-busy': 'Too busy',
  timing: 'Timing',
  tone: 'Tone',
  mix: 'Mix',
  revert: 'Revert request',
};
export function reactionLabel(tag: string): string {
  return REACTION_LABELS[tag] ?? tag.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase());
}

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;

/** MIDI note number -> pitch name: 60 -> "C4", 36 -> "C2". */
export function formatMidiNote(midi: number): string {
  const m = Math.round(midi);
  const pc = ((m % 12) + 12) % 12;
  const oct = Math.floor(m / 12) - 1;
  return `${NOTE_NAMES[pc]}${oct}`;
}

/** Stereo pan (-1..+1) -> "Center", "20% L", "50% R". */
export function formatPan(pan: number): string {
  const pct = Math.round(Math.abs(pan) * 100);
  if (pct === 0) return 'Center';
  return `${pct}%${NBSP}${pan < 0 ? 'L' : 'R'}`;
}

/** Ratio 0..1 -> "90%", "99.7%". */
export function formatPercent(ratio: number, digits = 0): string {
  return `${trimNum(Math.max(0, Math.min(100, ratio * 100)), digits)}%`;
}

/** Fit error (0..1) -> "99.7% match". */
export function formatFitMatch(fitError: number): string {
  const matchPct = Math.max(0, Math.min(100, (1 - fitError) * 100));
  return `${matchPct.toFixed(1)}% match`;
}

/** Label (sans) + value (mono) parts for Fit readouts. */
export function formatFitMatchParts(fitError: number): { label: 'Fit'; value: string } {
  return { label: 'Fit', value: formatFitMatch(fitError) };
}

/** "48 kHz · Mono", "48 kHz · Stereo". */
export function formatSampleFormat(sampleRate: number, channels: number): string {
  return `${formatSampleRate(sampleRate)} · ${formatChannels(channels)}`;
}

/** "Loop · bars 2–4", "Loop · bar 5". */
export function formatLoopChip(doc: Pick<ProjectDoc, 'tempo'>, startBeat: number, endBeat: number): string {
  return `Loop · ${formatBarRange(doc, startBeat, endBeat)}`;
}

const ENGINE_TITLES: Record<string, string> = {
  additive: 'Additive',
  subtractive: 'Subtractive',
  fm: 'FM',
  wavetable: 'Wavetable',
  sampler: 'Sampler',
};

export function formatEngineTitle(engine: string): string {
  return ENGINE_TITLES[engine.toLowerCase()] ?? engine.replace(/[-_]/g, ' ').replace(/^./, (c) => c.toUpperCase());
}

export function formatCurveLabel(curve?: string): string {
  if (curve === 'lin') return 'Linear';
  if (curve === 'exp') return 'Exponential';
  return curve ? curve.replace(/^./, (c) => c.toUpperCase()) : 'Exponential';
}

const PARAM_LABELS: Record<string, string> = {
  'amp.gain': 'Gain',
  'amp.env': 'Envelope',
  'amp.velocity': 'Velocity',
  'pitch.tune': 'Tune',
  'pitch.glide': 'Glide',
  voices: 'Voices',
  'filter.type': 'Filter',
  'filter.cutoff': 'Filter cutoff',
  'filter.q': 'Resonance',
  'filter.env': 'Filter envelope',
  'filter.env_amount': 'Filter env depth',
  'filter.keytrack': 'Key tracking',
  'noise.level': 'Noise level',
  'noise.color': 'Noise color',
  'noise.band': 'Noise band',
  'noise.env': 'Noise envelope',
  'lfo.target': 'LFO target',
  'lfo.rate': 'LFO rate',
  'lfo.depth': 'LFO depth',
  partials: 'Partials',
  'partials.phase': 'Partial phase',
  'osc1.wave': 'Osc 1 wave',
  'osc1.level': 'Osc 1 level',
  'osc1.octave': 'Osc 1 octave',
  'osc1.detune': 'Osc 1 detune',
  'osc1.pw': 'Osc 1 pulse width',
  'osc2.wave': 'Osc 2 wave',
  'osc2.level': 'Osc 2 level',
  'osc2.octave': 'Osc 2 octave',
  'osc2.detune': 'Osc 2 detune',
  'osc2.pw': 'Osc 2 pulse width',
  'sub.level': 'Sub level',
  'wave.scan': 'Wave scan',
};

/** Sentence-case manifest label for an instrument parameter path (never raw dotted keys). */
export function formatParamLabel(path: string, docLabel?: string): string {
  if (PARAM_LABELS[path]) return PARAM_LABELS[path];
  if (docLabel && docLabel.trim().length > 0 && docLabel.trim().length <= 28) {
    return docLabel.trim();
  }
  const clean = path.replace(/\./g, ' ').replace(/_/g, ' ').trim();
  return clean ? clean.replace(/^./, (c) => c.toUpperCase()) : 'Parameter';
}

/** Human-formatted instrument parameter value with units (never raw text-format syntax). */
export function formatParamValue(path: string, val: ParamValue, unit?: string): string {
  if (typeof val === 'boolean') return val ? 'On' : 'Off';
  if (typeof val === 'string') {
    if (val === 'exp' || val === 'lin') return formatCurveLabel(val);
    return val.replace(/[-_]/g, ' ').replace(/^./, (c) => c.toUpperCase());
  }
  if (typeof val === 'number') {
    const inferredUnit =
      unit ??
      (path.endsWith('.gain') || path.endsWith('gainDb')
        ? 'dB'
        : path.endsWith('.cutoff') || path.endsWith('.rate')
          ? 'Hz'
          : path.endsWith('.tune') || path.endsWith('.detune')
            ? 'c'
            : path.endsWith('.glide')
              ? 's'
              : path.endsWith('.env_amount')
                ? 'st'
                : undefined);
    if (inferredUnit === 'dB') return formatDb(val);
    if (inferredUnit === 'Hz') return formatHz(val);
    if (inferredUnit === 's') return formatSeconds(val, { ms: val > 0 && val < 1 });
    if (inferredUnit === 'c') {
      const s = signed(val, 1);
      return `${val > 0 && s !== '0' ? '+' : ''}${s}${NBSP}cents`;
    }
    if (inferredUnit === 'st') {
      const s = signed(val, 1);
      return `${val > 0 && s !== '0' ? '+' : ''}${s}${NBSP}st`;
    }
    return signed(val, 3);
  }
  if (Array.isArray(val)) {
    return plural(val.length, path === 'partials' ? 'partial' : 'item');
  }
  if ('a' in val && 'd' in val && 's' in val && 'r' in val) {
    const env = val as { a: number; d: number; s: number; r: number; curve?: string };
    return `${formatSeconds(env.a, { ms: true })} · ${formatSeconds(env.d, { ms: true })} · ${env.s.toFixed(1)} · ${formatSeconds(env.r, { ms: true })}`;
  }
  if ('lo' in val && 'hi' in val) {
    const r = val as { lo: number; hi: number };
    if (unit === 'Hz' || path.endsWith('.band')) {
      return `${formatHz(r.lo)}–${formatHz(r.hi)}`;
    }
    return `${signed(r.lo, 2)}–${signed(r.hi, 2)}`;
  }
  const entries = Object.entries(val as Record<string, { slice: string }>);
  return plural(entries.length, 'mapping');
}

export { formatActorName } from '../shared/change-display.mjs';

const RAW_OP_SUMMARY_RE = /^(?:[a-z]+\.[a-z_]+(?:\s+x\d+)?(?:,\s*[a-z]+\.[a-z_]+(?:\s+x\d+)?)*(?:\s+\([^)]+\))?|undo\s+e\d+(?:_[0-9a-f]+)?|rev\s+\d+\s+·\s+\S+)$/i;

/** Detects raw machine-generated op summaries (e.g. "lane.set (~1)", "undo e29_b0b8fa", "rev 32 · agent"). */
export function isRawOpSummary(summary: string | undefined | null): boolean {
  if (!summary) return true;
  const trimmed = summary.trim();
  if (!trimmed) return true;
  return RAW_OP_SUMMARY_RE.test(trimmed);
}

/**
 * Formats a raw change entry id (e.g. "e29_b0b8fa") for the owner surface:
 * returns "rev 29" (or the change's sentence when preferSummary is set), never the raw id.
 */
export function formatChangeEntryLabel(
  entryId: string,
  lookup?: (id: string) => { revision?: number; summary?: string } | undefined,
  opts: { preferSummary?: boolean } = {},
): string {
  const found = lookup?.(entryId);
  if (opts.preferSummary && found?.summary && !isRawOpSummary(found.summary)) {
    return found.summary.trim();
  }
  if (typeof found?.revision === 'number' && Number.isFinite(found.revision)) {
    return `rev ${found.revision}`;
  }
  const revMatch = /^e(\d+)(?:_[0-9a-f]+)?$/i.exec(entryId.trim());
  if (revMatch) return `rev ${revMatch[1]}`;
  const entMatch = /^ent(\d+)$/i.exec(entryId.trim());
  if (entMatch) return `change ${entMatch[1]}`;
  return 'change';
}

function summarizeLaneSet(before: ProjectDoc, after: ProjectDoc, op: Op): string {
  const id = typeof op.id === 'string' ? op.id : '';
  const prev = before.lanes.find((l) => l.id === id);
  const next = after.lanes.find((l) => l.id === id);
  const name = next?.name ?? prev?.name ?? 'track';
  const changedKeys: string[] = [];
  if (prev && next) {
    if (prev.gainDb !== next.gainDb) changedKeys.push('gain');
    if (prev.pan !== next.pan) changedKeys.push('pan');
    if (prev.mute !== next.mute) changedKeys.push('mute');
    if (prev.solo !== next.solo) changedKeys.push('solo');
    if (prev.name !== next.name) changedKeys.push('name');
    if (prev.instrumentId !== next.instrumentId) changedKeys.push('instrument');
    if (JSON.stringify(prev.eq) !== JSON.stringify(next.eq)) changedKeys.push('eq');
    if (prev.hpfHz !== next.hpfHz) changedKeys.push('hpf');
    if (JSON.stringify(prev.comp) !== JSON.stringify(next.comp)) changedKeys.push('comp');
  }

  if (changedKeys.length === 1 && prev && next) {
    const k = changedKeys[0];
    if (k === 'gain') {
      const delta = next.gainDb - prev.gainDb;
      if (delta < 0) return `Dropped ${name} by ${trimNum(Math.abs(delta), 1)} dB`;
      if (delta > 0) return `Raised ${name} by ${trimNum(delta, 1)} dB`;
      return `Set ${name} gain to ${formatDb(next.gainDb)}`;
    }
    if (k === 'mute') return next.mute ? `Muted ${name}` : `Unmuted ${name}`;
    if (k === 'solo') return next.solo ? `Soloed ${name}` : `Unsoloed ${name}`;
    if (k === 'pan') return `Panned ${name} to ${formatPan(next.pan)}`;
    if (k === 'name') return `Renamed ${prev.name} to ${next.name}`;
    if (k === 'hpf') {
      return next.hpfHz !== undefined
        ? `Set high-pass on ${name} to ${formatHz(next.hpfHz)}`
        : `Cleared high-pass on ${name}`;
    }
    if (k === 'eq') return next.eq ? `Adjusted EQ on ${name}` : `Cleared EQ on ${name}`;
    if (k === 'comp') return next.comp ? `Adjusted compression on ${name}` : `Cleared compression on ${name}`;
    if (k === 'instrument' && next.instrumentId) {
      return `Assigned ${itemName(after, next.instrumentId)} to ${name}`;
    }
  }
  if (changedKeys.length > 0 && changedKeys.every((k) => k === 'eq' || k === 'hpf' || k === 'comp')) {
    return `Updated ${name} channel strip`;
  }
  return `Updated ${name}`;
}

function summarizeClipSet(before: ProjectDoc, after: ProjectDoc, op: Op): string {
  const id = typeof op.id === 'string' ? op.id : '';
  const prev = before.clips.find((c) => c.id === id);
  const next = after.clips.find((c) => c.id === id);
  const label = next ? clipName(after, next) : prev ? clipName(before, prev) : 'clip';
  if (prev && next) {
    const changed: string[] = [];
    if (prev.gainDb !== next.gainDb) changed.push('gain');
    if (prev.startBeat !== next.startBeat) changed.push('start');
    if (prev.lengthBeats !== next.lengthBeats) changed.push('length');
    if (prev.laneId !== next.laneId) changed.push('lane');
    if (prev.loop !== next.loop) changed.push('loop');
    if (changed.length === 1) {
      if (changed[0] === 'gain') {
        const delta = next.gainDb - prev.gainDb;
        if (delta < 0) return `Dropped ${label} by ${trimNum(Math.abs(delta), 1)} dB`;
        if (delta > 0) return `Raised ${label} by ${trimNum(delta, 1)} dB`;
      }
      if (changed[0] === 'start') return `Moved ${label} to ${formatPosition(after, next.startBeat)}`;
      if (changed[0] === 'length') return `Resized ${label} to ${formatLength(after, next.lengthBeats)}`;
      if (changed[0] === 'lane') return `Moved ${label} to ${laneName(after, next.laneId)}`;
      if (changed[0] === 'loop') return next.loop ? `Enabled loop on ${label}` : `Disabled loop on ${label}`;
    }
  }
  return `Updated ${label}`;
}

function summarizeProjectSet(before: ProjectDoc, after: ProjectDoc): string {
  const parts: string[] = [];
  if (before.tempo.bpm !== after.tempo.bpm) parts.push(`tempo to ${formatBpm(after.tempo.bpm)}`);
  if (before.bars !== after.bars) parts.push(`length to ${plural(after.bars, 'bar')}`);
  if (before.tempo.sig[0] !== after.tempo.sig[0] || before.tempo.sig[1] !== after.tempo.sig[1]) {
    parts.push(`time signature to ${after.tempo.sig[0]}/${after.tempo.sig[1]}`);
  }
  if (before.title !== after.title) parts.push(`title to ${after.title}`);
  if (parts.length === 1) return `Set ${parts[0]}`;
  if (parts.length > 1) return `Updated project settings`;
  return 'Updated project settings';
}

function summarizeMasterSet(after: ProjectDoc): string {
  const m = after.master;
  if (!m) return 'Cleared master processing';
  if (m.targetLufs !== undefined && m.limit?.ceilingDb !== undefined) {
    return `Set master loudness to ${formatLoudness(m.targetLufs, m.limit.ceilingDb)}`;
  }
  if (m.targetLufs !== undefined) return `Set master loudness target to ${formatLufs(m.targetLufs)}`;
  if (m.limit?.ceilingDb !== undefined) return `Set master limiter ceiling to ${formatDbfs(m.limit.ceilingDb)}`;
  return 'Updated master bus';
}

function summarizeInstrumentSet(before: ProjectDoc, after: ProjectDoc, op: Op): string {
  const id = typeof op.id === 'string' ? op.id : '';
  const prev = before.instruments.find((i) => i.id === id);
  const next = after.instruments.find((i) => i.id === id);
  const name = next?.name ?? prev?.name ?? 'instrument';
  if (prev && next) {
    if (prev.name !== next.name && JSON.stringify(prev.params) === JSON.stringify(next.params)) {
      return `Renamed ${prev.name} to ${next.name}`;
    }
    const changedParams: string[] = [];
    const allKeys = new Set([...Object.keys(prev.params), ...Object.keys(next.params)]);
    for (const k of allKeys) {
      if (JSON.stringify(prev.params[k]) !== JSON.stringify(next.params[k])) {
        changedParams.push(k);
      }
    }
    if (changedParams.length === 1) {
      const k = changedParams[0];
      const v = next.params[k];
      if (v !== undefined) {
        return `Set ${formatParamLabel(k)} on ${name} to ${formatParamValue(k, v)}`;
      }
      return `Reset ${formatParamLabel(k)} on ${name}`;
    }
  }
  return `Updated ${name}`;
}

function summarizeOpGroup(
  opName: string,
  groupOps: readonly Op[],
  before: ProjectDoc,
  after: ProjectDoc,
  diff: OpsResult['diff'],
): string {
  const n = groupOps.length;
  switch (opName) {
    case 'lane.set':
      if (n === 1) return summarizeLaneSet(before, after, groupOps[0]);
      return `Updated ${plural(n, 'track')}`;
    case 'lane.add': {
      if (n === 1) {
        const addedLane = after.lanes.find((l) => diff.added.includes(l.id)) ?? after.lanes[after.lanes.length - 1];
        const rawName = typeof groupOps[0].name === 'string' ? groupOps[0].name : addedLane?.name;
        return rawName ? `Added ${rawName} track` : 'Added a track';
      }
      return `Added ${plural(n, 'track')}`;
    }
    case 'lane.rm': {
      if (n === 1) {
        const id = typeof groupOps[0].id === 'string' ? groupOps[0].id : '';
        const prev = before.lanes.find((l) => l.id === id);
        return prev ? `Removed ${prev.name} track` : 'Removed a track';
      }
      return `Removed ${plural(n, 'track')}`;
    }
    case 'note.add': {
      const addedNotes = groupOps.flatMap(op => Array.isArray(op.notes) ? op.notes : [op]);
      if (addedNotes.length === 1 && typeof addedNotes[0].pitch === 'number') {
        const patternId = typeof groupOps[0].patternId === 'string' ? groupOps[0].patternId : '';
        const pattern = after.patterns.find(item => item.id === patternId);
        if (pattern) return `Added ${formatMidiNote(addedNotes[0].pitch)} to ${pattern.name}`;
      }
      const byPat = new Map<string, number>();
      for (const op of groupOps) {
        const pid = typeof op.patternId === 'string' ? op.patternId : '';
        byPat.set(pid, (byPat.get(pid) ?? 0) + (Array.isArray(op.notes) ? op.notes.length : 1));
      }
      if (byPat.size === 1) {
        const [pid, count] = [...byPat.entries()][0];
        const pat = after.patterns.find((p) => p.id === pid) ?? before.patterns.find((p) => p.id === pid);
        return pat ? `Added ${plural(count, 'note')} to ${pat.name}` : `Added ${plural(count, 'note')}`;
      }
      return `Added ${plural(n, 'note')}`;
    }
    case 'note.set': {
      const items = groupOps.flatMap(op => Array.isArray(op.notes) ? op.notes : [op]);
      if (items.length === 1 && typeof items[0].id === 'string') {
        const id = items[0].id;
        const oldPattern = before.patterns.find(pattern => pattern.notes.some(note => note.id === id));
        const newPattern = after.patterns.find(pattern => pattern.notes.some(note => note.id === id));
        const oldNote = oldPattern?.notes.find(note => note.id === id);
        const newNote = newPattern?.notes.find(note => note.id === id);
        const pattern = newPattern ?? oldPattern;
        const note = newNote ?? oldNote;
        if (pattern && note) {
          const name = `${formatMidiNote(note.pitch)} in ${pattern.name}`;
          if (oldNote && newNote && oldNote.startBeat !== newNote.startBeat) return `Moved ${name} to ${formatPosition(after, newNote.startBeat).replace(/^Bar/, 'bar')}`;
          return `Updated ${name}`;
        }
      }
      const byPat = new Map<string, number>();
      for (const op of groupOps) {
        const pid = typeof op.patternId === 'string' ? op.patternId : '';
        byPat.set(pid, (byPat.get(pid) ?? 0) + 1);
      }
      if (byPat.size === 1) {
        const [pid, count] = [...byPat.entries()][0];
        const pat = after.patterns.find((p) => p.id === pid) ?? before.patterns.find((p) => p.id === pid);
        return pat ? `Updated ${plural(count, 'note')} in ${pat.name}` : `Updated ${plural(count, 'note')}`;
      }
      return `Updated ${plural(n, 'note')}`;
    }
    case 'note.rm': {
      const ids = groupOps.flatMap(op => Array.isArray(op.ids) ? op.ids : typeof op.id === 'string' ? [op.id] : []);
      if (ids.length === 1) {
        const pattern = before.patterns.find(item => item.notes.some(note => note.id === ids[0]));
        const note = pattern?.notes.find(item => item.id === ids[0]);
        if (pattern && note) return `Removed ${formatMidiNote(note.pitch)} from ${pattern.name}`;
      }
      let total = 0;
      const pats = new Set<string>();
      for (const op of groupOps) {
        const pid = typeof op.patternId === 'string' ? op.patternId : '';
        if (pid) pats.add(pid);
        if (Array.isArray(op.ids)) total += op.ids.length;
        else total += 1;
      }
      if (pats.size === 1) {
        const pid = [...pats][0];
        const pat = after.patterns.find((p) => p.id === pid) ?? before.patterns.find((p) => p.id === pid);
        return pat ? `Removed ${plural(total, 'note')} from ${pat.name}` : `Removed ${plural(total, 'note')}`;
      }
      return `Removed ${plural(total, 'note')}`;
    }
    case 'note.clear':
    case 'note.replace': {
      const id = typeof groupOps[0].patternId === 'string' ? groupOps[0].patternId : '';
      const pattern = after.patterns.find(p => p.id === id) ?? before.patterns.find(p => p.id === id);
      const name = pattern?.name ?? 'the pattern';
      return opName === 'note.clear' ? `Cleared notes from ${name}` : `Replaced notes in ${name}`;
    }
    case 'clip.add': {
      if (n === 1) {
        const addedClip = after.clips.find((c) => diff.added.includes(c.id));
        if (addedClip) {
          return `Added ${clipName(after, addedClip)} on ${laneName(after, addedClip.laneId)}`;
        }
        return 'Added a clip';
      }
      return `Added ${plural(n, 'clip')}`;
    }
    case 'clip.set':
      if (n === 1) return summarizeClipSet(before, after, groupOps[0]);
      return `Updated ${plural(n, 'clip')}`;
    case 'clip.rm': {
      if (n === 1) {
        const id = typeof groupOps[0].id === 'string' ? groupOps[0].id : '';
        const prev = before.clips.find((c) => c.id === id);
        return prev ? `Removed ${clipName(before, prev)} from ${laneName(before, prev.laneId)}` : 'Removed a clip';
      }
      return `Removed ${plural(n, 'clip')}`;
    }
    case 'pattern.add': {
      if (n === 1) {
        const rawName = typeof groupOps[0].name === 'string' ? groupOps[0].name : undefined;
        return rawName ? `Added pattern ${rawName}` : 'Added a pattern';
      }
      return `Added ${plural(n, 'pattern')}`;
    }
    case 'pattern.set': {
      if (n === 1) {
        const id = typeof groupOps[0].id === 'string' ? groupOps[0].id : '';
        const next = after.patterns.find((p) => p.id === id) ?? before.patterns.find((p) => p.id === id);
        return next ? `Updated pattern ${next.name}` : 'Updated a pattern';
      }
      return `Updated ${plural(n, 'pattern')}`;
    }
    case 'pattern.rm': {
      if (n === 1) {
        const id = typeof groupOps[0].id === 'string' ? groupOps[0].id : '';
        const prev = before.patterns.find((p) => p.id === id);
        return prev ? `Removed pattern ${prev.name}` : 'Removed a pattern';
      }
      return `Removed ${plural(n, 'pattern')}`;
    }
    case 'instrument.add': {
      if (n === 1) {
        const rawName = typeof groupOps[0].name === 'string' ? groupOps[0].name : undefined;
        return rawName ? `Added instrument ${rawName}` : 'Added an instrument';
      }
      return `Added ${plural(n, 'instrument')}`;
    }
    case 'instrument.set':
      if (n === 1) return summarizeInstrumentSet(before, after, groupOps[0]);
      return `Updated ${plural(n, 'instrument')}`;
    case 'instrument.rm': {
      if (n === 1) {
        const id = typeof groupOps[0].id === 'string' ? groupOps[0].id : '';
        const prev = before.instruments.find((i) => i.id === id);
        return prev ? `Removed instrument ${prev.name}` : 'Removed an instrument';
      }
      return `Removed ${plural(n, 'instrument')}`;
    }
    case 'sample.add': {
      if (n === 1) {
        const rawName = typeof groupOps[0].name === 'string' ? groupOps[0].name : undefined;
        return rawName ? `Added sample ${rawName}` : 'Added a sample';
      }
      return `Added ${plural(n, 'sample')}`;
    }
    case 'sample.set': {
      if (n === 1) {
        const id = typeof groupOps[0].id === 'string' ? groupOps[0].id : '';
        const next = after.samples.find((s) => s.id === id) ?? before.samples.find((s) => s.id === id);
        return next ? `Updated sample ${next.name}` : 'Updated a sample';
      }
      return `Updated ${plural(n, 'sample')}`;
    }
    case 'sample.rm': {
      if (n === 1) {
        const id = typeof groupOps[0].id === 'string' ? groupOps[0].id : '';
        const prev = before.samples.find((s) => s.id === id);
        return prev ? `Removed sample ${prev.name}` : 'Removed a sample';
      }
      return `Removed ${plural(n, 'sample')}`;
    }
    case 'slice.auto': {
      const id = typeof groupOps[0].sampleId === 'string' ? groupOps[0].sampleId : '';
      const sample = after.samples.find(item => item.id === id) ?? before.samples.find(item => item.id === id);
      return sample ? `Sliced ${sample.name}` : 'Sliced a sample';
    }
    case 'slice.add': {
      const smpIds = new Set(groupOps.map((o) => (typeof o.sampleId === 'string' ? o.sampleId : '')).filter(Boolean));
      if (smpIds.size === 1) {
        const smp = after.samples.find((s) => s.id === [...smpIds][0]);
        return smp ? `Added ${plural(n, 'slice')} to ${smp.name}` : `Added ${plural(n, 'slice')}`;
      }
      return `Added ${plural(n, 'slice')}`;
    }
    case 'slice.set': {
      const smpIds = new Set(groupOps.map((o) => (typeof o.sampleId === 'string' ? o.sampleId : '')).filter(Boolean));
      if (smpIds.size === 1) {
        const smp = after.samples.find((s) => s.id === [...smpIds][0]);
        return smp ? `Updated ${plural(n, 'slice')} in ${smp.name}` : `Updated ${plural(n, 'slice')}`;
      }
      return `Updated ${plural(n, 'slice')}`;
    }
    case 'slice.rm': {
      const smpIds = new Set(groupOps.map((o) => (typeof o.sampleId === 'string' ? o.sampleId : '')).filter(Boolean));
      if (smpIds.size === 1) {
        const smp = before.samples.find((s) => s.id === [...smpIds][0]);
        return smp ? `Removed ${plural(n, 'slice')} from ${smp.name}` : `Removed ${plural(n, 'slice')}`;
      }
      return `Removed ${plural(n, 'slice')}`;
    }
    case 'section.add': {
      if (n === 1) {
        const rawName = typeof groupOps[0].name === 'string' ? groupOps[0].name : undefined;
        return rawName ? `Added section ${rawName}` : 'Added a section';
      }
      return `Added ${plural(n, 'section')}`;
    }
    case 'section.set': {
      if (n === 1) {
        const id = typeof groupOps[0].id === 'string' ? groupOps[0].id : '';
        const next = after.sections.find((s) => s.id === id) ?? before.sections.find((s) => s.id === id);
        return next ? `Updated section ${next.name}` : 'Updated a section';
      }
      return `Updated ${plural(n, 'section')}`;
    }
    case 'section.rm': {
      if (n === 1) {
        const id = typeof groupOps[0].id === 'string' ? groupOps[0].id : '';
        const prev = before.sections.find((s) => s.id === id);
        return prev ? `Removed section ${prev.name}` : 'Removed a section';
      }
      return `Removed ${plural(n, 'section')}`;
    }
    case 'project.set':
      return summarizeProjectSet(before, after);
    case 'master.set':
      return summarizeMasterSet(after);
    case 'bus.set':
      return 'Updated effects buses';
    case 'auto.set':
    case 'auto.clear': {
      const target = typeof groupOps[0].target === 'string' ? groupOps[0].target : 'master';
      const label = target === 'master' ? 'master' : laneName(after, target);
      return opName === 'auto.set' ? `Updated automation on ${label}` : `Cleared automation on ${label}`;
    }
    case 'instrument.patch': {
      const id = [...diff.added, ...diff.updated].find(item => after.instruments.some(instrument => instrument.id === item));
      return id ? `Updated instrument ${itemName(after, id)}` : 'Updated an instrument';
    }
    case 'ask.add':
      return n === 1 ? 'Asked a question' : `Added ${plural(n, 'question')}`;
    case 'ask.reply':
      return n === 1 ? 'Replied to a question' : `Replied to ${plural(n, 'question')}`;
    case 'ask.set_status': {
      const st = typeof groupOps[0]?.status === 'string' ? groupOps[0].status : '';
      if (st === 'resolved') return 'Resolved a question';
      if (st === 'open') return 'Reopened a question';
      return 'Updated a question';
    }
    case 'analysis.record': {
      const sid = typeof groupOps[0]?.sampleId === 'string' ? groupOps[0].sampleId : '';
      const smp = after.samples.find((s) => s.id === sid) ?? before.samples.find((s) => s.id === sid);
      return smp ? `Analysed ${smp.name}` : 'Analysed sample';
    }
    case 'engine.add':
      return 'Added a synth engine';
    default:
      return formatDiffSentence(after, diff);
  }
}

/**
 * Deterministic plain English sentence describing an ops batch using names from the project, never ids.
 */
export function formatChangeSentence(
  before: ProjectDoc,
  after: ProjectDoc,
  ops: readonly Op[],
  diff: OpsResult['diff'],
): string {
  if (ops.length === 0) return 'No changes';
  const groups = new Map<string, Op[]>();
  for (const op of ops) {
    const list = groups.get(op.op);
    if (list) list.push(op);
    else groups.set(op.op, [op]);
  }
  const clauses: string[] = [];
  for (const [opName, groupOps] of groups) {
    const clause = summarizeOpGroup(opName, groupOps, before, after, diff);
    if (clause && !clauses.includes(clause)) {
      clauses.push(clause);
    }
  }
  if (clauses.length === 0) return formatDiffSentence(after, diff);
  if (clauses.length === 1) return clauses[0];
  if (clauses.length === 2) {
    const secondLower = clauses[1].charAt(0).toLowerCase() + clauses[1].slice(1);
    return `${clauses[0]} and ${secondLower}`;
  }
  return `${clauses[0]} (${plural(clauses.length - 1, 'more change')})`;
}

/** Describe historical operations from the surviving identifiers and current project state. */
export function formatLegacyChangeSentence(doc: ProjectDoc | null, summary: string | undefined, diff: OpsResult['diff'], touchedIds: readonly string[] = []): string {
  if (summary && !isRawOpSummary(summary)) return summary.trim();
  const kind = /^([a-z]+\.[a-z_]+)/i.exec(summary?.trim() ?? '')?.[1] ?? '';
  const added = diff.added ?? [], updated = diff.updated ?? [], removed = diff.removed ?? [];
  const ids = [...added, ...updated, ...removed, ...touchedIds];
  if (kind.startsWith('note.') && doc) {
    for (const pattern of doc.patterns) {
      const note = pattern.notes.find(item => ids.includes(item.id));
      if (note) return `Edited ${formatMidiNote(note.pitch)} in ${pattern.name} (now at ${formatPosition(doc, note.startBeat).replace(/^Bar/, 'bar')})`;
    }
    const pattern = doc.patterns.find(item => ids.includes(item.id));
    if (pattern) return `Edited notes in ${pattern.name}`;
  }
  const fallback = formatDiffSentence(doc, { added, updated: !added.length && !updated.length && !removed.length ? [...touchedIds] : updated, removed });
  if (fallback !== 'Updated project' && fallback !== 'Updated items') return fallback;
  const noun: Record<string, string> = { note: 'note', clip: 'clip', lane: 'track', pattern: 'pattern', instrument: 'instrument', sample: 'sample', slice: 'slice', section: 'section', auto: 'automation', bus: 'effects bus', master: 'master bus', project: 'project settings', analysis: 'analysis' };
  const subject = noun[kind.split('.')[0]];
  return subject ? `Edited ${subject === 'automation' || subject === 'project settings' || subject === 'analysis' ? '' : 'a '}${subject}` : fallback;
}

/**
 * Fallback owner-facing sentence when only a diff and document snapshot are available (never emits ids).
 */
export function formatDiffSentence(doc: ProjectDoc | null, diff: OpsResult['diff']): string {
  const describeId = (id: string): string => {
    if (id === 'project') return 'project settings';
    if (!doc) return 'item';
    if (/^n\d+$/.test(id)) return 'note';
    if (/^(?:cmt|ask)\d+$/.test(id)) return 'question';
    if (/^ana\d+$/.test(id)) return 'analysis';
    const name = itemName(doc, id);
    return name === 'Removed item' ? 'item' : name;
  };

  const added = diff.added ?? [];
  const updated = diff.updated ?? [];
  const removed = diff.removed ?? [];

  if (added.length > 0 && updated.length === 0 && removed.length === 0) {
    if (added.every((id) => /^n\d+$/.test(id))) return `Added ${plural(added.length, 'note')}`;
    if (added.every((id) => /^slc\d+$/.test(id))) return `Added ${plural(added.length, 'slice')}`;
    if (added.length === 1) return `Added ${describeId(added[0])}`;
    return `Added ${plural(added.length, 'item')}`;
  }
  if (updated.length > 0 && added.length === 0 && removed.length === 0) {
    if (updated.length === 1) return `Updated ${describeId(updated[0])}`;
    return `Updated ${plural(updated.length, 'item')}`;
  }
  if (removed.length > 0 && added.length === 0 && updated.length === 0) {
    if (removed.every((id) => /^n\d+$/.test(id))) return `Removed ${plural(removed.length, 'note')}`;
    if (removed.length === 1) return `Removed ${describeId(removed[0])}`;
    return `Removed ${plural(removed.length, 'item')}`;
  }
  const total = added.length + updated.length + removed.length;
  if (total === 0) return 'Updated project';
  if (updated.length === 1) return `Updated ${describeId(updated[0])}`;
  if (added.length === 1) return `Added ${describeId(added[0])}`;
  return `Updated ${plural(total, 'item')}`;
}

/** Translate historical summaries at the owner surface while preserving IDs. */
export function trackVocabulary(text: string): string {
  return text.replace(/\blanes?\b/gi, (word) => {
    const replacement = word.length === 5 ? 'tracks' : 'track';
    return word[0] === 'L' ? replacement[0].toUpperCase() + replacement.slice(1) : replacement;
  });
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** When a project last changed, as a person reads it: `just now`, `5m ago`, `3h ago`, `yesterday`, `4d ago`, `Mar 4`. */
export function formatUpdatedAgo(updatedAt: number, now: number = Date.now()): string {
  const minutes = Math.floor(Math.max(0, now - updatedAt) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days === 1) return 'yesterday';
  if (days < 7) return `${days}d ago`;
  const date = new Date(updatedAt);
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return `${MONTHS[date.getMonth()]} ${date.getDate()}${sameYear ? '' : `, ${date.getFullYear()}`}`;
}
