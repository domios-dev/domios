import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ffmpegEncodeArgs, nameExportStems, stemsReadme, withExtension } from './core/export-files';
import { buildMidiFile, MIDI_PPQ } from './core/midi-export';
import { decodeWav } from './core/wav';
import { createInProcessBackend, makeProjectDoc, makeTempWorkspace, tempDirs } from './render-contract-fixture';

afterEach(async () => {
  while (tempDirs.length > 0) await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
});

interface MidiEvent { tick: number; bytes: number[] }

/** Minimal SMF reader: header fields plus absolute-tick events per track. */
function readMidi(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  expect(ascii(0)).toBe('MThd');
  const header = { format: view.getUint16(8), tracks: view.getUint16(10), division: view.getUint16(12) };
  const tracks: MidiEvent[][] = [];
  let at = 14;
  while (at < bytes.length) {
    expect(ascii(at)).toBe('MTrk');
    const end = at + 8 + view.getUint32(at + 4);
    let pos = at + 8, tick = 0;
    const events: MidiEvent[] = [];
    const varLen = () => { let value = 0, byte; do { byte = bytes[pos++]; value = (value << 7) | (byte & 0x7f); } while (byte & 0x80); return value; };
    while (pos < end) {
      tick += varLen();
      const status = bytes[pos];
      if (status === 0xff) {
        const start = pos; pos += 2; const length = varLen(); pos += length;
        events.push({ tick, bytes: [...bytes.subarray(start, pos)] });
      } else {
        events.push({ tick, bytes: [...bytes.subarray(pos, pos + 3)] });
        pos += 3;
      }
    }
    tracks.push(events);
    at = end;
  }
  return { header, tracks };
}

describe('MIDI export', () => {
  it('writes a format-1 file with a conductor track and every looped note of each instrument lane', () => {
    const doc = makeProjectDoc('demo', { bars: 2 });
    const { header, tracks } = readMidi(buildMidiFile(doc));
    expect(header).toEqual({ format: 1, tracks: 2, division: MIDI_PPQ });
    expect(tracks).toHaveLength(2);
    const conductor = tracks[0].map((event) => event.bytes);
    expect(conductor).toContainEqual([0xff, 0x51, 3, 0x07, 0xa1, 0x20]); // 500000 us per quarter = 120 BPM
    expect(conductor).toContainEqual([0xff, 0x58, 4, 4, 2, 24, 8]);
    const notes = tracks[1].filter((event) => event.bytes[0] < 0xf0).map((event) => [event.tick, ...event.bytes]);
    // The 4-beat pattern loops twice across the 8-beat clip; the audio lane gets no track.
    expect(notes).toEqual([
      [0, 0x90, 52, 108], [960, 0x80, 52, 0], [1920, 0x90, 55, 95], [3360, 0x80, 55, 0],
      [3840, 0x90, 52, 108], [4800, 0x80, 52, 0], [5760, 0x90, 55, 95], [7200, 0x80, 55, 0],
    ]);
    expect(tracks[1][0].bytes).toEqual([0xff, 0x03, 4, ...Buffer.from('Lead')]);
    expect(tracks.every((track) => track.at(-1)!.bytes.join() === [0xff, 0x2f, 0].join())).toBe(true);
  });

  it('counts compound-meter beats in the signature unit and honours clip start and offset', () => {
    const doc = makeProjectDoc('demo', { bars: 2 });
    doc.tempo = { bpm: 120, sig: [6, 8] };
    doc.clips[0] = { ...doc.clips[0], startBeat: 2, lengthBeats: 3, offsetBeats: 2, loop: false };
    const { tracks } = readMidi(buildMidiFile(doc));
    expect(tracks[0].map((event) => event.bytes)).toContainEqual([0xff, 0x51, 3, 0x0f, 0x42, 0x40]); // eighth = 0.5 s
    expect(tracks[0].map((event) => event.bytes)).toContainEqual([0xff, 0x58, 4, 6, 3, 24, 8]);
    // Only n2 (pattern beat 2) survives the offset; it starts at clip start, eighth = 480 ticks.
    expect(tracks[1].filter((event) => event.bytes[0] < 0xf0).map((event) => [event.tick, ...event.bytes]))
      .toEqual([[960, 0x90, 55, 95], [960 + 720, 0x80, 55, 0]]);
  });
});

