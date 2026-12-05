/**
 * `voice.formant` DSP block: pure-TS deterministic talkbox / formant voice synthesizer.
 * Band-limited PolyBLEP carrier + lip-radiation pre-emphasis + 4 parallel glided
 * TPT State-Variable formant resonators + consonant frication/burst noise.
 */

import { BLOCK_SIZE, centsToRatio, clamp, midiToHz, semitonesToRatio } from '../dsp-math';
import {
  compileSyllableTrajectory,
  type FormantFrame,
  getFinalVowelFrame,
  type TimedFormantSegment,
  VOWEL_FORMANTS,
} from '../formants';
import { syllableToPhonemes } from '../phonemes';
import { deriveSeed, Xorshift32 } from '../prng';
import type { BlockInput, DspBlock } from './types';

export type VoiceCarrierMode = 'saw' | 'pulse' | 'blend';

const TWO_PI = 2.0 * Math.PI;
const VIBRATO_RATE_HZ = 5.5;
const PULSE_WIDTH = 0.26;

/** 2-sample PolyBLEP residual for band-limited step discontinuities. */
function polyBlep(t: number, dt: number): number {
  if (dt <= 0) return 0;
  if (t < dt) {
    const x = t / dt;
    return x + x - x * x - 1.0;
  }
  if (t > 1.0 - dt) {
    const x = (t - 1.0) / dt;
    return x * x + x + x + 1.0;
  }
  return 0.0;
}

/**
 * Single-channel TPT SVF constant-peak-gain bandpass resonator.
 * Unconditionally stable under rapid per-sample formant glides.
 * Output `k * v1` has exact unity gain (0 dB) at center frequency `fc` and -3 dB bandwidth `fc / q`.
 */
class FormantResonator {
  private ic1eq = 0;
  private ic2eq = 0;

  process(v0: number, fc: number, q: number, sampleRate: number): number {
    const fClamped = clamp(fc, 60.0, sampleRate * 0.43);
    const qClamped = clamp(q, 0.5, 40.0);
    const g = Math.tan((Math.PI * fClamped) / sampleRate);
    const k = 1.0 / qClamped;
    const a1 = 1.0 / (1.0 + g * (g + k));
    const a2 = g * a1;
    const a3 = g * a2;

    const v3 = v0 - this.ic2eq;
    const v1 = a1 * this.ic1eq + a2 * v3;
    const v2 = this.ic2eq + a2 * this.ic1eq + a3 * v3;
    this.ic1eq = 2.0 * v1 - this.ic1eq;
    this.ic2eq = 2.0 * v2 - this.ic2eq;

    // Constant-peak-gain bandpass output (0 dB at fc)
    return k * v1;
  }
}

export interface VoiceFormantOptions {
  carrier: VoiceCarrierMode;
  formantShift: number; // semitones (-12..+12)
  buzz: number; // 0..1 carrier brightness
  talkbox: number; // 0..1 mouth-resonance prominence
  glideMs: number; // 0..300 ms formant transition time
  consonant: number; // 0..1 consonant noise amount
  vibrato: number; // 0..1 vibrato depth (±0.5 st at 1.0)
  pitch: number; // MIDI note
  tuneCents: number;
  seed: number;
  sampleRate: number;
  lyric?: string;
  prevLyric?: string;
  durSec?: number;
}

export class VoiceFormantBlock implements DspBlock {
  readonly outL = new Float64Array(BLOCK_SIZE);
  readonly outR = null;
  readonly finished = false;

  private readonly carrier: VoiceCarrierMode;
  private readonly shiftRatio: number;
  private readonly buzz: number;
  private readonly talkbox: number;
  private readonly consonantAmt: number;
  private readonly vibratoDepthSt: number;
  private readonly baseFreqHz: number;
  private readonly sampleRate: number;
  private readonly glideAlpha: number;
  private readonly isRest: boolean;
  private readonly segments: TimedFormantSegment[];

  private readonly resonators = [
    new FormantResonator(),
    new FormantResonator(),
    new FormantResonator(),
    new FormantResonator(),
  ];
  private readonly noiseFilter = new FormantResonator();
  private readonly rng: Xorshift32;

  private carrierPhase = 0;
  private vibPhase = 0;
  private prevCarrier = 0;
  private sampleIndex = 0;
  private segIndex = 0;

  // Smoothed formant state
  private curF: [number, number, number, number];
  private curBw: [number, number, number, number];
  private curAmp: [number, number, number, number];
  private curVoicing: number;
  private curNoise: number;
  private curNoiseHz: number;
  private curNoiseQ: number;

