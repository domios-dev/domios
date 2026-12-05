import { BLOCK_SIZE, centsToRatio, clamp, midiToHz } from '../dsp-math';
import type { BlockInput, DspBlock } from './types';
import { Xorshift32 } from '../prng';

export type BasicWave = 'sine' | 'triangle' | 'saw' | 'square' | 'pulse';

const TWO_PI = 2.0 * Math.PI;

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

/** 2-sample PolyBLAMP residual for band-limited slope discontinuities (triangle). */
function polyBlamp(t: number, dt: number): number {
  if (dt <= 0) return 0;
  if (t < dt) {
    const x = t / dt - 1.0;
    return (-1.0 / 3.0) * x * x * x * dt;
  }
  if (t > 1.0 - dt) {
    const x = (t - 1.0) / dt + 1.0;
    return (1.0 / 3.0) * x * x * x * dt;
  }
  return 0.0;
}

/**
 * Band-limited basic oscillator (sine, triangle, saw, square, pulse) using polyBLEP/polyBLAMP.
 */
export class OscBasicBlock implements DspBlock {
  readonly outL = new Float64Array(BLOCK_SIZE);
  outR: Float64Array | null = null;
  readonly finished = false;

  private readonly wave: BasicWave;
  private readonly level: number;
  private readonly baseFreqHz: number;
  private readonly pw: number;
  private readonly sampleRate: number;
  private readonly unison: Array<{ ratio: number; pan: number; phase: number; drift: number }>;
  private readonly stereo = new Float64Array(BLOCK_SIZE);
  private readonly pitchEnvAmount: number;
  private readonly syncEnabled: boolean;
  private readonly syncEnvAmount: number;
  private readonly ratio: number;
  private readonly blend: number;
  private readonly driftRng: Xorshift32;
  private readonly driftWalk: number[];
  private readonly driftTarget: number[];
  private readonly unisonPhases: number[];
  private driftFrame = 0;
  private lastSync = 0;
  private phase = 0;

  constructor(
    wave: BasicWave,
    level: number,
    pitch: number,
    octave: number,
    detuneCents: number,
    tuneCents: number,
    pw: number,
    sampleRate: number,
    unisonVoices = 1,
    unisonDetune = 0,
    unisonSpread = 0,
    seed = 1,
    drift = 0,
    pitchEnvAmount = 0,
    ratio = 1,
    syncEnabled = false,
    syncEnvAmount = 0,
    unisonBlend = 0,
  ) {
    this.wave = wave;
    this.level = clamp(level, 0, 1);
    const midi = pitch + clamp(Math.round(octave), -3, 3) * 12;
    this.baseFreqHz = midiToHz(midi) * centsToRatio(detuneCents + tuneCents);
    this.pw = clamp(pw, 0.05, 0.95);
    this.sampleRate = sampleRate;
    this.pitchEnvAmount = clamp(pitchEnvAmount, -48, 48);
    this.ratio = clamp(ratio, 0.01, 32);
    this.syncEnabled = syncEnabled;
    this.syncEnvAmount = clamp(syncEnvAmount, -48, 48);
    this.blend = clamp(unisonBlend, 0, 1);
    const count = clamp(Math.round(unisonVoices), 1, 7);
    const rng = new Xorshift32(seed);
    this.driftRng = rng;
    this.unison = Array.from({ length: count }, (_, i) => {
      const position = count === 1 ? 0 : (i / (count - 1)) * 2 - 1;
      return {
        ratio: centsToRatio(position * clamp(unisonDetune, 0, 100)),
        pan: position * clamp(unisonSpread, 0, 1),
        phase: count === 1 ? 0 : rng.nextFloat(),
        drift: rng.nextBipolar() * clamp(drift, 0, 1) * 0.12,
      };
    });
    this.driftWalk = Array(count).fill(0);
    this.driftTarget = Array(count).fill(0);
    this.unisonPhases = this.unison.map((voice) => voice.phase);
  }

  noteOff(): void {
    // Oscillator runs until voice finishes
  }

