import type { Instrument, Voice } from '../../../shared/contract';
import { BLOCK_SIZE, clamp } from './dsp-math';

type NoteId = string | number | undefined;
interface Entry { id: NoteId; pitch: number; voice: Voice; fadeIn?: number }
interface Tail { voice: Voice; remaining: number }
type PitchVoice = Voice & { readonly pitch: number; setPitch(target: number, glideSec: number, from?: number): void };
interface Held { id: NoteId; pitch: number; create: () => Voice }
function pitchVoice(voice: Voice): PitchVoice | undefined {
  const candidate = voice as Partial<PitchVoice>;
  return typeof candidate.setPitch === 'function' && typeof candidate.pitch === 'number' ? candidate as PitchVoice : undefined;
}

/** Shared voice lifecycle for offline and live rendering. */
export class VoiceAllocator {
  private readonly active: Entry[] = [];
  private readonly tails: Tail[] = [];
  private readonly held: Held[] = [];
  private mode: 'poly' | 'mono' | 'legato' = 'poly';
  private glide = 0;
  private lastPitch: number | undefined;
  private readonly fadeFrames: number;
  private readonly scratchL = new Float32Array(BLOCK_SIZE);
  private readonly scratchR = new Float32Array(BLOCK_SIZE);

  constructor(sampleRate: number) {
    this.fadeFrames = Math.max(1, Math.round(sampleRate * 0.003));
  }

  reset(): void {
    this.active.length = 0;
    this.tails.length = 0;
    this.held.length = 0;
    this.lastPitch = undefined;
  }

  noteOn(instrument: Instrument, id: NoteId, pitch: number, create: () => Voice): void {
    const mode = instrument.params?.['voice.mode'];
    this.mode = mode === 'mono' || mode === 'legato' ? mode : 'poly';
    const glide = instrument.params?.['pitch.glide'];
    this.glide = typeof glide === 'number' && Number.isFinite(glide) ? Math.max(0, glide) : 0;
    if (this.mode !== 'poly') {
      const previous = this.active[0];
      const overlapping = this.held.length > 0 && previous && !previous.voice.finished;
      this.held.push({ id, pitch, create });
      if (this.mode === 'legato' && overlapping) {
        const pv = pitchVoice(previous.voice);
        if (pv) { pv.setPitch(pitch, this.glide); previous.id = id; previous.pitch = pitch; return; }
      }
      const from = previous ? pitchVoice(previous.voice)?.pitch ?? previous.pitch : this.lastPitch;
      if (previous) this.tails.push({ voice: this.active.shift()!.voice, remaining: this.fadeFrames });
      const voice = create();
      const pv = pitchVoice(voice);
      if (pv && from !== undefined) pv.setPitch(pitch, this.glide, from);
      this.active.push({ id, pitch, voice, ...(previous ? { fadeIn: this.fadeFrames } : {}) });
      this.lastPitch = pitch;
      return;
    }
    const raw = instrument.params?.voices;
    const limit = typeof raw === 'number' && Number.isFinite(raw) ? clamp(Math.round(raw), 1, 32) : 8;
    const stealing = this.active.length >= limit;
    if (stealing) {
      const stolen = this.active.shift()!;
      this.tails.push({ voice: stolen.voice, remaining: this.fadeFrames });
    }
    this.active.push({ id, pitch, voice: create(), ...(stealing ? { fadeIn: this.fadeFrames } : {}) });
  }

  noteOff(id: NoteId, pitch: number): void {
    if (this.mode !== 'poly') {
      const current = this.held[this.held.length - 1];
      const matches = (entry: Held) => id !== undefined ? entry.id === id : entry.pitch === pitch;
      const wasCurrent = current && matches(current);
      for (let i = this.held.length - 1; i >= 0; i--) if (matches(this.held[i])) this.held.splice(i, 1);
      if (!wasCurrent) return;
      const entry = this.active[0];
      const next = this.held[this.held.length - 1];
      if (!entry) return;
      this.lastPitch = pitchVoice(entry.voice)?.pitch ?? entry.pitch;
      if (!next) { entry.voice.noteOff(); return; }
      if (this.mode === 'legato') {
        const pv = pitchVoice(entry.voice);
        if (pv) { pv.setPitch(next.pitch, this.glide); entry.id = next.id; entry.pitch = next.pitch; return; }
      }
      this.tails.push({ voice: this.active.shift()!.voice, remaining: this.fadeFrames });
      const voice = next.create();
      pitchVoice(voice)?.setPitch(next.pitch, this.glide, this.lastPitch);
      this.active.push({ id: next.id, pitch: next.pitch, voice, fadeIn: this.fadeFrames });
      return;
    }
    for (const entry of this.active) {
      if (id !== undefined ? entry.id === id : entry.pitch === pitch) entry.voice.noteOff();
    }
  }

  render(left: Float32Array, right: Float32Array, offset: number, frames: number): void {
    for (let i = this.active.length - 1; i >= 0; i--) {
      const entry = this.active[i];
      if (entry.fadeIn) {
        let pos = 0;
        while (pos < frames && entry.fadeIn > 0) {
          const count = Math.min(BLOCK_SIZE, frames - pos, entry.fadeIn);
          this.scratchL.fill(0, 0, count);
          this.scratchR.fill(0, 0, count);
          entry.voice.render(this.scratchL, this.scratchR, 0, count);
          for (let j = 0; j < count; j++) {
            const gain = (this.fadeFrames - entry.fadeIn + j) / this.fadeFrames;
            left[offset + pos + j] += this.scratchL[j] * gain;
            right[offset + pos + j] += this.scratchR[j] * gain;
          }
          entry.fadeIn -= count;
          pos += count;
        }
        if (pos < frames) entry.voice.render(left, right, offset + pos, frames - pos);
      } else entry.voice.render(left, right, offset, frames);
      if (entry.voice.finished) this.active.splice(i, 1);
    }
    for (let i = this.tails.length - 1; i >= 0; i--) {
      const tail = this.tails[i];
      let pos = 0;
      while (pos < frames && tail.remaining > 0 && !tail.voice.finished) {
        const count = Math.min(BLOCK_SIZE, frames - pos, tail.remaining);
        this.scratchL.fill(0, 0, count);
        this.scratchR.fill(0, 0, count);
        tail.voice.render(this.scratchL, this.scratchR, 0, count);
        for (let j = 0; j < count; j++) {
          const gain = (tail.remaining - j) / this.fadeFrames;
          left[offset + pos + j] += this.scratchL[j] * gain;
          right[offset + pos + j] += this.scratchR[j] * gain;
        }
        tail.remaining -= count;
        pos += count;
      }
      if (tail.remaining <= 0 || tail.voice.finished) this.tails.splice(i, 1);
    }
  }
}
