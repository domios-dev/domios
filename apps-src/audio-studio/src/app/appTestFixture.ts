import type { ProjectDoc } from '../shared/contract';

export function makeFixtureDoc(slug: string, title: string): ProjectDoc {
  return {
    schema: 'aus.project/1',
    slug,
    title,
    revision: 3,
    sampleRate: 48000,
    tempo: { bpm: 120, sig: [4, 4] },
    bars: 16,
    nextId: { smp: 1, slc: 2, ins: 1, pat: 1 },
    samples: [
      {
        id: 'smp1',
        name: 'Breakbeat loop',
        file: 'media/1234567890ab.wav',
        sha256: 'a'.repeat(64),
        durationSec: 2.0,
        sampleRate: 48000,
        channels: 2,
        trim: { startSec: 0.0, endSec: 2.0 },
        loop: { startSec: 0.5, endSec: 1.5 },
        slices: [
          { id: 'slc1', name: 'Kick', startSec: 0.0, endSec: 0.5 },
          { id: 'slc2', name: 'Snare', startSec: 0.5, endSec: 1.0 },
        ],
        tags: ['drums'],
      },
    ],
    instruments: [
      {
        id: 'ins1',
        name: 'Warm bass',
        engine: 'subtractive',
        params: {},
        version: 1,
      },
    ],
    patterns: [
      {
        id: 'pat1',
        name: 'Main groove',
        instrumentId: 'ins1',
        lengthBeats: 4,
        notes: [],
      },
    ],
    sections: [],
    lanes: [],
    clips: [],

  };
}
