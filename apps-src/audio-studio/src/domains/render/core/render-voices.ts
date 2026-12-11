import type { Instrument, NoteEvent, Pcm, ProjectDoc, Voice, VoiceFactory } from '../../../shared/contract';
import type { RenderSchedule } from './schedule';
import { createPitchSampler } from './pitch-curve';
import type { LaneVoiceBuffer } from './mix';

/**
 * Deterministic internal sine test voice (used in tests when `synth.createVoice`
 * is not wired; production refuses `service_unavailable` instead).
 */
export function createTestSineVoiceFactory(): VoiceFactory {
  return (_instrument: Instrument, note: NoteEvent, sampleRate: number): Voice => {
    const freq = 440 * Math.pow(2, (note.pitch - 69) / 12);
    const phaseInc = (2 * Math.PI * freq) / sampleRate;
    const attackFrames = Math.max(1, Math.round(0.005 * sampleRate));
    const releaseFrames = Math.max(1, Math.round(0.05 * sampleRate));
    const amp = 0.25 * Math.max(0, Math.min(1, note.velocity));

    let phase = 0;
    let age = 0;
    let released = false;
    let releaseAge = 0;
    let releaseStartGain = 1;
    let isFinished = false;

    return {
      render(outL: Float32Array, outR: Float32Array, offset: number, frames: number): void {
        if (isFinished) return;
        for (let i = 0; i < frames; i++) {
          let env: number;
          if (!released) {
            env = age < attackFrames ? age / attackFrames : 1;
            age++;
          } else {
            if (releaseAge >= releaseFrames) {
              isFinished = true;
              break;
            }
            env = releaseStartGain * (1 - releaseAge / releaseFrames);
            releaseAge++;
            if (releaseAge >= releaseFrames) {
              isFinished = true;
            }
          }
          const s = Math.sin(phase) * amp * env;
          outL[offset + i] += s;
          outR[offset + i] += s;
          phase += phaseInc;
          if (phase >= 2 * Math.PI) phase -= 2 * Math.PI;
        }
      },
      noteOff(): void {
        if (!released) {
          released = true;
          releaseStartGain = age < attackFrames ? age / attackFrames : 1;
          releaseAge = 0;
        }
      },
      get finished(): boolean {
        return isFinished;
      },
    };
  };
}

/**
 * Render all scheduled instrument voices into per-lane Float64 stereo buffers
 * using fixed 128-frame blocks and frame-exact note-on / note-off splitting,
 * plus release tail capped at `schedule.maxTailFrames` (10 s).
 */