  constructor(opts: VoiceFormantOptions) {
    this.carrier = opts.carrier;
    this.shiftRatio = semitonesToRatio(clamp(opts.formantShift, -12, 12));
    this.buzz = clamp(opts.buzz, 0, 1);
    this.talkbox = clamp(opts.talkbox, 0, 1);
    this.consonantAmt = clamp(opts.consonant, 0, 1);
    this.vibratoDepthSt = clamp(opts.vibrato, 0, 1) * 0.5;
    this.baseFreqHz = midiToHz(opts.pitch) * centsToRatio(opts.tuneCents);
    this.sampleRate = opts.sampleRate;
    this.rng = new Xorshift32(deriveSeed(opts.seed, 0x564f5831));

    const glideSec = clamp(opts.glideMs, 0, 300) / 1000;
    this.glideAlpha = glideSec <= 1e-5 ? 1.0 : 1.0 - Math.exp(-1.0 / (this.sampleRate * glideSec));

    const rawLyric = opts.lyric?.trim();
    this.isRest = rawLyric === '_';

    // Determine previous vowel frame for smooth cross-note glides and '-' holds
    const prevFrame: FormantFrame | null =
      opts.prevLyric && opts.prevLyric.trim() && opts.prevLyric.trim() !== '-' && opts.prevLyric.trim() !== '_'
        ? getFinalVowelFrame(syllableToPhonemes(opts.prevLyric))
        : null;

    if (this.isRest) {
      this.segments = [{ startSec: 0, frame: VOWEL_FORMANTS.AA }];
    } else if (rawLyric === '-') {
      // Hold previous syllable's vowel smoothly without re-articulating consonants
      this.segments = [{ startSec: 0, frame: prevFrame ?? VOWEL_FORMANTS.AA }];
    } else if (rawLyric && rawLyric.length > 0) {
      const phonemes = syllableToPhonemes(rawLyric);
      this.segments = compileSyllableTrajectory(phonemes, opts.durSec);
    } else {
      // Default resonant open vowel when played without lyrics
      this.segments = [{ startSec: 0, frame: VOWEL_FORMANTS.AA }];
    }

    // Start smoothing from previous vowel when gliding across notes, else snap to initial target
    const initFrame = prevFrame && rawLyric !== undefined && !this.isRest ? prevFrame : this.segments[0].frame;
    this.curF = [initFrame.f[0], initFrame.f[1], initFrame.f[2], initFrame.f[3]];
    this.curBw = [initFrame.bw[0], initFrame.bw[1], initFrame.bw[2], initFrame.bw[3]];
    this.curAmp = [initFrame.amp[0], initFrame.amp[1], initFrame.amp[2], initFrame.amp[3]];
    this.curVoicing = this.segments[0].frame.voicing;
    this.curNoise = this.segments[0].frame.noise;
    this.curNoiseHz = this.segments[0].frame.noiseHz;
    this.curNoiseQ = this.segments[0].frame.noiseQ;
  }

  noteOff(): void {
    // Formant bank coasts smoothly through amp envelope release
  }

