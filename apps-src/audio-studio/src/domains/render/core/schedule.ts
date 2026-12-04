import type { AutomationLane, AuxBuses, Lane, MasterBus, ProjectDoc } from '../../../shared/contract';
import { assignLyricsToNotes, type AssignedNoteLyric } from '../../synth/core/phonemes';

export const BLOCK_SIZE = 128;
export const MAX_TAIL_SEC = 10;

export interface ScheduledNote {
  laneId: string;
  clipId: string;
  instrumentId: string;
  noteId: string;
  pitch: number;
  velocity: number;
  seed: number;
  startFrame: number;
  endFrame: number;
  clipGainDb: number;
  pitchExpression?: string;
  pitchDurationBeats?: number;
  lyric?: string;
  prevLyric?: string;
}

export interface ScheduledSample {
  laneId: string;
  clipId: string;
  sampleId: string;
  sliceId?: string;
  startFrame: number;
  endFrame: number;
  regionStartSec: number;
  regionEndSec: number;
  initialOffsetSec: number;
  loop: boolean;
  gainDb: number;
}

export interface LaneScheduleConfig {
  id: string;
  name: string;
  kind: 'instrument' | 'audio';
  stem: string;
  gainDb: number;
  pan: number;
  mute: boolean;
  solo: boolean;
  eq?: Lane['eq'];
  hpfHz?: number;
  drive?: Lane['drive'];
  filter?: Lane['filter'];
  chorus?: Lane['chorus'];
  comp?: Lane['comp'];
  sends?: Lane['sends'];
  duck?: Lane['duck'];
}

export interface RenderSchedule {
  sampleRate: number;
  bpm: number;
  beatsPerBar: number;
  fromBeat: number;
  toBeat: number;
  rangeFrames: number;
  blockSize: number;
  maxTailFrames: number;
  lanes: LaneScheduleConfig[];
  notes: ScheduledNote[];
  samples: ScheduledSample[];
  master?: MasterBus;
  buses?: AuxBuses;
  automation?: AutomationLane[];
}

export interface ScheduleOptions {
  fromBeat?: number;
  toBeat?: number;
  signal?: AbortSignal;
}

/** Deterministic FNV-1a 32-bit non-zero unsigned seed. */
export function hashSeed(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  const u = h >>> 0;
  return u === 0 ? 1 : u;
}

/**
 * Parse a 1-based bar range (`"1..9"` → bars 1..8 inclusive, i.e. [0, 8*beatsPerBar)).
 * Also accepts a single bar `"3"` → bar 3 only (`3..4`).
 */
export function parseBarsRange(
  barsSpec: string,
  beatsPerBar: number,
): { fromBeat: number; toBeat: number } {
  const trimmed = barsSpec.trim();
  const rangeMatch = /^(\d+)\.\.(\d+)$/.exec(trimmed);
  if (rangeMatch) {
    const startBar = Number(rangeMatch[1]);
    const endBar = Number(rangeMatch[2]);
    if (!Number.isInteger(startBar) || !Number.isInteger(endBar) || startBar < 1 || endBar <= startBar) {
      throw new Error(`Invalid bar range "${barsSpec}": expected a..b with 1 <= a < b`);
    }
    return {
      fromBeat: (startBar - 1) * beatsPerBar,
      toBeat: (endBar - 1) * beatsPerBar,
    };
  }
  const singleMatch = /^(\d+)$/.exec(trimmed);
  if (singleMatch) {
    const bar = Number(singleMatch[1]);
    if (!Number.isInteger(bar) || bar < 1) {
      throw new Error(`Invalid bar "${barsSpec}": expected positive integer`);
    }
    return {
      fromBeat: (bar - 1) * beatsPerBar,
      toBeat: bar * beatsPerBar,
    };
  }
  throw new Error(`Invalid bar range "${barsSpec}": expected format a..b (e.g. 1..9)`);
}

/**
 * Convert a project document into frame-exact, deterministically sorted note
 * and sample events for the requested beat range.
 */
