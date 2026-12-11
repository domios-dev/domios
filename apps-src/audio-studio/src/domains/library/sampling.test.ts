import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerApp } from '../../../server/app';
import { computeYin } from '../analysis/core/yin';
import { processPcm, resamplePitchPcm, wsolaStretchPcm } from './core/process';
import { decodeWav, encodeWav } from './core/wav';
import libraryCli from './cli.mjs';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-sampling-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function makeSinePcm(sampleRate: number, durationSec: number, freqHz: number, channels = 1, amp = 0.5) {
  const frames = Math.round(sampleRate * durationSec);
  const chs: Float32Array[] = [];
  for (let c = 0; c < channels; c++) {
    const arr = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      arr[i] = amp * Math.sin((2 * Math.PI * freqHz * i) / sampleRate + c * 0.25);
    }
    chs.push(arr);
  }
  return { sampleRate, channels: chs };
}

function centsError(measuredHz: number, expectedHz: number): number {
  return Math.abs(1200 * Math.log2(measuredHz / expectedHz));
}

function makeCliApi(app: { request: (input: string, init?: RequestInit) => Response | Promise<Response> }, project: string) {
  const printed: Array<{ value: unknown; text: string }> = [];
  const api = {
    project,
    cwd: process.cwd(),
    actor: { kind: 'agent', label: 'test' },
    json: false,
    requireProject() {
      return project;
    },
    async get(p: string) {
      const res = await app.request(`http://localhost/api/${p}`);
      const data = await res.json();
      if (!res.ok) throw Object.assign(new Error(data?.message ?? 'GET failed'), { status: res.status, body: data });
      return data;
    },
    async post(p: string, body?: unknown) {
      const res = await app.request(`http://localhost/api/${p}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
      const data = await res.json();
      if (!res.ok) throw Object.assign(new Error(data?.message ?? 'POST failed'), { status: res.status, body: data });
      return data;
    },
    async ops(opsList: unknown[], opts?: { dryRun?: boolean }) {
      const doc = await api.get(`projects/${encodeURIComponent(project)}`);
      return api.post(`projects/${encodeURIComponent(project)}/ops`, {
        expectedRevision: doc.revision,
        actor: api.actor,
        ops: opsList,
        dryRun: Boolean(opts?.dryRun),
      });
    },
    print(value: unknown, human?: string | (() => string)) {
      const text = typeof human === 'function' ? human() : human ?? JSON.stringify(value);
      printed.push({ value, text });
    },
    fail(message: string, code = 1): never {
      throw Object.assign(new Error(message), { exitCode: code });
    },
  };
  return { api, printed };
}

describe('Raw sampling DSP (process.ts)', () => {
  it('pitch +12 st doubles f0 within 1 cent using windowed-sinc band-limited resampling', () => {
    const sr = 48000;
    const src = makeSinePcm(sr, 0.5, 220, 1, 0.7);
    const pitched = resamplePitchPcm(src, 12);

    expect(pitched.channels[0].length).toBe(Math.round(src.channels[0].length / 2));

    const yin = computeYin(pitched.channels[0], sr);
    expect(yin.medianHz).not.toBeNull();
    expect(centsError(yin.medianHz!, 440)).toBeLessThan(1.0);
  });

  it('pitch -12 st halves f0 within 1 cent', () => {
    const sr = 48000;
    const src = makeSinePcm(sr, 0.4, 440, 1, 0.7);
    const pitched = resamplePitchPcm(src, -12);

    const yin = computeYin(pitched.channels[0], sr);
    expect(yin.medianHz).not.toBeNull();
    expect(centsError(yin.medianHz!, 220)).toBeLessThan(1.0);
  });

  it('WSOLA stretch 1.5x keeps f0 within 5 cents and scales duration within 1%', () => {
    const sr = 48000;
    const src = makeSinePcm(sr, 0.6, 261.6256, 2, 0.6);
    const stretched = wsolaStretchPcm(src, 1.5);

    const expectedLen = src.channels[0].length * 1.5;
    const durErrPct = (Math.abs(stretched.channels[0].length - expectedLen) / expectedLen) * 100;
    expect(durErrPct).toBeLessThan(1.0);

    const yin = computeYin(stretched.channels[0], sr);
    expect(yin.medianHz).not.toBeNull();
    expect(centsError(yin.medianHz!, 261.6256)).toBeLessThan(5.0);
  });

  it('WSOLA stretch 0.75x keeps f0 within 5 cents and scales duration within 1%', () => {
    const sr = 48000;
    const src = makeSinePcm(sr, 0.6, 330, 1, 0.6);
    const stretched = wsolaStretchPcm(src, 0.75);

    const expectedLen = src.channels[0].length * 0.75;
    const durErrPct = (Math.abs(stretched.channels[0].length - expectedLen) / expectedLen) * 100;
    expect(durErrPct).toBeLessThan(1.0);

    const yin = computeYin(stretched.channels[0], sr);
    expect(yin.medianHz).not.toBeNull();
    expect(centsError(yin.medianHz!, 330)).toBeLessThan(5.0);
  });

  it('applies processing chain in fixed order and is deterministic', () => {
    const sr = 48000;
    // Build stereo signal with 0.1s leading/trailing silence and asymmetric ramp
    const frames = sr; // 1.0s
    const chL = new Float32Array(frames);
    const chR = new Float32Array(frames);
    for (let i = Math.round(0.2 * sr); i < Math.round(0.8 * sr); i++) {
      const env = (i - 0.2 * sr) / (0.6 * sr); // ramps up 0..1
      const s = 0.25 * env * Math.sin((2 * Math.PI * 220 * i) / sr);
      chL[i] = s;
      chR[i] = s * 0.8;
    }
    const input = { sampleRate: sr, channels: [chL, chR] };

    const opts = {
      crop: { startSec: 0.1, endSec: 0.9 },
      trimSilenceDb: -50,
      reverse: true,
      pitchSemitones: 5,
      stretchRatio: 1.2,
      gainDb: -3,
      normalizeDbfs: -1,
      fadeInMs: 10,
      fadeOutMs: 15,
      mono: true,
    };

    const run1 = processPcm(input, opts);
    const run2 = processPcm(input, opts);

    expect(run1.ops.map((o) => o.op)).toEqual([
      'crop',
      'trim-silence',
      'reverse',
      'pitch',
      'stretch',
      'gain',
      'normalize',
      'fade-in',
      'fade-out',
      'mono',
    ]);
    expect(run1.pcm.channels).toHaveLength(1);
    // Fades force start & end to near 0
    expect(Math.abs(run1.pcm.channels[0][0])).toBeLessThan(1e-4);
    expect(Math.abs(run1.pcm.channels[0][run1.pcm.channels[0].length - 1])).toBeLessThan(1e-4);
    // Exact bit-for-bit determinism
    expect(Buffer.from(encodeWav(run1.pcm, '24'))).toEqual(Buffer.from(encodeWav(run2.pcm, '24')));
  });
});

describe('Raw sampling routes and CLI (crop, process, slice export, from-render)', () => {
  it('supports sample crop, deterministic process, and slice export with derivedFrom provenance', async () => {
    const dir = await makeTempDir();
    const { app, store } = await createServerApp({ workspaceDir: dir });
    await store.create('demo', 'Demo');

    // Import a 1.0s stereo 440Hz WAV
    const wavPath = path.join(dir, 'tone.wav');
    await fs.writeFile(wavPath, encodeWav(makeSinePcm(48000, 1.0, 440, 2, 0.4), '24'));
    const impRes = await app.request('http://localhost/api/projects/demo/samples', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: wavPath, name: 'Tone' }),
    });
    expect(impRes.status).toBe(201);
    const impJson = await impRes.json();
    const smp1 = impJson.sample;

    const { api, printed } = makeCliApi(app, 'demo');

    // 1. sample crop via CLI
    await libraryCli.nouns.sample.verbs.crop.run(
      { _: [smp1.id], flags: { sec: '0.10..0.60', name: 'Cropped Tone' } },
      api,
    );
    const cropOut = printed.at(-1)!.value as { sample: any };
    expect(cropOut.sample.id).toBe('smp2');
    expect(cropOut.sample.durationSec).toBeCloseTo(0.5, 3);
    expect(cropOut.sample.derivedFrom).toEqual({
      source: { sampleId: 'smp1' },
      ops: [{ op: 'crop', startSec: 0.1, endSec: 0.6 }],
    });

    // 2. sample process twice -> identical sha256 and reusedMedia
    await libraryCli.nouns.sample.verbs.process.run(
      { _: [smp1.id], flags: { reverse: true, pitch: '+5', normalize: '-2', mono: true, name: 'Proc A' } },
      api,
    );
    const procA = printed.at(-1)!.value as { sample: any; reusedMedia: boolean };
    expect(procA.sample.channels).toBe(1);
    expect(procA.sample.derivedFrom.source).toEqual({ sampleId: 'smp1' });
    expect(procA.sample.derivedFrom.ops.map((o: any) => o.op)).toEqual([
      'reverse',
      'pitch',
      'normalize',
      'mono',
    ]);

    await libraryCli.nouns.sample.verbs.process.run(
      { _: [smp1.id], flags: { reverse: true, pitch: '+5', normalize: '-2', mono: true, name: 'Proc B' } },
      api,
    );
    const procB = printed.at(-1)!.value as { sample: any; reusedMedia: boolean };
    expect(procB.sample.sha256).toBe(procA.sample.sha256);
    expect(procB.reusedMedia).toBe(true);

    // 3. slice add + slice export
    await api.ops([
      { op: 'slice.add', sampleId: smp1.id, name: 'First', startSec: 0.0, endSec: 0.25 },
      { op: 'slice.add', sampleId: smp1.id, name: 'Second', startSec: 0.5, endSec: 0.75 },
    ]);
    await libraryCli.nouns.slice.verbs.export.run(
      { _: [smp1.id], flags: { slices: 'slc1,slc2' } },
      api,
    );
    const expOut = printed.at(-1)!.value as { samples: any[] };
    expect(expOut.samples).toHaveLength(2);
    expect(expOut.samples[0].derivedFrom).toEqual({
      source: { sampleId: 'smp1', sliceId: 'slc1' },
      ops: [{ op: 'slice.export', startSec: 0, endSec: 0.25 }],
    });
    expect(expOut.samples[1].durationSec).toBeCloseTo(0.25, 3);
  });

  it('from-render cuts mix or named stem by bars and refuses missing render with one sentence', async () => {
    const dir = await makeTempDir();
    const { app, ctx, store } = await createServerApp({ workspaceDir: dir });
    await store.create('demo', 'Demo');
    // Project defaults to 120 bpm, 4/4 (1 bar = 2.0s)

    // Missing render -> 404 one sentence
    const missRes = await app.request('http://localhost/api/projects/demo/samples/from-render', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bars: '1..2' }),
    });
    expect(missRes.status).toBe(404);
    const missBody = await missRes.json();
    expect(missBody.error).toBe('render_not_found');
    expect(missBody.message).toMatch(/^[^\n]+$/);
    expect(missBody.message.toLowerCase()).toContain('aus render');

    // Write synthetic render contract files for revision 3 (2 bars = 4.0s at 120 BPM)
    const revDir = path.join(ctx.config.renderRoot, 'demo', '3');
    const stemsDir = path.join(revDir, 'stems');
    await fs.mkdir(stemsDir, { recursive: true });
    // Mix = 220 Hz, Bass stem = 110 Hz (short 2-bar render at 48kHz, keep tiny -> 1.0s at 240 BPM!)
    await store.applyOps('demo', {
      expectedRevision: 0,
      actor: { kind: 'agent' },
      ops: [{ op: 'project.set', bpm: 240, bars: 2 }],
    });
    // At 240 BPM 4/4: 1 bar = 4 beats = 1.0s; 2 bars = 2.0s
    const mixWav = encodeWav(makeSinePcm(48000, 2.0, 220, 2, 0.5), '24');
    const bassWav = encodeWav(makeSinePcm(48000, 2.0, 110, 2, 0.5), '24');
    await fs.writeFile(path.join(revDir, 'mix.wav'), mixWav);
    await fs.writeFile(path.join(stemsDir, 'bass.wav'), bassWav);
    const manifest = {
      schema: 'aus.render/1',
      project: 'demo',
      revision: 3,
      path: 'demo/3/mix.wav',
      durationSec: 2.0,
      sampleRate: 48000,
      bitDepth: 24,
      loudnessLufs: -14,
      peakDbfs: -6,
      stems: [{ name: 'bass', lane: 'lane1', path: 'demo/3/stems/bass.wav' }],
      renderedAt: new Date().toISOString(),
      sha256: 'deadbeef',
    };
    await fs.writeFile(path.join(revDir, 'render.json'), JSON.stringify(manifest));
    await fs.writeFile(path.join(ctx.config.renderRoot, 'demo', 'latest.json'), JSON.stringify(manifest));

    const { api, printed } = makeCliApi(app, 'demo');

    // Cut bar 1 (1..2 -> 1.0s) from mix
    await libraryCli.nouns.sample.verbs['from-render'].run(
      { _: [], flags: { bars: '1..2', name: 'Bar 1 Mix' } },
      api,
    );
    const mixCut = printed.at(-1)!.value as { sample: any };
    expect(mixCut.sample.durationSec).toBeCloseTo(1.0, 3);
    expect(mixCut.sample.derivedFrom.source).toEqual({ render: { revision: 3 } });
    const mixPcm = decodeWav(await fs.readFile(path.join(store.dir('demo'), mixCut.sample.file))).pcm;
    expect(centsError(computeYin(mixPcm.channels[0], 48000).medianHz!, 220)).toBeLessThan(3);

    // Cut bar 2 (2..3 -> 1.0s) from bass stem
    await libraryCli.nouns.sample.verbs['from-render'].run(
      { _: [], flags: { rev: '3', stem: 'bass', bars: '2..3', name: 'Bar 2 Bass' } },
      api,
    );
    const stemCut = printed.at(-1)!.value as { sample: any };
    expect(stemCut.sample.durationSec).toBeCloseTo(1.0, 3);
    expect(stemCut.sample.derivedFrom.source).toEqual({ render: { revision: 3, stem: 'bass' } });
    const stemPcm = decodeWav(await fs.readFile(path.join(store.dir('demo'), stemCut.sample.file))).pcm;
    expect(centsError(computeYin(stemPcm.channels[0], 48000).medianHz!, 110)).toBeLessThan(3);
  });
});
