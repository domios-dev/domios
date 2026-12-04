import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { contractStemBytes } from './core/stem-artifact';
import { readLaneBuffer, prepareLaneCache, commitLaneCache, discardLaneCache } from './core/lane-buffer-cache';
import { describe, expect, it } from 'vitest';
import { WaveFile } from 'wavefile';
import type { Pcm, ProjectDoc } from '../../shared/contract';
import { runMixKernelInWorker } from './core/contract-writer';
import { measureTruePeak4x } from './core/fx';
import { measureLoudness } from './core/loudness';
import {
  createTestSineVoiceFactory,
  defaultMixFxFns,
  mixRenderedLanes,
  laneRenderKeys,
  type MixKernelRunner,
  renderProject,
  renderVoicesForSchedule,
  ServiceUnavailableError,
} from './core/mix';
import { parseBarsRange, scheduleProject } from './core/schedule';
import { decodeWav, encodeWav } from './core/wav';

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function makeDrumSample(sampleRate: number): Pcm {
  // 1.0 s synthetic stereo drum loop with two distinct slices:
  // slc1 (0.0..0.25s): low kick burst; slc2 (0.25..0.5s): crisp snare burst
  const len = sampleRate;
  const left = new Float32Array(len);
  const right = new Float32Array(len);
  let xorshift = 0x12345678;
  const nextRand = () => {
    xorshift ^= xorshift << 13;
    xorshift ^= xorshift >>> 17;
    xorshift ^= xorshift << 5;
    return ((xorshift >>> 0) / 0xffffffff) * 2 - 1;
  };

  const quarter = Math.floor(0.25 * sampleRate);
  for (let i = 0; i < quarter; i++) {
    const t = i / sampleRate;
    const env = Math.exp(-t * 28);
    const s = Math.sin(2 * Math.PI * (110 * Math.exp(-t * 14) + 45) * t) * 0.45 * env;
    left[i] = s;
    right[i] = s * 0.95;
  }
  for (let i = 0; i < quarter; i++) {
    const t = i / sampleRate;
    const env = Math.exp(-t * 35);
    const n = nextRand() * 0.35 * env;
    left[quarter + i] = n;
    right[quarter + i] = n * 0.9;
  }
  return { sampleRate, channels: [left, right] };
}

function makeFixtureDoc(overrides?: Partial<ProjectDoc>): ProjectDoc {
  return {
    schema: 'aus.project/1',
    slug: 'demo',
    title: 'Demo Song',
    revision: 1,
    sampleRate: 48000,
    tempo: { bpm: 120, sig: [4, 4] },
    bars: 2,
    nextId: { smp: 2, slc: 3, ins: 2, pat: 2, n: 5, lane: 3, clip: 3 },
    samples: [
      {
        id: 'smp1',
        name: 'drums.wav',
        file: 'media/drums.wav',
        sha256: 'deadbeef',
        durationSec: 1.0,
        sampleRate: 48000,
        channels: 2,
        slices: [
          { id: 'slc1', name: 'kick', startSec: 0.0, endSec: 0.25 },
          { id: 'slc2', name: 'snare', startSec: 0.25, endSec: 0.5 },
        ],
        tags: ['drums'],
      },
    ],
    instruments: [
      {
        id: 'ins1',
        name: 'Bass',
        engine: 'subtractive',
        params: {},
        version: 1,
      },
    ],
    patterns: [
      {
        id: 'pat1',
        name: 'Bass line',
        instrumentId: 'ins1',
        lengthBeats: 4,
        notes: [
          { id: 'n1', pitch: 40, startBeat: 0, durBeats: 1, velocity: 0.9 },
          { id: 'n2', pitch: 43, startBeat: 1.5, durBeats: 0.5, velocity: 0.75 },
          { id: 'n3', pitch: 45, startBeat: 2, durBeats: 1.5, velocity: 0.85 },
        ],
      },
    ],
    sections: [],
    lanes: [
      {
        id: 'lane1',
        name: 'Bass',
        kind: 'instrument',
        instrumentId: 'ins1',
        gainDb: -3,
        pan: -0.25,
        mute: false,
        solo: false,
        stem: 'bass',
      },
      {
        id: 'lane2',
        name: 'Drums',
        kind: 'audio',
        gainDb: -2,
        pan: 0.2,
        mute: false,
        solo: false,
        stem: 'drums',
      },
    ],
    clips: [
      {
        id: 'clip1',
        laneId: 'lane1',
        startBeat: 0,
        lengthBeats: 8,
        source: { kind: 'pattern', patternId: 'pat1' },
        offsetBeats: 0,
        loop: true,
        gainDb: 0,
      },
      {
        id: 'clip2',
        laneId: 'lane2',
        startBeat: 0,
        lengthBeats: 8,
        source: { kind: 'sample', sampleId: 'smp1', sliceId: 'slc1' },
        offsetBeats: 0,
        loop: true,
        gainDb: 0,
      },
    ],

    ...overrides,
  };
}

