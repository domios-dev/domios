import type { Pcm } from '../../../../shared/contract';

export interface BlockInput {
  L: Float64Array;
  R: Float64Array | null;
}

export interface DspBlock {
  readonly outL: Float64Array;
  readonly outR: Float64Array | null;
  readonly ports?: Record<string, Float64Array>;
  readonly finished: boolean;
  readonly kitBypassDefaultEnv?: boolean;
  process(frames: number, inputs: Record<string, BlockInput | BlockInput[]>): void;
  noteOff(): void;
}

export interface BlockBuildContext {
  sampleRate: number;
  pitch: number;
  velocity: number;
  seed: number;
  fromPitch?: number;
  glideSec: number;
  tuneCents: number;
  pcm: (sampleId: string) => Pcm | undefined;
  /** Read a param binding (param path, { const: v }, or literal) */
  resolveParam: (binding: unknown, fallback?: unknown) => unknown;
  /** True if the named param equals the engine's declared default */
  isDefaultParam: (path: string) => boolean;
}
