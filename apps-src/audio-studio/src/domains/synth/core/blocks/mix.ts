import { BLOCK_SIZE } from '../dsp-math';
import type { BlockInput, DspBlock } from './types';

/**
 * Float64 summing mixer block. Supports mono and stereo inputs with optional per-input gains.
 */
export class MixBlock implements DspBlock {
  readonly outL = new Float64Array(BLOCK_SIZE);
  outR: Float64Array | null = null;
  readonly finished = false;

  private readonly bufR = new Float64Array(BLOCK_SIZE);
  private readonly gains: number[];

  constructor(gains: number[] = []) {
    this.gains = gains;
  }

  noteOff(): void {
    // Stateless
  }

  process(frames: number, inputs: Record<string, BlockInput | BlockInput[]>): void {
    const rawIn = inputs.in;
    const list: BlockInput[] = !rawIn ? [] : Array.isArray(rawIn) ? rawIn : [rawIn];

    this.outL.fill(0, 0, frames);

    let anyStereo = false;
    for (let k = 0; k < list.length; k++) {
      if (list[k].R !== null) {
        anyStereo = true;
        break;
      }
    }

    if (anyStereo) {
      this.outR = this.bufR;
      this.bufR.fill(0, 0, frames);
      for (let k = 0; k < list.length; k++) {
        const g = this.gains[k] ?? 1.0;
        if (g === 0) continue;
        const srcL = list[k].L;
        const srcR = list[k].R ?? srcL;
        for (let i = 0; i < frames; i++) {
          this.outL[i] += srcL[i] * g;
          this.bufR[i] += srcR[i] * g;
        }
      }
    } else {
      this.outR = null;
      for (let k = 0; k < list.length; k++) {
        const g = this.gains[k] ?? 1.0;
        if (g === 0) continue;
        const srcL = list[k].L;
        for (let i = 0; i < frames; i++) {
          this.outL[i] += srcL[i] * g;
        }
      }
    }
  }
}