describe('mix worker buffer transfer', () => {
  it('sends actual block telemetry without changing rendered bytes', async () => {
    const doc = makeFixtureDoc({ sampleRate: 8000, bars: 1 });
    const schedule = scheduleProject(doc);
    const voice = renderVoicesForSchedule(schedule, doc, createTestSineVoiceFactory(), () => undefined);
    const input = { schedule, ...voice, pcmData: { smp1: makeDrumSample(8000) }, stems: false, bits: 24 as const };
    const expected = mixRenderedLanes(input, encodeWav, measureLoudness, defaultMixFxFns);
    const updates: Array<{ stage: string; renderedFrames: number; totalFrames: number; peakDb: number; rmsDb: number }> = [];
    const actual = await runMixKernelInWorker(input, undefined, (event) => updates.push(event));
    expect(actual.mix).toEqual(expected.mix);
    expect(updates.some((event) => event.stage === 'render' && event.renderedFrames > 0 && Number.isFinite(event.peakDb) && Number.isFinite(event.rmsDb))).toBe(true);
    expect(updates.map((event) => event.renderedFrames)).toEqual(updates.map((event) => event.renderedFrames).sort((a, b) => a - b));
  });
  it('terminates an aborted mix worker promptly', async () => {
    const doc = makeFixtureDoc({ sampleRate: 8000, bars: 16 });
    const schedule = scheduleProject(doc);
    const voice = renderVoicesForSchedule(schedule, doc, createTestSineVoiceFactory(), () => undefined);
    const input = { schedule, ...voice, pcmData: { smp1: makeDrumSample(8000) }, stems: true, bits: 24 as const };
    const controller = new AbortController();
    const pending = runMixKernelInWorker(input, controller.signal);
    const start = performance.now();
    controller.abort(new Error('superseded'));
    await expect(pending).rejects.toThrow('superseded');
    expect(performance.now() - start).toBeLessThan(200);
  });
  it('detaches voice buffers on the sender and preserves direct-render bytes', async () => {
    const doc = makeFixtureDoc({ sampleRate: 8000, bars: 1 });
    const schedule = scheduleProject(doc);
    const voice = renderVoicesForSchedule(schedule, doc, createTestSineVoiceFactory(), () => undefined);
    const sample = makeDrumSample(8000);
    const input = { schedule, ...voice, pcmData: { smp1: sample }, stems: true, bits: 24 as const };
    const expected = mixRenderedLanes(input, encodeWav, measureLoudness, defaultMixFxFns);
    const left = input.laneVoiceBuffers.lane1.left;
    const right = input.laneVoiceBuffers.lane1.right;
    const pending = runMixKernelInWorker(input);
    expect(left.byteLength).toBe(0);
    expect(right.byteLength).toBe(0);
    const actual = await pending;
    expect(actual.mix).toEqual(expected.mix);
    expect(actual.stems).toEqual(expected.stems);
    expect(sample.channels[0].byteLength).toBeGreaterThan(0);
  });

  it('does not detach a PCM buffer that aliases a lane buffer', async () => {
    const doc = makeFixtureDoc({ sampleRate: 8000, bars: 1 });
    const schedule = scheduleProject(doc);
    const shared = new ArrayBuffer(schedule.rangeFrames * 8);
    const left = new Float64Array(shared);
    const right = new Float64Array(schedule.rangeFrames);
    const sample = { sampleRate: 8000, channels: [new Float32Array(shared)] };
    const input = { schedule, laneVoiceBuffers: { lane1: { left, right } }, pcmData: { smp1: sample }, totalFrames: schedule.rangeFrames, stems: false, bits: 24 as const };
    const expected = mixRenderedLanes(input, encodeWav, measureLoudness, defaultMixFxFns);
    const pending = runMixKernelInWorker(input);
    expect(left.byteLength).toBeGreaterThan(0);
    expect(sample.channels[0].byteLength).toBeGreaterThan(0);
    expect(right.byteLength).toBe(0);
    expect((await pending).mix).toEqual(expected.mix);
  });
});

describe('render core: loudness (BS.1770-4)', () => {
  it('measures stereo 997 Hz sine at -20 dBFS peak as -20.0 ± 0.2 LUFS and peak -20.0 ± 0.1 dBFS', () => {
    const sr = 48000;
    const frames = sr * 3; // 3 seconds -> plenty of 400 ms gating blocks
    const peakAmp = Math.pow(10, -20 / 20); // 0.1
    const left = new Float64Array(frames);
    const right = new Float64Array(frames);
    for (let i = 0; i < frames; i++) {
      const s = peakAmp * Math.sin((2 * Math.PI * 997 * i) / sr);
      left[i] = s;
      right[i] = s;
    }

    const res = measureLoudness([left, right], sr);
    expect(Math.abs(res.loudnessLufs - -20.0)).toBeLessThanOrEqual(0.2);
    expect(Math.abs(res.peakDbfs - -20.0)).toBeLessThanOrEqual(0.1);
  });

  it('applies BS.1770-4 gating so appended silence does not drag down integrated LUFS', () => {
    const sr = 48000;
    const peakAmp = Math.pow(10, -20 / 20);
    const toneFrames = sr * 2;
    const totalFrames = sr * 4; // 2s tone + 2s silence
    const left = new Float64Array(totalFrames);
    const right = new Float64Array(totalFrames);
    for (let i = 0; i < toneFrames; i++) {
      const s = peakAmp * Math.sin((2 * Math.PI * 997 * i) / sr);
      left[i] = s;
      right[i] = s;
    }

    const res = measureLoudness([left, right], sr);
    // Without gating, 2s tone + 2s silence would measure -23.01 LUFS.
    // With BS.1770-4 gating, silent blocks are excluded; only the 3 boundary
    // overlap blocks (75%/50%/25%) pull the mean down by exact 10*log10(18.5/20) = -0.339 dB.
    expect(res.loudnessLufs).toBeGreaterThan(-20.5);
    expect(res.loudnessLufs).toBeLessThan(-19.8);
  });

  it('returns finite -120 dB floor for digital silence (JSON-safe)', () => {
    const silence = new Float64Array(48000);
    const res = measureLoudness([silence, silence], 48000);
    expect(Number.isFinite(res.loudnessLufs)).toBe(true);
    expect(Number.isFinite(res.peakDbfs)).toBe(true);
    expect(res.loudnessLufs).toBe(-120);
    expect(res.peakDbfs).toBe(-120);
  });
});