function renderVoicesForLane(
  schedule: RenderSchedule,
  doc: ProjectDoc,
  voiceFactory: VoiceFactory,
  pcmLookup: (sampleId: string) => Pcm | undefined,
): { laneVoiceBuffers: Record<string, LaneVoiceBuffer>; totalFrames: number } {
  const { rangeFrames, blockSize, maxTailFrames, sampleRate, notes } = schedule;

  if (notes.length === 0) {
    return { laneVoiceBuffers: {}, totalFrames: rangeFrames };
  }

  const instrumentById = new Map(doc.instruments.map((inst) => [inst.id, inst]));
  const noteLanes = new Set(notes.map(note => note.laneId));
  const pitchCurves = new Map((schedule.automation ?? []).filter(curve => curve.param === 'pitch' && noteLanes.has(curve.target)).map(curve => [curve.target, curve.points]));
  const hasNotePitch = notes.some(note => note.pitchExpression !== undefined);
  const hasGlide = notes.some((note) => {
    const g = instrumentById.get(note.instrumentId)?.params?.['pitch.glide'];
    return typeof g === 'number' && Number.isFinite(g) && g > 0;
  });
  const maxFrames = rangeFrames + maxTailFrames;

  interface ActiveVoice {
    laneId: string;
    voice: Voice;
    endFrame: number;
    released: boolean;
    clipGainLin: number;
    pitchAt?: (frame: number) => number;
  }

  // Allocate per-lane chunked Float64 buffers up to maxFrames lazily for lanes with notes
  const lanesWithNotes = new Set(notes.map((n) => n.laneId));
  const laneChunks = new Map<string, { left: Float64Array; right: Float64Array }>();
  for (const laneId of lanesWithNotes) {
    laneChunks.set(laneId, {
      left: new Float64Array(maxFrames),
      right: new Float64Array(maxFrames),
    });
  }

  const active: ActiveVoice[] = [];
  const lastPitchByLane = new Map<string, number>();
  let noteCursor = 0;
  let blockStart = 0;
  let actualEndFrames = rangeFrames;

  const scratchL = new Float32Array(blockSize);
  const scratchR = new Float32Array(blockSize);

  while (blockStart < maxFrames) {
    // Once past rangeFrames, stop as soon as no voices remain active
    if (blockStart >= rangeFrames && active.length === 0) {
      break;
    }

    const blockEnd = Math.min(
      blockStart + blockSize,
      blockStart < rangeFrames ? rangeFrames : maxFrames,
    );

    // Gather exact frame boundaries inside [blockStart, blockEnd)
    const splitPoints = new Set<number>([blockStart, blockEnd]);
    if (pitchCurves.size || hasNotePitch || hasGlide) {
      for (let frame = Math.ceil((blockStart + 1) / 32) * 32; frame < blockEnd; frame += 32) splitPoints.add(frame);
    }
    for (let i = noteCursor; i < notes.length && notes[i].startFrame < blockEnd; i++) {
      if (notes[i].startFrame >= blockStart) {
        splitPoints.add(notes[i].startFrame);
      }
      if (notes[i].endFrame > blockStart && notes[i].endFrame < blockEnd) {
        splitPoints.add(notes[i].endFrame);
      }
    }
    for (let i = 0; i < active.length; i++) {
      const ef = active[i].endFrame;
      if (!active[i].released && ef >= blockStart && ef < blockEnd) {
        splitPoints.add(ef);
      }
    }

    const boundaries = Array.from(splitPoints).sort((a, b) => a - b);

    for (let b = 0; b < boundaries.length - 1; b++) {
      const subStart = boundaries[b];
      const subEnd = boundaries[b + 1];
      const subFrames = subEnd - subStart;
      if (subFrames <= 0) continue;

      // Trigger noteOffs scheduled at subStart
      for (let i = 0; i < active.length; i++) {
        if (!active[i].released && active[i].endFrame <= subStart) {
          active[i].voice.noteOff();
          active[i].released = true;
        }
      }

      // Trigger noteOns scheduled at subStart
      while (noteCursor < notes.length && notes[noteCursor].startFrame <= subStart) {
        const n = notes[noteCursor++];
        const inst = instrumentById.get(n.instrumentId);
        if (!inst) continue;
        const voice = voiceFactory(
          inst,
          {
            pitch: n.pitch,
            velocity: n.velocity,
            seed: n.seed,
            ...(n.lyric !== undefined ? { lyric: n.lyric } : {}),
            ...(n.prevLyric !== undefined ? { prevLyric: n.prevLyric } : {}),
            ...(n.lyric !== undefined ? { durSec: Math.max(0, (n.endFrame - n.startFrame) / sampleRate) } : {}),
          },
          sampleRate,
          pcmLookup,
        );
        const basePitchAt = createPitchSampler(schedule, n, pitchCurves.get(n.laneId));
        const rawGlide = inst.params?.['pitch.glide'];
        const glideSec = typeof rawGlide === 'number' && Number.isFinite(rawGlide) && rawGlide > 0 ? rawGlide : 0;
        const prevPitch = lastPitchByLane.get(n.laneId);
        lastPitchByLane.set(n.laneId, n.pitch);
        const glideDelta = glideSec > 0 && prevPitch !== undefined ? prevPitch - n.pitch : 0;
        const pitchAt = glideDelta !== 0
          ? (frame: number): number => {
              const tSec = Math.max(0, (frame - n.startFrame) / sampleRate);
              const u = tSec >= glideSec ? 1 : tSec / glideSec;
              const smooth = u * u * (3 - 2 * u);
              const glideOffset = glideDelta * (1 - smooth);
              return (basePitchAt ? basePitchAt(frame) : 0) + glideOffset;
            }
          : basePitchAt;
        const entry: ActiveVoice = {
          laneId: n.laneId,
          voice,
          endFrame: n.endFrame,
          released: false,
          clipGainLin: Math.pow(10, n.clipGainDb / 20),
          pitchAt,
        };
        if (entry.endFrame <= subStart) {
          entry.voice.noteOff();
          entry.released = true;
        }
        active.push(entry);
      }

      // Render active voices into their lane Float64 accumulators
      for (let i = active.length - 1; i >= 0; i--) {
        const entry = active[i];
        scratchL.fill(0, 0, subFrames);
        scratchR.fill(0, 0, subFrames);
        if (entry.pitchAt && entry.voice.setPitchOffset) {
          entry.voice.setPitchOffset(entry.pitchAt(subStart));
        }
        entry.voice.render(scratchL, scratchR, 0, subFrames);
        const dest = laneChunks.get(entry.laneId)!;
        const gain = entry.clipGainLin;
        for (let k = 0; k < subFrames; k++) {
          dest.left[subStart + k] += scratchL[k] * gain;
          dest.right[subStart + k] += scratchR[k] * gain;
        }
        if (entry.voice.finished) {
          active.splice(i, 1);
        }
      }

      // Trigger noteOffs that fall exactly at subEnd if subEnd === rangeFrames
      if (subEnd >= rangeFrames) {
        for (let i = 0; i < active.length; i++) {
          if (!active[i].released && active[i].endFrame <= subEnd) {
            active[i].voice.noteOff();
            active[i].released = true;
          }
        }
      }
    }

    if (blockEnd > actualEndFrames) {
      actualEndFrames = blockEnd;
    }
    blockStart = blockEnd;
  }

  const laneVoiceBuffers: Record<string, LaneVoiceBuffer> = {};
  for (const [laneId, buf] of laneChunks) {
    laneVoiceBuffers[laneId] = {
      left: buf.left.subarray(0, actualEndFrames).slice(),
      right: buf.right.subarray(0, actualEndFrames).slice(),
    };
  }

  return { laneVoiceBuffers, totalFrames: actualEndFrames };
}

