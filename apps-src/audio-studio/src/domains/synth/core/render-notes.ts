import * as wavefile from 'wavefile';

const WaveFile: typeof wavefile.WaveFile = Reflect.get(wavefile, 'WaveFile') ?? Reflect.get(wavefile, 'default')?.WaveFile;
import type { EngineDef, Instrument, Pcm, VoiceFactory } from '../../../shared/contract';
import { BLOCK_SIZE, clamp, parsePitch } from './dsp-math';
import { createVoiceFromGraph } from './graph';
import { assignLyricsToNotes } from './phonemes';
import { deriveSeed, hashString } from './prng';
import { BUILT_IN_ENGINE_MAP } from './registry';
import { VoiceAllocator } from './voice-allocator';

export interface RenderNote {
  pitch: number;
  startSec: number;
  durSec: number;
  velocity?: number;
  seed?: number;
  id?: string;
  lyric?: string;
  prevLyric?: string;
}

export interface RenderNotesOptions {
  sampleRate?: number;
  durationSec?: number;
  tailSec?: number;
  lyrics?: string;
  pcm?: (sampleId: string) => Pcm | undefined;
  engine?: EngineDef;
  createVoice?: VoiceFactory;
}

export interface RenderNotesResult {
  sampleRate: number;
  frames: number;
  left: Float32Array;
  right: Float32Array;
}

interface ScheduledEvent {
  frame: number;
  kind: 'noteOn' | 'noteOff';
  noteIndex: number;
  pitch: number;
  velocity: number;
  seed: number;
  lyric?: string;
  prevLyric?: string;
  durSec?: number;
}

/**
 * Compute deterministic seed for a note when caller omits explicit `seed`.
 */
export function deterministicNoteSeed(note: RenderNote, index: number): number {
  if (typeof note.seed === 'number' && Number.isFinite(note.seed)) {
    return (note.seed | 0) || 1;
  }
  if (note.id) {
    return hashString(note.id);
  }
  const base = hashString(`${index}:${note.pitch}:${Math.round(note.startSec * 10000)}`);
  return deriveSeed(base, index + 1);
}

/**
 * Parse a compact CLI note sequence like "C4:1 E4:1 G4:2" (durations in beats)
 * into RenderNote[] at the given BPM. Supports rests ("R:1" / "-:1"), optional
 * velocity ("C4:1v0.8"), and optional explicit beat position ("C4:1@2").
 */
