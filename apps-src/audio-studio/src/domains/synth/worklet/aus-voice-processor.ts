import type { EngineDef, Instrument, Pcm } from '../../../shared/contract';
import { clamp } from '../core/dsp-math';
import { createVoiceFromGraph } from '../core/graph';
import { BUILT_IN_ENGINE_MAP, EngineRegistry } from '../core/registry';
import { VoiceAllocator } from '../core/voice-allocator';

export type WorkletMessage =
  | {
      type: 'noteOn';
      frame?: number;
      noteId?: string | number;
      pitch: number;
      velocity: number;
      seed: number;
      lyric?: string;
      prevLyric?: string;
      durSec?: number;
      instrument: Instrument;
      engineDef?: EngineDef;
    }
  | {
      type: 'noteOff';
      frame?: number;
      noteId?: string | number;
      pitch: number;
    }
  | {
      type: 'registerEngine';
      engine: EngineDef;
    }
  | {
      type: 'loadPcm';
      id: string;
      pcm: Pcm;
    }
  | {
      type: 'reset';
    };

interface QueuedEvent {
  frame: number;
  seq: number;
  msg: Extract<WorkletMessage, { type: 'noteOn' | 'noteOff' }>;
}

interface PortLike {
  onmessage: ((ev: { data: WorkletMessage }) => void) | null;
  postMessage(msg: unknown): void;
}

interface WorkletGlobalLike {
  AudioWorkletProcessor?: new () => { port: PortLike };
  registerProcessor?: (name: string, ctor: new () => unknown) => void;
  sampleRate?: number;
}

/**
 * Pure processor state machine shared between the real AudioWorkletProcessor
 * and Node parity tests. Uses the exact same `graph.ts` voices and 128-frame
 * sub-block event slicing as `render-notes.ts`.
 */
export class AusVoiceProcessorCore {
  private readonly registry = new EngineRegistry();
  private readonly pcmMap = new Map<string, Pcm>();
  private readonly queue: QueuedEvent[] = [];
  private readonly allocator: VoiceAllocator;
  private readonly sampleRate: number;
  private frameCursor = 0;
  private seqCounter = 0;

  constructor(sampleRate: number) {
    this.sampleRate = sampleRate;
    this.allocator = new VoiceAllocator(sampleRate);
  }

  handleMessage(msg: WorkletMessage): void {
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'registerEngine': {
        this.registry.register(msg.engine);
        break;
      }
      case 'loadPcm': {
        this.pcmMap.set(msg.id, msg.pcm);
        break;
      }
      case 'reset': {
        this.queue.length = 0;
        this.allocator.reset();
        this.frameCursor = 0;
        this.seqCounter = 0;
        break;
      }
      case 'noteOn':
      case 'noteOff': {
        const frame =
          typeof msg.frame === 'number' && Number.isFinite(msg.frame)
            ? Math.max(0, Math.round(msg.frame))
            : this.frameCursor;
        this.queue.push({ frame, seq: this.seqCounter++, msg });
        this.queue.sort((a, b) => {
          if (a.frame !== b.frame) return a.frame - b.frame;
          if (a.msg.type !== b.msg.type) return a.msg.type === 'noteOff' ? -1 : 1;
          return a.seq - b.seq;
        });
        break;
      }
    }
  }

  processBlock(outL: Float32Array, outR: Float32Array): boolean {
    const frames = outL.length;
    outL.fill(0);
    if (outR !== outL) outR.fill(0);

    const blockStart = this.frameCursor;
    const blockEnd = blockStart + frames;
    let pos = blockStart;

    while (pos < blockEnd) {
      while (this.queue.length > 0 && this.queue[0].frame <= pos) {
        const ev = this.queue.shift()!;
        if (ev.msg.type === 'noteOn') {
          const msg = ev.msg;
          const inst = msg.instrument;
          const engine =
            msg.engineDef ??
            this.registry.getSync(inst.engine) ??
            BUILT_IN_ENGINE_MAP.get(inst.engine);
          if (!engine) continue;

          this.allocator.noteOn(inst, msg.noteId, msg.pitch, () => createVoiceFromGraph(
            engine,
            inst,
            {
              pitch: msg.pitch,
              velocity: clamp(msg.velocity, 0, 1),
              seed: msg.seed,
              ...(msg.lyric !== undefined ? { lyric: msg.lyric } : {}),
              ...(msg.prevLyric !== undefined ? { prevLyric: msg.prevLyric } : {}),
              ...(msg.durSec !== undefined ? { durSec: msg.durSec } : {}),
            },
            this.sampleRate,
            (id) => this.pcmMap.get(id),
          ));
        } else {
          this.allocator.noteOff(ev.msg.noteId, ev.msg.pitch);
        }
      }

      const nextEvFrame = this.queue.length > 0 ? this.queue[0].frame : blockEnd;
      const sliceEnd = Math.min(blockEnd, nextEvFrame);
      const count = sliceEnd - pos;
      if (count > 0) {
        const localOffset = pos - blockStart;
        this.allocator.render(outL, outR, localOffset, count);
        pos = sliceEnd;
      }
    }

    this.frameCursor = blockEnd;
    return true;
  }
}

/**
 * Create an AudioWorkletProcessor subclass bound to the current global scope
 * (works in both browser AudioWorkletGlobalScope and Node test harness).
 */
export function registerAusVoiceProcessor(scope: WorkletGlobalLike = globalThis as WorkletGlobalLike): void {
  const Base = scope.AudioWorkletProcessor;
  const register = scope.registerProcessor;
  if (!Base || typeof register !== 'function') return;

  class AusVoiceProcessor extends Base {
    private readonly core: AusVoiceProcessorCore;

    constructor() {
      super();
      const sr = typeof scope.sampleRate === 'number' && scope.sampleRate > 0 ? scope.sampleRate : 48000;
      this.core = new AusVoiceProcessorCore(sr);
      this.port.onmessage = (ev: { data: WorkletMessage }) => {
        this.core.handleMessage(ev.data);
      };
    }

    process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
      const output = outputs[0];
      if (!output || output.length === 0) return true;
      const outL = output[0];
      const outR = output[1] ?? outL;
      return this.core.processBlock(outL, outR);
    }
  }

  register('aus-voice-processor', AusVoiceProcessor);
}

// Auto-register when loaded inside a real AudioWorkletGlobalScope
registerAusVoiceProcessor();