/**
 * Cooperative async variant of `renderVoicesForSchedule` that yields to the
 * Node event loop every ~8 ms of CPU work so long renders never block HTTP
 * `/health`, `/info`, or `/ops` requests while producing bit-identical buffers.
 */
async function renderVoicesForLaneAsync(
  schedule: RenderSchedule,
  doc: ProjectDoc,
  voiceFactory: VoiceFactory,
  pcmLookup: (sampleId: string) => Pcm | undefined,
  yieldBudgetMs: number = 8,
  signal?: AbortSignal,
): Promise<{ laneVoiceBuffers: Record<string, LaneVoiceBuffer>; totalFrames: number }> {
  const { rangeFrames, blockSize, maxTailFrames, sampleRate, notes } = schedule;

  if (notes.length === 0) {
    return { laneVoiceBuffers: {}, totalFrames: rangeFrames };
  }

  const instrumentById = new Map(doc.instruments.map((inst) => [inst.id, inst]));
  const noteLanes = new Set(notes.map(note => note.laneId));
  const pitchCurves = new Map((schedule.automation ?? []).filter(curve => curve.param === 'pitch' && noteLanes.has(curve.target)).map(curve => [curve.target, curve.points]));
  const hasNotePitch = notes.some(note => note.pitchExpression !== undefined);
  const hasGlide = notes.some((note) => {
    const g = instrumentById.get(note.instrumentId)?.params?.['pitch.glide'];
    return typeof g === 'number' && Number.isFinite(g) && g > 0;
  });
  const maxFrames = rangeFrames + maxTailFrames;

  interface ActiveVoice {
    laneId: string;
    voice: Voice;
    endFrame: number;
    released: boolean;
    clipGainLin: number;
    pitchAt?: (frame: number) => number;
  }

  const lanesWithNotes = new Set(notes.map((n) => n.laneId));
  const laneChunks = new Map<string, { left: Float64Array; right: Float64Array }>();
  for (const laneId of lanesWithNotes) {
    laneChunks.set(laneId, {
      left: new Float64Array(maxFrames),
      right: new Float64Array(maxFrames),
    });
  }

  const active: ActiveVoice[] = [];
  const lastPitchByLane = new Map<string, number>();
  let noteCursor = 0;
  let blockStart = 0;
  let actualEndFrames = rangeFrames;

  const scratchL = new Float32Array(blockSize);
  const scratchR = new Float32Array(blockSize);
  let blocksSinceCheck = 0;
  let sliceStart = performance.now();

  while (blockStart < maxFrames) {
    signal?.throwIfAborted();
    if (blockStart >= rangeFrames && active.length === 0) {
      break;
    }

    const blockEnd = Math.min(
      blockStart + blockSize,
      blockStart < rangeFrames ? rangeFrames : maxFrames,
    );

    const splitPoints = new Set<number>([blockStart, blockEnd]);
    if (pitchCurves.size || hasNotePitch || hasGlide) {
      for (let frame = Math.ceil((blockStart + 1) / 32) * 32; frame < blockEnd; frame += 32) splitPoints.add(frame);
    }
    for (let i = noteCursor; i < notes.length && notes[i].startFrame < blockEnd; i++) {
      if (notes[i].startFrame >= blockStart) {
        splitPoints.add(notes[i].startFrame);
      }
      if (notes[i].endFrame > blockStart && notes[i].endFrame < blockEnd) {
        splitPoints.add(notes[i].endFrame);
      }
    }
    for (let i = 0; i < active.length; i++) {
      const ef = active[i].endFrame;
      if (!active[i].released && ef >= blockStart && ef < blockEnd) {
        splitPoints.add(ef);
      }
    }

    const boundaries = Array.from(splitPoints).sort((a, b) => a - b);

    for (let b = 0; b < boundaries.length - 1; b++) {
      const subStart = boundaries[b];
      const subEnd = boundaries[b + 1];
      const subFrames = subEnd - subStart;
      if (subFrames <= 0) continue;

      for (let i = 0; i < active.length; i++) {
        if (!active[i].released && active[i].endFrame <= subStart) {
          active[i].voice.noteOff();
          active[i].released = true;
        }
      }

      while (noteCursor < notes.length && notes[noteCursor].startFrame <= subStart) {
        const n = notes[noteCursor++];
        const inst = instrumentById.get(n.instrumentId);
        if (!inst) continue;
        const voice = voiceFactory(
          inst,
          {
            pitch: n.pitch,
            velocity: n.velocity,
            seed: n.seed,
            ...(n.lyric !== undefined ? { lyric: n.lyric } : {}),
            ...(n.prevLyric !== undefined ? { prevLyric: n.prevLyric } : {}),
            ...(n.lyric !== undefined ? { durSec: Math.max(0, (n.endFrame - n.startFrame) / sampleRate) } : {}),
          },
          sampleRate,
          pcmLookup,
        );
        const basePitchAt = createPitchSampler(schedule, n, pitchCurves.get(n.laneId));
        const rawGlide = inst.params?.['pitch.glide'];
        const glideSec = typeof rawGlide === 'number' && Number.isFinite(rawGlide) && rawGlide > 0 ? rawGlide : 0;
        const prevPitch = lastPitchByLane.get(n.laneId);
        lastPitchByLane.set(n.laneId, n.pitch);
        const glideDelta = glideSec > 0 && prevPitch !== undefined ? prevPitch - n.pitch : 0;
        const pitchAt = glideDelta !== 0
          ? (frame: number): number => {
              const tSec = Math.max(0, (frame - n.startFrame) / sampleRate);
              const u = tSec >= glideSec ? 1 : tSec / glideSec;
              const smooth = u * u * (3 - 2 * u);
              const glideOffset = glideDelta * (1 - smooth);
              return (basePitchAt ? basePitchAt(frame) : 0) + glideOffset;
            }
          : basePitchAt;
        const entry: ActiveVoice = {
          laneId: n.laneId,
          voice,
          endFrame: n.endFrame,
          released: false,
          clipGainLin: Math.pow(10, n.clipGainDb / 20),
          pitchAt,
        };
        if (entry.endFrame <= subStart) {
          entry.voice.noteOff();
          entry.released = true;
        }
        active.push(entry);
      }

      for (let i = active.length - 1; i >= 0; i--) {
        const entry = active[i];
        scratchL.fill(0, 0, subFrames);
        scratchR.fill(0, 0, subFrames);
        if (entry.pitchAt && entry.voice.setPitchOffset) {
          entry.voice.setPitchOffset(entry.pitchAt(subStart));
        }
        entry.voice.render(scratchL, scratchR, 0, subFrames);
        const dest = laneChunks.get(entry.laneId)!;
        const gain = entry.clipGainLin;
        for (let k = 0; k < subFrames; k++) {
          dest.left[subStart + k] += scratchL[k] * gain;
          dest.right[subStart + k] += scratchR[k] * gain;
        }
        if (entry.voice.finished) {
          active.splice(i, 1);
        }
      }

      if (subEnd >= rangeFrames) {
        for (let i = 0; i < active.length; i++) {
          if (!active[i].released && active[i].endFrame <= subEnd) {
            active[i].voice.noteOff();
            active[i].released = true;
          }
        }
      }
    }

    if (blockEnd > actualEndFrames) {
      actualEndFrames = blockEnd;
    }
    blockStart = blockEnd;

    blocksSinceCheck++;
    if (blocksSinceCheck >= 8) {
      blocksSinceCheck = 0;
      if (performance.now() - sliceStart >= yieldBudgetMs) {
        await new Promise<void>((r) => setImmediate(r));
        sliceStart = performance.now();
      }
    }
  }

  const laneVoiceBuffers: Record<string, LaneVoiceBuffer> = {};
  for (const [laneId, buf] of laneChunks) {
    laneVoiceBuffers[laneId] = {
      left: buf.left.subarray(0, actualEndFrames),
      right: buf.right.subarray(0, actualEndFrames),
    };
  }

  return { laneVoiceBuffers, totalFrames: actualEndFrames };
}

