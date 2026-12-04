import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { defaultMixFxFns, mixRenderedLanes } from './mix';
import { measureLoudness } from './loudness';
import { encodeWav } from './wav';
import type { RenderSchedule } from './schedule';
import { runMixKernelInWorker } from './contract-writer';

function fixture(mode: 'tanh' | 'hard' | 'fold' | 'crush') {
  const frames = 8000;
  const schedule: RenderSchedule = {
    sampleRate: 8000, bpm: 120, beatsPerBar: 4, fromBeat: 0, toBeat: 2,
    rangeFrames: frames, blockSize: 128, maxTailFrames: 0,
    notes: [], samples: [],
    lanes: [
      { id: 'sound', name: 'Sound', kind: 'instrument', stem: 'sound', gainDb: -3, pan: 0.2, mute: false, solo: false },
      { id: 'silent', name: 'Silent', kind: 'instrument', stem: 'silent', gainDb: -6, pan: -0.5, mute: false, solo: false,
        hpfHz: 80, eq: { lowDb: 2, midDb: -1, highDb: 1 }, drive: { mode, amount: 0.5 },
        chorus: { rateHz: 0.8, depthMs: 5, mix: 0.4 }, filter: { mode: 'lp', cutoffHz: 1200, res: 0.3 },
        comp: { thresholdDb: -20, ratio: 3 }, duck: { sourceLaneId: 'sound', depth: 0.5, releaseMs: 100 },
        sends: { reverb: 0.3, delay: 0.2 } },
    ],
    buses: { reverb: { type: 'room', decay: 1, predelayMs: 10, damp: 0.3, hpfHz: 100, mixGainDb: -10, size: 1 },
      delay: { division: '1/4', feedback: 0.2, toneHz: 2000, pingpong: true } },
    master: { pump: { source: 'silent', depth: 0.4, attackMs: 5, releaseMs: 100 }, gainDb: -2 },
    automation: [
      { target: 'silent', param: 'drive.amount', points: [{ beat: 0, value: 0.1 }, { beat: 2, value: 0.9 }] },
      { target: 'silent', param: 'filter.cutoff', points: [{ beat: 0, value: 600 }, { beat: 2, value: 2000 }] },
    ],
  };
  const left = Float64Array.from({ length: frames }, (_, i) => Math.sin(i / 20) * 0.1);
  return { schedule, laneVoiceBuffers: { sound: { left, right: left.slice() } }, pcmData: {}, totalFrames: frames, stems: true };
}

describe('silent lane bypass', () => {
  it.each(['tanh', 'hard', 'fold', 'crush'] as const)('preserves %s bytes for all WAV bit depths', async (mode) => {
    const base = fixture(mode);
    for (const bits of [16, 24, 32] as const) {
      const baseline = mixRenderedLanes({ ...base, bits, disableSilentOptimization: true }, encodeWav, measureLoudness, defaultMixFxFns);
      const optimized = mixRenderedLanes({ ...base, bits }, encodeWav, measureLoudness, defaultMixFxFns);
      expect(optimized.mix).toEqual(baseline.mix);
      expect(optimized.stems).toEqual(baseline.stems);
    }
  });

  it('does not invoke a zero-state chorus for an unsourced lane', () => {
    const chorus = vi.spyOn(defaultMixFxFns, 'applyChorus');
    try {
      const input = { ...fixture('tanh'), bits: 24 as const };
      mixRenderedLanes(input, encodeWav, measureLoudness, defaultMixFxFns);
      expect(chorus).not.toHaveBeenCalled();
    } finally { chorus.mockRestore(); }
  });

  it('bypasses a sourced all-zero lane while preserving its bytes', () => {
    const base = fixture('tanh');
    const zero = new Float64Array(base.totalFrames);
    const input = { ...base, laneVoiceBuffers: { ...base.laneVoiceBuffers, silent: { left: zero, right: zero.slice() } }, bits: 32 as const };
    const baseline = mixRenderedLanes({ ...input, disableSilentOptimization: true }, encodeWav, measureLoudness, defaultMixFxFns);
    const chorus = vi.spyOn(defaultMixFxFns, 'applyChorus');
    try {
      const actual = mixRenderedLanes(input, encodeWav, measureLoudness, defaultMixFxFns);
      expect(actual.mix).toEqual(baseline.mix);
      expect(actual.stems).toEqual(baseline.stems);
      expect(chorus).not.toHaveBeenCalled();
    } finally { chorus.mockRestore(); }
  });

  it('does not bypass custom effect functions that may generate a signal', () => {
    const input = { ...fixture('tanh'), bits: 24 as const };
    const chorus = vi.fn((left: Float64Array) => { left[0] = 0.1; });
    const custom = { ...defaultMixFxFns, applyChorus: chorus };
    mixRenderedLanes(input, encodeWav, measureLoudness, custom);
    expect(chorus).toHaveBeenCalledOnce();
  });

  it('keeps signed-zero input on the full effect path', () => {
    const base = fixture('tanh');
    const left = new Float64Array(base.totalFrames);
    left[0] = -0;
    const input = { ...base, laneVoiceBuffers: { ...base.laneVoiceBuffers, silent: { left, right: left.slice() } }, bits: 32 as const };
    const chorus = vi.spyOn(defaultMixFxFns, 'applyChorus');
    try {
      mixRenderedLanes(input, encodeWav, measureLoudness, defaultMixFxFns);
      expect(chorus).toHaveBeenCalledOnce();
    } finally { chorus.mockRestore(); }
  });

  it('matches full direct-render bytes in the worker', async () => {
    const input = { ...fixture('fold'), bits: 32 as const };
    const expected = mixRenderedLanes({ ...input, disableSilentOptimization: true }, encodeWav, measureLoudness, defaultMixFxFns);
    const actual = await runMixKernelInWorker(input);
    expect(actual.mix).toEqual(expected.mix);
    expect(actual.stems).toEqual(expected.stems);
  });

  it('preserves duck and master sidechain bytes when raw lane snapshots are selective', () => {
    const base = fixture('tanh');
    for (const bits of [16, 24, 32] as const) {
      const input = { ...base, bits };
      const full = mixRenderedLanes({ ...input, disableRawSourceOptimization: true }, encodeWav, measureLoudness, defaultMixFxFns);
      const selective = mixRenderedLanes(input, encodeWav, measureLoudness, defaultMixFxFns);
      expect(selective.mix).toEqual(full.mix);
      expect(selective.stems).toEqual(full.stems);
    }
  });
});

