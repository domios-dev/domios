import { BLOCK_SIZE, clamp } from '../dsp-math';
import type { BlockInput, DspBlock } from './types';
import { Xorshift32 } from '../prng';

export type FilterType = 'off' | 'lowpass' | 'highpass' | 'bandpass' | 'notch' | 'lp12' | 'lp24' | 'ladder';

/**
 * Single-channel TPT (Topology-Preserving Transform) State-Variable Filter.
 * Float64 state, unconditionally stable for cutoff in [20, 0.45*sr] and Q in [0.1, 20].
 */
export class SvfCore {
  private ic1eq = 0;
  private ic2eq = 0;

  processSample(v0: number, cutoffHz: number, q: number, sampleRate: number, mode: FilterType): number {
    if (mode === 'off') return v0;
    const fc = clamp(cutoffHz, 20.0, sampleRate * 0.45);
    const g = Math.tan((Math.PI * fc) / sampleRate);
    const k = 1.0 / clamp(q, 0.1, 20.0);
    const a1 = 1.0 / (1.0 + g * (g + k));
    const a2 = g * a1;
    const a3 = g * a2;

    const v3 = v0 - this.ic2eq;
    const v1 = a1 * this.ic1eq + a2 * v3;
    const v2 = this.ic2eq + a2 * this.ic1eq + a3 * v3;
    this.ic1eq = 2.0 * v1 - this.ic1eq;
    this.ic2eq = 2.0 * v2 - this.ic2eq;

    switch (mode) {
      case 'lowpass':
        return v2;
      case 'bandpass':
        return v1;
      case 'highpass':
        return v0 - k * v1 - v2;
      case 'notch':
        return v0 - k * v1;
      default:
        return v0;
    }
  }
}

/**
 * TPT State-Variable Filter block supporting LP/HP/BP/notch,
 * modulated by envelope (semitones), keytrack (relative to C4=60), and LFO (±24 st).
 */
export class FilterSvfBlock implements DspBlock {
  readonly outL = new Float64Array(BLOCK_SIZE);
  outR: Float64Array | null = null;
  readonly finished = false;

  private readonly svfL = new SvfCore();
  private readonly svfR = new SvfCore();
  private readonly svf2L = new SvfCore();
  private readonly svf2R = new SvfCore();
  private readonly bufR = new Float64Array(BLOCK_SIZE);

  private readonly mode: FilterType;
  private readonly baseCutoff: number;
  private readonly q: number;
  private readonly envAmountSt: number;
  private readonly keytrackSt: number;
  private readonly keytrack: number;
  private readonly sampleRate: number;
  private readonly drive: number;
  private readonly drift: number;
  private readonly driftRng: Xorshift32;
  private driftCurrent = 0;
  private driftTarget = 0;
  private driftFrame = 0;
  private ladderPrevL = 0;
  private ladderPrevR = 0;

  constructor(
    mode: FilterType,
    cutoffHz: number,
    q: number,
    envAmountSt: number,
    keytrack: number,
    pitch: number,
    sampleRate: number,
    drive = 0,
    drift = 0,
    seed = 1,
  ) {
    this.mode = mode;
    this.baseCutoff = clamp(cutoffHz, 20, 20000);
    this.q = clamp(q, 0.1, 20);
    this.envAmountSt = clamp(envAmountSt, -96, 96);
    this.keytrack = clamp(keytrack, 0, 1);
    this.keytrackSt = this.keytrack * (pitch - 60);
    this.sampleRate = sampleRate;
    this.drive = clamp(drive, 0, 1);
    this.drift = clamp(drift, 0, 1);
    this.driftRng = new Xorshift32(seed ^ 0x51f15e);
  }

  noteOff(): void {
    // Filter state persists through release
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

    if (this.mode === 'off') {
      for (let i = 0; i < frames; i++) {
        this.outL[i] = inL[i];
      }
      if (isStereo && inR) {
        for (let i = 0; i < frames; i++) {
          this.bufR[i] = inR[i];
        }
      }
      return;
    }

    const envBuf = (inputs.env as BlockInput | undefined)?.L;
    const lfoBuf = (inputs.lfo as BlockInput | undefined)?.L;
    const keyPitch = (inputs.keyPitch as BlockInput | undefined)?.L;

    const baseFc = this.baseCutoff;
    const q = this.q;
    const sr = this.sampleRate;
    const mode = this.mode;
    const envAmt = this.envAmountSt;
    const ktSt = this.keytrackSt;

    for (let i = 0; i < frames; i++) {
      if (this.driftFrame % 128 === 0) this.driftTarget = this.driftRng.nextBipolar() * this.drift * 0.08;
      this.driftCurrent += (this.driftTarget - this.driftCurrent) * 0.002;
      this.driftFrame++;
      let modSt = ktSt + (keyPitch ? keyPitch[i] * this.keytrack : 0);
      if (envBuf && envAmt !== 0) modSt += envBuf[i] * envAmt;
      if (lfoBuf) modSt += lfoBuf[i] * 24.0;
      const fc = (modSt === 0 ? baseFc : baseFc * Math.pow(2.0, modSt / 12.0)) * Math.pow(2, this.driftCurrent / 12);
      const resonance = mode === 'ladder' ? clamp((q - 0.707) / 8, 0, 0.92) : 0;
      const inputL = mode === 'ladder' ? Math.tanh(inL[i] * (1 + this.drive * 7) - this.ladderPrevL * resonance * 3.2) : inL[i];
      let outL = this.svfL.processSample(inputL, fc, mode === 'ladder' ? 0.541196 : q, sr, mode === 'ladder' || mode === 'lp12' || mode === 'lp24' ? 'lowpass' : mode);
      if (mode === 'ladder' || mode === 'lp24') outL = this.svf2L.processSample(outL, fc, mode === 'ladder' ? 1.306563 : 0.707107, sr, 'lowpass');
      if (mode === 'ladder') {
        outL = Math.tanh(outL * (1 + resonance * 2.5)) / (1 + resonance * 0.9);
      }
      this.outL[i] = outL;
      if (mode === 'ladder') this.ladderPrevL = outL;
      if (isStereo && inR) {
        const inputR = mode === 'ladder' ? Math.tanh(inR[i] * (1 + this.drive * 7) - this.ladderPrevR * resonance * 3.2) : inR[i];
        let outR = this.svfR.processSample(inputR, fc, mode === 'ladder' ? 0.541196 : q, sr, mode === 'ladder' || mode === 'lp12' || mode === 'lp24' ? 'lowpass' : mode);
        if (mode === 'ladder' || mode === 'lp24') outR = this.svf2R.processSample(outR, fc, mode === 'ladder' ? 1.306563 : 0.707107, sr, 'lowpass');
        if (mode === 'ladder') outR = Math.tanh(outR * (1 + resonance * 2.5)) / (1 + resonance * 0.9);
        this.bufR[i] = outR;
        if (mode === 'ladder') this.ladderPrevR = outR;
      }
    }
  }
}
