import { describe, expect, it } from 'vitest';
import type { Instrument, Voice } from '../../../shared/contract';
import { VoiceAllocator } from './voice-allocator';

const instrument = { id: 'test', name: 'test', engine: 'subtractive', version: 1, params: { voices: 1 } };
function constant(value: number): Voice {
  return { finished: false, noteOff() {}, render(l, r, offset, frames) {
    for (let i = offset; i < offset + frames; i++) { l[i] += value; r[i] += value; }
  } };
}

describe('voice stealing', () => {
  it('fades a stolen voice continuously for three milliseconds across render slices', () => {
    const allocator = new VoiceAllocator(1000);
    allocator.noteOn(instrument, 1, 60, () => constant(1));
    const l = new Float32Array(6), r = new Float32Array(6);
    allocator.render(l, r, 0, 1);
    allocator.noteOn(instrument, 2, 62, () => constant(0));
    allocator.render(l, r, 1, 2);
    allocator.render(l, r, 3, 3);
    expect(Array.from(l)).toEqual([1, 1, Math.fround(2 / 3), Math.fround(1 / 3), 0, 0]);
    expect(Array.from(r)).toEqual(Array.from(l));
    expect(Math.max(...Array.from(l.slice(1), (v, i) => Math.abs(v - l[i])))).toBeLessThan(0.34);
  });
  it('crossfades a nonzero replacement without a step at the steal', () => {
    const allocator = new VoiceAllocator(1000);
    const l = new Float32Array(6), r = new Float32Array(6);
    allocator.noteOn(instrument, 1, 60, () => constant(1));
    allocator.render(l, r, 0, 1);
    allocator.noteOn(instrument, 2, 62, () => constant(-1));
    allocator.render(l, r, 1, 5);
    expect(Math.max(...Array.from(l.slice(1), (v, i) => Math.abs(v - l[i])))).toBeLessThan(0.68);
    expect(l[1]).toBe(1);
    expect(l[4]).toBe(-1);
  });
  it('returns to the most recently held older note without retriggering legato', () => {
    const allocator = new VoiceAllocator(1000);
    const changes: number[] = [];
    let creates = 0, releases = 0;
    const create = (pitch: number) => () => {
      creates++;
      return { pitch, finished: false, noteOff() { releases++; }, setPitch(target: number) { changes.push(target); this.pitch = target; }, render() {} };
    };
    const legato = { ...instrument, params: { 'voice.mode': 'legato', 'pitch.glide': 0.06 } };
    allocator.noteOn(legato, 1, 60, create(60));
    allocator.noteOn(legato, 2, 64, create(64));
    allocator.noteOn(legato, 3, 67, create(67));
    allocator.noteOff(2, 64);
    allocator.noteOff(3, 67);
    expect(changes).toEqual([64, 67, 60]);
    expect(creates).toBe(1);
    expect(releases).toBe(0);
    allocator.noteOff(1, 60);
    expect(releases).toBe(1);
  });

  it('keeps a steal smooth with a replacement that has a nonzero attack', () => {
    const allocator = new VoiceAllocator(1000);
    const l = new Float32Array(10), r = new Float32Array(10);
    allocator.noteOn(instrument, 1, 60, () => constant(0.5));
    allocator.render(l, r, 0, 1);
    let age = 0;
    allocator.noteOn(instrument, 2, 62, () => ({ finished: false, noteOff() {}, render(left, right, offset, frames) {
      for (let i = 0; i < frames; i++) {
        const sample = Math.min(1, age++ / 5) * 0.5;
        left[offset + i] += sample; right[offset + i] += sample;
      }
    } }));
    allocator.render(l, r, 1, 9);
    expect(l[1]).toBe(0.5);
    expect(Math.max(...Array.from(l.slice(1), (v, i) => Math.abs(v - l[i])))).toBeLessThan(0.18);
  });

});
