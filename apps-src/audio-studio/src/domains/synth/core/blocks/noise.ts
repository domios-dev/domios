import { BLOCK_SIZE, clamp } from '../dsp-math';
import { deriveSeed, Xorshift32 } from '../prng';
import { SvfCore } from './filter-svf';
import type { BlockInput, DspBlock } from './types';

export type NoiseColor = 'white' | 'pink' | 'brown';

/**
 * Deterministic noise generator (white/pink/brown) with optional
 * bandpass shaping via two cascaded TPT SVFs (highpass at lo, lowpass at hi)
 * and envelope input.
 */
export class NoiseBlock implements DspBlock {
  readonly outL = new Float64Array(BLOCK_SIZE);
  readonly outR = null;
  readonly finished = false;

  private readonly prng: Xorshift32;
  private readonly level: number;
  private readonly color: NoiseColor;
  private readonly loHz: number;
  private readonly hiHz: number;
  private readonly useHp: boolean;
  private readonly useLp: boolean;
  private readonly sampleRate: number;

  // Paul Kellet pink filter state
  private b0 = 0;
  private b1 = 0;
  private b2 = 0;
  private b3 = 0;
  private b4 = 0;
  private b5 = 0;
  private b6 = 0;

  // Brown leaky integrator state
  private brown = 0;

  private readonly hp = new SvfCore();
  private readonly lp = new SvfCore();

  constructor(
    level: number,
    color: NoiseColor,
    bandLoHz: number,
    bandHiHz: number,
    seed: number,
    sampleRate: number,
  ) {
    this.prng = new Xorshift32(deriveSeed(seed, 0x7015e));
    this.level = clamp(level, 0, 1);
    this.color = color;
    this.loHz = clamp(Math.min(bandLoHz, bandHiHz), 20, 20000);
    this.hiHz = clamp(Math.max(bandLoHz, bandHiHz), 20, 20000);
    this.useHp = this.loHz > 20.5;
    this.useLp = this.hiHz < 19999.5;
    this.sampleRate = sampleRate;
  }

  noteOff(): void {
    // Noise envelope handles release
  }

  process(frames: number, inputs: Record<string, BlockInput | BlockInput[]>): void {
    const out = this.outL;
    if (this.level <= 0) {
      out.fill(0, 0, frames);
      return;
    }

    const envBuf = (inputs.env as BlockInput | undefined)?.L;
    const level = this.level;
    const sr = this.sampleRate;
    const q = 0.7071067811865476;

    for (let i = 0; i < frames; i++) {
      const white = this.prng.nextBipolar();
      let s: number;

      if (this.color === 'pink') {
        this.b0 = 0.99886 * this.b0 + white * 0.0555179;
        this.b1 = 0.99332 * this.b1 + white * 0.0750759;
        this.b2 = 0.96900 * this.b2 + white * 0.1538520;
        this.b3 = 0.86650 * this.b3 + white * 0.3104856;
        this.b4 = 0.55000 * this.b4 + white * 0.5329522;
        this.b5 = -0.7616 * this.b5 - white * 0.0168980;
        const pink = this.b0 + this.b1 + this.b2 + this.b3 + this.b4 + this.b5 + this.b6 + white * 0.5362;
        this.b6 = white * 0.115926;
        s = pink * 0.15;
      } else if (this.color === 'brown') {
        this.brown = (this.brown + 0.02 * white) / 1.02;
        s = clamp(this.brown * 3.5, -1.0, 1.0);
      } else {
        s = white;
      }

      if (this.useHp) {
        s = this.hp.processSample(s, this.loHz, q, sr, 'highpass');
      }
      if (this.useLp) {
        s = this.lp.processSample(s, this.hiHz, q, sr, 'lowpass');
      }

      const env = envBuf ? envBuf[i] : 1.0;
      out[i] = s * level * env;
    }
  }
}