export function scheduleProject(doc: ProjectDoc, opts: ScheduleOptions = {}): RenderSchedule {
  opts.signal?.throwIfAborted();
  const sampleRate = doc.sampleRate > 0 ? doc.sampleRate : 48000;
  const bpm = doc.tempo.bpm > 0 ? doc.tempo.bpm : 120;
  const beatsPerBar = doc.tempo.sig[0] > 0 ? doc.tempo.sig[0] : 4;
  const secPerBeat = 60 / bpm;

  const fromBeat = opts.fromBeat ?? 0;
  const defaultEndBeat = Math.max(0, doc.bars) * beatsPerBar;
  const toBeat = opts.toBeat ?? defaultEndBeat;

  const beatToFrame = (beat: number): number =>
    Math.round((beat - fromBeat) * secPerBeat * sampleRate);

  const rangeFrames = toBeat > fromBeat ? Math.max(0, beatToFrame(toBeat)) : 0;
  const maxTailFrames = Math.round(MAX_TAIL_SEC * sampleRate);

  const laneById = new Map(doc.lanes.map((l) => [l.id, l]));
  const patternById = new Map(doc.patterns.map((p) => [p.id, p]));
  const sampleById = new Map(doc.samples.map((s) => [s.id, s]));

  const lanes: LaneScheduleConfig[] = doc.lanes.map((l) => ({
    id: l.id,
    name: l.name,
    kind: l.kind,
    stem: l.stem,
    gainDb: l.gainDb,
    pan: l.pan,
    mute: l.mute,
    solo: l.solo,
    ...(l.eq !== undefined ? { eq: { ...l.eq } } : {}),
    ...(l.hpfHz !== undefined ? { hpfHz: l.hpfHz } : {}),
    ...(l.drive !== undefined ? { drive: { ...l.drive } } : {}),
    ...(l.filter !== undefined ? { filter: { ...l.filter } } : {}),
    ...(l.chorus !== undefined ? { chorus: { ...l.chorus } } : {}),
    ...(l.comp !== undefined ? { comp: { ...l.comp } } : {}),
    ...(l.sends !== undefined ? { sends: { ...l.sends } } : {}),
    ...(l.duck !== undefined ? { duck: { ...l.duck } } : {}),
  }));

  const notes: ScheduledNote[] = [];
  const samples: ScheduledSample[] = [];
  const EPS = 1e-9;

  if (rangeFrames > 0) {
    for (const clip of doc.clips) {
      const lane = laneById.get(clip.laneId);
      if (!lane) continue;

      const clipStart = clip.startBeat;
      const clipLen = clip.lengthBeats;
      const clipEnd = clipStart + clipLen;
      if (clipLen <= 0 || clipEnd <= fromBeat + EPS || clipStart >= toBeat - EPS) {
        continue;
      }

      if (clip.source.kind === 'pattern') {
        const pattern = patternById.get(clip.source.patternId);
        if (!pattern || pattern.lengthBeats <= 0) continue;

        const instrumentId = lane.instrumentId ?? pattern.instrumentId;
        if (!instrumentId) continue;

        const patLen = pattern.lengthBeats;
        const offsetBeats = clip.offsetBeats || 0;

        // Precompute per-note lyric assignments (chord-grouped, '-' hold, '_' rest) when pattern has lyrics
        let lyricByNoteId: Map<string, AssignedNoteLyric> | null = null;
        if (pattern.lyrics && pattern.lyrics.trim().length > 0 && pattern.notes.length > 0) {
          const sortedPatNotes = [...pattern.notes].sort(
            (a, b) => a.startBeat - b.startBeat || a.pitch - b.pitch || a.id.localeCompare(b.id),
          );
          const assigned = assignLyricsToNotes(sortedPatNotes, (n) => n.startBeat, pattern.lyrics);
          lyricByNoteId = new Map();
          for (let idx = 0; idx < sortedPatNotes.length; idx++) {
            lyricByNoteId.set(sortedPatNotes[idx].id, assigned[idx]);
          }
        }

        if (!clip.loop) {
          for (const note of pattern.notes) {
            const lyricEntry = lyricByNoteId?.get(note.id);
            if (lyricEntry?.isRest) continue;

            const localStart = note.startBeat - offsetBeats;
            if (localStart < -EPS || localStart >= clipLen - EPS) continue;
            const localEnd = Math.min(note.startBeat + note.durBeats - offsetBeats, clipLen);
            if (localEnd <= localStart + EPS) continue;

            const absStart = clipStart + localStart;
            const absEnd = Math.min(clipStart + localEnd, toBeat);
            if (absStart < fromBeat - EPS || absStart >= toBeat - EPS || absEnd <= absStart + EPS) {
              continue;
            }

            const startFrame = Math.max(0, Math.min(rangeFrames - 1, beatToFrame(absStart)));
            const endFrame = Math.max(startFrame + 1, Math.min(rangeFrames, beatToFrame(absEnd)));
            notes.push({
              laneId: lane.id,
              clipId: clip.id,
              instrumentId,
              noteId: note.id,
              pitch: note.pitch,
              velocity: note.velocity,
              seed: hashSeed(`${clip.id}:0:${note.id}`),
              startFrame,
              endFrame,
              clipGainDb: clip.gainDb || 0,
              ...(note.pitchExpression !== undefined ? { pitchExpression: note.pitchExpression, pitchDurationBeats: note.durBeats } : {}),
              ...(lyricEntry?.lyric !== undefined ? { lyric: lyricEntry.lyric } : {}),
              ...(lyricEntry?.prevLyric !== undefined ? { prevLyric: lyricEntry.prevLyric } : {}),
            });
          }
        } else {
          const wrappedOffset = ((offsetBeats % patLen) + patLen) % patLen;
          let k = 0;
          for (let iterStart = -wrappedOffset; iterStart < clipLen - EPS; iterStart += patLen, k++) {
            for (const note of pattern.notes) {
              const lyricEntry = lyricByNoteId?.get(note.id);
              if (lyricEntry?.isRest) continue;

              const localStart = iterStart + note.startBeat;
              if (localStart < -EPS || localStart >= clipLen - EPS) continue;
              const localEnd = Math.min(iterStart + note.startBeat + note.durBeats, clipLen);
              if (localEnd <= localStart + EPS) continue;

              const absStart = clipStart + localStart;
              const absEnd = Math.min(clipStart + localEnd, toBeat);
              if (absStart < fromBeat - EPS || absStart >= toBeat - EPS || absEnd <= absStart + EPS) {
                continue;
              }

              const startFrame = Math.max(0, Math.min(rangeFrames - 1, beatToFrame(absStart)));
              const endFrame = Math.max(startFrame + 1, Math.min(rangeFrames, beatToFrame(absEnd)));
              notes.push({
                laneId: lane.id,
                clipId: clip.id,
                instrumentId,
                noteId: note.id,
                pitch: note.pitch,
                velocity: note.velocity,
                seed: hashSeed(`${clip.id}:${k}:${note.id}`),
                startFrame,
                endFrame,
                clipGainDb: clip.gainDb || 0,
                ...(note.pitchExpression !== undefined ? { pitchExpression: note.pitchExpression, pitchDurationBeats: note.durBeats } : {}),
                ...(lyricEntry?.lyric !== undefined ? { lyric: lyricEntry.lyric } : {}),
                ...(lyricEntry?.prevLyric !== undefined ? { prevLyric: lyricEntry.prevLyric } : {}),
              });
            }
          }
        }
      } else if (clip.source.kind === 'sample') {
        const sampleSrc = clip.source;
        const sample = sampleById.get(sampleSrc.sampleId);
        if (!sample) continue;

        let regionStartSec = 0;
        let regionEndSec = sample.durationSec;
        let sliceGainDb = 0;

        if (sampleSrc.sliceId) {
          const slice = sample.slices.find((s) => s.id === sampleSrc.sliceId);
          if (!slice) continue;
          regionStartSec = slice.startSec;
          regionEndSec = slice.endSec;
          sliceGainDb = slice.gainDb ?? 0;
        } else if (sample.trim) {
          regionStartSec = sample.trim.startSec;
          regionEndSec = sample.trim.endSec;
        }

        if (regionEndSec <= regionStartSec) continue;

        const clipStartSec = (clipStart - fromBeat) * secPerBeat;
        const clipEndSec = (clipEnd - fromBeat) * secPerBeat;
        const rangeDurSec = (toBeat - fromBeat) * secPerBeat;

        const visStartSec = Math.max(0, clipStartSec);
        const visEndSec = Math.min(rangeDurSec, clipEndSec);
        if (visEndSec <= visStartSec + EPS) continue;

        const initialOffsetSec = (clip.offsetBeats || 0) * secPerBeat + (visStartSec - clipStartSec);
        const startFrame = Math.max(0, Math.round(visStartSec * sampleRate));
        const endFrame = Math.max(startFrame, Math.min(rangeFrames, Math.round(visEndSec * sampleRate)));
        if (endFrame <= startFrame) continue;

        samples.push({
          laneId: lane.id,
          clipId: clip.id,
          sampleId: sample.id,
          sliceId: sampleSrc.sliceId,
          startFrame,
          endFrame,
          regionStartSec,
          regionEndSec,
          initialOffsetSec,
          loop: Boolean(clip.loop),
          gainDb: (clip.gainDb || 0) + sliceGainDb,
        });
      }
    }
  }

  notes.sort((a, b) =>
    a.startFrame - b.startFrame ||
    a.laneId.localeCompare(b.laneId) ||
    a.clipId.localeCompare(b.clipId) ||
    a.noteId.localeCompare(b.noteId) ||
    a.seed - b.seed,
  );

  samples.sort((a, b) =>
    a.startFrame - b.startFrame ||
    a.laneId.localeCompare(b.laneId) ||
    a.clipId.localeCompare(b.clipId),
  );

  return {
    sampleRate,
    bpm,
    beatsPerBar,
    fromBeat,
    toBeat,
    rangeFrames,
    blockSize: BLOCK_SIZE,
    maxTailFrames,
    lanes,
    notes,
    samples,
    ...(doc.master !== undefined ? { master: structuredClone(doc.master) } : {}),
    ...(doc.buses !== undefined ? { buses: structuredClone(doc.buses) } : {}),
    ...(doc.automation !== undefined && doc.automation.length > 0
      ? { automation: structuredClone(doc.automation) }
      : {}),
  };
}
