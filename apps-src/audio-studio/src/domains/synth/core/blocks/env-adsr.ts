import { BLOCK_SIZE, clamp } from '../dsp-math';
import type { DspBlock } from './types';

export interface EnvSpec {
  a: number;
  d: number;
  s: number;
  r: number;
  curve?: 'exp' | 'lin';
}

const EXP_K = 6.907755278982137; // ln(1000) -> -60 dB at u = 1
const EXP_DENOM = 1.0 - Math.exp(-EXP_K);

function expCurve(u: number): number {
  if (u <= 0) return 0;
  if (u >= 1) return 1;
  return (1.0 - Math.exp(-EXP_K * u)) / EXP_DENOM;
}

type Stage = 'attack' | 'decay' | 'sustain' | 'release' | 'done';

export function normalizeEnvSpec(raw: unknown): EnvSpec {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const o = raw as Record<string, unknown>;
    return {
      a: typeof o.a === 'number' && Number.isFinite(o.a) ? clamp(o.a, 0, 30) : 0.005,
      d: typeof o.d === 'number' && Number.isFinite(o.d) ? clamp(o.d, 0, 30) : 0.2,
      s: typeof o.s === 'number' && Number.isFinite(o.s) ? clamp(o.s, 0, 1) : 0.7,
      r: typeof o.r === 'number' && Number.isFinite(o.r) ? clamp(o.r, 0, 30) : 0.3,
      curve: o.curve === 'lin' ? 'lin' : 'exp',
    };
  }
  return { a: 0.005, d: 0.2, s: 0.7, r: 0.3, curve: 'exp' };
}

/**
 * Deterministic ADSR envelope block supporting linear and exponential curves.
 */
export class EnvAdsrBlock implements DspBlock {
  readonly outL = new Float64Array(BLOCK_SIZE);
  readonly outR = null;

  private readonly aSamples: number;
  private readonly dSamples: number;
  private readonly sustain: number;
  private readonly rSamples: number;
  private readonly isExp: boolean;

  private stage: Stage;
  private stagePos = 0;
  private value = 0;
  private releaseStartValue = 0;

  constructor(spec: EnvSpec, sampleRate: number) {
    this.aSamples = Math.max(0, Math.round(spec.a * sampleRate));
    this.dSamples = Math.max(0, Math.round(spec.d * sampleRate));
    this.sustain = clamp(spec.s, 0, 1);
    this.rSamples = Math.max(0, Math.round(spec.r * sampleRate));
    this.isExp = spec.curve !== 'lin';

    if (this.aSamples > 0) {
      this.stage = 'attack';
      this.value = 0;
    } else if (this.dSamples > 0) {
      this.stage = 'decay';
      this.value = 1;
    } else {
      this.stage = 'sustain';
      this.value = this.sustain;
    }
  }

  get finished(): boolean {
    return this.stage === 'done';
  }

  noteOff(): void {
    if (this.stage === 'done' || this.stage === 'release') return;
    if (this.rSamples <= 0 || this.value <= 1e-9) {
      this.value = 0;
      this.stage = 'done';
      return;
    }
    this.releaseStartValue = this.value;
    this.stagePos = 0;
    this.stage = 'release';
  }

  /** Step one sample and return the scalar envelope value in [0, 1]. */
  nextSample(): number {
    switch (this.stage) {
      case 'attack': {
        this.stagePos += 1;
        const u = this.stagePos / this.aSamples;
        const shaped = this.isExp ? expCurve(u) : clamp(u, 0, 1);
        this.value = shaped;
        if (this.stagePos >= this.aSamples) {
          this.value = 1.0;
          this.stagePos = 0;
          if (this.dSamples > 0) {
            this.stage = 'decay';
          } else {
            this.value = this.sustain;
            this.stage = 'sustain';
          }
        }
        return this.value;
      }
      case 'decay': {
        this.stagePos += 1;
        const u = this.stagePos / this.dSamples;
        const shaped = this.isExp ? expCurve(u) : clamp(u, 0, 1);
        this.value = 1.0 + (this.sustain - 1.0) * shaped;
        if (this.stagePos >= this.dSamples) {
          this.value = this.sustain;
          this.stagePos = 0;
          this.stage = 'sustain';
        }
        return this.value;
      }
      case 'sustain': {
        this.value = this.sustain;
        return this.value;
      }
      case 'release': {
        this.stagePos += 1;
        const u = this.stagePos / this.rSamples;
        const shaped = this.isExp ? expCurve(u) : clamp(u, 0, 1);
        this.value = this.releaseStartValue * (1.0 - shaped);
        if (this.stagePos >= this.rSamples) {
          this.value = 0;
          this.stage = 'done';
        }
        return this.value;
      }
      case 'done':
        return 0;
    }
  }

  process(frames: number): void {
    const out = this.outL;
    for (let i = 0; i < frames; i++) {
      out[i] = this.nextSample();
    }
  }
}