describe('render core: wav encoding', () => {
  it('writes fixed 44-byte deterministic RIFF headers for 16, 24, and 32f and decodes via wavefile', () => {
    const sr = 48000;
    const frames = 256;
    const l = new Float64Array(frames);
    const r = new Float64Array(frames);
    for (let i = 0; i < frames; i++) {
      l[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / sr);
      r[i] = -0.25 * Math.cos((2 * Math.PI * 440 * i) / sr);
    }

    for (const bits of [16, 24, 32] as const) {
      const a = encodeWav([l, r], sr, bits);
      const b = encodeWav([l, r], sr, bits);
      expect(sha256(a)).toBe(sha256(b));
      expect(a.byteLength).toBe(44 + frames * 2 * (bits / 8));

      const decoded = decodeWav(a);
      expect(decoded.sampleRate).toBe(sr);
      expect(decoded.bits).toBe(bits);
      expect(decoded.frames).toBe(frames);

      // Verify interoperability with `wavefile` library
      const wf = new WaveFile(a);
      expect((wf.fmt as { sampleRate: number }).sampleRate).toBe(sr);
      expect((wf.fmt as { numChannels: number }).numChannels).toBe(2);
    }
  });
});

describe('render core: schedule, stems, mute/solo, and worker parity', () => {
  it('parses bar ranges accurately', () => {
    expect(parseBarsRange('1..9', 4)).toEqual({ fromBeat: 0, toBeat: 32 });
    expect(parseBarsRange('5..9', 4)).toEqual({ fromBeat: 16, toBeat: 32 });
    expect(() => parseBarsRange('9..5', 4)).toThrow();
  });

  it('produces one stem per lane; sum of stems equals mix within 1 LSB per stem at 24-bit; mute removes from mix but not stem', async () => {
    const doc = makeFixtureDoc();
    const pcmMap = new Map<string, Pcm>([['smp1', makeDrumSample(48000)]]);
    const voiceFactory = createTestSineVoiceFactory();

    const out = await renderProject(doc, { stems: true, bits: 24 }, { createVoice: voiceFactory, pcmMap });
    expect(out.stems.map((s) => s.name)).toEqual(['bass', 'drums']);
    expect(out.stems.map((s) => s.lane)).toEqual(['lane1', 'lane2']);

    const mixDec = decodeWav(out.mix);
    const stemDecs = out.stems.map((s) => decodeWav(s.wav));
    const numStems = stemDecs.length;
    const lsb = 1 / 8388607;
    const tolerance = numStems * lsb + 1e-12;

    let maxErr = 0;
    for (let ch = 0; ch < 2; ch++) {
      for (let i = 0; i < mixDec.frames; i++) {
        let sum = 0;
        for (const sd of stemDecs) sum += sd.channels[ch][i];
        const err = Math.abs(mixDec.channels[ch][i] - sum);
        if (err > maxErr) maxErr = err;
      }
    }
    expect(maxErr).toBeLessThanOrEqual(tolerance);

    // Now mute lane1 (bass): lane1 stem stays identical, mix equals lane2 stem only
    const mutedDoc = structuredClone(doc);
    mutedDoc.lanes[0].mute = true;
    const mutedOut = await renderProject(mutedDoc, { stems: true, bits: 24 }, { createVoice: voiceFactory, pcmMap });

    // Muted lane's stem is byte-identical to unmuted lane's stem!
    expect(sha256(mutedOut.stems[0].wav)).toBe(sha256(out.stems[0].wav));
    // Mix equals drums stem (lane2) byte-for-byte!
    expect(sha256(mutedOut.mix)).toBe(sha256(mutedOut.stems[1].wav));
    // And mix differs from unmuted mix
    expect(sha256(mutedOut.mix)).not.toBe(sha256(out.mix));
  });

  it('produces bit-for-bit identical output between direct render and node:worker_threads kernel', async () => {
    const doc = makeFixtureDoc();
    const pcmMap = new Map<string, Pcm>([['smp1', makeDrumSample(48000)]]);
    const voiceFactory = createTestSineVoiceFactory();

    const direct = await renderProject(doc, { stems: true, bits: 24 }, { createVoice: voiceFactory, pcmMap });
    const viaWorker = await renderProject(
      doc,
      { stems: true, bits: 24 },
      { createVoice: voiceFactory, pcmMap, runKernel: runMixKernelInWorker },
    );

    expect(sha256(viaWorker.mix)).toBe(sha256(direct.mix));
    expect(viaWorker.stems.length).toBe(direct.stems.length);
    for (let i = 0; i < direct.stems.length; i++) {
      expect(sha256(viaWorker.stems[i].wav)).toBe(sha256(direct.stems[i].wav));
    }
    expect(viaWorker.loudnessLufs).toBe(direct.loudnessLufs);
    expect(viaWorker.peakDbfs).toBe(direct.peakDbfs);
  });

  it('keeps explicitly neutral processors byte-identical with legacy tape and glue', async () => {
    const doc = makeFixtureDoc();
    doc.master = { tape: .3, glue: { thresholdDb: -18, ratio: 2 } };
    const pcmMap = new Map<string, Pcm>([['smp1', makeDrumSample(48000)]]);
    const createVoice = createTestSineVoiceFactory();
    const baseline = await renderProject(doc, { bits: 24 }, { createVoice, pcmMap });
    doc.master.pump = { source: 'lane2', depth: 0, attackMs: 0, releaseMs: 100 };
    doc.master.punch = { attack: 0, sustain: 0 };
    doc.master.parallel = { thresholdDb: -20, ratio: 4, mix: 0 };
    const neutral = await renderProject(doc, { bits: 24 }, { createVoice, pcmMap });
    expect(sha256(neutral.mix)).toBe(sha256(baseline.mix));
  });

  it('does not duck a key lane playing alone through preceding master processing', async () => {
    const doc = makeFixtureDoc();
    doc.lanes[1].solo = true;
    doc.master = { mb: { lowHz: 200, highHz: 3000, low: { thresholdDb: -20, ratio: 3, attackMs: 10, releaseMs: 120 }, mid: { thresholdDb: -16, ratio: 2, attackMs: 5, releaseMs: 80 }, high: { thresholdDb: -20, ratio: 2, attackMs: 2, releaseMs: 60 } }, gainDb: -3, eq: { lowDb: 2, midDb: -1, highDb: 1 }, punch: { attack: .4, sustain: 0 }, glue: { thresholdDb: -24, ratio: 3 }, parallel: { thresholdDb: -20, ratio: 4, mix: .3 } };
    const pcmMap = new Map<string, Pcm>([['smp1', makeDrumSample(48000)]]);
    const createVoice = createTestSineVoiceFactory();
    const baseline = await renderProject(doc, { bits: 24 }, { createVoice, pcmMap });
    doc.master.pump = { source: 'lane2', depth: .8, attackMs: 0, releaseMs: 100 };
    const pumped = await renderProject(doc, { bits: 24 }, { createVoice, pcmMap });
    expect(sha256(pumped.mix)).toBe(sha256(baseline.mix));
  });

  it('applies pump depth automation at the section boundary', async () => {
    const doc = makeFixtureDoc();
    doc.master = { pump: { source: '1/4', depth: 0, attackMs: 0, releaseMs: 150 } };
    const pcmMap = new Map<string, Pcm>([['smp1', makeDrumSample(48000)]]);
    const createVoice = createTestSineVoiceFactory();
    const baseline = await renderProject(doc, { bits: 24 }, { createVoice, pcmMap });
    doc.automation = [{ target: 'master', param: 'master.pump.depth', points: [{ beat: 0, value: 0 }, { beat: 4, value: .8, curve: 'step' }] }];
    const automated = await renderProject(doc, { bits: 24 }, { createVoice, pcmMap });
    const before = decodeWav(baseline.mix), after = decodeWav(automated.mix);
    expect(Array.from(after.channels[0].slice(0, 96000))).toEqual(Array.from(before.channels[0].slice(0, 96000)));
    let changed = 0;
    for (let i = 96000; i < after.frames; i++) changed += Math.abs(after.channels[0][i] - before.channels[0][i]);
    expect(changed).toBeGreaterThan(1);
  });

  it('renders pump, punch and parallel identically in the module worker', async () => {
    const doc = makeFixtureDoc();
    doc.master = { mb: { lowHz: 200, highHz: 3000, low: { thresholdDb: -20, ratio: 3, attackMs: 10, releaseMs: 120 }, mid: { thresholdDb: -16, ratio: 2, attackMs: 5, releaseMs: 80 }, high: { thresholdDb: -20, ratio: 2, attackMs: 2, releaseMs: 60 } }, clip: { ceilingDb: -1, knee: .5 }, pump: { source: 'lane2', depth: 0.6, attackMs: 1, releaseMs: 150 }, punch: { attack: 0.4, sustain: 0 }, parallel: { thresholdDb: -20, ratio: 3, mix: 0.3 }, glue: { thresholdDb: -18, ratio: 2 } };
    doc.automation = [
      { target: 'master', param: 'master.pump.depth', points: [{ beat: 0, value: 0.2 }, { beat: 4, value: 0.8, curve: 'step' }] },
      { target: 'master', param: 'master.punch.attack', points: [{ beat: 0, value: 0.4 }, { beat: 4, value: -0.3, curve: 'step' }] },
      { target: 'master', param: 'master.width', points: [{ beat: 0, value: 1 }, { beat: 4, value: 1.5, curve: 'step' }] },
      { target: 'master', param: 'master.mb.low.threshold', points: [{ beat: 0, value: -20 }, { beat: 4, value: -30, curve: 'step' }] },
      { target: 'master', param: 'master.glue.threshold', points: [{ beat: 0, value: -18 }, { beat: 4, value: -24, curve: 'step' }] },
    ];
    const pcmMap = new Map<string, Pcm>([['smp1', makeDrumSample(48000)]]);
    const createVoice = createTestSineVoiceFactory();
    const direct = await renderProject(doc, { bits: 24, analysisSections: [{ startBeat: 0, endBeat: 4 }, { startBeat: 4, endBeat: 8 }] }, { createVoice, pcmMap });
    const worker = await renderProject(doc, { bits: 24, analysisSections: [{ startBeat: 0, endBeat: 4 }, { startBeat: 4, endBeat: 8 }] }, { createVoice, pcmMap, runKernel: runMixKernelInWorker });
    expect(sha256(worker.mix)).toBe(sha256(direct.mix));
    expect(worker.masterTelemetry).toEqual(direct.masterTelemetry);
    expect(direct.masterTelemetry?.[0].pumpDepth).not.toBeNull();
  });

  it('refuses with ServiceUnavailableError when synth.createVoice is missing for pattern clips', async () => {
    const doc = makeFixtureDoc();
    const pcmMap = new Map<string, Pcm>([['smp1', makeDrumSample(48000)]]);

    await expect(
      renderProject(doc, { stems: false, bits: 24 }, { pcmMap }),
    ).rejects.toBeInstanceOf(ServiceUnavailableError);

    // Schedule has notes for pattern clip
    const sched = scheduleProject(doc);
    expect(sched.notes.length).toBe(6); // 3 notes * 2 looped bars
  });
});

