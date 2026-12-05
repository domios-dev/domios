import { writeFileSync } from 'node:fs';
import * as path from 'node:path';
import type { AutoPoint, Instrument, NoteEvent, Pcm, PluginPin, ProjectDoc, Voice, VoiceFactory } from '../../../shared/contract';
import {
  applyDriveStereo,
  applyChorusStereo,
  applyEq3BandStereo,
  applyGlueCompressorStereo,
  applyHpfStereo,
  applyMasterBus,
  applyResonantFilterStereo,
  applyRmsCompressorStereo,
  applyTruePeakLimiterStereo,
  evalAutomationAtBeat,
  sampleAutomation,
  applyDelay, applyDuckBlock, applyReverb,
} from './fx';
import { measureLoudness, type LoudnessResult } from './loudness';
import { scheduleProject, type RenderSchedule } from './schedule';
import { createPitchSampler } from './pitch-curve';
import { encodeWav, type BitDepth } from './wav';
import { contractStemBytes } from './stem-artifact';
import type { MasterTelemetrySeries } from './fx/master-telemetry';
import { makeTelemetrySeries } from './fx/master-telemetry';
import { laneContentHash, isCachedLaneFile, readLaneFileSync, releaseLaneBuffer, forEachLaneBlock, writeStagedLaneBuffer, type CachedLaneInput } from './lane-buffer-cache';

export class ServiceUnavailableError extends Error {
  readonly code = 'service_unavailable';
  readonly service: string;
  constructor(service: string) {
    super(`Required service "${service}" is not available`);
    this.name = 'ServiceUnavailableError';
    this.service = service;
  }
}

export interface RenderOptions {
  fromBeat?: number;
  toBeat?: number;
  stems?: boolean;
  bits?: BitDepth;
  signal?: AbortSignal;
  analysisSections?: Array<{ startBeat: number; endBeat: number }>;
  captureTelemetry?: boolean;
  stemStageDir?: string;
  onProgress?: (progress: RenderProgress) => void;
}

export interface RenderProgress {
  stage: 'prepare' | 'render' | 'master' | 'encode';
  renderedFrames: number;
  totalFrames: number;
  peakDb: number;
  rmsDb: number;
}

export interface RenderStemOutput {
  name: string;
  lane: string;
  wav: Uint8Array;
}

export interface RenderOutput {
  mix: Uint8Array;
  stems: RenderStemOutput[];
  stagedStems?: Array<{name:string;lane:string;file?:string;silent:boolean}>;
  durationSec: number;
  loudnessLufs: number;
  /** Peak dBFS of the written mix WAV file (post-limiter, post-quantisation). */
  peakDbfs: number;
  /** Pre-limiter float mix peak in dBFS (always populated by `mixRenderedLanes`). */
  prePeakDbfs?: number;
  /** Stems are tapped after the lane channel strip and before the master bus. */
  stemsPoint?: 'post-lane-pre-master';
  masterTelemetry?: Array<{ pumpDepth: number | null; limiterAvgDb: number; limiterMaxDb: number }>;
  telemetrySeries?: MasterTelemetrySeries;
  laneCache?: { hits: string[]; misses: string[] };
  laneCacheFiles?: Array<{ laneId:string; key:string }>;
}

export interface MixFxFns {
  applyHpf: typeof applyHpfStereo;
  applyEq3Band: typeof applyEq3BandStereo;
  applyDrive?: typeof applyDriveStereo;
  applyChorus?: typeof applyChorusStereo;
  applyResonantFilter?: typeof applyResonantFilterStereo;
  applyRmsComp: typeof applyRmsCompressorStereo;
  applyGlueComp: typeof applyGlueCompressorStereo;
  applyLimiter: typeof applyTruePeakLimiterStereo;
  applyMasterBus: typeof applyMasterBus;
  evalAuto?: typeof evalAutomationAtBeat;
}

export const defaultMixFxFns: MixFxFns = {
  applyHpf: applyHpfStereo,
  applyEq3Band: applyEq3BandStereo,
  applyDrive: applyDriveStereo,
  applyChorus: applyChorusStereo,
  applyResonantFilter: applyResonantFilterStereo,
  applyRmsComp: applyRmsCompressorStereo,
  applyGlueComp: applyGlueCompressorStereo,
  applyLimiter: applyTruePeakLimiterStereo,
  applyMasterBus,
  evalAuto: evalAutomationAtBeat,
};

export interface LaneVoiceBuffer {
  left: Float64Array;
  right: Float64Array;
}

export interface MixKernelInput {
  schedule: RenderSchedule;
  laneVoiceBuffers: Record<string, LaneVoiceBuffer>;
  pcmData: Record<string, Pcm>;
  totalFrames: number;
  stems: boolean;
  bits: BitDepth;
  analysisRanges?: Array<{ start: number; end: number }>;
  telemetryBoundaries?: number[];
  captureTelemetry?: boolean;
  /** Test hook for comparing the zero-input shortcut with the full kernel. */
  disableSilentOptimization?: boolean;
  /** Test hook for comparing selective sidechain snapshots with the full kernel. */
  disableRawSourceOptimization?: boolean;
  /** Internal render-owned buffers may be consumed by the kernel. */
  consumeVoiceBuffers?: boolean;
  cachedLanes?: Record<string, CachedLaneInput>;
  preparedLanes?: Record<string, { raw: LaneVoiceBuffer; postInsert: LaneVoiceBuffer }>;
  cacheStage?: { dir:string; keys:Record<string,string>; voiceEnds:Record<string,number> };
  stemStageDir?: string;
}

export type MixKernelRunner = (input: MixKernelInput, signal?: AbortSignal, onProgress?: (progress: RenderProgress) => void) => Promise<RenderOutput>;

