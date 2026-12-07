import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerApp } from '../../../server/app';
import { runCli } from '../../cli/main.mjs';
import { isAnalysisText } from '../analysis/core/analysis-text';
import { readRenderMeasurement, writeRenderMeasurement } from '../analysis/core/render-measurement';
import { measurementKey } from '../analysis/core/render-metrics';
import type { SpectralFeatures } from '../analysis/core/types';
import type { LoudnessResult } from '../render/core/loudness';
import { encodeWav, slicePcm } from '../library/core/wav';
import type { Pcm } from '../../shared/contract';
import type { BarLyricEntry } from '../synth/core/phonemes';
import { buildTrackSheetData } from '../perception/core/describe';
import { writeContractRender, writeContractStems, writeSavedSnapshot } from '../render/core/contract-writer';
import { composeListen, measureListenWindow, formatListenText, type ListenContext } from './core/listen';

function analyseListen(params:ListenContext & {targetPcm:Pcm;stems:Array<{name:string;laneId:string;laneName?:string;pcm:Pcm;lyrics?:BarLyricEntry[]}>}) {
  const window=(pcm:Pcm) => params.rangeSec ? slicePcm(pcm,params.rangeSec.startSec,params.rangeSec.endSec) : pcm;
  const target=measureListenWindow(window(params.targetPcm));
  const stems=params.stems.map(stem=>({...stem,...measureListenWindow(window(stem.pcm))}));
  return composeListen({...params,loudness:target.loudness,measurement:target.measurement,stems});
}

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-review-test-'));
  tempDirs.push(dir);
  return dir;
}

function makeSinePcm(freqHz: number, durationSec: number, amp = 0.5, sampleRate = 48000) {
  const frames = Math.round(durationSec * sampleRate);
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    const v = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amp;
    left[i] = v;
    right[i] = v;
  }
  return { sampleRate, channels: [left, right] };
}

function sumPcm(a: { sampleRate: number; channels: Float32Array[] }, b: { sampleRate: number; channels: Float32Array[] }) {
  const frames = Math.max(a.channels[0].length, b.channels[0].length);
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    left[i] = Math.max(-1, Math.min(1, (a.channels[0][i] ?? 0) + (b.channels[0][i] ?? 0)));
    right[i] = Math.max(-1, Math.min(1, (a.channels[1][i] ?? 0) + (b.channels[1][i] ?? 0)));
  }
  return { sampleRate: a.sampleRate, channels: [left, right] };
}