describe('DAW stem naming', () => {
  it('numbers stems in lane order, names them after lanes and keeps every name portable', () => {
    const lanes = [
      { id: 'lane1', name: 'Kick' },
      { id: 'lane2', name: 'Bass: Sub/Low?*' },
      { id: 'lane3', name: ' CON. ' },
      { id: 'lane4', name: '\u0007' },
    ];
    const named = nameExportStems({ lanes } as never, [
      ...lanes.map((lane) => ({ name: `stem-${lane.id}`, lane: lane.id })),
      { name: 'reverb', lane: 'reverb' },
    ]);
    expect(named.map((stem) => stem.fileName)).toEqual([
      '01 Kick.wav', '02 Bass Sub Low.wav', '03 CON.wav', '04 lane4.wav', '05 Reverb return.wav',
    ]);
    const many = nameExportStems({ lanes: [] } as never, Array.from({ length: 100 }, (_, i) => ({ name: `s${i}`, lane: `x${i}` })));
    expect(many[0].fileName).toBe('001 s0.wav');
    expect(withExtension('C:\\out\\song.v2.wav', 'mid')).toBe('C:\\out\\song.v2.mid');
    expect(withExtension('exports/.hidden', 'mid')).toBe('exports/.hidden.mid');
  });

  it('describes the session in README.txt', () => {
    const doc = makeProjectDoc('demo', { bars: 2, revision: 7 });
    const readme = stemsReadme(doc, nameExportStems(doc, [{ name: 'lead', lane: 'lane1' }]), { bits: 24, sampleRate: 48000 });
    for (const line of ['Contract Demo', 'Revision: 7', 'Tempo: 120 BPM', 'Time signature: 4/4', 'Bars: 2', '48000 Hz, 24-bit', '01 Lead.wav']) {
      expect(readme).toContain(line);
    }
    expect(readme).toMatch(/Key: [A-G][#b]? (major|minor) \(estimated from notes\)/);
  });

  it('encodes FLAC at the requested depth and MP3 at 320 kbps', () => {
    expect(ffmpegEncodeArgs('flac', 'in.wav', 'out.flac', 16)).toEqual(expect.arrayContaining(['-c:a', 'flac', '-sample_fmt', 's16']));
    expect(ffmpegEncodeArgs('mp3', 'in.wav', 'out.mp3', 24)).toEqual(expect.arrayContaining(['-c:a', 'libmp3lame', '-b:a', '320k']));
  });
});

describe('POST /projects/:slug/export', () => {
  it('writes the mix, numbered equal-length stems, README.txt and a MIDI file and lists every file', async () => {
    const ws = await makeTempWorkspace();
    const b = createInProcessBackend(ws, { initialDocs: [makeProjectDoc('demo', { bars: 1, revision: 1 })], domainOptions: { useWorkerThreads: false } });
    try {
      const res = await b.app.request('http://localhost/api/projects/demo/export', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ out: 'exports/song.wav', stems: true, midi: true, bits: 16 }),
      });
      expect(res.status).toBe(200);
      const body = await res.json() as { format: string; files: string[]; stems: Array<{ absolutePath: string }>; midi: { absolutePath: string } };
      const exportsDir = path.join(ws, 'exports');
      expect(body.format).toBe('wav');
      expect(body.files).toEqual([
        path.join(exportsDir, 'song.wav'),
        path.join(exportsDir, 'stems', '01 Lead.wav'),
        path.join(exportsDir, 'stems', '02 Drums.wav'),
        path.join(exportsDir, 'stems', 'README.txt'),
        path.join(exportsDir, 'song.mid'),
      ]);
      const mixFrames = decodeWav(await fs.readFile(body.files[0])).frames;
      for (const stem of body.stems) expect(decodeWav(await fs.readFile(stem.absolutePath)).frames).toBe(mixFrames);
      expect(readMidi(new Uint8Array(await fs.readFile(body.midi.absolutePath))).header.tracks).toBe(2);
    } finally { b.dispose(); }
  });

  it('refuses 32-bit FLAC before rendering', async () => {
    const ws = await makeTempWorkspace();
    const b = createInProcessBackend(ws, { initialDocs: [makeProjectDoc('demo', { bars: 1 })] });
    try {
      const res = await b.app.request('http://localhost/api/projects/demo/export', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ out: 'a.flac', format: 'flac', bits: 32 }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'invalid_value', message: expect.stringContaining('FLAC') });
    } finally { b.dispose(); }
  });
});