describe('sampler kit maps in full renders', () => {
  it('preloads every map entry (sample ids and slice ids via their parent sample) before voices render', async () => {
    const base = makeFixtureDoc();
    const doc: ProjectDoc = {
      ...base,
      samples: [
        ...base.samples,
        { id: 'smp2', name: 'kick.wav', file: 'media/kick.wav', sha256: 'k', durationSec: 0.2, sampleRate: 48000, channels: 1, slices: [], tags: [] },
      ],
      instruments: [{ id: 'ins1', name: 'Kit', engine: 'sampler', params: { map: { C1: { slice: 'smp2' }, D1: { slice: 'slc2' } } }, version: 1 }],
    };
    const loads: string[] = [];
    const loadPcm = async (_p: string, sampleId: string, sliceId?: string): Promise<Pcm> => {
      loads.push(sliceId ? `${sampleId}/${sliceId}` : sampleId);
      return { sampleRate: 48000, channels: [new Float32Array(4800).fill(0.1)] };
    };
    const seen: Array<string | undefined> = [];
    const createVoice = (inst: any, note: any, sr: number, pcm: (id: string) => Pcm | undefined) => {
      for (const e of Object.values(inst.params.map ?? {}) as Array<{ slice: string }>) seen.push(pcm(e.slice) ? e.slice : undefined);
      return createTestSineVoiceFactory()(inst, note, sr, pcm);
    };
    await renderProject(doc, { stems: false, bits: 16 }, { createVoice, loadPcm });
    expect(loads).toEqual(expect.arrayContaining(['smp2', 'smp1/slc2']));
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => s !== undefined)).toBe(true);
  });
});