  process(frames: number, inputs: Record<string, BlockInput | BlockInput[]>): void {
    const out = this.outL;
    if (this.isRest) {
      out.fill(0, 0, frames);
      this.sampleIndex += frames;
      return;
    }

    const pitchMod = (inputs.pitchMod as BlockInput | undefined)?.L;
    const sr = this.sampleRate;
    const invSr = 1.0 / sr;
    const baseFreq = this.baseFreqHz;
    const carrierMode = this.carrier;
    const buzz = this.buzz;
    const talkbox = this.talkbox;
    const shift = this.shiftRatio;
    const consonantAmt = this.consonantAmt;
    const vibDepth = this.vibratoDepthSt;
    const vibInc = (TWO_PI * VIBRATO_RATE_HZ) * invSr;
    const alpha = this.glideAlpha;
    const ctrlAlpha = 1.0 - Math.exp(-1.0 / (sr * 0.006)); // 6 ms smoothing for voicing/noise

    // Talkbox controls formant Q sharpness and wet/dry mouth-resonance balance
    const bwScale = 1.55 - 0.80 * talkbox;
    const wetGain = 0.45 + 0.55 * talkbox;
    const dryGain = (1.0 - talkbox) * 0.22;
    // Lip-radiation pre-emphasis tilts sawtooth spectrum flat across F1..F4;
    // compensate low-mid attenuation so the formant bank receives healthy ~0 dB excitation.
    const preEmph = 0.35 + 0.50 * buzz;
    const preNorm = 1.0 / Math.max(0.22, 1.0 - 0.78 * preEmph);
    const satDrive = 1.2 + 1.8 * buzz;
    const satNorm = 1.0 / Math.tanh(satDrive);

    const segments = this.segments;
    const numSegs = segments.length;
    const res0 = this.resonators[0];
    const res1 = this.resonators[1];
    const res2 = this.resonators[2];
    const res3 = this.resonators[3];

    let ph = this.carrierPhase;
    let vph = this.vibPhase;
    let prevCar = this.prevCarrier;
    let sIdx = this.sampleIndex;
    let segIdx = this.segIndex;

    for (let i = 0; i < frames; i++) {
      const tSec = sIdx * invSr;
      while (segIdx + 1 < numSegs && tSec >= segments[segIdx + 1].startSec) {
        segIdx++;
      }
      const target = segments[segIdx].frame;

      // Smooth formant parameters toward target
      for (let k = 0; k < 4; k++) {
        this.curF[k] += alpha * (target.f[k] - this.curF[k]);
        this.curBw[k] += alpha * (target.bw[k] - this.curBw[k]);
        this.curAmp[k] += alpha * (target.amp[k] - this.curAmp[k]);
      }
      this.curVoicing += ctrlAlpha * (target.voicing - this.curVoicing);
      this.curNoise += ctrlAlpha * (target.noise - this.curNoise);
      this.curNoiseHz += ctrlAlpha * (target.noiseHz - this.curNoiseHz);
      this.curNoiseQ += ctrlAlpha * (target.noiseQ - this.curNoiseQ);

      // Carrier pitch with vibrato + external LFO pitchMod
      let modSt = 0;
      if (vibDepth > 0) {
        modSt += Math.sin(vph) * vibDepth;
      }
      if (pitchMod && pitchMod[i] !== 0) {
        modSt += pitchMod[i] * 2.0;
      }
      const freq = modSt === 0 ? baseFreq : baseFreq * Math.pow(2.0, modSt / 12.0);
      const dt = clamp(freq * invSr, 0.0, 0.48);

      // Band-limited PolyBLEP carrier
      let car = 0;
      if (carrierMode === 'saw') {
        car = 2.0 * ph - 1.0 - polyBlep(ph, dt);
      } else if (carrierMode === 'pulse') {
        let pShift = ph - PULSE_WIDTH;
        if (pShift < 0) pShift += 1.0;
        car = (ph < PULSE_WIDTH ? 1.0 : -1.0) + polyBlep(ph, dt) - polyBlep(pShift, dt) - (2.0 * PULSE_WIDTH - 1.0);
      } else {
        const saw = 2.0 * ph - 1.0 - polyBlep(ph, dt);
        let pShift = ph - PULSE_WIDTH;
        if (pShift < 0) pShift += 1.0;
        const pulse = (ph < PULSE_WIDTH ? 1.0 : -1.0) + polyBlep(ph, dt) - polyBlep(pShift, dt) - (2.0 * PULSE_WIDTH - 1.0);
        car = 0.65 * saw + 0.35 * pulse;
      }

      // Lip-radiation pre-emphasis + soft harmonic saturation for talkbox bite
      const pre = (car - preEmph * prevCar) * preNorm;
      prevCar = car;
      const excited = Math.tanh(pre * satDrive) * satNorm * this.curVoicing;

      // 4 parallel resonant formant bandpasses (F1..F4)
      const f0 = clamp(this.curF[0] * shift, 80.0, sr * 0.42);
      const f1 = clamp(this.curF[1] * shift, 120.0, sr * 0.42);
      const f2 = clamp(this.curF[2] * shift, 200.0, sr * 0.42);
      const f3 = clamp(this.curF[3] * shift, 300.0, sr * 0.42);

      const q0 = clamp(f0 / Math.max(25.0, this.curBw[0] * shift * bwScale), 1.2, 30.0);
      const q1 = clamp(f1 / Math.max(35.0, this.curBw[1] * shift * bwScale), 1.5, 35.0);
      const q2 = clamp(f2 / Math.max(45.0, this.curBw[2] * shift * bwScale), 1.5, 35.0);
      const q3 = clamp(f3 / Math.max(60.0, this.curBw[3] * shift * bwScale), 1.5, 35.0);

      const y0 = res0.process(excited, f0, q0, sr) * this.curAmp[0];
      const y1 = res1.process(excited, f1, q1, sr) * this.curAmp[1];
      const y2 = res2.process(excited, f2, q2, sr) * this.curAmp[2];
      const y3 = res3.process(excited, f3, q3, sr) * this.curAmp[3];

      // Makeup gain compensates narrow formant bandpass energy loss relative to broadband carrier
      const formantSum = (y0 + y1 + y2 + y3) * 2.1;

      // Consonant frication / plosive burst noise
      let cons = 0;
      const nLevel = this.curNoise * consonantAmt;
      if (nLevel > 1e-5) {
        const white = this.rng.nextBipolar();
        const nHz = clamp(this.curNoiseHz * Math.sqrt(shift), 400.0, sr * 0.43);
        cons = this.noiseFilter.process(white, nHz, this.curNoiseQ, sr) * nLevel * 0.85;
      }

      const mixed = formantSum * wetGain + excited * dryGain + cons;
      // Gentle output soft-clip safeguard to keep extreme resonances musical and bounded
      out[i] = Math.tanh(mixed * 0.9);

      ph += dt;
      if (ph >= 1.0) ph -= Math.floor(ph);
      vph += vibInc;
      if (vph >= TWO_PI) vph -= TWO_PI;
      sIdx++;
    }

    this.carrierPhase = ph;
    this.vibPhase = vph;
    this.prevCarrier = prevCar;
    this.sampleIndex = sIdx;
    this.segIndex = segIdx;
  }
}