async function startInProcessBackend() {
  const workspaceDir = await makeTempDir();
  const { app, ctx } = await createServerApp({ workspaceDir });
  let server!: ReturnType<typeof serve>;
  const port = await new Promise<number>((resolve) => {
    server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, (info) => {
      resolve(info.port);
    });
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  return { workspaceDir, app, ctx, baseUrl };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('review core: analyseListen and formatListenText', () => {
  it('detects per-lane LUFS/peak, octave bands, clipping, and masking hints (overlap <= 3 dB) as read-only @aus-analysis 1 text', () => {
    // Two stems both prominent in the 250-500 Hz band (~330 Hz) at similar amplitude -> triggers masking hint!
    const stemBass = makeSinePcm(330, 1.0, 0.35);
    const stemPad = makeSinePcm(350, 1.0, 0.32);
    // A third stem clipping hard at full scale
    const stemLead = makeSinePcm(1200, 1.0, 1.0);
    const mix = sumPcm(sumPcm(stemBass, stemPad), stemLead);

    const res = analyseListen({
      project: 'demo',
      revision: 4,
      target: 'mix:rev4',
      bars: '1..2',
      targetPcm: mix,
      stems: [
        { name: 'bass', laneId: 'lane1', pcm: stemBass },
        { name: 'pad', laneId: 'lane2', pcm: stemPad },
        { name: 'lead', laneId: 'lane3', pcm: stemLead },
      ],
    });

    expect(res.lanes).toHaveLength(3);
    expect(res.bands).toHaveLength(9);
    expect(res.clipping.clipping).toBe(true);
    expect(res.lanes.find((l) => l.stem === 'lead')?.clipping).toBe(true);
    expect(res.lanes.find((l) => l.stem === 'bass')?.clipping).toBe(false);
    // Per-lane level in the window: a sine's RMS sits 3.01 dB under its peak.
    const bass = res.lanes.find((l) => l.stem === 'bass')!;
    expect(bass.peakDbfs).toBeCloseTo(20 * Math.log10(0.35), 1);
    expect(bass.rmsDbfs).toBeCloseTo(20 * Math.log10(0.35 / Math.SQRT2), 1);
    expect(formatListenText(res, 'standard')).toContain(`lane1 bass lufs=${bass.loudnessLufs.toFixed(1)}LUFS peak=${bass.peakDbfs.toFixed(1)}dBFS rms=${bass.rmsDbfs.toFixed(1)}dBFS`);
    expect(formatListenText(res, 'summary')).toContain(`bass=${bass.loudnessLufs.toFixed(1)}LUFS/pk${bass.peakDbfs.toFixed(1)}/rms${bass.rmsDbfs.toFixed(1)}dBFS`);

    // Masking hint detected between bass and pad in 250-500 Hz band
    expect(
      res.masking.some(
        (m) => m.band === '250-500' && m.stems.includes('bass') && m.stems.includes('pad') && m.diffDb <= 3,
      ),
    ).toBe(true);

    const text = formatListenText(res, 'standard');
    expect(text.startsWith('@aus-analysis 1\n')).toBe(true);
    expect(isAnalysisText(text)).toBe(true);
    expect(text).toContain('loudness:');
    expect(text).toContain('bands:');
    expect(text).toContain('lanes:');
    expect(text).toContain('lane1 bass');
    expect(text).toContain('masking:');
    expect(text).toContain('250-500');
  });

  it('prints # tail=<sec>s (export and render include the release tail) when render extends past musical bars', () => {
    const mix = makeSinePcm(440, 2.0, 0.3);
    const res = analyseListen({
      project: 'demo',
      revision: 3,
      target: 'mix:rev3',
      bars: '1..3',
      tailSec: 1.44,
      targetPcm: mix,
      stems: [],
    });
    expect(res.tailSec).toBeCloseTo(1.44, 2);
    const text = formatListenText(res, 'standard');
    expect(text).toContain('# tail=1.44s (export and render include the release tail)');
  });
});

describe('aus listen per-lane levels', () => {
  it('builds missing stems once so a stemless autosave render still reports per-lane peak and RMS for the bars', async () => {
    const { ctx, baseUrl } = await startInProcessBackend();
    await ctx.store.create('lanes', 'Lanes');
    const { revision } = await ctx.store.applyOps('lanes', { expectedRevision: 0, actor: { kind: 'agent' }, ops: [{ op: 'lane.add', name: 'Bass', kind: 'audio' }] });
    await writeSavedSnapshot(ctx.store.dir('lanes'), await ctx.store.get('lanes'), 'test');
    // Bar 1 (0-2 s at 120 BPM) is quiet, bar 2 is loud.
    const quiet = makeSinePcm(110, 4.0, 0.05), loud = makeSinePcm(110, 4.0, 0.6);
    const bassPcm = { ...quiet, channels: quiet.channels.map((channel, c) => Float32Array.from(channel, (v, i) => (i < 96000 ? v : loud.channels[c][i]))) };
    const base = { renderRoot: ctx.config.renderRoot, projectDir: ctx.store.dir('lanes'), slug: 'lanes', revision };
    await writeContractRender({ ...base, sampleRate: 48000, bitDepth: 24, output: { mix: encodeWav(bassPcm, '24'), stems: [], durationSec: 4.0, loudnessLufs: -20, peakDbfs: -4.4 } });
    let builds = 0;
    ctx.services['render.ensureStems'] = async (slug, rev) => {
      builds++;
      return writeContractStems({ ...base, slug, revision: rev, output: { mix: new Uint8Array(), stems: [{ name: 'bass', lane: 'lane1', wav: encodeWav(bassPcm, '24') }], durationSec: 4.0, loudnessLufs: -20, peakDbfs: -4.4 } });
    };
    const listen = async (bars: string) => (await (await fetch(`${baseUrl}/api/projects/lanes/listen?bars=${bars}&format=json`)).json()) as { lanes: Array<{ laneId: string; peakDbfs: number; rmsDbfs: number }> };
    const first = await listen('1..2'), second = await listen('2..3');
    expect(builds).toBe(1);
    expect(first.lanes[0]).toMatchObject({ laneId: 'lane1', peakDbfs: expect.closeTo(20 * Math.log10(0.05), 1), rmsDbfs: expect.closeTo(20 * Math.log10(0.05 / Math.SQRT2), 1) });
    expect(second.lanes[0]).toMatchObject({ peakDbfs: expect.closeTo(20 * Math.log10(0.6), 1), rmsDbfs: expect.closeTo(20 * Math.log10(0.6 / Math.SQRT2), 1) });
  });
});

describe('review HTTP + CLI integration (stems Range/traversal, ask.add tags, aus listen, aus cue)', () => {
  it('serves stems with HTTP Range and refuses path traversal; persists ask.add tags; runs aus listen and aus cue', async () => {
    const { ctx, baseUrl } = await startInProcessBackend();

    // Create project with two lanes
    await ctx.store.create('demo', 'Demo Song');
    const opRes = await ctx.store.applyOps('demo', {
      expectedRevision: 0,
      actor: { kind: 'agent', label: 'Composer' },
      ops: [
        { op: 'lane.add', name: 'Bass', kind: 'audio' },
        { op: 'lane.add', name: 'Pad', kind: 'audio' },
      ],
    });

    // Verify ask.add accepts and persists optional tags
    const cmtRes = await ctx.store.applyOps('demo', {
      expectedRevision: opRes.revision,
      actor: { kind: 'owner' },
      ops: [
        {
          op: 'ask.add',
          question: 'Too muddy in the low mids',
          context: {}, capturedStill: null,
          selection: { kind: 'time_range', startBeat: 0, endBeat: 8, startSec: 0, endSec: 4 },
          tags: ['too-busy', 'mix'],
        },
      ],
    });
    const doc = await ctx.store.get('demo');
    expect(((await ctx.store.getAsks('demo'))[0] as { tags?: string[] }).tags).toEqual(['too-busy', 'mix']);

    // Write a deterministic contract render for this revision (4 seconds = 2 bars at 120 bpm 4/4)
    const bassPcm = makeSinePcm(330, 4.0, 0.35);
    const padPcm = makeSinePcm(350, 4.0, 0.32);
    const mixPcm = sumPcm(bassPcm, padPcm);
    const bassWav = encodeWav(bassPcm, '24');
    const padWav = encodeWav(padPcm, '24');
    const mixWav = encodeWav(mixPcm, '24');

    await writeSavedSnapshot(ctx.store.dir('demo'), doc, 'test');
    const manifest = await writeContractRender({
      renderRoot: ctx.config.renderRoot,
      slug: 'demo',
      revision: cmtRes.revision,
      sampleRate: 48000,
      bitDepth: 24,
      output: {
        mix: mixWav,
        stems: [
          { name: 'bass', lane: 'lane1', wav: bassWav },
          { name: 'pad', lane: 'lane2', wav: padWav },
        ],
        durationSec: 4.0,
        loudnessLufs: -14.0,
        peakDbfs: -3.5,
      },
    });

    // The same render window's stored features and loudness feed describe, listen, and master.
    const described=await fetch(`${baseUrl}/api/projects/demo/describe.json?bars=1..2`);
    expect(described.status).toBe(200);
    const renderDir=path.join(ctx.config.renderRoot,'demo',String(cmtRes.revision));
    const identity={projectDir:ctx.store.dir('demo'),renderDir,renderSha:manifest.sha256};
    const featureKey=measurementKey('features','mix',0,96000,48000);
    const features=await readRenderMeasurement<SpectralFeatures>({...identity,key:featureKey});
    expect(features).toBeDefined();
    await writeRenderMeasurement({...identity,key:featureKey},{...features!,centroidHz:777});
    const stemFeatureKey=measurementKey('features','stem:lane1',0,96000,48000);
    const stemFeatures=await readRenderMeasurement<SpectralFeatures>({...identity,key:stemFeatureKey});
    expect(stemFeatures).toBeDefined();
    const bands=stemFeatures!.octaveBands.map((band,index)=>index ? band : {...band,db:-17});
    await writeRenderMeasurement({...identity,key:stemFeatureKey},{...stemFeatures!,octaveBands:bands});
    const reused=await fetch(`${baseUrl}/api/projects/demo/listen?bars=1..2&format=json`);
    expect(reused.status).toBe(200);
    const reusedBody=await reused.json() as {summary:{centroidHz:number};lanes:Array<{laneId:string;bands:Array<{db:number}>}>};
    expect(reusedBody.summary.centroidHz).toBe(777);
    expect(reusedBody.lanes.find(lane=>lane.laneId==='lane1')?.bands[0].db).toBe(-17);
    const loudKey=measurementKey('loudness','mix',0,96000,48000);
    const loudness=await readRenderMeasurement<LoudnessResult>({...identity,key:loudKey});
    expect(loudness).toBeDefined();
    await writeRenderMeasurement({...identity,key:loudKey},{...loudness!,loudnessLufs:-13.321});
    const master=await fetch(`${baseUrl}/api/projects/demo/master/analyze`,{
      method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({bars:'1..2'}),
    });
    expect(master.status).toBe(200);
    expect((await master.json() as {sections:Array<{lufs:number}>}).sections[0].lufs).toBe(-13.321);

    const absentListen=await fetch(`${baseUrl}/api/projects/demo/listen?stem=missing&format=json`);
    expect(absentListen.status).toBe(404);
    const reservedName=await fetch(`${baseUrl}/api/projects/demo/listen?stem=mix&format=json`);
    expect(reservedName.status).toBe(404);

    // 1. Stems route: full 200, Range 206, out-of-range 416, and traversal refusal 400
    const fullStemRes = await fetch(`${baseUrl}/api/projects/demo/renders/${cmtRes.revision}/stems/bass.wav`);
    expect(fullStemRes.status).toBe(200);
    expect(fullStemRes.headers.get('accept-ranges')).toBe('bytes');
    const fullBytes = new Uint8Array(await fullStemRes.arrayBuffer());
    expect(fullBytes.byteLength).toBe(44 + (bassWav.byteLength - 44) * 2 / 3);
    expect(new DataView(fullBytes.buffer).getUint16(34, true)).toBe(16);

    const rangeStemRes = await fetch(`${baseUrl}/api/projects/demo/renders/${cmtRes.revision}/stems/bass.wav`, {
      headers: { Range: 'bytes=0-43' },
    });
    expect(rangeStemRes.status).toBe(206);
    expect(rangeStemRes.headers.get('content-range')).toBe(`bytes 0-43/${fullBytes.byteLength}`);
    expect((await rangeStemRes.arrayBuffer()).byteLength).toBe(44);

    const badRangeRes = await fetch(`${baseUrl}/api/projects/demo/renders/${cmtRes.revision}/stems/bass.wav`, {
      headers: { Range: `bytes=${fullBytes.byteLength + 10}-${fullBytes.byteLength + 20}` },
    });
    expect(badRangeRes.status).toBe(416);

    for (const badPath of ['..%2Fmix.wav', '..%5Cmix.wav', 'nested/bass.wav', '..bass.wav', 'bass.txt']) {
      const travRes = await fetch(`${baseUrl}/api/projects/demo/renders/${cmtRes.revision}/stems/${badPath}`);
      expect(travRes.status, `Traversal "${badPath}" must be refused with 400`).toBe(400);
    }

    // 2. Renders listing route returns our rendered revision
    const rendersRes = await fetch(`${baseUrl}/api/projects/demo/renders`);
    expect(rendersRes.status).toBe(200);
    const rendersJson = (await rendersRes.json()) as { renders: Array<{ revision: number }> };
    expect(rendersJson.renders.map((r) => r.revision)).toEqual([cmtRes.revision]);

    // 3. CLI `aus listen` returns @aus-analysis 1 text with per-lane LUFS/peak, bands, clipping, and masking
    const stdoutBuf: string[] = [];
    const stderrBuf: string[] = [];
    const listenCode = await runCli(['listen', '--project', 'demo', '--bars', '1..2'], {
      env: { ...process.env, AUS_URL: baseUrl },
      stdout: { write: (s: string) => stdoutBuf.push(s) },
      stderr: { write: (s: string) => stderrBuf.push(s) },
    });
    expect(listenCode, stderrBuf.join('')).toBe(0);
    const listenText = stdoutBuf.join('');
    expect(listenText.startsWith('@aus-analysis 1\n')).toBe(true);
    expect(listenText).toContain('lane1 bass');
    expect(listenText).toContain('lane2 pad');
    expect(listenText).toContain('bands:');
    expect(listenText).toContain('masking:');
    expect(listenText).toContain('250-500');

    // Also test `aus listen --stem bass --detail summary`
    stdoutBuf.length = 0;
    stderrBuf.length = 0;
    const stemListenCode = await runCli(['listen', '--project', 'demo', '--stem', 'bass', '--detail', 'summary'], {
      env: { ...process.env, AUS_URL: baseUrl },
      stdout: { write: (s: string) => stdoutBuf.push(s) },
      stderr: { write: (s: string) => stderrBuf.push(s) },
    });
    expect(stemListenCode, stderrBuf.join('')).toBe(0);
    expect(stdoutBuf.join('')).toContain('@sound stem:bass:');

    // 4. CLI `aus cue --bars 5..9 --loop --note "Check chorus"` posts to `--handle cue`
    const stubDir = await makeTempDir();
    const logFile = path.join(stubDir, 'domios-cue.jsonl');
    const stubScript = path.join(stubDir, 'domios-stub.mjs');
    await fs.writeFile(
      stubScript,
      `import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
if (args[0] === 'app' && args[1] === 'list') {
  console.log(JSON.stringify([{ app_id: 'app_audio_99', slug: 'audio-studio', serve_url: ${JSON.stringify(baseUrl)} }]));
} else if (args[0] === 'app' && args[1] === 'post') {
  console.log(JSON.stringify({ ok: true }));
}
`,
      'utf8',
    );
    const isWin = process.platform === 'win32';
    const wrapperPath = path.join(stubDir, isWin ? 'domios.cmd' : 'domios');
    if (isWin) {
      await fs.writeFile(wrapperPath, `@echo off\r\n"${process.execPath}" "${stubScript}" %*\r\n`, 'utf8');
    } else {
      await fs.writeFile(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${stubScript}" "$@"\n`, { mode: 0o755 });
    }

    const cueOut: string[] = [];
    const cueErr: string[] = [];
    const envWithStub = {
      ...process.env,
      AUS_URL: baseUrl,
      PATH: `${stubDir}${path.delimiter}${process.env.PATH ?? ''}`,
    };
    const cueCode = await runCli(
      ['cue', '--project', 'demo', '--bars', '5..9', '--loop', '--note', 'Check chorus', '--json'],
      {
        env: envWithStub,
        stdout: { write: (s: string) => cueOut.push(s) },
        stderr: { write: (s: string) => cueErr.push(s) },
      },
    );
    expect(cueCode, cueErr.join('')).toBe(0);
    const cueParsed = JSON.parse(cueOut.join(''));
    expect(cueParsed.ok).toBe(true);
    expect(cueParsed.handle).toBe('cue');
    expect(cueParsed.payload).toEqual({
      startBeat: 16,
      endBeat: 32,
      loop: true,
      note: 'Check chorus',
      project: 'demo',
    });

    const domiosCalls = (await fs.readFile(logFile, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(domiosCalls[1].slice(0, 5)).toEqual(['app', 'post', 'app_audio_99', '--handle', 'cue']);
  });

  it('agrees with aus describe on masking for the same render (both < 3.0 dB overlap and exact 3.0 dB boundary)', async () => {
    const { ctx, baseUrl } = await startInProcessBackend();
    await ctx.store.create('maskchk', 'Masking Check');
    const opRes = await ctx.store.applyOps('maskchk', {
      expectedRevision: 0,
      actor: { kind: 'agent' },
      ops: [
        { op: 'project.set', bpm: 120, bars: 2 },
        { op: 'lane.add', name: 'Pad', kind: 'audio' },
        { op: 'lane.add', name: 'Pluck', kind: 'audio' },
      ],
    });
    const doc = await ctx.store.get('maskchk');
    await writeSavedSnapshot(ctx.store.dir('maskchk'), doc, 'test');

    // Helper to write a render for two 330 Hz / 350 Hz stems separated by `diffDbTarget` dB
    const writeRenderForDiff = async (rev: number, diffDbTarget: number) => {
      const ampA = 0.4;
      const ampB = ampA * Math.pow(10, -diffDbTarget / 20);
      const padPcm = makeSinePcm(330, 4.0, ampA);
      const pluckPcm = makeSinePcm(350, 4.0, ampB);
      const mixPcm = sumPcm(padPcm, pluckPcm);
      await writeContractRender({
        renderRoot: ctx.config.renderRoot,
        slug: 'maskchk',
        revision: rev,
        sampleRate: 48000,
        bitDepth: 24,
        output: {
          mix: encodeWav(mixPcm, '24'),
          stems: [
            { name: 'pad', lane: 'lane1', wav: encodeWav(padPcm, '24') },
            { name: 'pluck', lane: 'lane2', wav: encodeWav(pluckPcm, '24') },
          ],
          durationSec: 4.0,
          loudnessLufs: -15.0,
          peakDbfs: -3.0,
        },
      });
      return { padPcm, pluckPcm, mixPcm };
    };

    const runBoth = async (barsFlag?: string) => {
      const dOut: string[] = [];
      const dErr: string[] = [];
      const dArgs = ['describe', '--project', 'maskchk', '--json', ...(barsFlag ? ['--bars', barsFlag] : [])];
      const dCode = await runCli(dArgs, {
        env: { ...process.env, AUS_URL: baseUrl },
        stdout: { write: (s: string) => dOut.push(s) },
        stderr: { write: (s: string) => dErr.push(s) },
      });
      expect(dCode, dErr.join('')).toBe(0);

      const lOut: string[] = [];
      const lErr: string[] = [];
      const lArgs = ['listen', '--project', 'maskchk', '--json', ...(barsFlag ? ['--bars', barsFlag] : [])];
      const lCode = await runCli(lArgs, {
        env: { ...process.env, AUS_URL: baseUrl },
        stdout: { write: (s: string) => lOut.push(s) },
        stderr: { write: (s: string) => lErr.push(s) },
      });
      expect(lCode, lErr.join('')).toBe(0);

      return {
        describe: JSON.parse(dOut.join('')) as { findings: Array<{ kind: string; detail: string; where: string }> },
        listen: JSON.parse(lOut.join('')) as { masking: Array<{ band: string; diffDb: number; laneIds: [string, string] }> },
      };
    };

    // Case 1: 1.5 dB difference (< 3.0 dB) -> BOTH report masking in 250-500 Hz with identical diffDb
    await writeRenderForDiff(opRes.revision, 1.5);
    const closeRes = await runBoth('1..3');
    const descCloseMask = closeRes.describe.findings.filter((f) => f.kind === 'masking');
    expect(descCloseMask).toHaveLength(1);
    expect(closeRes.listen.masking).toHaveLength(1);
    expect(closeRes.listen.masking[0].band).toBe('250-500');
    expect(closeRes.listen.masking[0].diffDb).toBeLessThan(3.0);
    expect(descCloseMask[0].detail).toBe(`250-500Hz Δ${closeRes.listen.masking[0].diffDb.toFixed(1)}dB`);

    // Case 2: exact 3.0 dB boundary -> NEITHER reports masking (rule is strictly < 3.0 dB)
    await writeRenderForDiff(opRes.revision + 1, 3.0);
    const edgeRes = await runBoth('1..3');
    const descEdgeMask = edgeRes.describe.findings.filter((f) => f.kind === 'masking');
    expect(descEdgeMask).toHaveLength(0);
    expect(edgeRes.listen.masking).toHaveLength(0);

    // Direct unit check on buildTrackSheetData vs analyseListen
    const { padPcm, pluckPcm, mixPcm } = await writeRenderForDiff(opRes.revision, 2.2);
    const sheet = buildTrackSheetData(doc, {
      render: {
        manifest: {
          schema: 'aus.render/1',
          project: 'maskchk',
          revision: opRes.revision,
          path: 'maskchk/1/mix.wav',
          durationSec: 4.0,
          sampleRate: 48000,
          bitDepth: 24,
          loudnessLufs: -15,
          peakDbfs: -3,
          stems: [
            { name: 'pad', lane: 'lane1', path: 'maskchk/1/stems/pad.wav' },
            { name: 'pluck', lane: 'lane2', path: 'maskchk/1/stems/pluck.wav' },
          ],
          renderedAt: new Date().toISOString(),
          sha256: 'abc',
        },
        mixPcm,
        stemPcms: new Map([
          ['lane1', padPcm],
          ['pad', padPcm],
          ['lane2', pluckPcm],
          ['pluck', pluckPcm],
        ]),
      },
    });
    const listen = analyseListen({
      project: 'maskchk',
      revision: opRes.revision,
      target: 'mix:rev1',
      targetPcm: mixPcm,
      stems: [
        { name: 'pad', laneId: 'lane1', pcm: padPcm },
        { name: 'pluck', laneId: 'lane2', pcm: pluckPcm },
      ],
    });
    expect(sheet.findings.filter((f) => f.kind === 'masking')).toHaveLength(listen.masking.length);
  });

  it('prints compact automation summaries in aus listen output (A20)', () => {
    const pcm = makeSinePcm(440, 0.5, 0.3);
    const res = analyseListen({
      project: 'acid',
      revision: 3,
      target: 'mix:rev3',
      targetPcm: pcm,
      stems: [{ name: 'acid', laneId: 'lane2', pcm }],
      automation: ['lane2 filter.cutoff 180→6000Hz bars 1–9 exp'],
    });

    const stdText = formatListenText(res, 'standard');
    expect(stdText).toContain('auto:\n  lane2 filter.cutoff 180→6000Hz bars 1–9 exp');

    const sumText = formatListenText(res, 'summary');
    expect(sumText).toContain('auto: lane2 filter.cutoff 180→6000Hz bars 1–9 exp');
  });
});
