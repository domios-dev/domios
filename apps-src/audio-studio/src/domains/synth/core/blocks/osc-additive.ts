import { BLOCK_SIZE, centsToRatio, clamp, midiToHz } from '../dsp-math';
import { deriveSeed, Xorshift32 } from '../prng';
import type { BlockInput, DspBlock } from './types';

export type PartialTuple = [number, number] | [number, number, number];

const TWO_PI = 2.0 * Math.PI;
const MAX_PARTIALS = 64;

/**
 * Additive oscillator: up to 64 harmonic/inharmonic partials with optional
 * per-partial exponential decay (t60 seconds to -60 dB) and zero or seeded phase.
 */
export class OscAdditiveBlock implements DspBlock {
  readonly outL = new Float64Array(BLOCK_SIZE);
  readonly outR = null;
  readonly finished = false;

  private readonly count: number;
  private readonly ratios: Float64Array;
  private readonly amps: Float64Array;
  private readonly decays: Float64Array;
  private readonly phases: Float64Array;
  private readonly baseFreqHz: number;
  private readonly sampleRate: number;

  constructor(
    partials: PartialTuple[],
    phaseMode: 'zero' | 'seeded',
    pitch: number,
    tuneCents: number,
    seed: number,
    sampleRate: number,
  ) {
    this.baseFreqHz = midiToHz(pitch) * centsToRatio(tuneCents);
    this.sampleRate = sampleRate;

    const list = partials.slice(0, MAX_PARTIALS);
    const n = list.length;
    this.count = n;
    this.ratios = new Float64Array(n);
    this.amps = new Float64Array(n);
    this.decays = new Float64Array(n);
    this.phases = new Float64Array(n);

    const prng = new Xorshift32(deriveSeed(seed, 0xadd171e));
    for (let k = 0; k < n; k++) {
      const tuple = list[k];
      this.ratios[k] = clamp(tuple[0], 0.1, 64);
      this.amps[k] = clamp(tuple[1], 0, 1);
      const t60 = tuple.length >= 3 ? tuple[2] : undefined;
      if (t60 !== undefined && t60 > 0) {
        // After t60 seconds, amplitude multiplies by 10^(-3) = -60 dB
        this.decays[k] = Math.exp((-Math.LN10 * 3.0) / (t60 * sampleRate));
      } else {
        this.decays[k] = 1.0;
      }
      this.phases[k] = phaseMode === 'seeded' ? prng.nextFloat() : 0.0;
    }
  }

  noteOff(): void {
    // Runs through voice release
  }

  process(frames: number, inputs: Record<string, BlockInput | BlockInput[]>): void {
    const out = this.outL;
    out.fill(0, 0, frames);
    if (this.count === 0) return;

    const pitchMod = (inputs.pitchMod as BlockInput | undefined)?.L;
    const sr = this.sampleRate;
    const invSr = 1.0 / sr;
    const nyquist = sr * 0.49;
    const baseFreq = this.baseFreqHz;

    for (let k = 0; k < this.count; k++) {
      let amp = this.amps[k];
      if (amp <= 1e-12) continue;
      const ratio = this.ratios[k];
      const basePartialFreq = baseFreq * ratio;
      if (basePartialFreq >= nyquist && !pitchMod) continue;

      const decay = this.decays[k];
      let ph = this.phases[k];

      if (pitchMod) {
        for (let i = 0; i < frames; i++) {
          const freq =
            pitchMod[i] !== 0
              ? basePartialFreq * Math.pow(2.0, (pitchMod[i] * 2.0) / 12.0)
              : basePartialFreq;
          if (freq < nyquist) {
            out[i] += Math.sin(TWO_PI * ph) * amp;
          }
          ph += freq * invSr;
          if (ph >= 1.0) ph -= Math.floor(ph);
          amp *= decay;
        }
      } else {
        const inc = basePartialFreq * invSr;
        if (decay === 1.0) {
          for (let i = 0; i < frames; i++) {
            out[i] += Math.sin(TWO_PI * ph) * amp;
            ph += inc;
            if (ph >= 1.0) ph -= Math.floor(ph);
          }
        } else {
          for (let i = 0; i < frames; i++) {
            out[i] += Math.sin(TWO_PI * ph) * amp;
            ph += inc;
            if (ph >= 1.0) ph -= Math.floor(ph);
            amp *= decay;
          }
        }
      }

      this.phases[k] = ph;
      this.amps[k] = amp;
    }
  }
}
