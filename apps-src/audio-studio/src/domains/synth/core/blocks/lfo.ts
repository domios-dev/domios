import { BLOCK_SIZE, clamp } from '../dsp-math';
import type { DspBlock } from './types';

export type LfoTarget = 'off' | 'pitch' | 'cutoff' | 'amp';

const TWO_PI = 2.0 * Math.PI;

/**
 * Deterministic sine LFO block with target-routed ports (pitch, cutoff, amp)
 * plus raw output on outL.
 */
export class LfoBlock implements DspBlock {
  readonly outL = new Float64Array(BLOCK_SIZE);
  readonly outR = null;
  readonly ports: Record<string, Float64Array>;
  readonly finished = false;

  private readonly target: LfoTarget;
  private readonly phaseInc: number;
  private readonly depth: number;
  private phase = 0;

  constructor(target: LfoTarget, rateHz: number, depth: number, sampleRate: number) {
    this.target = target;
    this.phaseInc = clamp(rateHz, 0.01, 40) / sampleRate;
    this.depth = clamp(depth, 0, 1);
    this.ports = {
      pitch: new Float64Array(BLOCK_SIZE),
      cutoff: new Float64Array(BLOCK_SIZE),
      amp: new Float64Array(BLOCK_SIZE),
    };
  }

  noteOff(): void {
    // LFO continues running during release
  }

  process(frames: number): void {
    const out = this.outL;
    const pPitch = this.ports.pitch;
    const pCutoff = this.ports.cutoff;
    const pAmp = this.ports.amp;

    if (this.depth <= 0 || this.target === 'off') {
      out.fill(0, 0, frames);
      pPitch.fill(0, 0, frames);
      pCutoff.fill(0, 0, frames);
      pAmp.fill(0, 0, frames);
      return;
    }

    const activePort =
      this.target === 'pitch' ? pPitch : this.target === 'cutoff' ? pCutoff : pAmp;
    if (activePort !== pPitch) pPitch.fill(0, 0, frames);
    if (activePort !== pCutoff) pCutoff.fill(0, 0, frames);
    if (activePort !== pAmp) pAmp.fill(0, 0, frames);

    let ph = this.phase;
    const inc = this.phaseInc;
    const d = this.depth;
    for (let i = 0; i < frames; i++) {
      const s = Math.sin(TWO_PI * ph) * d;
      out[i] = s;
      activePort[i] = s;
      ph += inc;
      if (ph >= 1.0) ph -= 1.0;
    }
    this.phase = ph;
  }
}
