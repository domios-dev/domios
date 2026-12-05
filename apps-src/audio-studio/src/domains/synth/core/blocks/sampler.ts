import type { Pcm } from '../../../../shared/contract';
import { BLOCK_SIZE, centsToRatio, clamp, dbToGain, parsePitch } from '../dsp-math';
import type { BlockInput, DspBlock } from './types';

export type LoopMode = 'off' | 'forward' | 'pingpong';

export interface SamplerKeyEntry {
  slice: string;
  gainDb?: number;
  tuneCents?: number;
}

/**
 * Sample playback block with linear interpolation, root-note pitching,
 * play range, forward/pingpong looping, and unpitched kit `map` mode.
 */
export class SamplerBlock implements DspBlock {
  readonly outL = new Float64Array(BLOCK_SIZE);
  outR: Float64Array | null = null;
  readonly kitBypassDefaultEnv: boolean;

  private readonly bufR = new Float64Array(BLOCK_SIZE);
  private readonly chL: Float32Array | null;
  private readonly chR: Float32Array | null;
  private readonly playStart: number;
  private readonly playEnd: number;
  private readonly loopMode: LoopMode;
  private readonly loopStart: number;
  private readonly loopEnd: number;
  private readonly baseRate: number;
  private readonly gain: number;
  private readonly isKit: boolean;

  private pos: number;
  private dir = 1;
  private done: boolean;

  constructor(
    sampleId: string,
    rootParam: unknown,
    range: { lo: number; hi: number } | undefined,
    loopMode: LoopMode,
    loopRange: { lo: number; hi: number } | undefined,
    keyMap: Record<string, SamplerKeyEntry> | undefined,
    pitch: number,
    tuneCents: number,
    sampleRate: number,
    pcmLookup: (id: string) => Pcm | undefined,
  ) {
    // Check kit mode first: find any map entry whose note key matches `pitch`
    let matchedKit: SamplerKeyEntry | undefined;
    if (keyMap && typeof keyMap === 'object') {
      for (const [k, entry] of Object.entries(keyMap)) {
        const mappedPitch = parsePitch(k);
        if (mappedPitch === pitch && entry && typeof entry.slice === 'string' && entry.slice.length > 0) {
          matchedKit = entry;
          break;
        }
      }
    }

    if (matchedKit) {
      this.isKit = true;
      this.kitBypassDefaultEnv = true;
      const slicePcm = pcmLookup(matchedKit.slice);
      if (!slicePcm || slicePcm.channels.length === 0 || slicePcm.channels[0].length === 0) {
        this.chL = null;
        this.chR = null;
        this.playStart = 0;
        this.playEnd = 0;
        this.loopMode = 'off';
        this.loopStart = 0;
        this.loopEnd = 0;
        this.baseRate = 1;
        this.gain = 0;
        this.pos = 0;
        this.done = true;
        return;
      }
      this.chL = slicePcm.channels[0];
      this.chR = slicePcm.channels.length >= 2 ? slicePcm.channels[1] : null;
      this.playStart = 0;
      this.playEnd = this.chL.length;
      this.loopMode = 'off';
      this.loopStart = 0;
      this.loopEnd = this.playEnd;
      // Unpitched: rate depends ONLY on sample rate ratio and optional explicit per-pad tuneCents
      this.baseRate = (slicePcm.sampleRate / sampleRate) * centsToRatio(matchedKit.tuneCents ?? 0);
      this.gain = dbToGain(matchedKit.gainDb ?? 0);
      this.pos = 0;
      this.done = false;
      return;
    }

    // Pitched sample playback mode
    this.isKit = false;
    this.kitBypassDefaultEnv = false;
    const srcPcm = sampleId ? pcmLookup(sampleId) : undefined;
    if (!srcPcm || srcPcm.channels.length === 0 || srcPcm.channels[0].length === 0) {
      this.chL = null;
      this.chR = null;
      this.playStart = 0;
      this.playEnd = 0;
      this.loopMode = 'off';
      this.loopStart = 0;
      this.loopEnd = 0;
      this.baseRate = 1;
      this.gain = 0;
      this.pos = 0;
      this.done = true;
      return;
    }

    this.chL = srcPcm.channels[0];
    this.chR = srcPcm.channels.length >= 2 ? srcPcm.channels[1] : null;
    const totalLen = this.chL.length;
    const srcSr = srcPcm.sampleRate;

    let pStart = 0;
    let pEnd = totalLen;
    if (range && range.hi > range.lo) {
      pStart = clamp(Math.floor(range.lo * srcSr), 0, totalLen - 1);
      pEnd = clamp(Math.ceil(range.hi * srcSr), pStart + 1, totalLen);
    }
    this.playStart = pStart;
    this.playEnd = pEnd;

    let lStart = pStart;
    let lEnd = pEnd;
    if (loopRange && loopRange.hi > loopRange.lo) {
      lStart = clamp(Math.floor(loopRange.lo * srcSr), pStart, pEnd - 1);
      lEnd = clamp(Math.ceil(loopRange.hi * srcSr), lStart + 1, pEnd);
    }
    this.loopMode = loopMode;
    this.loopStart = lStart;
    this.loopEnd = lEnd;

    let rootMidi = 60;
    if (typeof rootParam === 'number' && Number.isFinite(rootParam)) {
      rootMidi = rootParam;
    } else if (typeof rootParam === 'string') {
      const parsed = parsePitch(rootParam);
      if (parsed !== null) rootMidi = parsed;
    }

    const pitchRatio = Math.pow(2.0, (pitch - rootMidi) / 12.0) * centsToRatio(tuneCents);
    this.baseRate = (srcSr / sampleRate) * pitchRatio;
    this.gain = 1.0;
    this.pos = pStart;
    this.done = pEnd <= pStart;
  }