describe('render core: K1 mixing chain, bit-identity, stemsPoint, peakDbfs vs prePeakDbfs & worker parity', () => {
  it('renders bit-identical SHA-256 to pre-FX kernel when no lane or master FX are set', async () => {
    const doc = makeFixtureDoc();
    const pcmMap = new Map<string, Pcm>([['smp1', makeDrumSample(48000)]]);
    const voiceFactory = createTestSineVoiceFactory();

    // Baseline: legacy 3-argument mixRenderedLanes without fxFns + sync renderVoicesForSchedule
    const sched = scheduleProject(doc);
    const pcmData: Record<string, Pcm> = { smp1: pcmMap.get('smp1')! };
    const { laneVoiceBuffers, totalFrames } = renderVoicesForSchedule(
      sched,
      doc,
      voiceFactory,
      (id) => pcmData[id],
    );
    const baseline = mixRenderedLanes(
      { schedule: sched, laneVoiceBuffers, pcmData, totalFrames, stems: true, bits: 24 },
      encodeWav,
      measureLoudness,
    );

    const direct = await renderProject(doc, { stems: true, bits: 24 }, { createVoice: voiceFactory, pcmMap });
    const viaWorker = await renderProject(
      doc,
      { stems: true, bits: 24 },
      { createVoice: voiceFactory, pcmMap, runKernel: runMixKernelInWorker },
    );

    expect(sha256(direct.mix)).toBe(sha256(baseline.mix));
    expect(sha256(viaWorker.mix)).toBe(sha256(baseline.mix));
    expect(direct.stems.map((s) => sha256(s.wav))).toEqual(baseline.stems.map((s) => sha256(s.wav)));
    expect(viaWorker.stems.map((s) => sha256(s.wav))).toEqual(baseline.stems.map((s) => sha256(s.wav)));
    expect(direct.stemsPoint).toBe('post-lane-pre-master');

    // Explicit 0/0/0 EQ is also bit-identical
    const zeroEqDoc = structuredClone(doc);
    zeroEqDoc.lanes[0].eq = { lowDb: 0, midDb: 0, highDb: 0 };
    zeroEqDoc.master = { gainDb: 0, eq: { lowDb: 0, midDb: 0, highDb: 0 } };
    const zeroEqOut = await renderProject(zeroEqDoc, { stems: true, bits: 24 }, { createVoice: voiceFactory, pcmMap });
    expect(sha256(zeroEqOut.mix)).toBe(sha256(baseline.mix));
  });

  it('taps stems post-lane pre-master, applies full chain bit-identically in worker, and reports peakDbfs vs prePeakDbfs', async () => {
    const pcmMap = new Map<string, Pcm>([['smp1', makeDrumSample(48000)]]);
    const voiceFactory = createTestSineVoiceFactory();

    // Hot clipping project (+12 dB on both lanes, no master)
    const clippingDoc = makeFixtureDoc({ bars: 2 });
    clippingDoc.lanes[0].gainDb = 12;
    clippingDoc.lanes[1].gainDb = 12;
    clippingDoc.lanes[0].hpfHz = 40;
    clippingDoc.lanes[0].comp = { thresholdDb: -20, ratio: 3 };
    clippingDoc.lanes[1].eq = { lowDb: -3, midDb: 1, highDb: 2 };

    const rawHot = await renderProject(
      clippingDoc,
      { stems: true, bits: 24 },
      { createVoice: voiceFactory, pcmMap },
    );
    // Without limiter, float mix clips (> 0 dBFS), while written 24-bit WAV peak is clamped <= 0 dBFS
    expect(rawHot.prePeakDbfs).toBeGreaterThan(0);
    expect(rawHot.peakDbfs).toBeLessThanOrEqual(0);
    const decodedHot = decodeWav(rawHot.mix);
    expect(rawHot.peakDbfs).toBe(measureLoudness(decodedHot.channels, 48000).peakDbfs);

    // Now add master glue + brickwall limiter (-1 dBFS) + loudness target (-14 LUFS)
    const masteredDoc = structuredClone(clippingDoc);
    masteredDoc.master = {
      glue: { thresholdDb: -16, ratio: 2 },
      limit: { ceilingDb: -1 },
      targetLufs: -14,
    };

    const masteredDirect = await renderProject(
      masteredDoc,
      { stems: true, bits: 24 },
      { createVoice: voiceFactory, pcmMap },
    );
    const masteredWorker = await renderProject(
      masteredDoc,
      { stems: true, bits: 24 },
      { createVoice: voiceFactory, pcmMap, runKernel: runMixKernelInWorker },
    );

    // Direct and worker renders are bit-identical even with full lane + master FX
    expect(sha256(masteredWorker.mix)).toBe(sha256(masteredDirect.mix));
    expect(masteredWorker.loudnessLufs).toBe(masteredDirect.loudnessLufs);
    expect(masteredWorker.peakDbfs).toBe(masteredDirect.peakDbfs);
    expect(masteredWorker.prePeakDbfs).toBe(masteredDirect.prePeakDbfs);

    // Stems are post-lane pre-master: byte-identical whether master bus is set or not!
    expect(masteredDirect.stemsPoint).toBe('post-lane-pre-master');
    expect(masteredDirect.stems.map((s) => sha256(s.wav))).toEqual(rawHot.stems.map((s) => sha256(s.wav)));

    // Master reaches -14 ± 0.5 LUFS and true peak <= -1.0 dBFS
    expect(Math.abs(masteredDirect.loudnessLufs - -14)).toBeLessThanOrEqual(0.5);
    expect(masteredDirect.peakDbfs).toBeLessThanOrEqual(-1.0);
    const decodedMaster = decodeWav(masteredDirect.mix);
    expect(20 * Math.log10(measureTruePeak4x(decodedMaster.channels))).toBeLessThanOrEqual(-1.0);
    expect(masteredDirect.peakDbfs).toBe(measureLoudness(decodedMaster.channels, 48000).peakDbfs);
  });
});