export interface RenderDeps {
  createVoice?: VoiceFactory;
  verifyWam?: (pin: PluginPin) => Promise<boolean | { deterministic: boolean; tailSec?: number }>;
  runWam?: (pin: PluginPin, state: Record<string, unknown> | undefined, input: [Float32Array, Float32Array], events: Array<{ frame: number; type: 'wam-midi' | 'wam-automation'; data: unknown }>, sampleRate: number, signal?: AbortSignal, automation?: Array<{ id: string; values: Float64Array }>, seed?: string) => Promise<[Float32Array, Float32Array]>;
  loadPcm?: (project: string, sampleId: string, sliceId?: string) => Promise<Pcm>;
  pcmMap?: Map<string, Pcm>;
  runKernel?: MixKernelRunner;
  laneCache?: {
    read(laneId: string, key: string): Promise<CachedLaneInput | undefined>;
    prepare(): Promise<string | undefined>;
    commit(stage:string, entries:Array<{laneId:string;key:string}>, signal?:AbortSignal): Promise<void>;
    discard(stage:string): Promise<void>;
  };
}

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
    if (pitchCurves.size || hasNotePitch) {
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
        const entry: ActiveVoice = {
          laneId: n.laneId,
          voice,
          endFrame: n.endFrame,
          released: false,
          clipGainLin: Math.pow(10, n.clipGainDb / 20),
          pitchAt: createPitchSampler(schedule, n, pitchCurves.get(n.laneId)),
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
    if (pitchCurves.size || hasNotePitch) {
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
        const entry: ActiveVoice = {
          laneId: n.laneId,
          voice,
          endFrame: n.endFrame,
          released: false,
          clipGainLin: Math.pow(10, n.clipGainDb / 20),
          pitchAt: createPitchSampler(schedule, n, pitchCurves.get(n.laneId)),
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

/**
 * Pure, self-contained mix + channel strip + master bus + stem + WAV + loudness kernel.
 *
 * Chain order:
 *   Per lane:  hpf -> eq -> drive -> chorus -> filter -> comp -> gain/pan  (stems tapped here: post-lane-pre-master)
 *   Master:    gain (or automated master.gain) -> eq -> glue -> (target gain) -> limit
 *
 * Dependencies for encoding and metering (`encodeWavFn`, `measureLoudnessFn`,
 * and `fxFns`) are passed as parameters so the exact same kernel runs directly
 * AND inside a `node:worker_threads` worker for guaranteed byte-for-byte identity.
 */
function materializeRawLane(input: MixKernelInput, lane: RenderSchedule["lanes"][number]): LaneVoiceBuffer {
  const { schedule, laneVoiceBuffers, pcmData, totalFrames } = input;
  const sampleRate = schedule.sampleRate;
  const vb = laneVoiceBuffers[lane.id];
  const reuse = input.consumeVoiceBuffers && vb && vb.left.length === totalFrames && vb.right.length === totalFrames;
  const left = reuse ? vb.left : new Float64Array(totalFrames);
  const right = reuse ? vb.right : new Float64Array(totalFrames);
  if (vb && !reuse) {
    const copyLen = Math.min(totalFrames, vb.left.length);
    for (let i = 0; i < copyLen; i++) { left[i] = vb.left[i]; right[i] = vb.right[i]; }
  }
  if (input.consumeVoiceBuffers) delete laneVoiceBuffers[lane.id];
  const scheduledSamples = schedule.samples;
  for (let sIdx = 0; sIdx < scheduledSamples.length; sIdx++) {
    const s = scheduledSamples[sIdx];
    if (s.laneId !== lane.id) continue;
    const dest = { left, right };
    const pcm = pcmData[s.sampleId];
    if (!pcm || pcm.channels.length === 0) continue;

    const srcL = pcm.channels[0];
    const srcR = pcm.channels.length > 1 ? pcm.channels[1] : pcm.channels[0];
    const srcLen = srcL.length;
    if (srcLen === 0) continue;

    const pcmRate = pcm.sampleRate > 0 ? pcm.sampleRate : sampleRate;
    const regionStartSec = s.regionStartSec;
    const regionLenSec = s.regionEndSec - s.regionStartSec;
    if (regionLenSec <= 0) continue;

    const gainLin = Math.pow(10, s.gainDb / 20);
    const fStart = Math.max(0, s.startFrame);
    const fEnd = Math.min(totalFrames, s.endFrame);
    const invRate = 1 / sampleRate;

    for (let f = fStart; f < fEnd; f++) {
      const t = s.initialOffsetSec + (f - s.startFrame) * invRate;
      let posInRegion: number;
      if (s.loop) {
        posInRegion = ((t % regionLenSec) + regionLenSec) % regionLenSec;
      } else {
        if (t < 0 || t >= regionLenSec) continue;
        posInRegion = t;
      }

      const srcTime = regionStartSec + posInRegion;
      const srcPos = srcTime * pcmRate;
      const idx0 = Math.floor(srcPos);
      if (idx0 < 0 || idx0 >= srcLen) continue;
      const frac = srcPos - idx0;
      const idx1 = idx0 + 1 < srcLen ? idx0 + 1 : idx0;

      const valL = frac === 0 ? srcL[idx0] : srcL[idx0] * (1 - frac) + srcL[idx1] * frac;
      const valR = frac === 0 ? srcR[idx0] : srcR[idx0] * (1 - frac) + srcR[idx1] * frac;
      dest.left[f] += valL * gainLin;
      dest.right[f] += valR * gainLin;
    }
  }

  return { left, right };
}

export function mixRenderedLanes(
  input: MixKernelInput,
  encodeWavFn: (channels: ReadonlyArray<ArrayLike<number>>, sampleRate: number, bits: BitDepth) => Uint8Array,
  measureLoudnessFn: (channels: ReadonlyArray<ArrayLike<number>>, sampleRate: number) => LoudnessResult,
  fxFns?: MixFxFns,
  onProgress?: (progress: RenderProgress) => void,
): RenderOutput {
  const { schedule, laneVoiceBuffers, totalFrames, stems, bits } = input;
  const sampleRate = schedule.sampleRate;
  const lanes = schedule.lanes;
  const totalWork = totalFrames * Math.max(1, lanes.length);
  let lastReport = -Infinity;
  let lastLevel = { peakDb: -120, rmsDb: -120 };
  const report = (stage: RenderProgress['stage'], renderedFrames: number, start?: number, length?: number) => {
    if (!onProgress) return;
    const now = performance.now();
    if (stage === 'render' && now - lastReport < 500) return;
    lastReport = now;
    if (start !== undefined && length) {
      let peak = 0, squares = 0;
      for (let i = start; i < start + length; i++) {
        const left = mixL[i], right = mixR[i];
        peak = Math.max(peak, Math.abs(left), Math.abs(right));
        squares += left * left + right * right;
      }
      const db = (value: number) => Math.max(-120, 20 * Math.log10(value || 1e-6));
      lastLevel = { peakDb: db(peak), rmsDb: db(Math.sqrt(squares / (length * 2))) };
    }
    onProgress({ stage, renderedFrames, totalFrames: totalWork, ...lastLevel });
  };

  // Keep raw sidechain sources, but allocate other lanes only as they are mixed.
  const hadVoice = new Set([...Object.keys(laneVoiceBuffers), ...Object.keys(input.cachedLanes ?? {}), ...Object.keys(input.preparedLanes ?? {})]);
  const laneCacheFiles: NonNullable<RenderOutput['laneCacheFiles']> = [];
  const rawSources = new Set(lanes.flatMap((lane) => lane.duck ? [lane.duck.sourceLaneId] : []));
  if (schedule.master?.pump?.source) rawSources.add(schedule.master.pump.source);
  const laneBufs: Record<string, { left: Float64Array; right: Float64Array }> = {};
  const makeLane = (lane: typeof lanes[number]) => input.preparedLanes?.[lane.id]?.raw ?? materializeRawLane(input, lane);
  for (const lane of lanes) {
    if (input.disableRawSourceOptimization || rawSources.has(lane.id)) {
      let cached = input.cachedLanes?.[lane.id];
      if (cached && isCachedLaneFile(cached)) {
        cached = readLaneFileSync(cached);
        input.cachedLanes![lane.id] = cached;
      }
      laneBufs[lane.id] = cached?.raw ?? makeLane(lane);
    }
  }

  // 3. Per-lane channel strip (hpf -> eq -> drive -> filter -> comp) + gain/pan -> stems (post-lane-pre-master), accumulate mix
  let anySolo = false;
  for (let l = 0; l < lanes.length; l++) {
    if (lanes[l].solo) {
      anySolo = true;
      break;
    }
  }

  // Index automation curves by `${target}::${param}`
  const autoList = schedule.automation ?? [];
  const autoMap = new Map<string, ReadonlyArray<AutoPoint>>();
  for (let a = 0; a < autoList.length; a++) {
    const curve = autoList[a];
    if (curve && curve.points && curve.points.length > 0) {
      autoMap.set(`${curve.target}::${curve.param}`, curve.points);
    }
  }
  const fromBeat = schedule.fromBeat;
  const bpm = schedule.bpm;
  const beatsPerFrame = sampleRate > 0 ? bpm / (60 * sampleRate) : 0;

  const autoScratch = new Float64Array(1);
  const autoTiming = { bpm, beatsPerBar: schedule.beatsPerBar };

  const mixL = new Float64Array(totalFrames);
  const mixR = new Float64Array(totalFrames);
  const stemOutputs: RenderStemOutput[] = [];
  const stagedStems: NonNullable<RenderOutput['stagedStems']> = [];
  const recordStem = (name:string,lane:string,left:Float64Array,right:Float64Array) => {
    const wav=encodeWavFn([left,right],sampleRate,bits);
    if (!input.stemStageDir) { stemOutputs.push({name,lane,wav}); return; }
    const bytes=contractStemBytes(wav);
    if (!bytes) { stagedStems.push({name,lane,silent:true}); return; }
    const file=path.join(input.stemStageDir,`${stagedStems.length}.wav`);
    writeFileSync(file,bytes,{flag:'wx'});
    stagedStems.push({name,lane,file,silent:false});
  };
  const reverbSendL = new Float64Array(totalFrames), reverbSendR = new Float64Array(totalFrames);
  const delaySendL = new Float64Array(totalFrames), delaySendR = new Float64Array(totalFrames);
  const preFader = Object.fromEntries(lanes
    .filter((lane) => input.disableRawSourceOptimization || rawSources.has(lane.id))
    .map((lane) => {
      const cached = input.cachedLanes?.[lane.id];
      return [lane.id, cached && !isCachedLaneFile(cached) && cached.raw
        ? cached.raw : { left: laneBufs[lane.id].left.slice(), right: laneBufs[lane.id].right.slice() }];
    }));

  for (let l = 0; l < lanes.length; l++) {
    const lane = lanes[l];
    let cached = input.cachedLanes?.[lane.id];
    if (cached && isCachedLaneFile(cached) && stems) cached = readLaneFileSync(cached);
    const raw = rawSources.has(lane.id) ? preFader[lane.id] : undefined;
    let file = cached && isCachedLaneFile(cached) ? cached : undefined;
    let buf = file ? undefined : cached && !isCachedLaneFile(cached) ? cached.post : (input.preparedLanes?.[lane.id]?.postInsert ?? laneBufs[lane.id] ?? makeLane(lane));
    if (cached && buf && rawSources.has(lane.id)) laneBufs[lane.id] = buf;

    if (buf && !input.disableSilentOptimization && (fxFns === undefined || fxFns === defaultMixFxFns)) {
      let silent = !hadVoice.has(lane.id) && !schedule.samples.some(sample => sample.laneId === lane.id);
      if (!silent) {
        silent = true;
        for (let frame=0; frame<totalFrames; frame++) {
          if (!Object.is(buf.left[frame], 0) || !Object.is(buf.right[frame], 0)) { silent = false; break; }
        }
      }
      if (silent) {
        if (stems) recordStem(lane.stem,lane.id,buf.left,buf.right);
        if (lane.id !== schedule.master?.pump?.source) delete laneBufs[lane.id];
        continue;
      }
    }

    const driveAmtPts = autoMap.get(`${lane.id}::drive.amount`);
    const filterCutoffPts = autoMap.get(`${lane.id}::filter.cutoff`);
    const filterResPts = autoMap.get(`${lane.id}::filter.res`);
    const gainPts = autoMap.get(`${lane.id}::gain`);
    const panPts = autoMap.get(`${lane.id}::pan`);

    // Channel strip: hpf -> eq -> drive -> chorus -> filter -> comp (bypassed when unset for bit-identity)
    if (buf && !cached && fxFns) {
      if (lane.hpfHz !== undefined && lane.hpfHz > 0) {
        fxFns.applyHpf(buf.left, buf.right, lane.hpfHz, sampleRate);
      }
      if (
        lane.eq &&
        (Math.abs(lane.eq.lowDb) > 1e-12 ||
          Math.abs(lane.eq.midDb) > 1e-12 ||
          Math.abs(lane.eq.highDb) > 1e-12)
      ) {
        fxFns.applyEq3Band(buf.left, buf.right, lane.eq, sampleRate);
      }
      if (fxFns.applyDrive && (lane.drive || driveAmtPts)) {
        const driveParams = lane.drive ?? { mode: 'tanh' as const, amount: 0 };
        fxFns.applyDrive(
          buf.left,
          buf.right,
          driveParams,
          sampleRate,
          driveAmtPts ? { amountPoints: driveAmtPts, fromBeat, bpm, beatsPerBar: schedule.beatsPerBar } : undefined,
        );
      }
      if (fxFns.applyChorus && lane.chorus) {
        fxFns.applyChorus(buf.left, buf.right, lane.chorus, sampleRate);
      }
      if (fxFns.applyResonantFilter && (lane.filter || filterCutoffPts || filterResPts)) {
        const filterParams = lane.filter ?? { mode: 'lp' as const, cutoffHz: 20000, res: 0 };
        fxFns.applyResonantFilter(
          buf.left,
          buf.right,
          filterParams,
          sampleRate,
          filterCutoffPts || filterResPts
            ? {
                ...(filterCutoffPts ? { cutoffPoints: filterCutoffPts } : {}),
                ...(filterResPts ? { resPoints: filterResPts } : {}),
                fromBeat,
                bpm,
                beatsPerBar: schedule.beatsPerBar,
              }
            : undefined,
        );
      }
      if (lane.comp && lane.comp.ratio > 1) {
        fxFns.applyRmsComp(buf.left, buf.right, lane.comp, sampleRate);
      }
    }


    if (buf && !cached && input.cacheStage && input.cacheStage.keys[lane.id]) {
      try {
        file = writeStagedLaneBuffer(input.cacheStage.dir, lane.id, input.cacheStage.keys[lane.id], {
          post:buf, ...(raw ? {raw} : {}), voiceEnd:input.cacheStage.voiceEnds[lane.id] ?? schedule.rangeFrames,
        });
      } catch (error) { throw new Error(`Lane cache write failed: ${String(error)}`); }
      laneCacheFiles.push({laneId:lane.id,key:input.cacheStage.keys[lane.id]});
      if (lane.id !== schedule.master?.pump?.source && !stems) {
        delete laneBufs[lane.id];
        buf = undefined;
      }
    }
    const source = lane.duck ? preFader[lane.duck.sourceLaneId] : undefined;
    const audible = anySolo ? lane.solo && !lane.mute : !lane.mute;
    let duckL = 0, duckR = 0;
    const gainLin = Math.pow(10, lane.gainDb / 20);
    const pan = lane.pan < -1 ? -1 : lane.pan > 1 ? 1 : lane.pan;
    const angle = (pan + 1) * 0.5 * (Math.PI / 2);
    const scaleL = gainLin * (Math.SQRT2 * Math.cos(angle));
    const scaleR = gainLin * (Math.SQRT2 * Math.sin(angle));
    const computeScale = (beat: number): [number, number] => {
      const rawG = gainPts ? sampleAutomation(gainPts, beat, 0, autoScratch, fxFns?.evalAuto, autoTiming)[0] : lane.gainDb;
      const gDb = rawG < -60 ? -60 : rawG > 12 ? 12 : rawG;
      const gLin = Math.pow(10, gDb / 20);
      const rawP = panPts ? sampleAutomation(panPts, beat, 0, autoScratch, fxFns?.evalAuto, autoTiming)[0] : lane.pan;
      const p = rawP < -1 ? -1 : rawP > 1 ? 1 : rawP;
      const ang = (p + 1) * 0.5 * (Math.PI / 2);
      return [gLin * Math.SQRT2 * Math.cos(ang), gLin * Math.SQRT2 * Math.sin(ang)];
    };
    // These deterministic sample operations are shared by cached and cold lanes.
    const mixBlock = (start:number, left:Float64Array, right:Float64Array) => {
      if (source && lane.duck) {
        const envelope = new Float64Array(left.length);
        for (let i=0; i<left.length; i++) envelope[i] = Math.max(Math.abs(source.left[start+i]), Math.abs(source.right[start+i]));
        duckL = applyDuckBlock(left, envelope, sampleRate, lane.duck.depth, lane.duck.releaseMs, duckL);
        duckR = applyDuckBlock(right, envelope, sampleRate, lane.duck.depth, lane.duck.releaseMs, duckR);
      }
      const rv = lane.sends?.reverb ?? 0, dl = lane.sends?.delay ?? 0;
      if (rv > 0) for (let i=0; i<left.length; i++) { reverbSendL[start+i] += left[i]*rv; reverbSendR[start+i] += right[i]*rv; }
      if (dl > 0) for (let i=0; i<left.length; i++) { delaySendL[start+i] += left[i]*dl; delaySendR[start+i] += right[i]*dl; }
      if (!gainPts && !panPts) {
        for (let i=0; i<left.length; i++) {
          const sl=left[i]*scaleL, sr=right[i]*scaleR;
          left[i]=sl; right[i]=sr;
          if (audible) { mixL[start+i]+=sl; mixR[start+i]+=sr; }
        }
      } else {
        for (let offset=0; offset<left.length; offset+=32) {
          const blockStart=start+offset, blockEnd=Math.min(totalFrames,blockStart+32), len=blockEnd-blockStart;
          const [l0,r0]=computeScale(fromBeat+blockStart*beatsPerFrame);
          const [l1,r1]=computeScale(fromBeat+blockEnd*beatsPerFrame);
          const inv=1/len, dl=(l1-l0)*inv, dr=(r1-r0)*inv; let gl=l0, gr=r0;
          for (let i=0;i<len;i++) {
            const vl=left[offset+i]*gl, vr=right[offset+i]*gr;
            left[offset+i]=vl; right[offset+i]=vr;
            if (audible) { mixL[blockStart+i]+=vl; mixR[blockStart+i]+=vr; }
            gl+=dl; gr+=dr;
          }
        }
      }
      report('render', l * totalFrames + start + left.length, start, left.length);
    };
    if (file) forEachLaneBlock(file, (start,left,right) => {
      mixBlock(start,left,right);
      if (buf) { buf.left.set(left,start); buf.right.set(right,start); }
    });
    else if (buf) for (let start=0; start<totalFrames; start+=4096) {
      mixBlock(start, buf.left.subarray(start, start+4096), buf.right.subarray(start, start+4096));
    }
    if (stems && buf) recordStem(lane.stem,lane.id,buf.left,buf.right);
    if (lane.id !== schedule.master?.pump?.source) delete laneBufs[lane.id];
  }

  report('master', totalWork);
  // Aux returns are mixed after dry lane stems, before the master chain.
  const buses = schedule.buses;
  if (buses?.reverb && lanes.some((l)=>l.sends?.reverb)) {
    const rv=buses.reverb;
    const wet=applyReverb(reverbSendL,reverbSendR,sampleRate,{decay:rv.decay,predelayMs:rv.predelayMs,damp:rv.damp,size:rv.size,type:rv.type});
    const gain=Math.pow(10,rv.mixGainDb/20);
    const wetL=wet.left, wetR=wet.right;
    if(fxFns && rv.hpfHz>0) fxFns.applyHpf(wetL,wetR,rv.hpfHz,sampleRate);
    for(let i=0;i<totalFrames;i++){ const l=wetL[i]*gain,r=wetR[i]*gain; mixL[i]+=l; mixR[i]+=r; wetL[i]=l; wetR[i]=r; }
    if(stems) recordStem('reverb','reverb',wetL,wetR);
  }
  if (buses?.delay && lanes.some((l)=>l.sends?.delay)) {
    const d=applyDelay(delaySendL,delaySendR,sampleRate,bpm,buses.delay);
    const wetL=new Float64Array(totalFrames),wetR=new Float64Array(totalFrames);
    for(let i=0;i<totalFrames;i++){ wetL[i]=d.left[i]-delaySendL[i]; wetR[i]=d.right[i]-delaySendR[i]; mixL[i]+=wetL[i]; mixR[i]+=wetR[i]; }
    if(stems) recordStem('delay','delay',wetL,wetR);
  }

  // 4. Master bus (gain [or automated master.gain] -> eq -> glue -> (target gain) -> limit)
  // Completely bypassed when no master processing is set for bit-identity.
  const MIN_DB = -120;
  const masterGainPts = autoMap.get('master::master.gain');
  const pumpSource = schedule.master?.pump?.source;
  const autoExempt = pumpSource && lanes.some((l) => l.id === pumpSource && (anySolo ? l.solo && !l.mute : !l.mute)) ? laneBufs[pumpSource] : undefined;
  if (masterGainPts && totalFrames > 0) {
    const BLOCK = 32;
    const evalMasterLin = (beat: number): number => {
      const raw = sampleAutomation(masterGainPts, beat, 0, autoScratch, fxFns?.evalAuto, autoTiming)[0];
      const db = raw < -60 ? -60 : raw > 12 ? 12 : raw;
      return Math.pow(10, db / 20);
    };
    let blockStart = 0;
    let g0 = evalMasterLin(fromBeat);
    while (blockStart < totalFrames) {
      const blockEnd = blockStart + BLOCK < totalFrames ? blockStart + BLOCK : totalFrames;
      const blockLen = blockEnd - blockStart;
      const g1 = evalMasterLin(fromBeat + blockEnd * beatsPerFrame);
      const dg = (g1 - g0) / blockLen;
      let g = g0;
      for (let i = blockStart; i < blockEnd; i++) {
        mixL[i] *= g;
        mixR[i] *= g;
        if (autoExempt) { autoExempt.left[i] *= g; autoExempt.right[i] *= g; }
        g += dg;
      }
      g0 = g1;
      blockStart = blockEnd;
    }
  }

  const rawMaster = schedule.master ?? (autoMap.has('master::master.punch.attack') || autoMap.has('master::master.width') ? {} : undefined);
  const master = rawMaster && masterGainPts ? { ...rawMaster, gainDb: undefined } : rawMaster;
  const hasMaster = Boolean(
    master &&
      ((master.gainDb !== undefined && Math.abs(master.gainDb) > 1e-12) ||
        (master.eq &&
          (Math.abs(master.eq.lowDb) > 1e-12 ||
            Math.abs(master.eq.midDb) > 1e-12 ||
            Math.abs(master.eq.highDb) > 1e-12)) ||
        (master.glue && master.glue.ratio > 1) || master.pump !== undefined || master.punch !== undefined || master.parallel !== undefined || master.mb !== undefined || master.clip !== undefined ||
        autoMap.has('master::master.punch.attack') || autoMap.has('master::master.glue.threshold') || autoMap.has('master::master.width') || autoMap.has('master::master.mb.low.threshold') ||
        master.limit !== undefined ||
        master.targetLufs !== undefined || master.width !== undefined || master.tape !== undefined || master.noiseDb !== undefined),
  );

  let prePeakDbfs: number;
  let masterTelemetry: RenderOutput['masterTelemetry'];
  let telemetrySeries: RenderOutput['telemetrySeries'];
  if (hasMaster && fxFns) {
    const masterRes = fxFns.applyMasterBus(
      mixL,
      mixR,
      master,
      sampleRate,
      fxFns.applyEq3Band,
      fxFns.applyGlueComp,
      fxFns.applyLimiter,
      measureLoudnessFn,
      {
        bpm, fromBeat, analysisRanges: input.analysisRanges, telemetryBoundaries: input.telemetryBoundaries, captureTelemetry:input.captureTelemetry,
        key: master?.pump ? preFader[master.pump.source] : undefined,
        exempt: master?.pump && lanes.some((l) => l.id === master.pump!.source && (anySolo ? l.solo && !l.mute : !l.mute)) ? laneBufs[master.pump.source] : undefined,
        pumpDepth: autoMap.has('master::master.pump.depth') ? (beat) => sampleAutomation(autoMap.get('master::master.pump.depth')!, beat, 0, autoScratch, fxFns?.evalAuto, autoTiming)[0] : undefined,
        punchAttack: autoMap.has('master::master.punch.attack') ? (beat) => sampleAutomation(autoMap.get('master::master.punch.attack')!, beat, 0, autoScratch, fxFns?.evalAuto, autoTiming)[0] : undefined,
        glueThreshold: autoMap.has('master::master.glue.threshold') ? (beat) => sampleAutomation(autoMap.get('master::master.glue.threshold')!, beat, 0, autoScratch, fxFns?.evalAuto, autoTiming)[0] : undefined,
        mbLowThreshold: autoMap.has('master::master.mb.low.threshold') ? (beat) => sampleAutomation(autoMap.get('master::master.mb.low.threshold')!, beat, 0, autoScratch, fxFns?.evalAuto, autoTiming)[0] : undefined,
        width: autoMap.has('master::master.width') ? (beat) => sampleAutomation(autoMap.get('master::master.width')!, beat, 0, autoScratch, fxFns?.evalAuto, autoTiming)[0] : undefined,
      },
    );
    prePeakDbfs = masterRes.prePeakDbfs;
    masterTelemetry = masterRes.telemetry;
    telemetrySeries = masterRes.telemetrySeries;
  } else {
    let maxFloatPeak = 0;
    for (let i = 0; i < totalFrames; i++) {
      const al = mixL[i] < 0 ? -mixL[i] : mixL[i];
      if (al > maxFloatPeak) maxFloatPeak = al;
      const ar = mixR[i] < 0 ? -mixR[i] : mixR[i];
      if (ar > maxFloatPeak) maxFloatPeak = ar;
    }
    const rawPre = maxFloatPeak > 0 ? 20 * Math.log10(maxFloatPeak) : MIN_DB;
    prePeakDbfs = Math.round(Math.max(MIN_DB, rawPre) * 1000) / 1000;
  }

  // 5. Encode final stereo mix WAV
  report('encode', totalWork);
  const mix = encodeWavFn([mixL, mixR], sampleRate, bits);

  // 6. Measure loudness & written-file peak (after limiter and WAV quantisation)
  let maxWrittenPeak = 0;
  let needsClampForLoudness = false;
  if (bits === 16) {
    for (let i = 0; i < totalFrames; i++) {
      const rL = mixL[i];
      const vL = Number.isFinite(rL) ? (rL < -1 ? -1 : rL > 1 ? 1 : rL) : 0;
      if (rL < -1 || rL > 1) needsClampForLoudness = true;
      let qL = Math.round(vL * 32767);
      if (qL > 32767) qL = 32767;
      else if (qL < -32768) qL = -32768;
      const aL = (qL < 0 ? -qL : qL) / 32767;
      if (aL > maxWrittenPeak) maxWrittenPeak = aL;

      const rR = mixR[i];
      const vR = Number.isFinite(rR) ? (rR < -1 ? -1 : rR > 1 ? 1 : rR) : 0;
      if (rR < -1 || rR > 1) needsClampForLoudness = true;
      let qR = Math.round(vR * 32767);
      if (qR > 32767) qR = 32767;
      else if (qR < -32768) qR = -32768;
      const aR = (qR < 0 ? -qR : qR) / 32767;
      if (aR > maxWrittenPeak) maxWrittenPeak = aR;
    }
  } else if (bits === 24) {
    for (let i = 0; i < totalFrames; i++) {
      const rL = mixL[i];
      const vL = Number.isFinite(rL) ? (rL < -1 ? -1 : rL > 1 ? 1 : rL) : 0;
      if (rL < -1 || rL > 1) needsClampForLoudness = true;
      let qL = Math.round(vL * 8388607);
      if (qL > 8388607) qL = 8388607;
      else if (qL < -8388608) qL = -8388608;
      const aL = (qL < 0 ? -qL : qL) / 8388607;
      if (aL > maxWrittenPeak) maxWrittenPeak = aL;

      const rR = mixR[i];
      const vR = Number.isFinite(rR) ? (rR < -1 ? -1 : rR > 1 ? 1 : rR) : 0;
      if (rR < -1 || rR > 1) needsClampForLoudness = true;
      let qR = Math.round(vR * 8388607);
      if (qR > 8388607) qR = 8388607;
      else if (qR < -8388608) qR = -8388608;
      const aR = (qR < 0 ? -qR : qR) / 8388607;
      if (aR > maxWrittenPeak) maxWrittenPeak = aR;
    }
  } else {
    for (let i = 0; i < totalFrames; i++) {
      const rL = mixL[i];
      const aL = Number.isFinite(rL) ? Math.abs(Math.fround(rL)) : 0;
      if (aL > maxWrittenPeak) maxWrittenPeak = aL;
      const rR = mixR[i];
      const aR = Number.isFinite(rR) ? Math.abs(Math.fround(rR)) : 0;
      if (aR > maxWrittenPeak) maxWrittenPeak = aR;
    }
  }

  let loudness: LoudnessResult;
  if (needsClampForLoudness) {
    const cL = new Float64Array(totalFrames);
    const cR = new Float64Array(totalFrames);
    for (let i = 0; i < totalFrames; i++) {
      const rL = mixL[i];
      cL[i] = Number.isFinite(rL) ? (rL < -1 ? -1 : rL > 1 ? 1 : rL) : 0;
      const rR = mixR[i];
      cR[i] = Number.isFinite(rR) ? (rR < -1 ? -1 : rR > 1 ? 1 : rR) : 0;
    }
    loudness = measureLoudnessFn([cL, cR], sampleRate);
  } else {
    loudness = measureLoudnessFn([mixL, mixR], sampleRate);
  }

  const writtenPeakRaw = maxWrittenPeak > 0 ? 20 * Math.log10(maxWrittenPeak) : MIN_DB;
  const peakDbfs = Math.round(Math.max(MIN_DB, writtenPeakRaw) * 1000) / 1000;

  return {
    mix,
    stems: stemOutputs,
    ...(input.stemStageDir ? {stagedStems} : {}),
    durationSec: totalFrames / sampleRate,
    loudnessLufs: loudness.loudnessLufs,
    peakDbfs,
    prePeakDbfs,
    stemsPoint: 'post-lane-pre-master',
    ...(input.cacheStage ? { laneCacheFiles } : {}),
    ...(input.captureTelemetry && input.telemetryBoundaries ? { telemetrySeries: telemetrySeries ?? makeTelemetrySeries(sampleRate, input.telemetryBoundaries) } : {}),
    ...(input.analysisRanges ? { masterTelemetry: masterTelemetry ?? input.analysisRanges.map(() => ({ pumpDepth: null, limiterAvgDb: 0, limiterMaxDb: 0 })) } : {}),
  };
}

/** Dependencies of the lane signal before sidechain ducking. */
export function laneRenderKeys(doc: ProjectDoc, schedule: RenderSchedule, pluginTailFrames: Record<string, number> = {}): Record<string, string> {
  const base: Record<string, string> = {};
  for (const lane of schedule.lanes) {
    const notes = schedule.notes.filter(n => n.laneId === lane.id);
    const samples = schedule.samples.filter(n => n.laneId === lane.id);
    const ids = new Set(notes.map(n => n.instrumentId));
    const instruments = doc.instruments.filter(i => ids.has(i.id));
    const references = JSON.stringify({ instruments, samples });
    const media = doc.samples.filter(sample => references.includes(JSON.stringify(sample.id)) ||
      sample.slices.some(slice => references.includes(JSON.stringify(slice.id))));
    base[lane.id] = laneContentHash({
      lane, notes, samples, instruments, media,
      inserts: doc.lanes.find((item) => item.id === lane.id)?.inserts,
      wamHostVersion: 'audio-studio-wam-4', projectSeed: doc.slug, pluginTailFrames,
      sampleRate: schedule.sampleRate, bpm: schedule.bpm, beatsPerBar: schedule.beatsPerBar, beatUnit: doc.tempo.sig[1],
      fromBeat: schedule.fromBeat, toBeat: schedule.toBeat, rangeFrames: schedule.rangeFrames,
      maxTailFrames: schedule.maxTailFrames, blockSize: schedule.blockSize,
      automation: schedule.automation?.filter(a => a.target === lane.id),
    });
  }
  return base;
}

/**
 * Single deterministic offline renderer used by preview, export, stems,
 * render contract, and tests.
 */
export async function renderProject(
  doc: ProjectDoc,
  opts: RenderOptions = {},
  deps: RenderDeps = {},
): Promise<RenderOutput> {
  opts.signal?.throwIfAborted();
  if (!deps.runWam && (doc.instruments.some((instrument) => instrument.engine === 'wam') || doc.lanes.some((lane) => lane.inserts?.length))) {
    throw new ServiceUnavailableError('plugin.wam-host');
  }
  const schedule = scheduleProject(doc, { fromBeat: opts.fromBeat, toBeat: opts.toBeat, signal: opts.signal });
  const bits: BitDepth = opts.bits ?? 24;
  const stems = opts.stems ?? false;



  // Collect all sampleIds needed by sample clips AND sampler instruments
  const neededSampleIds = new Set<string>();
  for (const s of schedule.samples) {
    neededSampleIds.add(s.sampleId);
  }
  for (const inst of doc.instruments) {
    if (typeof inst.params['sample'] === 'string') {
      neededSampleIds.add(inst.params['sample']);
    }
    if (inst.source?.sampleId) {
      neededSampleIds.add(inst.source.sampleId);
    }
  }

  // Sampler key maps reference a sample id or a slice id per key; the voice looks the id up directly.
  const sliceParent = new Map<string, string>();
  for (const smp of doc.samples) for (const slc of smp.slices) sliceParent.set(slc.id, smp.id);
  const neededSliceIds = new Set<string>();
  for (const inst of doc.instruments) {
    const map = inst.params['map'];
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
    for (const entry of Object.values(map as Record<string, unknown>)) {
      const ref = entry && typeof entry === 'object' ? (entry as { slice?: unknown }).slice : undefined;
      if (typeof ref !== 'string') continue;
      if (sliceParent.has(ref)) neededSliceIds.add(ref);
      else neededSampleIds.add(ref);
    }
  }

  const pcmData: Record<string, Pcm> = {};
  const sampleIdsSorted = Array.from(neededSampleIds).sort();
  for (const sampleId of sampleIdsSorted) {
    opts.signal?.throwIfAborted();
    if (deps.pcmMap?.has(sampleId)) {
      pcmData[sampleId] = deps.pcmMap.get(sampleId)!;
    } else if (deps.loadPcm) {
      pcmData[sampleId] = await deps.loadPcm(doc.slug, sampleId);
    } else if (schedule.samples.some((s) => s.sampleId === sampleId)) {
      throw new ServiceUnavailableError('library.pcm');
    }
  }
  for (const sliceId of Array.from(neededSliceIds).sort()) {
    opts.signal?.throwIfAborted();
    if (deps.pcmMap?.has(sliceId)) {
      pcmData[sliceId] = deps.pcmMap.get(sliceId)!;
    } else if (deps.loadPcm) {
      pcmData[sliceId] = await deps.loadPcm(doc.slug, sliceParent.get(sliceId)!, sliceId);
    }
  }

  const pcmLookup = (sampleId: string): Pcm | undefined => pcmData[sampleId];

  const pins = [...doc.instruments.flatMap((instrument) => instrument.plugin ? [instrument.plugin] : []), ...doc.lanes.flatMap((lane) => (lane.inserts ?? []).map((insert) => insert.plugin))];
  if (pins.length && !deps.verifyWam) throw new ServiceUnavailableError('plugin.wam-host');
  const pluginInfo = new Map<string, { deterministic: boolean; tailSec?: number }>();
  for (const pin of pins) {
    opts.signal?.throwIfAborted();
    if (!pluginInfo.has(pin.sha256)) {
      const verified = await deps.verifyWam!(pin);
      pluginInfo.set(pin.sha256, typeof verified === 'boolean' ? { deterministic: verified } : verified);
    }
  }
  const lanePins = new Map(schedule.lanes.map((lane) => {
    const instrumentIds = new Set(schedule.notes.filter((note) => note.laneId === lane.id).map((note) => note.instrumentId));
    const instrumentPins = doc.instruments.filter((item) => instrumentIds.has(item.id)).flatMap((item) => item.plugin ? [item.plugin] : []);
    const insertPins = (doc.lanes.find((item) => item.id === lane.id)?.inserts ?? []).map((insert) => insert.plugin);
    return [lane.id, [...instrumentPins, ...insertPins]] as const;
  }));
  const uncacheable = new Set(schedule.lanes.filter((lane) => lanePins.get(lane.id)!.some((pin) => !pluginInfo.get(pin.sha256)?.deterministic)).map((lane) => lane.id));
  const pluginTailFrames: Record<string, number> = {};
  for (const [laneId, lanePluginPins] of lanePins) if (lanePluginPins.length) {
    const seconds = Math.max(...lanePluginPins.map((pin) => Math.min(8, Math.max(0, pluginInfo.get(pin.sha256)?.tailSec ?? 2))));
    pluginTailFrames[laneId] = Math.round(seconds * schedule.sampleRate);
  }
  const pluginEnd = schedule.rangeFrames + Math.max(0, ...Object.values(pluginTailFrames));
  const keys = deps.laneCache ? laneRenderKeys(doc, schedule, pluginTailFrames) : {};
  for (const laneId of uncacheable) delete keys[laneId];
  const rawSources = new Set(schedule.lanes.flatMap(lane => lane.duck ? [lane.duck.sourceLaneId] : []));
  if (schedule.master?.pump?.source) rawSources.add(schedule.master.pump.source);
  let cachedLanes: Record<string, CachedLaneInput> = {};
  const acquired: CachedLaneInput[] = [];
  try {
    if (deps.laneCache) {
      for (const lane of schedule.lanes) {
        opts.signal?.throwIfAborted();
        if (uncacheable.has(lane.id)) continue;
        const value = await deps.laneCache.read(lane.id, keys[lane.id]);
        if (value) acquired.push(value);
        opts.signal?.throwIfAborted();
        if (value && (!rawSources.has(lane.id) || (isCachedLaneFile(value) ? value.hasRaw : value.raw))) cachedLanes[lane.id] = value;
      }
    }
    const nativeSchedule = { ...schedule, notes: schedule.notes.filter((note) => doc.instruments.find((instrument) => instrument.id === note.instrumentId)?.engine !== 'wam') };
    if (nativeSchedule.notes.length > 0 && !deps.createVoice) throw new ServiceUnavailableError('synth.createVoice');
    let voices = nativeSchedule.notes.length > 0 && deps.createVoice
      ? await renderVoicesForScheduleAsync(nativeSchedule, doc, deps.createVoice, pcmLookup, 8, opts.signal, new Set(Object.keys(cachedLanes)))
      : { laneVoiceBuffers: {}, totalFrames: schedule.rangeFrames, voiceEnds: {} as Record<string, number> };
    let totalFrames = Math.max(pluginEnd, voices.totalFrames, ...Object.values(cachedLanes).map(v => v.voiceEnd));
    // An altered release tail changes the length over which every insert runs.
    if (Object.values(cachedLanes).some(v => (isCachedLaneFile(v) ? v.frames : v.post.left.length) !== totalFrames)) {
      cachedLanes = {};
      voices = nativeSchedule.notes.length > 0 && deps.createVoice
        ? await renderVoicesForScheduleAsync(nativeSchedule, doc, deps.createVoice, pcmLookup, 8, opts.signal)
        : { laneVoiceBuffers: {}, totalFrames: schedule.rangeFrames, voiceEnds: {} };
      totalFrames = Math.max(pluginEnd, voices.totalFrames);
    }


    const preparedLanes: NonNullable<MixKernelInput['preparedLanes']> = {};
    if (deps.runWam) {
      for (const lane of schedule.lanes) {
        opts.signal?.throwIfAborted();
        if (cachedLanes[lane.id]) continue;
        const laneDoc = doc.lanes.find((item) => item.id === lane.id)!;
        const laneFrames = Math.min(totalFrames, Math.max(schedule.rangeFrames + (pluginTailFrames[lane.id] ?? 0), voices.voiceEnds[lane.id] ?? schedule.rangeFrames));
        const notes = schedule.notes.filter((note) => note.laneId === lane.id && doc.instruments.find((item) => item.id === note.instrumentId)?.engine === 'wam');
        const ids = [...new Set(notes.map((note) => note.instrumentId))];
        if (ids.length > 1) throw new Error(`Lane ${lane.id} uses multiple WAM instruments; move each instrument to a separate lane.`);
        const gainedClip = notes.find((note) => note.clipGainDb !== 0);
        if (gainedClip) throw new Error(`Clip ${gainedClip.clipId} on lane ${lane.id} has non-unity gain; use lane gain/automation or move it to a separate lane.`);
        if (ids.length) {
          const inst = doc.instruments.find((item) => item.id === ids[0])!;
          if (!inst.plugin) throw new Error('WAM instrument is missing its plugin pin.');
          const events: Array<{ frame: number; type: 'wam-midi' | 'wam-automation'; data: unknown }> = [];
          for (const [id, value] of Object.entries(inst.params)) if (typeof value === 'number') events.push({ frame: 0, type: 'wam-automation', data: { id, value, normalized: false } });
          for (const note of notes) {
            if (note.velocity <= 0) continue;
            events.push({ frame: Math.max(0, note.startFrame), type: 'wam-midi', data: { bytes: [0x90, note.pitch, Math.max(1, Math.min(127, Math.round(note.velocity * 127)))] } });
            if (note.endFrame <= laneFrames) events.push({ frame: Math.max(0, note.endFrame), type: 'wam-midi', data: { bytes: [0x80, note.pitch, 0] } });
          }
          events.sort((a, b) => a.frame - b.frame || ((a.data as { bytes?: number[] }).bytes?.[0] === 0x80 ? -1 : 0) - ((b.data as { bytes?: number[] }).bytes?.[0] === 0x80 ? -1 : 0));
          const audio = await deps.runWam(inst.plugin, inst.pluginState, [new Float32Array(laneFrames), new Float32Array(laneFrames)], events, schedule.sampleRate, opts.signal, undefined, [doc.slug, lane.id, inst.plugin.id, inst.plugin.sha256].join(':'));
          const existing = voices.laneVoiceBuffers[lane.id];
          const left = new Float64Array(totalFrames), right = new Float64Array(totalFrames);
          if (existing) { left.set(existing.left); right.set(existing.right); }
          for (let frame = 0; frame < laneFrames; frame++) { left[frame] += audio[0][frame]; right[frame] += audio[1][frame]; }
          voices.laneVoiceBuffers[lane.id] = { left, right };
          voices.voiceEnds[lane.id] = laneFrames;
        }
        if (laneDoc.inserts?.length) {
          const raw = materializeRawLane({ schedule, laneVoiceBuffers: voices.laneVoiceBuffers, pcmData, totalFrames, stems, bits }, lane);
          let current: [Float32Array, Float32Array] = [Float32Array.from(raw.left.subarray(0, laneFrames)), Float32Array.from(raw.right.subarray(0, laneFrames))];
          for (const insert of laneDoc.inserts) {
            const events: Array<{ frame: number; type: 'wam-midi' | 'wam-automation'; data: unknown }> = [];
            for (const [id, value] of Object.entries(insert.params)) events.push({ frame: 0, type: 'wam-automation', data: { id, value, normalized: false } });
            const automation: Array<{ id: string; values: Float64Array }> = [];
            const prefix = `lane.ins${insert.slot}.`;
            for (const curve of schedule.automation ?? []) {
              if (curve.target !== lane.id || !curve.param.startsWith(prefix)) continue;
              const id = curve.param.slice(prefix.length);
              const values = new Float64Array(laneFrames);
              const scratch = new Float64Array(1);
              const timing = { bpm: schedule.bpm, beatsPerBar: schedule.beatsPerBar };
              for (let frame = 0; frame < laneFrames; frame++) {
                if ((frame & 127) === 0) opts.signal?.throwIfAborted();
                values[frame] = sampleAutomation(curve.points, schedule.fromBeat + frame * schedule.bpm * doc.tempo.sig[1] / (240 * schedule.sampleRate), 0, scratch, undefined, timing)[0];
              }
              automation.push({ id, values });
            }
            events.sort((a, b) => a.frame - b.frame);
            current = await deps.runWam(insert.plugin, insert.state, current, events, schedule.sampleRate, opts.signal, automation, [doc.slug, lane.id, insert.slot, insert.plugin.id, insert.plugin.sha256].join(':'));
          }
          const left = new Float64Array(totalFrames), right = new Float64Array(totalFrames);
          left.set(current[0]); right.set(current[1]);
          preparedLanes[lane.id] = { raw, postInsert: { left, right } };
          voices.voiceEnds[lane.id] = laneFrames;
        }
      }
    }
    opts.signal?.throwIfAborted();
    const stage = deps.laneCache ? await deps.laneCache.prepare() : undefined;
    let telemetryBoundaries: number[] | undefined;
    if (opts.captureTelemetry || opts.analysisSections) {
      const boundaries = new Set<number>([0,totalFrames]);
      for (let frame=4096; frame<totalFrames; frame+=4096) boundaries.add(frame);
      const addBeat = (beat:number) => boundaries.add(Math.max(0,Math.min(totalFrames,
        Math.round((beat-schedule.fromBeat)*60/schedule.bpm*schedule.sampleRate))));
      for (let beat=0; beat<=doc.bars*schedule.beatsPerBar; beat+=schedule.beatsPerBar) addBeat(beat);
      for (const section of doc.sections) { addBeat(section.startBeat); addBeat(section.endBeat); }
      for (const section of opts.analysisSections ?? []) { addBeat(section.startBeat); addBeat(section.endBeat); }
      telemetryBoundaries=[...boundaries].sort((a,b)=>a-b);
    }
    const kernelInput: MixKernelInput = {
      schedule,
      laneVoiceBuffers: voices.laneVoiceBuffers,
      cachedLanes,
      preparedLanes,
      ...(stage ? { cacheStage: { dir:stage, keys, voiceEnds:voices.voiceEnds } } : {}),
      consumeVoiceBuffers: true,
      pcmData,
      totalFrames,
      stems,
      bits,
      ...(opts.stemStageDir ? {stemStageDir:opts.stemStageDir} : {}),
      ...(telemetryBoundaries ? { telemetryBoundaries, captureTelemetry:opts.captureTelemetry } : {}),
      ...(opts.analysisSections ? { analysisRanges: opts.analysisSections.map((section) => ({
        start: Math.max(0, Math.round((section.startBeat - schedule.fromBeat) * 60 / schedule.bpm * schedule.sampleRate)),
        end: Math.max(0, Math.round((section.endBeat - schedule.fromBeat) * 60 / schedule.bpm * schedule.sampleRate)),
      })) } : {}),
    };

    try {
      opts.signal?.throwIfAborted();
      let result: RenderOutput;
      try {
        result = deps.runKernel
          ? await deps.runKernel(kernelInput, opts.signal, opts.onProgress)
          : mixRenderedLanes(kernelInput, encodeWav, measureLoudness, defaultMixFxFns, opts.onProgress);
      } catch (error) {
        opts.signal?.throwIfAborted();
        if (!deps.laneCache || !(error instanceof Error) ||
            (!error.message.includes('Lane cache read failed:') && !error.message.includes('Lane cache write failed:'))) throw error;
        const fallback = await renderProject(doc, opts, { ...deps, laneCache: undefined });
        fallback.laneCache = { hits: [], misses: schedule.lanes.map(lane => lane.id) };
        return fallback;
      }
      opts.signal?.throwIfAborted();
      if (deps.laneCache && stage) {
        const hits = Object.keys(cachedLanes);
        result.laneCache = { hits, misses: schedule.lanes.filter(lane => !cachedLanes[lane.id]).map(lane => lane.id) };
        await deps.laneCache.commit(stage, result.laneCacheFiles ?? [], opts.signal);
        opts.signal?.throwIfAborted();
        delete result.laneCacheFiles;
      }
      return result;
    } finally {
      if (deps.laneCache && stage) await deps.laneCache.discard(stage);
    }
  } finally {
    for (const lane of acquired) if (isCachedLaneFile(lane)) releaseLaneBuffer(lane);
  }
}
