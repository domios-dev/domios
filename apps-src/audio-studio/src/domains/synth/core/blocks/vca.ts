import { BLOCK_SIZE, clamp, dbToGain } from '../dsp-math';
import type { BlockInput, DspBlock } from './types';

/**
 * Voltage-controlled amplifier block: applies gain (dB), velocity sensitivity,
 * amplitude envelope, and optional amplitude LFO.
 */
export class VcaBlock implements DspBlock {
  readonly outL = new Float64Array(BLOCK_SIZE);
  outR: Float64Array | null = null;
  readonly finished = false;

  private readonly bufR = new Float64Array(BLOCK_SIZE);
  private readonly staticGain: number;
  private readonly bypassEnv: boolean;

  constructor(gainDb: number, velocitySensitivity: number, velocity: number, bypassEnv = false) {
    const velSens = clamp(velocitySensitivity, 0, 1);
    const vel = clamp(velocity, 0, 1);
    const velGain = 1.0 - velSens + velSens * vel;
    this.staticGain = dbToGain(clamp(gainDb, -60, 12)) * velGain;
    this.bypassEnv = bypassEnv;
  }

  noteOff(): void {
    // Envelope handles release
  }

  process(frames: number, inputs: Record<string, BlockInput | BlockInput[]>): void {
    const inp = inputs.in as BlockInput | undefined;
    if (!inp) {
      this.outL.fill(0, 0, frames);
      this.outR = null;
      return;
    }

    const inL = inp.L;
    const inR = inp.R;
    const isStereo = inR !== null;
    this.outR = isStereo ? this.bufR : null;

    const envBuf = this.bypassEnv ? undefined : (inputs.env as BlockInput | undefined)?.L;
    const lfoBuf = (inputs.lfo as BlockInput | undefined)?.L;
    const gStatic = this.staticGain;

    for (let i = 0; i < frames; i++) {
      let g = gStatic;
      if (envBuf) g *= envBuf[i];
      if (lfoBuf) g *= Math.max(0, 1.0 + lfoBuf[i] * 0.5);
      this.outL[i] = inL[i] * g;
      if (isStereo && inR) {
        this.bufR[i] = inR[i] * g;
      }
    }
  }
}