it('captures mix and stem bytes with duck and pump sidechains', () => {
  const base = fixture('fold');
  base.schedule.lanes[0].duck = { sourceLaneId: 'silent', depth: 0.6, releaseMs: 120 };
  Object.assign(base.laneVoiceBuffers, { silent: {
    left: Float64Array.from({ length: base.totalFrames }, (_, i) => Math.sin(i / 31) * 0.08),
    right: Float64Array.from({ length: base.totalFrames }, (_, i) => Math.cos(i / 27) * 0.07),
  } });
  base.schedule.samples.push({ laneId: 'silent', clipId: 'sample-clip', sampleId: 'sample',
    startFrame: 0, endFrame: base.totalFrames, regionStartSec: 0, regionEndSec: 0.1,
    initialOffsetSec: 0, loop: true, gainDb: -6 });
  Object.assign(base.pcmData, { sample: { sampleRate: 8000, channels: [
    Float32Array.from({ length: 800 }, (_, i) => Math.sin(i / 11) * 0.15),
  ] } });
  const expected = [
    ['7b4c488f96263c00fc40ad917a57bb39e3e4f14dd883b2c5ddd6e17bf0e85dad', '2a66b1d8835114870d599c56f7677bb6cffb364cb27a5a4eac8eaa34892b6c73'],
    ['36c5b5b2765a6a8d4b9cf1070632ae7ab1fb034fa4c5bed428d2ac77ef741d5a', '3790bc91b449dac3049448b824cb25b30d888f213bcb5e13bbc121d6ff3eba50'],
    ['817a7aefeb267a1373f7c8ec4b2b994557e0e7f4ac1cd2101e9dc51a355a0a2b', 'ef3caecf4613fb3c5bab08945be884b3e0550b72af7c96114b51347ac0d911b8'],
  ];
  for (const bits of [16, 24, 32] as const) {
    for (const stems of [false, true]) {
      for (const consumeVoiceBuffers of [false, true]) {
        const laneVoiceBuffers = Object.fromEntries(Object.entries(base.laneVoiceBuffers).map(([id, buf]) =>
          [id, { left: buf.left.slice(), right: buf.right.slice() }]));
        const output = mixRenderedLanes({ ...base, laneVoiceBuffers, bits, stems, consumeVoiceBuffers }, encodeWav, measureLoudness, defaultMixFxFns);
        const hash = createHash('sha256').update(output.mix).update(Buffer.concat(output.stems.map(s => Buffer.from(s.wav)))).digest('hex');
        expect(hash).toBe(expected[bits / 8 - 2][stems ? 1 : 0]);
      }
    }
  }
});



it('captures sparse-lane PCM through HPF, drive, and sidechains', () => {
  const base = fixture('tanh');
  const frames = 160000;
  base.totalFrames = frames;
  base.schedule.rangeFrames = frames;
  base.schedule.toBeat = 40;
  base.schedule.lanes[0].hpfHz = 80;
  base.schedule.lanes[0].eq = { lowDb: 2, midDb: -1, highDb: 1 };
  base.schedule.lanes[0].drive = { mode: 'tanh', amount: 0.3, toneHz: 1500 };
  base.schedule.lanes[0].duck = { sourceLaneId: 'silent', depth: 0.6, releaseMs: 120 };
  const a = new Float64Array(frames), b = new Float64Array(frames);
  for (let i = 0; i < 2048; i++) { a[2000 + i] = Math.sin(i / 11) * 0.3; a[90000 + i] = Math.sin(i / 17) * 0.2; b[5000 + i] = Math.cos(i / 23) * 0.1; }
  Object.assign(base.laneVoiceBuffers, { sound: { left: a, right: a.slice() }, silent: { left: b, right: b.slice() } });
  const expected = ['d3dd04889a3d0bb3a64d7405dbdbb82e59e09539037703e8d6e396cc9e8aae97',
    '790dc1e21f703c98cceffef40e930e15aa29b0f5473c07919e3ab1aeb2064395'];
  for (const bits of [16, 24] as const) {
    const output = mixRenderedLanes({ ...base, bits, stems: true }, encodeWav, measureLoudness, defaultMixFxFns);
    expect(createHash('sha256').update(output.mix).update(Buffer.concat(output.stems.map(s => Buffer.from(s.wav)))).digest('hex'))
      .toBe(expected[bits / 8 - 2]);
  }
});