  process(frames: number, inputs: Record<string, BlockInput | BlockInput[]>): void {
    const out = this.outL;
    out.fill(0, 0, frames);
    this.stereo.fill(0, 0, frames);
    const spreadOn = this.unison.some((v) => v.pan !== 0);
    this.outR = spreadOn ? this.stereo : null;
    if (this.level <= 0) {
      out.fill(0, 0, frames);
      if (spreadOn) this.stereo.fill(0, 0, frames);
      return;
    }

    const pitchMod = (inputs.pitchMod as BlockInput | undefined)?.L;
    const pitchEnv = (inputs.pitchEnv as BlockInput | undefined)?.L;
    const syncRef = (inputs.syncRef as BlockInput | undefined)?.L;
    const syncEnv = (inputs.syncEnv as BlockInput | undefined)?.L;
    const wave = this.wave;
    const level = this.level;
    const baseFreq = this.baseFreqHz;
    const pw = this.pw;
    const invSr = 1.0 / this.sampleRate;
    let ph = this.phase;

    for (let i = 0; i < frames; i++) {
      if (this.driftFrame % 128 === 0) {
        for (let vi = 0; vi < this.unison.length; vi++) this.driftTarget[vi] = this.driftRng.nextBipolar() * this.unison[vi].drift;
      }
      this.driftFrame++;
      let freq = baseFreq;
      if (pitchMod && pitchMod[i] !== 0) {
        // LFO pitch mod: ±2 semitones at full depth
        freq *= Math.pow(2.0, (pitchMod[i] * 2.0) / 12.0);
      }
      if (pitchEnv && this.pitchEnvAmount !== 0) freq *= Math.pow(2, (pitchEnv[i] * this.pitchEnvAmount) / 12);
      freq *= this.ratio;
      if (this.syncEnabled && syncEnv && this.syncEnvAmount !== 0) freq *= Math.pow(2, (syncEnv[i] * this.syncEnvAmount) / 12);
      if (this.syncEnabled && syncRef) {
        if (this.lastSync - syncRef[i] > 0.5) {
          ph = 0;
          this.unisonPhases.fill(0);
        }
        this.lastSync = syncRef[i];
      }
      const dt = clamp(freq * invSr, 0, 0.49);
      for (let vi = 0; vi < this.unison.length; vi++) {
        const voice = this.unison[vi];
        this.driftWalk[vi] += (this.driftTarget[vi] - this.driftWalk[vi]) * 0.002;
        const voiceDt = clamp(dt * voice.ratio * (1 + this.driftWalk[vi]), 0, 0.49);
        const voicePhase = this.unisonPhases[vi];
        let sample = 0;
        switch (wave) {
        case 'sine':
          sample = Math.sin(TWO_PI * voicePhase);
          break;
        case 'saw':
          sample = 2.0 * voicePhase - 1.0 - polyBlep(voicePhase, voiceDt);
          break;
        case 'square': {
          const pHalf = voicePhase + 0.5 >= 1.0 ? voicePhase - 0.5 : voicePhase + 0.5;
          sample = (voicePhase < 0.5 ? 1.0 : -1.0) + polyBlep(voicePhase, voiceDt) - polyBlep(pHalf, voiceDt);
          break;
        }
        case 'pulse': {
          let pShift = voicePhase - pw;
          if (pShift < 0) pShift += 1.0;
          sample = (voicePhase < pw ? 1.0 : -1.0) + polyBlep(voicePhase, voiceDt) - polyBlep(pShift, voiceDt) - (2.0 * pw - 1.0);
          break;
        }
        case 'triangle': {
          // Analytic triangle [-1, 1] with slope discontinuities at 0 and 0.5
          const naive = voicePhase < 0.5 ? 4.0 * voicePhase - 1.0 : 3.0 - 4.0 * voicePhase;
          const pHalf = voicePhase + 0.5 >= 1.0 ? voicePhase - 0.5 : voicePhase + 0.5;
          sample = naive + 8.0 * (polyBlamp(voicePhase, voiceDt) - polyBlamp(pHalf, voiceDt));
          break;
        }
      }
        if (this.unison.length === 1) out[i] += sample * level;
        else {
          const norm = 1 / this.unison.length;
          out[i] += sample * level * (spreadOn ? Math.cos((voice.pan + 1) * Math.PI / 4) * Math.SQRT2 : 1) * norm;
          if (spreadOn) this.stereo[i] += sample * level * Math.sin((voice.pan + 1) * Math.PI / 4) * Math.SQRT2 * norm;
        }
        this.unisonPhases[vi] += voiceDt;
        if (this.unisonPhases[vi] >= 1) this.unisonPhases[vi] -= Math.floor(this.unisonPhases[vi]);
      }
      ph += dt;
      if (ph >= 1.0) ph -= Math.floor(ph);
    }

    this.phase = ph;
    if (spreadOn && this.blend > 0) {
      for (let i = 0; i < frames; i++) {
        const mid = (out[i] + this.stereo[i]) * 0.5;
        out[i] = out[i] * (1 - this.blend) + mid * this.blend;
        this.stereo[i] = this.stereo[i] * (1 - this.blend) + mid * this.blend;
      }
    }
  }
}