describe('render core: send bus integration', () => {
  it('sends signal into both aux returns, mixes them pre-master, and emits separate wet stems', async () => {
    const dryDoc=makeFixtureDoc();
    const pcmMap=new Map<string,Pcm>([['smp1',makeDrumSample(48000)]]);
    const voiceFactory=createTestSineVoiceFactory();
    const dry=await renderProject(dryDoc,{stems:true,bits:24},{createVoice:voiceFactory,pcmMap});
    const wetDoc=structuredClone(dryDoc);
    wetDoc.lanes[0].sends={reverb:.6,delay:.5};
    wetDoc.buses={
      reverb:{type:'plate',decay:1.2,predelayMs:0,damp:.2,hpfHz:80,mixGainDb:0,size:1},
      delay:{division:'1/8',feedback:.35,toneHz:8000,pingpong:true},
    };
    const wet=await renderProject(wetDoc,{stems:true,bits:24},{createVoice:voiceFactory,pcmMap});
    const laneDry=wet.stems.find((s)=>s.lane==='lane1')!;
    expect(sha256(laneDry.wav)).toBe(sha256(dry.stems[0].wav));
    const reverbStem=wet.stems.find((s)=>s.name==='reverb')!;
    const delayStem=wet.stems.find((s)=>s.name==='delay')!;
    expect(reverbStem).toBeDefined(); expect(delayStem).toBeDefined();
    for (const stem of [reverbStem,delayStem]) {
      const decoded=decodeWav(stem.wav); let energy=0;
      for (const channel of decoded.channels) for (const sample of channel) energy+=sample*sample;
      expect(energy).toBeGreaterThan(0);
    }
    expect(sha256(wet.mix)).not.toBe(sha256(dry.mix));
    const decodedMix=decodeWav(wet.mix);let sidePeak=0;
    for(let i=0;i<decodedMix.channels[0].length;i++) sidePeak=Math.max(sidePeak,Math.abs(decodedMix.channels[0][i]-decodedMix.channels[1][i]));
    expect(sidePeak).toBeGreaterThan(0);
  });
});