export function parseNotesString(spec: string, bpm: number): { notes: RenderNote[]; totalBeats: number } {
  const secPerBeat = 60.0 / bpm;
  const tokens = spec.trim().split(/[\s,]+/).filter(Boolean);
  const notes: RenderNote[] = [];
  let cursorBeat = 0;
  let maxEndBeat = 0;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    // Syntax: <pitch|R>[:<durBeats>][@<startBeat>][v<vel>]
    const m = /^([A-Ga-g][#b]?-?\d+|[mM]\d+|[Rr-])(?::(\d+(?:\.\d+)?))?(?:@(\d+(?:\.\d+)?))?(?:v(\d+(?:\.\d+)?))?$/.exec(tok);
    if (!m) {
      throw new Error(`Invalid note token "${tok}" in --notes (expected e.g. "C4:1 E4:1 G4:2").`);
    }
    const pitchRaw = m[1];
    const durBeats = m[2] !== undefined ? Number(m[2]) : 1;
    const explicitStart = m[3] !== undefined ? Number(m[3]) : undefined;
    const vel = m[4] !== undefined ? clamp(Number(m[4]), 0, 1) : 0.85;

    if (!Number.isFinite(durBeats) || durBeats <= 0) {
      throw new Error(`Invalid note duration in "${tok}".`);
    }

    const startBeat = explicitStart !== undefined ? explicitStart : cursorBeat;
    const endBeat = startBeat + durBeats;
    if (explicitStart === undefined) {
      cursorBeat = endBeat;
    }
    if (endBeat > maxEndBeat) maxEndBeat = endBeat;

    if (pitchRaw === 'R' || pitchRaw === 'r' || pitchRaw === '-') {
      continue;
    }

    const pitch = parsePitch(pitchRaw);
    if (pitch === null) {
      throw new Error(`Invalid pitch "${pitchRaw}" in --notes.`);
    }

    notes.push({
      pitch,
      startSec: startBeat * secPerBeat,
      durSec: durBeats * secPerBeat,
      velocity: vel,
      seed: deriveSeed(hashString(`note:${i}:${pitch}`), i + 1),
    });
  }

  return { notes, totalBeats: maxEndBeat };
}

/**
 * Deterministic offline note renderer for one instrument.
 * Processes in fixed 128-frame quanta split at exact event frames,
 * matching the AudioWorklet processor sample-for-sample.
 */
export function renderNotes(
  instrument: Instrument,
  notes: RenderNote[],
  opts: RenderNotesOptions = {},
): RenderNotesResult {
  const sampleRate = opts.sampleRate ?? 48000;
  const pcmLookup = opts.pcm ?? (() => undefined);

  const factory: VoiceFactory =
    opts.createVoice ??
    ((inst, ev, sr, pcmFn) => {
      const engine = opts.engine ?? BUILT_IN_ENGINE_MAP.get(inst.engine);
      if (!engine) {
        throw new Error(`Unknown synth engine "${inst.engine}".`);
      }
      return createVoiceFromGraph(engine, inst, ev, sr, pcmFn);
    });

  let maxNoteEndSec = 0;
  for (const n of notes) {
    const end = Math.max(0, n.startSec) + Math.max(0, n.durSec);
    if (end > maxNoteEndSec) maxNoteEndSec = end;
  }

  const tailSec = opts.tailSec ?? 0;
  const totalSec = opts.durationSec !== undefined ? opts.durationSec : maxNoteEndSec + tailSec;
  const totalFrames = Math.max(0, Math.round(totalSec * sampleRate));

  const left = new Float32Array(totalFrames);
  const right = new Float32Array(totalFrames);

  if (totalFrames === 0 || notes.length === 0) {
    return { sampleRate, frames: totalFrames, left, right };
  }

  // Assign lyrics (when provided via opts.lyrics) across notes grouped by onset time
  const lyricAssignments = opts.lyrics?.trim()
    ? assignLyricsToNotes(notes, (n) => n.startSec, opts.lyrics)
    : null;

  // Quantize note events to integer frames (ADR D3)
  const events: ScheduledEvent[] = [];
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    const assigned = lyricAssignments ? lyricAssignments[i] : null;
    if (assigned?.isRest || n.lyric?.trim() === '_') {
      continue;
    }
    const lyric = n.lyric ?? assigned?.lyric;
    const prevLyric = n.prevLyric ?? assigned?.prevLyric;
    const startFrame = Math.max(0, Math.round(n.startSec * sampleRate));
    const endFrame = Math.max(startFrame, Math.round((n.startSec + n.durSec) * sampleRate));
    const velocity = clamp(n.velocity ?? 0.85, 0, 1);
    const seed = deterministicNoteSeed(n, i);

    if (startFrame < totalFrames) {
      events.push({
        frame: startFrame,
        kind: 'noteOn',
        noteIndex: i,
        pitch: n.pitch,
        velocity,
        seed,
        ...(lyric !== undefined ? { lyric } : {}),
        ...(prevLyric !== undefined ? { prevLyric } : {}),
        durSec: n.durSec,
      });
    }
    if (endFrame < totalFrames) {
      events.push({ frame: endFrame, kind: 'noteOff', noteIndex: i, pitch: n.pitch, velocity, seed });
    }
  }

  // Deterministic sort: by frame, noteOff before noteOn at same frame, then noteIndex
  events.sort((a, b) => {
    if (a.frame !== b.frame) return a.frame - b.frame;
    if (a.kind !== b.kind) return a.kind === 'noteOff' ? -1 : 1;
    return a.noteIndex - b.noteIndex;
  });

  const allocator = new VoiceAllocator(sampleRate);
  let evCursor = 0;

  // Render in fixed 128-frame blocks matching AudioWorklet quantum boundaries
  for (let blockStart = 0; blockStart < totalFrames; blockStart += BLOCK_SIZE) {
    const blockEnd = Math.min(totalFrames, blockStart + BLOCK_SIZE);
    let pos = blockStart;

    while (pos < blockEnd) {
      // Dispatch all events scheduled at `pos`
      while (evCursor < events.length && events[evCursor].frame <= pos) {
        const ev = events[evCursor++];
        if (ev.kind === 'noteOn') {
          allocator.noteOn(instrument, ev.noteIndex, ev.pitch, () => factory(
            instrument,
            {
              pitch: ev.pitch,
              velocity: ev.velocity,
              seed: ev.seed,
              ...(ev.lyric !== undefined ? { lyric: ev.lyric } : {}),
              ...(ev.prevLyric !== undefined ? { prevLyric: ev.prevLyric } : {}),
              ...(ev.durSec !== undefined ? { durSec: ev.durSec } : {}),
            },
            sampleRate,
            pcmLookup,
          ));
        } else {
          allocator.noteOff(ev.noteIndex, ev.pitch);
        }
      }

      // Render up to next event frame or blockEnd
      const nextEvFrame = evCursor < events.length ? events[evCursor].frame : blockEnd;
      const sliceEnd = Math.min(blockEnd, nextEvFrame);
      const count = sliceEnd - pos;

      if (count > 0) {
        allocator.render(left, right, pos, count);
        pos = sliceEnd;
      }
    }
  }

  return { sampleRate, frames: totalFrames, left, right };
}

/**
 * Deterministic Float32 -> 24-bit signed PCM WAV encoder using `wavefile`.
 * Uses fixed round-half-away-from-zero quantization and standard RIFF PCM header
 * with no timestamps or metadata chunks.
 */
export function encodeWav24(left: Float32Array, right: Float32Array, sampleRate: number): Uint8Array {
  const frames = Math.min(left.length, right.length);
  const intL = new Int32Array(frames);
  const intR = new Int32Array(frames);
  const scale = 8388607; // 2^23 - 1

  for (let i = 0; i < frames; i++) {
    const l = clamp(left[i], -1.0, 1.0);
    const r = clamp(right[i], -1.0, 1.0);
    intL[i] = clamp(Math.round(l * scale), -8388608, 8388607);
    intR[i] = clamp(Math.round(r * scale), -8388608, 8388607);
  }

  const wav = new WaveFile();
  wav.fromScratch(2, sampleRate, '24', [intL, intR]);
  return wav.toBuffer();
}
