import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerApp } from '../../../server/app';
import type { RenderManifest } from '../../shared/contract';
import { decodePngToRgba } from '../analysis/core/png';
import { encodeWav } from '../library/core/wav';
import perceptionCli from './cli.mjs';
import { createCanvas, drawText5x7, hasGlyph5x7 } from './core/canvas';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-look-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function countNonBgPixels(rgba: { width: number; height: number; data: Uint8ClampedArray }, y0: number, y1: number): number {
  const bgR = rgba.data[0];
  const bgG = rgba.data[1];
  const bgB = rgba.data[2];
  let count = 0;
  for (let y = y0; y < Math.min(y1, rgba.height); y++) {
    for (let x = 0; x < rgba.width; x++) {
      const o = (y * rgba.width + x) * 4;
      if (
        Math.abs(rgba.data[o] - bgR) > 8 ||
        Math.abs(rgba.data[o + 1] - bgG) > 8 ||
        Math.abs(rgba.data[o + 2] - bgB) > 8
      ) {
        count++;
      }
    }
  }
  return count;
}

describe('aus look arrangement|pattern|mix|sample — deterministic labelled PNGs', () => {
  it('serves a filtered pitch curve PNG', async () => {
    const dir = await makeTempDir();
    const { app, store } = await createServerApp({ workspaceDir: dir });
    await store.create('curves-demo');
    await store.applyOps('curves-demo', { expectedRevision: 0, actor: { kind: 'agent' }, ops: [
      { op: 'instrument.add', name: 'Lead', engine: 'subtractive' },
      { op: 'lane.add', name: 'Lead', kind: 'instrument', instrumentId: 'ins1' },
      { op: 'pattern.add', name: 'Glide', lengthBeats: 4, instrumentId: 'ins1' },
      { op: 'note.add', patternId: 'pat1', pitch: 60, startBeat: 0, durBeats: 2, velocity: 1, pitchExpression: '7*phase' },
      { op: 'clip.add', laneId: 'lane1', startBeat: 0, lengthBeats: 4, source: { kind: 'pattern', patternId: 'pat1' }, loop: false },
    ] });
    const response = await app.request('http://localhost/api/projects/curves-demo/look/curves', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ bars: '1..2', lanes: 'lane1', width: 320, height: 180, inline: true }),
    });
    expect(response.status).toBe(200);
    const result = await response.json() as { pngBase64: string; kind: string };
    expect(result.kind).toBe('curves');
    const image = decodePngToRgba(Buffer.from(result.pngBase64, 'base64'));
    expect([image.width, image.height]).toEqual([320, 180]);
  });
  it('writes deterministic labelled PNGs of requested dimensions under renderRoot/<slug>/images with revision in name', async () => {
    const dir = await makeTempDir();
    const { app, ctx, store } = await createServerApp({ workspaceDir: dir });
    await store.create('demo', 'Demo');

    // Import a short 0.5s sample
    const sr = 16000;
    const samplePcm = { sampleRate: sr, channels: [new Float32Array(sr / 2)] };
    for (let i = 0; i < sr / 2; i++) {
      samplePcm.channels[0][i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / sr);
    }
    const samplePath = path.join(dir, 'bell.wav');
    await fs.writeFile(samplePath, encodeWav(samplePcm, '24'));
    await app.request('http://localhost/api/projects/demo/samples', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: samplePath, name: 'Bell' }),
    });

    // Populate arrangement, sections, pattern, notes, and question
    await store.applyOps('demo', {
      expectedRevision: 1,
      actor: { kind: 'agent' },
      ops: [
        { op: 'project.set', bpm: 240, bars: 4 },
        { op: 'instrument.add', name: 'Lead', engine: 'subtractive' },
        { op: 'section.add', name: 'Intro', startBeat: 0, endBeat: 8 },
        { op: 'section.add', name: 'Drop', startBeat: 8, endBeat: 16 },
        { op: 'lane.add', name: 'Lead', kind: 'instrument', instrumentId: 'ins1' },
        { op: 'lane.add', name: 'Bell FX', kind: 'audio' },
        { op: 'pattern.add', name: 'Hook', instrumentId: 'ins1', lengthBeats: 8 },
        {
          op: 'note.add',
          patternId: 'pat1',
          notes: [
            { pitch: 60, startBeat: 0, durBeats: 1, velocity: 0.95 },
            { pitch: 64, startBeat: 1, durBeats: 1, velocity: 0.7 },
            { pitch: 67, startBeat: 2, durBeats: 2, velocity: 0.5 },
            { pitch: 72, startBeat: 4, durBeats: 3, velocity: 0.9 },
          ],
        },
        { op: 'clip.add', laneId: 'lane1', startBeat: 0, lengthBeats: 16, source: { kind: 'pattern', patternId: 'pat1' }, loop: true },
        { op: 'clip.add', laneId: 'lane2', startBeat: 8, lengthBeats: 8, source: { kind: 'sample', sampleId: 'smp1' }, loop: true },
      ],
    });
    await store.applyOps('demo', { expectedRevision: 2, actor: { kind: 'agent' }, ops: [{ op: 'ask.add', question: 'Check drop', context: {}, capturedStill: null, selection: { kind: 'time_range', startBeat: 8, endBeat: 12, startSec: 2, endSec: 3 } }] });
    const doc = await store.get('demo');
    expect(doc.revision).toBe(2);

    // Before render: look mix refuses cleanly with 404
    const missMix = await app.request('http://localhost/api/projects/demo/look/mix', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(missMix.status).toBe(404);

    // Write rendered mix + stem for revision 2 (4 bars @ 240 BPM = 4.0s at 16 kHz)
    const revDir = path.join(ctx.config.renderRoot, 'demo', '2');
    await fs.mkdir(path.join(revDir, 'stems'), { recursive: true });
    const mixPcm = { sampleRate: sr, channels: [new Float32Array(sr * 4), new Float32Array(sr * 4)] };
    for (let i = 0; i < sr * 4; i++) {
      const s = 0.4 * Math.sin((2 * Math.PI * 330 * i) / sr);
      mixPcm.channels[0][i] = s;
      mixPcm.channels[1][i] = s;
    }
    await fs.writeFile(path.join(revDir, 'mix.wav'), encodeWav(mixPcm, '24'));
    await fs.writeFile(path.join(revDir, 'stems', 'lead.wav'), encodeWav(mixPcm, '24'));
    const manifest: RenderManifest = {
      schema: 'aus.render/1',
      project: 'demo',
      revision: 2,
      path: 'demo/2/mix.wav',
      durationSec: 4.0,
      sampleRate: sr,
      bitDepth: 24,
      loudnessLufs: -12,
      peakDbfs: -8,
      stems: [{ name: 'lead', lane: 'lane1', path: 'demo/2/stems/lead.wav' }],
      renderedAt: new Date().toISOString(),
      sha256: 'abc',
    };
    await fs.writeFile(path.join(revDir, 'render.json'), JSON.stringify(manifest));
    await fs.writeFile(path.join(ctx.config.renderRoot, 'demo', 'latest.json'), JSON.stringify(manifest));

    const printed: Array<{ value: any; text: string }> = [];
    const cliApi = {
      project: 'demo',
      json: false,
      requireProject: () => 'demo',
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
      print(value: unknown, human?: string | (() => string)) {
        printed.push({ value, text: typeof human === 'function' ? human() : human ?? '' });
      },
      fail(msg: string): never {
        throw new Error(msg);
      },
    };

    const imagesDirAbs = path.join(ctx.config.renderRoot, 'demo', 'images');

    // 1. look arrangement (twice for byte-identical determinism)
    await perceptionCli.nouns.look.verbs.arrangement.run({ _: [], flags: { w: '640', h: '260' } }, cliApi);
    const arr1 = printed.at(-1)!.value;
    const arrBytes1 = await fs.readFile(arr1.absolutePath);
    await perceptionCli.nouns.look.verbs.arrangement.run({ _: [], flags: { w: '640', h: '260' } }, cliApi);
    const arr2 = printed.at(-1)!.value;
    const arrBytes2 = await fs.readFile(arr2.absolutePath);

    expect(arr1.absolutePath.startsWith(imagesDirAbs)).toBe(true);
    expect(path.basename(arr1.absolutePath)).toContain('r2');
    expect(arr1.sha256).toBe(arr2.sha256);
    expect(Buffer.compare(arrBytes1, arrBytes2)).toBe(0);
    const arrImg = decodePngToRgba(arrBytes1);
    expect(arrImg.width).toBe(640);
    expect(arrImg.height).toBe(260);
    // Labels rendered in header + section ribbon + bar ruler + lanes
    expect(countNonBgPixels(arrImg, 0, 56)).toBeGreaterThan(200);
    expect(countNonBgPixels(arrImg, 56, 260)).toBeGreaterThan(500);

    // 2. look pattern pat1
    await perceptionCli.nouns.look.verbs.pattern.run({ _: ['pat1'], flags: { w: '512', h: '240' } }, cliApi);
    const pat1 = printed.at(-1)!.value;
    const patBytes1 = await fs.readFile(pat1.absolutePath);
    await perceptionCli.nouns.look.verbs.pattern.run({ _: ['pat1'], flags: { w: '512', h: '240' } }, cliApi);
    const pat2 = printed.at(-1)!.value;
    expect(pat1.sha256).toBe(pat2.sha256);
    expect(path.basename(pat1.absolutePath)).toBe('pattern-pat1-r2.png');
    const patImg = decodePngToRgba(patBytes1);
    expect(patImg.width).toBe(512);
    expect(patImg.height).toBe(240);
    expect(countNonBgPixels(patImg, 38, 240)).toBeGreaterThan(500);

    // 3. look mix
    await perceptionCli.nouns.look.verbs.mix.run({ _: [], flags: { w: '640', h: '300' } }, cliApi);
    const mix1 = printed.at(-1)!.value;
    const mixBytes1 = await fs.readFile(mix1.absolutePath);
    await perceptionCli.nouns.look.verbs.mix.run({ _: [], flags: { w: '640', h: '300' } }, cliApi);
    const mix2 = printed.at(-1)!.value;
    expect(mix1.sha256).toBe(mix2.sha256);
    expect(path.basename(mix1.absolutePath)).toBe('mix-r2.spectrogram.png');
    const mixImg = decodePngToRgba(mixBytes1);
    expect(mixImg.width).toBe(640);
    expect(mixImg.height).toBe(300);

    // 4. look sample smp1
    await perceptionCli.nouns.look.verbs.sample.run({ _: ['smp1'], flags: { w: '400', h: '160' } }, cliApi);
    const smp1 = printed.at(-1)!.value;
    const specImg = decodePngToRgba(await fs.readFile(smp1.spectrogram.absolutePath));
    const waveImg = decodePngToRgba(await fs.readFile(smp1.waveform.absolutePath));
    expect(specImg.width).toBe(400);
    expect(specImg.height).toBe(160);
    expect(waveImg.width).toBe(400);
    expect(path.basename(smp1.spectrogram.absolutePath)).toBe('sample-smp1-r2.spectrogram.png');

    // Without --out, CLI human output prints absolute paths
    expect(printed.at(-1)!.text).toContain(smp1.spectrogram.absolutePath);
    expect(printed.at(-1)!.text).toContain(smp1.waveform.absolutePath);

    // 5. --out resolves against caller CWD, downloads bytes locally, and prints absolute paths
    const callerCwd = await makeTempDir();
    const cwdCliApi = { ...cliApi, cwd: callerCwd };

    await perceptionCli.nouns.look.verbs.arrangement.run(
      { _: [], flags: { w: '640', h: '260', out: './snaps/arr.png' } },
      cwdCliApi,
    );
    const arrOutExpected = path.resolve(callerCwd, 'snaps', 'arr.png');
    const arrOutEntry = printed.at(-1)!;
    expect(arrOutEntry.value.absolutePath).toBe(arrOutExpected);
    expect(arrOutEntry.text).toContain(arrOutExpected);
    expect(Buffer.compare(await fs.readFile(arrOutExpected), arrBytes1)).toBe(0);

    await perceptionCli.nouns.look.verbs.mix.run(
      { _: [], flags: { w: '640', h: '300', out: './snaps/mix.png' } },
      cwdCliApi,
    );
    const mixOutExpected = path.resolve(callerCwd, 'snaps', 'mix.png');
    expect(printed.at(-1)!.text).toContain(mixOutExpected);
    expect(Buffer.compare(await fs.readFile(mixOutExpected), mixBytes1)).toBe(0);

    await perceptionCli.nouns.look.verbs.sample.run(
      { _: ['smp1'], flags: { w: '400', h: '160', out: './snaps/smp1' } },
      cwdCliApi,
    );
    const smpSpecExpected = path.resolve(callerCwd, 'snaps', 'smp1.spectrogram.png');
    const smpWaveExpected = path.resolve(callerCwd, 'snaps', 'smp1.waveform.png');
    expect(printed.at(-1)!.text).toContain(smpSpecExpected);
    expect(printed.at(-1)!.text).toContain(smpWaveExpected);
    expect(decodePngToRgba(await fs.readFile(smpSpecExpected)).width).toBe(400);
    expect(decodePngToRgba(await fs.readFile(smpWaveExpected)).width).toBe(400);
  });

  it('bitmap font renders quotes and common punctuation without falling back to ?', () => {
    for (const ch of ['"', "'", '@', '%', '&', '*', ';', '<', '>', '~', '^', '$', '\\', '{', '}', '`']) {
      expect(hasGlyph5x7(ch), `expected glyph for "${ch}"`).toBe(true);
    }

    const quoted = createCanvas(120, 16, [0, 0, 0]);
    const question = createCanvas(120, 16, [0, 0, 0]);
    drawText5x7(quoted, 2, 4, '"Pluck Melody"', [255, 255, 255]);
    drawText5x7(question, 2, 4, '?Pluck Melody?', [255, 255, 255]);
    expect(Buffer.compare(Buffer.from(quoted.data), Buffer.from(question.data))).not.toBe(0);
  });

  it('draws automation as a thin curve over each lane in its hue in aus look arrangement (A20)', async () => {
    const dir = await makeTempDir();
    const { app, store } = await createServerApp({ workspaceDir: dir });
    await store.create('auto-look', 'Auto Look');
    await store.applyOps('auto-look', {
      expectedRevision: 0,
      actor: { kind: 'agent' },
      ops: [
        { op: 'project.set', bpm: 124, bars: 8 },
        { op: 'instrument.add', name: 'Synth', engine: 'subtractive' },
        { op: 'lane.add', name: 'Bass', kind: 'instrument', instrumentId: 'ins1' },
        { op: 'lane.add', name: 'Acid', kind: 'instrument', instrumentId: 'ins1' },
      ],
    });

    const beforeRes = await app.request('http://localhost/api/projects/auto-look/look/arrangement', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ width: 640, height: 240, inline: true }),
    });
    expect(beforeRes.status).toBe(200);
    const beforeJson = (await beforeRes.json()) as { pngBase64: string; sha256: string };
    const beforeRgba = decodePngToRgba(Buffer.from(beforeJson.pngBase64, 'base64'));

    await store.applyOps('auto-look', {
      expectedRevision: 1,
      actor: { kind: 'agent' },
      ops: [
        {
          op: 'auto.set',
          target: 'lane2',
          param: 'filter.cutoff',
          points: [
            { beat: 0, value: 180 },
            { beat: 32, value: 6000, curve: 'exp' },
          ],
        },
      ],
    });

    const afterRes1 = await app.request('http://localhost/api/projects/auto-look/look/arrangement', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ width: 640, height: 240, inline: true }),
    });
    const afterRes2 = await app.request('http://localhost/api/projects/auto-look/look/arrangement', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ width: 640, height: 240, inline: true }),
    });
    expect(afterRes1.status).toBe(200);
    const afterJson1 = (await afterRes1.json()) as { pngBase64: string; sha256: string };
    const afterJson2 = (await afterRes2.json()) as { pngBase64: string; sha256: string };
    expect(afterJson1.sha256).toBe(afterJson2.sha256);

    const afterRgba = decodePngToRgba(Buffer.from(afterJson1.pngBase64, 'base64'));
    // Count changed pixels inside lane2's timeline row (bottom half of 240px canvas, right of sidebar)
    let changedInLane2 = 0;
    for (let y = 148; y < 236; y++) {
      for (let x = 110; x < 630; x++) {
        const o = (y * 640 + x) * 4;
        if (
          beforeRgba.data[o] !== afterRgba.data[o] ||
          beforeRgba.data[o + 1] !== afterRgba.data[o + 1] ||
          beforeRgba.data[o + 2] !== afterRgba.data[o + 2]
        ) {
          changedInLane2++;
        }
      }
    }
    expect(changedInLane2).toBeGreaterThan(200);
  });
});