describe('incremental lane cache', () => {
  it.each([16, 24] as const)('preserves %s-bit mix and stems after a note edit with duck, sends and pump', async bits => {
    const doc = makeFixtureDoc();
    doc.sampleRate = 8000;
    doc.lanes[0].duck = { sourceLaneId: 'lane2', depth: 0.4, releaseMs: 120 };
    doc.lanes[0].sends = { delay: 0.2 };
    doc.buses = { delay: { division: '1/4', feedback: 0.2, toneHz: 1800, pingpong: false } };
    doc.master = { pump: { source: 'lane2', depth: 0.3, attackMs: 5, releaseMs: 80 } };
    const pcmMap = new Map([['smp1', makeDrumSample(8000)]]);
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-incremental-'));
    const projectDir = path.join(root, 'demo');
    await fs.mkdir(projectDir); await fs.writeFile(path.join(projectDir, 'head.json'), '{}');
    const writes: string[] = [];
    const laneCache = {
      read: (id:string,key:string) => readLaneBuffer(projectDir,id,key),
      prepare: () => prepareLaneCache(projectDir),
      commit: async (stage:string, entries:Array<{laneId:string;key:string}>) => {
        writes.push(...entries.map(e => e.laneId));
        await commitLaneCache(root,projectDir,stage,entries,100_000_000);
      },
      discard: discardLaneCache,
    };
    try {
    const deps = { createVoice: createTestSineVoiceFactory(), pcmMap, runKernel: runMixKernelInWorker };
    await renderProject(doc, { bits, stems: true }, { ...deps, laneCache });
    writes.length = 0;
    doc.patterns[0].notes[0].pitch++;
    const incremental = await renderProject(doc, { bits, stems: true }, { ...deps, laneCache });
    const cold = await renderProject(doc, { bits, stems: true }, deps);
    expect(incremental.mix).toEqual(cold.mix);
    expect(incremental.stems).toEqual(cold.stems);
    expect(writes).toEqual(['lane1']);
    writes.length = 0;
    doc.samples[0].sha256 = 'changed';
    const sourceEdited = await renderProject(doc, { bits, stems: true }, { ...deps, laneCache });
    const sourceCold = await renderProject(doc, { bits, stems: true }, deps);
    expect(sourceEdited.mix).toEqual(sourceCold.mix);
    expect(sourceEdited.stems).toEqual(sourceCold.stems);
    expect(writes).toEqual(['lane2']);
    expect(sourceEdited.laneCache).toEqual({ hits: ['lane1'], misses: ['lane2'] });
    } finally { await fs.rm(root,{recursive:true,force:true}); }
  });

  it('invalidates lane ingredients while preserving pre-duck dependants', () => {
    const doc = makeFixtureDoc();
    doc.lanes[0].duck = { sourceLaneId: 'lane2', depth: 0.5, releaseMs: 80 };
    const keys = () => laneRenderKeys(doc, scheduleProject(doc));
    const baseline = keys();
    const changes: Array<(d: ProjectDoc) => void> = [
      d => { d.patterns[0].notes[0].pitch++; },
      d => { d.clips[0].gainDb++; },
      d => { d.instruments[0].params['cutoff'] = 1200; },
      d => { d.lanes[0].gainDb++; },
      d => { d.lanes[0].sends = { reverb: 0.3 }; },
      d => { d.automation = [{ target:'lane1', param:'gain', points:[{beat:0,value:-2}] }]; },
      d => { d.tempo.bpm++; },
      d => { d.bars++; },
      d => { d.sampleRate = 44100; },
    ];
    for (const change of changes) {
      const altered = structuredClone(doc); change(altered);
      expect(laneRenderKeys(altered, scheduleProject(altered)).lane1).not.toBe(baseline.lane1);
    }
    const altered = structuredClone(doc); altered.samples[0].sha256 = 'newsha';
    const changed = laneRenderKeys(altered, scheduleProject(altered));
    expect(changed.lane2).not.toBe(baseline.lane2);
    expect(changed.lane1).toBe(baseline.lane1);
  });

  it('invalidates the lane cache when expression text changes', () => {
    const doc = makeFixtureDoc();
    doc.automation = [{ target: 'lane1', param: 'pan', points: [{ beat: 0, value: 0 }, { beat: 4, value: 0, curve: 'expression', expression: 'sin(beat)' }] }];
    const before = laneRenderKeys(doc, scheduleProject(doc));
    const changed = structuredClone(doc);
    changed.automation![0].points[1].expression = 'cos(beat)';
    const after = laneRenderKeys(changed, scheduleProject(changed));
    expect(after.lane1).not.toBe(before.lane1);
    expect(after.lane2).toBe(before.lane2);
    doc.patterns[0].notes[0].pitchExpression = '2*phase';
    const noteBefore = laneRenderKeys(doc, scheduleProject(doc));
    const noteChanged = structuredClone(doc);
    noteChanged.patterns[0].notes[0].pitchExpression = '3*phase';
    const noteAfter = laneRenderKeys(noteChanged, scheduleProject(noteChanged));
    expect(noteAfter.lane1).not.toBe(noteBefore.lane1);
    expect(noteAfter.lane2).toBe(noteBefore.lane2);
  });
});