  get finished(): boolean {
    return this.done;
  }

  noteOff(): void {
    // Looping samples continue during amp envelope release; one-shots play to completion or env end
  }

  process(frames: number, inputs: Record<string, BlockInput | BlockInput[]>): void {
    if (this.done || !this.chL) {
      this.outL.fill(0, 0, frames);
      this.outR = null;
      return;
    }

    const chL = this.chL;
    const chR = this.chR;
    const isStereo = chR !== null;
    this.outR = isStereo ? this.bufR : null;

    const pitchMod = ((this.isKit ? inputs.kitPitch : inputs.pitchMod) as BlockInput | undefined)?.L;
    const pEnd = this.playEnd;
    const lStart = this.loopStart;
    const lEnd = this.loopEnd;
    const lLen = Math.max(1, lEnd - lStart);
    const loopMode = this.loopMode;
    const gain = this.gain;
    const baseRate = this.baseRate;

    let pos = this.pos;
    let dir = this.dir;

    for (let i = 0; i < frames; i++) {
      if (this.done) {
        this.outL[i] = 0;
        if (isStereo) this.bufR[i] = 0;
        continue;
      }

      const i0 = Math.floor(pos);
      const frac = pos - i0;
      const maxIdx = pEnd - 1;
      const idx0 = clamp(i0, 0, maxIdx);
      const idx1 = Math.min(idx0 + 1, maxIdx);

      const sL = frac === 0 ? chL[idx0] : chL[idx0] + (chL[idx1] - chL[idx0]) * frac;
      this.outL[i] = sL * gain;
      if (isStereo && chR) {
        const sR = frac === 0 ? chR[idx0] : chR[idx0] + (chR[idx1] - chR[idx0]) * frac;
        this.bufR[i] = sR * gain;
      }

      let rate = baseRate;
      if (pitchMod && pitchMod[i] !== 0) {
        rate *= Math.pow(2.0, (pitchMod[i] * 2.0) / 12.0);
      }

      pos += rate * dir;

      if (loopMode === 'off') {
        if (pos >= pEnd) {
          this.done = true;
        }
      } else if (loopMode === 'forward') {
        if (pos >= lEnd) {
          pos = lStart + ((pos - lStart) % lLen);
        }
      } else if (loopMode === 'pingpong') {
        if (dir > 0 && pos >= lEnd - 1) {
          const over = pos - (lEnd - 1);
          pos = Math.max(lStart, lEnd - 1 - over);
          dir = -1;
        } else if (dir < 0 && pos <= lStart) {
          const under = lStart - pos;
          pos = Math.min(lEnd - 1, lStart + under);
          dir = 1;
        }
      }
    }

    this.pos = pos;
    this.dir = dir;
  }
}
