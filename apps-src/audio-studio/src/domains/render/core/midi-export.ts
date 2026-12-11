import type { ProjectDoc } from '../../../shared/contract';
import { scheduleProject } from './schedule';

/** Ticks per quarter note; divisible by every power-of-two beat unit down to 1/64. */
export const MIDI_PPQ = 960;
const DRUM_CHANNEL = 9;

function varLen(value: number): number[] {
  const bytes = [value & 0x7f];
  for (let rest = value >>> 7; rest > 0; rest >>>= 7) bytes.unshift((rest & 0x7f) | 0x80);
  return bytes;
}

function text(value: string): number[] {
  return [...new TextEncoder().encode(value)];
}

function meta(type: number, data: number[]): number[] {
  return [0xff, type, ...varLen(data.length), ...data];
}

interface TimedEvent { tick: number; order: number; bytes: number[] }

function chunk(id: string, body: number[]): number[] {
  const length = body.length;
  return [...text(id), (length >>> 24) & 0xff, (length >>> 16) & 0xff, (length >>> 8) & 0xff, length & 0xff, ...body];
}

function track(name: string, events: TimedEvent[]): number[] {
  const body = [0, ...meta(0x03, text(name))];
  events.sort((a, b) => a.tick - b.tick || a.order - b.order);
  let last = 0;
  for (const event of events) {
    body.push(...varLen(event.tick - last), ...event.bytes);
    last = event.tick;
  }
  body.push(0, ...meta(0x2f, []));
  return chunk('MTrk', body);
}

/** Melodic lanes get channels 1..16 in order, skipping the General MIDI drum channel 10. */
function channelFor(index: number): number {
  const channel = index % 15;
  return channel >= DRUM_CHANNEL ? channel + 1 : channel;
}

/**
 * Standard MIDI File, format 1: a conductor track (title, tempo, meter) and one
 * track per instrument lane holding every placed note after clip offset, length
 * and loop expansion. Project beats are `sig[1]` notes, as in the renderer.
 */
export function buildMidiFile(doc: ProjectDoc): Uint8Array {
  const bpm = doc.tempo.bpm > 0 ? doc.tempo.bpm : 120;
  const [numerator, unit] = [doc.tempo.sig[0] > 0 ? doc.tempo.sig[0] : 4, doc.tempo.sig[1] > 0 ? doc.tempo.sig[1] : 4];
  const ticksPerBeat = (MIDI_PPQ * 4) / unit;
  const microsPerQuarter = Math.round((60_000_000 / bpm) * (unit / 4));
  const schedule = scheduleProject({ ...doc, sampleRate: doc.sampleRate > 0 ? doc.sampleRate : 48000 });
  const framesPerBeat = (60 / schedule.bpm) * schedule.sampleRate;
  const tickOf = (frame: number) => Math.round((frame / framesPerBeat) * ticksPerBeat);

  const conductor: TimedEvent[] = [
    { tick: 0, order: 0, bytes: meta(0x51, [(microsPerQuarter >>> 16) & 0xff, (microsPerQuarter >>> 8) & 0xff, microsPerQuarter & 0xff]) },
    { tick: 0, order: 1, bytes: meta(0x58, [numerator, Math.round(Math.log2(unit)), 24, 8]) },
  ];
  const tracks = [track(doc.title || doc.slug, conductor)];

  const lanes = doc.lanes.filter((lane) => lane.kind === 'instrument');
  lanes.forEach((lane, index) => {
    const channel = channelFor(index);
    const events: TimedEvent[] = [];
    for (const note of schedule.notes) {
      if (note.laneId !== lane.id || note.velocity <= 0) continue;
      const pitch = Math.max(0, Math.min(127, Math.round(note.pitch)));
      const velocity = Math.max(1, Math.min(127, Math.round(note.velocity * 127)));
      const start = tickOf(note.startFrame);
      const end = Math.max(start + 1, tickOf(note.endFrame));
      // Note-offs sort before note-ons on the same tick so repeated pitches retrigger.
      events.push({ tick: start, order: 1, bytes: [0x90 | channel, pitch, velocity] });
      events.push({ tick: end, order: 0, bytes: [0x80 | channel, pitch, 0] });
    }
    tracks.push(track(lane.name || lane.id, events));
  });

  const header = chunk('MThd', [0, 1, (tracks.length >>> 8) & 0xff, tracks.length & 0xff, (MIDI_PPQ >>> 8) & 0xff, MIDI_PPQ & 0xff]);
  return Uint8Array.from([...header, ...tracks.flat()]);
}