/** Voice scheduling is lane-local so unrelated note boundaries cannot change a lane's samples. */
export function renderVoicesForSchedule(
  schedule: RenderSchedule, doc: ProjectDoc, voiceFactory: VoiceFactory,
  pcmLookup: (sampleId: string) => Pcm | undefined,
): { laneVoiceBuffers: Record<string, LaneVoiceBuffer>; totalFrames: number } {
  const laneVoiceBuffers: Record<string, LaneVoiceBuffer> = {};
  let totalFrames = schedule.rangeFrames;
  for (const laneId of new Set(schedule.notes.map(n => n.laneId))) {
    const result = renderVoicesForLane({ ...schedule, notes: schedule.notes.filter(n => n.laneId === laneId) }, doc, voiceFactory, pcmLookup);
    Object.assign(laneVoiceBuffers, result.laneVoiceBuffers);
    totalFrames = Math.max(totalFrames, result.totalFrames);
  }
  return { laneVoiceBuffers, totalFrames };
}

export async function renderVoicesForScheduleAsync(
  schedule: RenderSchedule, doc: ProjectDoc, voiceFactory: VoiceFactory,
  pcmLookup: (sampleId: string) => Pcm | undefined, yieldBudgetMs = 8,
  signal?: AbortSignal, skipLanes: ReadonlySet<string> = new Set(),
): Promise<{ laneVoiceBuffers: Record<string, LaneVoiceBuffer>; totalFrames: number; voiceEnds: Record<string, number> }> {
  const laneVoiceBuffers: Record<string, LaneVoiceBuffer> = {};
  const voiceEnds: Record<string, number> = {};
  let totalFrames = schedule.rangeFrames;
  for (const laneId of new Set(schedule.notes.map(n => n.laneId))) {
    signal?.throwIfAborted();
    if (skipLanes.has(laneId)) continue;
    const result = await renderVoicesForLaneAsync({ ...schedule, notes: schedule.notes.filter(n => n.laneId === laneId) }, doc, voiceFactory, pcmLookup, yieldBudgetMs, signal);
    Object.assign(laneVoiceBuffers, result.laneVoiceBuffers);
    voiceEnds[laneId] = result.totalFrames;
    totalFrames = Math.max(totalFrames, result.totalFrames);
  }
  return { laneVoiceBuffers, totalFrames, voiceEnds };
}
