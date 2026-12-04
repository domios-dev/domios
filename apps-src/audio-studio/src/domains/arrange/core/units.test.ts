import { describe, expect, it } from 'vitest';
import { parseArrangement } from './parse';
import {
  beatsToBarBeat,
  beatsToSec,
  formatBarBeat,
  formatDb,
  formatDuration,
  formatPos,
  midiToPitch,
  parseBarBeat,
  parseDb,
  parseChorusAttr,
  formatChorus,
  parseDuration,
  parsePitch,
  parsePos,
  secToBeats,
} from './units';

describe('units core', () => {
  it('round-trips the A21 lane chorus shorthand', () => {
    const parsed = parseChorusAttr('0.8:5:0.35');
    expect(parsed).toEqual({ ok: true, value: { rateHz: 0.8, depthMs: 5, mix: 0.35 } });
    expect(formatChorus(parsed.ok ? parsed.value! : { rateHz: 0, depthMs: 0, mix: 0 })).toBe('0.8:5:0.35');
    expect(parseChorusAttr('off')).toEqual({ ok: true, value: null });
  });
  it('converts bar:beat <-> beats for 4/4, 3/4, 6/8, and decimal beats', () => {
    expect(beatsToBarBeat(0, [4, 4])).toEqual({ bar: 1, beat: 1 });
    expect(beatsToBarBeat(16, [4, 4])).toEqual({ bar: 5, beat: 1 });
    expect(formatPos(17.5, [4, 4])).toBe('@5:2.5');
    expect(parsePos('@5:2.5', [4, 4])).toEqual({ ok: true, value: 17.5 });

    // 3/4 time
    expect(formatBarBeat(0, [3, 4])).toBe('1:1');
    expect(formatBarBeat(3, [3, 4])).toBe('2:1');
    expect(formatBarBeat(4.5, [3, 4])).toBe('2:2.5');
    expect(parseBarBeat('2:2.5', [3, 4])).toEqual({ ok: true, value: 4.5 });
    expect(parseBarBeat('1:4', [3, 4])).toMatchObject({ ok: false, rule: 'out_of_range' });

    // 6/8 time
    expect(formatBarBeat(6, [6, 8])).toBe('2:1');
    expect(parsePos('@2:4', [6, 8])).toEqual({ ok: true, value: 9 });
    // Accepts bare bar:beat without leading @
    expect(parsePos('1:1', [4, 4])).toEqual({ ok: true, value: 0 });
    expect(parsePos('5:1', [4, 4])).toEqual({ ok: true, value: 16 });
    expect(parsePos('5:2.5', [4, 4])).toEqual({ ok: true, value: 17.5 });
  });

  it('accepts bare bar:beat positions without @ in @aus-arr 1 sections, clips, and notes', () => {
    const arr = [
      '@aus-arr 1',
      '@project demo rev 1 bpm 100 sig 4/4 bars 8 sr 48000',
      'section sec1 "Phrase A" 1:1..5:1',
      'lane lane1 "Pluck" instrument inst=ins1',
      '  clip clip1 pat=pat1 1:1 len=4bar',
      'pattern pat1 "Melody" inst=ins1 len=4bar',
      '  n1 G3 1:1 1.5b v0.90',
      '  n2 Bb3 1:2.5 0.5b v0.78',
    ].join('\n');
    const parsed = parseArrangement(arr);
    expect(parsed.errors).toEqual([]);
    expect(parsed.sections[0]).toMatchObject({ startBeat: 0, endBeat: 16 });
    expect(parsed.lanes[0].clips[0]).toMatchObject({ startBeat: 0, lengthBeats: 16 });
    expect(parsed.patterns[0].notes[0]).toMatchObject({ startBeat: 0 });
    expect(parsed.patterns[0].notes[1]).toMatchObject({ pitch: 58, startBeat: 1.5 });
  });

  it('converts pitches <-> MIDI including sharps, flats, and m61', () => {
    expect(midiToPitch(60)).toBe('C4');
    expect(midiToPitch(61)).toBe('C#4');
    expect(midiToPitch(0)).toBe('C-1');
    expect(midiToPitch(127)).toBe('G9');

    expect(parsePitch('C4')).toEqual({ ok: true, value: 60 });
    expect(parsePitch('C#4')).toEqual({ ok: true, value: 61 });
    expect(parsePitch('Db4')).toEqual({ ok: true, value: 61 });
    expect(parsePitch('m61')).toEqual({ ok: true, value: 61 });
    expect(parsePitch('Bb3')).toEqual({ ok: true, value: 58 });
    expect(parsePitch('C-1')).toEqual({ ok: true, value: 0 });
    expect(parsePitch('G9')).toEqual({ ok: true, value: 127 });

    expect(parsePitch('m128')).toMatchObject({ ok: false, rule: 'out_of_range' });
    expect(parsePitch('G#9')).toMatchObject({ ok: false, rule: 'out_of_range' });
    expect(parsePitch('H4')).toMatchObject({ ok: false, rule: 'invalid_value' });
  });

  it('formats and parses durations canonically (whole bars as bar, else b)', () => {
    expect(formatDuration(4, [4, 4])).toBe('1bar');
    expect(formatDuration(8, [4, 4])).toBe('2bar');
    expect(formatDuration(64, [4, 4])).toBe('16bar');
    expect(formatDuration(0.25, [4, 4])).toBe('0.25b');
    expect(formatDuration(1, [4, 4])).toBe('1b');
    expect(formatDuration(3, [3, 4])).toBe('1bar');

    expect(parseDuration('2bar', [4, 4])).toEqual({ ok: true, value: 8 });
    expect(parseDuration('0.5b', [4, 4])).toEqual({ ok: true, value: 0.5 });
    expect(parseDuration('2bar', [3, 4])).toEqual({ ok: true, value: 6 });
    expect(parseDuration('5sec', [4, 4])).toMatchObject({ ok: false, rule: 'invalid_value' });
  });

  it('formats and parses dB and converts beats <-> sec', () => {
    expect(formatDb(-3)).toBe('-3dB');
    expect(formatDb(2.5)).toBe('+2.5dB');
    expect(parseDb('-6dB')).toEqual({ ok: true, value: -6 });
    expect(parseDb('+1.5dB')).toEqual({ ok: true, value: 1.5 });
    expect(parseDb('-6')).toMatchObject({ ok: false, rule: 'invalid_value' });

    expect(beatsToSec(4, { bpm: 120, sig: [4, 4] })).toBeCloseTo(2);
    expect(secToBeats(2, { bpm: 120, sig: [4, 4] })).toBeCloseTo(4);
  });
});