it('streams cached lanes through duck, sends and gain automation byte-identically', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-stream-lane-'));
  const projectDir = path.join(root, 'demo');
  try {
    await fs.mkdir(projectDir); await fs.writeFile(path.join(projectDir, 'head.json'), '{}');
    const doc = makeFixtureDoc(); doc.sampleRate = 8000;
    doc.lanes[0].duck = { sourceLaneId: 'lane2', depth: 0.4, releaseMs: 120 };
    doc.lanes[0].sends = { delay: 0.2 };
    doc.automation = [{target:'lane1',param:'gain',points:[{beat:0,value:-3},{beat:7,value:2}]}];
    doc.buses = { delay: { division: '1/4', feedback: 0.2, toneHz: 1800, pingpong: false } };
    doc.master = { pump: { source: 'lane2', depth: 0.3, attackMs: 5, releaseMs: 80 } };
    const pcmMap = new Map([['smp1', makeDrumSample(8000)]]);
    const deps = { createVoice:createTestSineVoiceFactory(), pcmMap, runKernel:runMixKernelInWorker };
    const laneCache = {
      read: (id:string,key:string) => readLaneBuffer(projectDir,id,key),
      prepare: () => prepareLaneCache(projectDir),
      commit: (stage:string,entries:Array<{laneId:string;key:string}>) => commitLaneCache(root,projectDir,stage,entries,100_000_000),
      discard: discardLaneCache,
    };
    for (const bits of [16,24] as const) {
      await renderProject(doc, { bits }, { ...deps, laneCache });
      doc.samples[0].sha256 += 'x';
      const incremental = await renderProject(doc, { bits }, { ...deps, laneCache });
      const cold = await renderProject(doc, { bits }, deps);
      expect(incremental.mix).toEqual(cold.mix);
      expect(incremental.laneCache).toEqual({ hits:['lane1'], misses:['lane2'] });
    }
    const raceRunner: MixKernelRunner = async input => {
      const file = Object.values(input.cachedLanes ?? {}).find(v => 'file' in v);
      if (file && 'file' in file) await fs.unlink(file.file);
      return runMixKernelInWorker(input);
    };
    const raced = await renderProject(doc, { bits:24 }, { ...deps, laneCache, runKernel:raceRunner });
    const cold = await renderProject(doc, { bits:24 }, deps);
    expect(raced.mix).toEqual(cold.mix);
    expect(raced.laneCache?.hits).toContain('lane1');
  } finally { await fs.rm(root,{recursive:true,force:true}); }
});

it('discards staged lanes and does not commit when a worker render is aborted', async () => {
  const doc = makeFixtureDoc(); doc.sampleRate = 8000;
  const controller = new AbortController();
  const commits: string[] = [], discards: string[] = [];
  let workerSignal: AbortSignal | undefined;
  const laneCache = {
    read: async () => undefined,
    prepare: async () => 'stage',
    commit: async (stage:string) => { commits.push(stage); },
    discard: async (stage:string) => { discards.push(stage); },
  };
  const runKernel: MixKernelRunner = async (_input, signal) => {
    workerSignal = signal;
    controller.abort(new Error('superseded'));
    signal?.throwIfAborted();
    throw new Error('unexpected');
  };
  await expect(renderProject(doc, {signal:controller.signal}, {
    createVoice:createTestSineVoiceFactory(),
    pcmMap:new Map([['smp1',makeDrumSample(8000)]]), laneCache, runKernel,
  })).rejects.toThrow('superseded');
  expect(workerSignal).toBe(controller.signal);
  expect(commits).toEqual([]);
  expect(discards).toEqual(['stage']);
});

it('captures compact pump and limiter telemetry without changing mix bytes', async () => {
  const doc = makeFixtureDoc(); doc.sampleRate=8000; doc.bars=1;
  doc.master={pump:{source:'lane2',depth:0.5,attackMs:3,releaseMs:80},limit:{ceilingDb:-6}};
  const deps={createVoice:createTestSineVoiceFactory(),pcmMap:new Map([['smp1',makeDrumSample(8000)]])};
  const reference=await renderProject(doc,{bits:24,analysisSections:[{startBeat:0,endBeat:4}]},deps);
  const measured=await renderProject(doc,{bits:24,captureTelemetry:true},deps);
  expect(measured.mix).toEqual(reference.mix);
  const frames=doc.sampleRate*2;
  const blocks=measured.telemetrySeries!.blocks.filter(block=>block.end<=frames);
  const pumpCount=blocks.reduce((sum,b)=>sum+b.pumpCount,0);
  const limiterCount=blocks.reduce((sum,b)=>sum+b.limiterCount,0);
  const pump=blocks.reduce((sum,b)=>sum+b.pumpSum,0)/pumpCount;
  const limiter=blocks.reduce((sum,b)=>sum+b.limiterSum,0)/limiterCount;
  expect(pump).toBeCloseTo(reference.masterTelemetry![0].pumpDepth!,10);
  expect(limiter).toBeCloseTo(reference.masterTelemetry![0].limiterAvgDb,10);
  expect(Math.max(...blocks.map(b=>b.limiterMax))).toBeCloseTo(reference.masterTelemetry![0].limiterMaxDb,10);
});

it('stages each contract stem with the same bytes as in-memory conversion', async () => {
  const stage=await fs.mkdtemp(path.join(os.tmpdir(),'aus-stems-stage-'));
  try {
    const doc=makeFixtureDoc(); doc.sampleRate=8000;
    doc.lanes.push({...structuredClone(doc.lanes[0]),id:'silent',stem:'silent'});
    doc.buses={delay:{division:'1/4',feedback:.2,toneHz:1800,pingpong:false}};
    doc.lanes[0].sends={delay:.3};
    const deps={createVoice:createTestSineVoiceFactory(),pcmMap:new Map([['smp1',makeDrumSample(8000)]])};
    const memory=await renderProject(doc,{bits:24,stems:true},deps);
    const staged=await renderProject(doc,{bits:24,stems:true,stemStageDir:stage},deps);
    expect(staged.mix).toEqual(memory.mix);
    expect(staged.stems).toEqual([]);
    expect(staged.stagedStems).toHaveLength(memory.stems.length);
    for (let i=0;i<memory.stems.length;i++) {
      const expected=contractStemBytes(memory.stems[i].wav), actual=staged.stagedStems![i];
      expect(actual.name).toBe(memory.stems[i].name);
      expect(actual.silent).toBe(!expected);
      if (expected) expect(await fs.readFile(actual.file!)).toEqual(Buffer.from(expected));
    }
  } finally {await fs.rm(stage,{recursive:true,force:true});}
});
