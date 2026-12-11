import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as mediaJobs from './media-jobs';
import { createServerApp } from '../../../server/app';
import { resolveFfmpeg } from '../../../server/tools';
import { detectTransients } from './core/transients';
import { computePeaks, decodeWav, encodeWav } from './core/wav';

const execFileAsync = promisify(execFile);

function makeExtensibleWav(
  pcm: { sampleRate: number; channels: Float32Array[] },
  subFormat: 'pcm' | 'float',
  bitsPerSample: 16 | 24 | 32,
): Uint8Array {
  const numChannels = pcm.channels.length;
  const frameCount = pcm.channels[0]?.length ?? 0;
  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = frameCount * blockAlign;
  const fmtSize = 40;
  const buf = Buffer.alloc(12 + 8 + fmtSize + 8 + dataSize);

  let o = 0;
  buf.write('RIFF', o); o += 4;
  buf.writeUInt32LE(buf.length - 8, o); o += 4;
  buf.write('WAVE', o); o += 4;
  buf.write('fmt ', o); o += 4;
  buf.writeUInt32LE(fmtSize, o); o += 4;
  buf.writeUInt16LE(0xfffe, o); o += 2; // WAVE_FORMAT_EXTENSIBLE
  buf.writeUInt16LE(numChannels, o); o += 2;
  buf.writeUInt32LE(pcm.sampleRate, o); o += 4;
  buf.writeUInt32LE(pcm.sampleRate * blockAlign, o); o += 4;
  buf.writeUInt16LE(blockAlign, o); o += 2;
  buf.writeUInt16LE(bitsPerSample, o); o += 2;
  buf.writeUInt16LE(22, o); o += 2; // cbSize
  buf.writeUInt16LE(bitsPerSample, o); o += 2; // validBitsPerSample
  buf.writeUInt32LE(numChannels === 2 ? 3 : 4, o); o += 4; // dwChannelMask
  buf.writeUInt32LE(subFormat === 'float' ? 3 : 1, o); o += 4; // SubFormat tag
  buf.writeUInt32LE(0x00100000, o); o += 4;
  buf.writeUInt32LE(0xaa000080, o); o += 4;
  buf.writeUInt32LE(0x719b3800, o); o += 4;
  buf.write('data', o); o += 4;
  buf.writeUInt32LE(dataSize, o); o += 4;

  for (let i = 0; i < frameCount; i += 1) {
    for (let ch = 0; ch < numChannels; ch += 1) {
      const v = Math.max(-1, Math.min(1, pcm.channels[ch][i]));
      if (subFormat === 'float') {
        buf.writeFloatLE(v, o);
        o += 4;
      } else if (bitsPerSample === 16) {
        const q = Math.max(-32768, Math.min(32767, Math.round(v * 32768)));
        buf.writeInt16LE(q, o);
        o += 2;
      } else if (bitsPerSample === 24) {
        const q = Math.max(-8388608, Math.min(8388607, Math.round(v * 8388608)));
        buf[o] = q & 0xff;
        buf[o + 1] = (q >> 8) & 0xff;
        buf[o + 2] = (q >> 16) & 0xff;
        o += 3;
      } else {
        const q = Math.max(-2147483648, Math.min(2147483647, Math.round(v * 2147483648)));
        buf.writeInt32LE(q, o);
        o += 4;
      }
    }
  }
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-lib-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function makeSinePcm(sampleRate: number, durationSec: number, channels: number, freqHz = 440) {
  const frames = Math.round(sampleRate * durationSec);
  const chs: Float32Array[] = [];
  for (let c = 0; c < channels; c += 1) {
    const arr = new Float32Array(frames);
    for (let i = 0; i < frames; i += 1) {
      arr[i] = 0.5 * Math.sin((2 * Math.PI * freqHz * i) / sampleRate + c * 0.3);
    }
    chs.push(arr);
  }
  return { sampleRate, channels: chs };
}

function makeClickLoopPcm(sampleRate: number, durationSec: number, clickTimesSec: number[]) {
  const frames = Math.round(sampleRate * durationSec);
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  const decayFrames = Math.round(sampleRate * 0.025);

  for (const t of clickTimesSec) {
    const start = Math.round(t * sampleRate);
    for (let k = 0; k < decayFrames && start + k < frames; k += 1) {
      const env = Math.exp(-k / (sampleRate * 0.004));
      // Sharp broadband transient burst (deterministic sum of sines)
      const sig =
        0.9 *
        env *
        (0.5 * Math.sin((2 * Math.PI * 180 * k) / sampleRate + 0.5) +
          0.3 * Math.sin((2 * Math.PI * 1400 * k) / sampleRate + 1.1) +
          0.2 * Math.cos((2 * Math.PI * 4200 * k) / sampleRate));
      left[start + k] += sig;
      right[start + k] += sig;
    }
  }
  return { sampleRate, channels: [left, right] };
}

describe('WAV codec and peaks', () => {
  it.each(['16', '24', '32', '32f'] as const)(
    'round-trips %s-bit stereo WAV with accurate sampleRate, channels, and amplitude',
    (bitDepth) => {
      const src = makeSinePcm(48000, 0.25, 2, 440);
      const encoded = encodeWav(src, bitDepth);
      const decoded = decodeWav(encoded);

      expect(decoded.sampleRate).toBe(48000);
      expect(decoded.channels).toBe(2);
      expect(decoded.durationSec).toBeCloseTo(0.25, 5);
      expect(decoded.pcm.channels[0].length).toBe(12000);

      let maxErr = 0;
      for (let i = 0; i < 200; i += 1) {
        const err = Math.abs(decoded.pcm.channels[0][i] - src.channels[0][i]);
        if (err > maxErr) maxErr = err;
      }
      expect(maxErr).toBeLessThan(bitDepth === '16' ? 1e-3 : 1e-5);
    },
  );

  it('computes min/max peaks per pixel bucket', () => {
    const src = makeSinePcm(48000, 0.1, 1, 220);
    const peaks = computePeaks(src, 100);
    expect(peaks).toHaveLength(100);
    const maxPeak = Math.max(...peaks.map((p) => p[1]));
    const minPeak = Math.min(...peaks.map((p) => p[0]));
    expect(maxPeak).toBeGreaterThan(0.45);
    expect(minPeak).toBeLessThan(-0.45);
  });
});

describe('transient detector', () => {
  it('detects a 4-click loop (0, 0.5, 1.0, 1.5 s) within 5 ms of each click', () => {
    const clicks = [0, 0.5, 1.0, 1.5];
    const pcm = makeClickLoopPcm(48000, 2.0, clicks);
    const onsets = detectTransients(pcm, { sensitivity: 0.5, minGapSec: 0.08 });
    expect(onsets).toHaveLength(4);
    for (let i = 0; i < clicks.length; i += 1) {
      expect(Math.abs(onsets[i] - clicks[i])).toBeLessThanOrEqual(0.005);
    }
  });

  it('returns empty array on silence', () => {
    const silent = { sampleRate: 48000, channels: [new Float32Array(48000)] };
    expect(detectTransients(silent)).toEqual([]);
  });
});

describe('library domain routes, ops, and library.pcm service', () => {
  it('imports WAV (content-addressed reuse), streams HTTP Range, computes peaks, runs slice.auto, and serves library.pcm', async () => {
    const dir = await makeTempDir();
    const { app, ctx, store } = await createServerApp({ workspaceDir: dir });

    await store.create('beats', 'Beats');

    // Write a 48kHz stereo 24-bit 4-click loop to a temp WAV file
    const clickTimes = [0, 0.5, 1.0, 1.5];
    const pcm = makeClickLoopPcm(48000, 2.0, clickTimes);
    const wavBytes = encodeWav(pcm, '24');
    const expectedSha = crypto.createHash('sha256').update(wavBytes).digest('hex');
    const wavPath = path.join(dir, 'four-clicks.wav');
    await fs.writeFile(wavPath, wavBytes);

    // Import via JSON { path }
    const import1 = await app.request('/api/projects/beats/samples', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: wavPath }),
    });
    expect(import1.status).toBe(201);
    const body1 = (await import1.json()) as any;
    expect(body1.sample.id).toBe('smp1');
    expect(body1.sample.sampleRate).toBe(48000);
    expect(body1.sample.channels).toBe(2);
    expect(body1.sample.durationSec).toBeCloseTo(2.0, 5);
    expect(body1.sample.sha256).toBe(expectedSha);
    expect(body1.sample.file).toBe(`media/${expectedSha.slice(0, 12)}.wav`);
    expect(body1.reusedMedia).toBe(false);

    // Re-importing same bytes reuses the same media file
    const import2 = await app.request('/api/projects/beats/samples', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: wavPath, name: 'four-clicks-copy.wav' }),
    });
    expect(import2.status).toBe(201);
    const body2 = (await import2.json()) as any;
    expect(body2.sample.id).toBe('smp2');
    expect(body2.sample.file).toBe(body1.sample.file);
    expect(body2.reusedMedia).toBe(true);

    // HTTP Range audio endpoint
    const rangeRes = await app.request('/api/projects/beats/samples/smp1/audio', {
      headers: { Range: 'bytes=0-43' },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get('content-range')).toBe(`bytes 0-43/${wavBytes.byteLength}`);
    const rangeChunk = new Uint8Array(await rangeRes.arrayBuffer());
    expect(rangeChunk.byteLength).toBe(44);
    expect(Buffer.from(rangeChunk.slice(0, 4)).toString('ascii')).toBe('RIFF');

    // Peaks endpoint
    const jobs = vi.spyOn(mediaJobs, 'runMediaWorker');
    const [peaksRes, concurrentPeaks] = await Promise.all([
      app.request('/api/projects/beats/samples/smp1/peaks?px=128'),
      app.request('/api/projects/beats/samples/smp1/peaks?px=128'),
    ]);
    expect(concurrentPeaks.status).toBe(200);
    expect(jobs.mock.calls.filter(([job]) => (job as { kind?: string }).kind === 'peaks')).toHaveLength(1);
    jobs.mockRestore();
    const cachePath = path.join(store.dir('beats'), 'cache', 'analysis', `${expectedSha}-peaks.json`);
    expect(JSON.parse(await fs.readFile(cachePath, 'utf8')).levels).toHaveLength(10);
    expect(peaksRes.status, await peaksRes.clone().text()).toBe(200);
    const peaksBody = (await peaksRes.json()) as any;
    expect(peaksBody.peaks).toHaveLength(128);

    // slice.auto op creates 4 slices within 5 ms of clicks
    const autoRes = await app.request('/api/projects/beats/ops', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: body2.revision,
        actor: { kind: 'agent' },
        ops: [{ op: 'slice.auto', sampleId: 'smp1', sensitivity: 0.5, minGapSec: 0.08 }],
      }),
    });
    expect(autoRes.status).toBe(200);
    const doc = await store.get('beats');
    const smp1 = doc.samples.find((s) => s.id === 'smp1')!;
    expect(smp1.slices).toHaveLength(4);
    for (let i = 0; i < 4; i += 1) {
      expect(Math.abs(smp1.slices[i].startSec - clickTimes[i])).toBeLessThanOrEqual(0.005);
    }

    // library.pcm service returns full sample and individual slice
    const fullPcm = await ctx.services['library.pcm']!('beats', 'smp1');
    expect(fullPcm.sampleRate).toBe(48000);
    expect(fullPcm.channels).toHaveLength(2);
    expect(fullPcm.channels[0].length).toBe(96000);
    fullPcm.channels[0][0] = 42;
    const freshPcm = await ctx.services['library.pcm']!('beats', 'smp1');
    expect(freshPcm.channels[0][0]).not.toBe(42);

    const slicePcmData = await ctx.services['library.pcm']!('beats', 'smp1', smp1.slices[1].id);
    expect(slicePcmData.channels[0].length).toBeGreaterThan(20000);
    expect(slicePcmData.channels[0].length).toBeLessThan(26000);

    // Non-WAV without ffmpeg returns unsupported_format naming WAV
    const fakeMp3 = path.join(dir, 'clip.mp3');
    await fs.writeFile(fakeMp3, Buffer.from('not-a-wav-file'));
    const noFfmpegApp = await createServerApp({
      config: { ...ctx.config, ffmpegPath: path.join(dir, 'nonexistent-ffmpeg') },
    });
    const badFormatRes = await noFfmpegApp.app.request('/api/projects/beats/samples', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: fakeMp3 }),
    });
    expect(badFormatRes.status).toBe(400);
    const badFormatBody = (await badFormatRes.json()) as any;
    expect(badFormatBody.error).toBe('unsupported_format');
    expect(badFormatBody.message).toMatch(/WAV/);
  });

  it.each([
    { subFormat: 'pcm' as const, bits: 16 as const, tol: 1e-3 },
    { subFormat: 'pcm' as const, bits: 24 as const, tol: 1e-5 },
    { subFormat: 'pcm' as const, bits: 32 as const, tol: 1e-5 },
    { subFormat: 'float' as const, bits: 32 as const, tol: 1e-5 },
  ])(
    'decodes and imports WAVE_FORMAT_EXTENSIBLE ($subFormat, $bits-bit) WAVs accurately',
    async ({ subFormat, bits, tol }) => {
      const dir = await makeTempDir();
      const { app, store } = await createServerApp({ workspaceDir: dir });
      await store.create('ext', 'Extensible');

      const src = makeSinePcm(48000, 0.2, 2, 440);
      const extWav = makeExtensibleWav(src, subFormat, bits);

      const decoded = decodeWav(extWav);
      expect(decoded.sampleRate).toBe(48000);
      expect(decoded.channels).toBe(2);
      expect(decoded.bitDepth).toBe(bits);
      expect(decoded.durationSec).toBeCloseTo(0.2, 5);
      let maxErr = 0;
      for (let i = 0; i < 400; i += 1) {
        const err = Math.abs(decoded.pcm.channels[0][i] - src.channels[0][i]);
        if (err > maxErr) maxErr = err;
      }
      expect(maxErr).toBeLessThan(tol);

      const filePath = path.join(dir, `ext-${subFormat}-${bits}.wav`);
      await fs.writeFile(filePath, extWav);
      const res = await app.request('/api/projects/ext/samples', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: filePath }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as any;
      expect(body.sample.channels).toBe(2);
      expect(body.sample.sampleRate).toBe(48000);
      expect(body.sample.durationSec).toBeCloseTo(0.2, 4);
    },
  );

  it('round-trip imports a .ogg file through ffmpeg when ffmpeg is available', async () => {
    const dir = await makeTempDir();
    const { app, ctx, store } = await createServerApp({ workspaceDir: dir });
    const ffmpegPath = await resolveFfmpeg(ctx.config);
    if (!ffmpegPath) {
      // Skipped cleanly when ffmpeg is absent
      return;
    }

    await store.create('oggproj', 'OGG Project');
    const srcWav = path.join(dir, 'src.wav');
    const oggPath = path.join(dir, 'tone.ogg');
    await fs.writeFile(srcWav, encodeWav(makeSinePcm(44100, 0.4, 2, 440), '16'));
    await execFileAsync(
      ffmpegPath,
      ['-y', '-i', srcWav, '-c:a', 'libvorbis', '-q:a', '4', oggPath],
      { windowsHide: true, timeout: 30_000 },
    );

    const res = await app.request('/api/projects/oggproj/samples', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: oggPath, name: 'Vorbis Tone' }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as any;
    expect(body.sample.id).toBe('smp1');
    expect(body.sample.name).toBe('Vorbis Tone');
    expect(body.sample.channels).toBe(2);
    expect(body.sample.durationSec).toBeGreaterThan(0.35);

    const pcm = await ctx.services['library.pcm']!('oggproj', 'smp1');
    const peak = pcm.channels[0].reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    expect(peak).toBeGreaterThan(0.3);
  });
});

describe('POST /projects/:slug/samples/import-inbox (canonical inbox boundary)', () => {
  it('imports a WAV inside workspace .domios-inbox (absolute & relative) and deletes the inbox copy', async () => {
    const dir = await makeTempDir();
    const { app, store } = await createServerApp({ workspaceDir: dir });
    await store.create('drop-proj', 'Drop Project');

    const inboxDir = path.join(dir, '.domios-inbox');
    await fs.mkdir(path.join(inboxDir, 'drop-1'), { recursive: true });

    const wavBytes = encodeWav(makeSinePcm(48000, 0.25, 2, 440), '24');
    const expectedSha = crypto.createHash('sha256').update(wavBytes).digest('hex');

    // 1. Absolute path inside workspace .domios-inbox
    const absCopy = path.join(inboxDir, 'drop-1', 'u1-kick.wav');
    await fs.writeFile(absCopy, wavBytes);

    const res1 = await app.request('/api/projects/drop-proj/samples/import-inbox', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: absCopy, name: 'kick.wav' }),
    });
    expect(res1.status).toBe(201);
    const body1 = (await res1.json()) as any;
    expect(body1.sample.id).toBe('smp1');
    expect(body1.sample.name).toBe('kick.wav');
    expect(body1.sample.sha256).toBe(expectedSha);
    expect(body1.sample.file).toBe(`media/${expectedSha.slice(0, 12)}.wav`);

    // Inbox copy must be deleted after successful import
    await expect(fs.access(absCopy)).rejects.toThrow();

    // 2. Relative path inside .domios-inbox (e.g. host delivers ".domios-inbox/drop-2/snare.wav")
    await fs.mkdir(path.join(inboxDir, 'drop-2'), { recursive: true });
    const relCopy = path.join(inboxDir, 'drop-2', 'snare.wav');
    await fs.writeFile(relCopy, wavBytes);

    const res2 = await app.request('/api/projects/drop-proj/samples/import-inbox', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: '.domios-inbox/drop-2/snare.wav', name: 'snare.wav' }),
    });
    expect(res2.status).toBe(201);
    const body2 = (await res2.json()) as any;
    expect(body2.sample.id).toBe('smp2');
    expect(body2.sample.name).toBe('snare.wav');
    expect(body2.reusedMedia).toBe(true);
    await expect(fs.access(relCopy)).rejects.toThrow();
  });

  it('imports a WAV inside DOMIOS_APP_DIR .domios-inbox and deletes the inbox copy', async () => {
    const wsDir = await makeTempDir();
    const appDir = await makeTempDir();
    const prevAppDir = process.env.DOMIOS_APP_DIR;
    process.env.DOMIOS_APP_DIR = appDir;
    try {
      const { app, store } = await createServerApp({ workspaceDir: wsDir });
      await store.create('app-drop', 'App Drop');

      const appInbox = path.join(appDir, '.domios-inbox');
      await fs.mkdir(appInbox, { recursive: true });
      const dropped = path.join(appInbox, 'hat.wav');
      await fs.writeFile(dropped, encodeWav(makeSinePcm(48000, 0.15, 1, 880), '16'));

      const res = await app.request('/api/projects/app-drop/samples/import-inbox', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: dropped, name: 'Closed Hat.wav' }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as any;
      expect(body.sample.name).toBe('Closed Hat.wav');
      await expect(fs.access(dropped)).rejects.toThrow();
    } finally {
      if (prevAppDir === undefined) delete process.env.DOMIOS_APP_DIR;
      else process.env.DOMIOS_APP_DIR = prevAppDir;
    }
  });

  it('imports a compressed .ogg from .domios-inbox via ffmpeg and deletes the inbox copy', async () => {
    const dir = await makeTempDir();
    const { app, ctx, store } = await createServerApp({ workspaceDir: dir });
    const ffmpegPath = await resolveFfmpeg(ctx.config);
    if (!ffmpegPath) return;

    await store.create('ogg-inbox', 'OGG Inbox');
    const inboxDir = path.join(dir, '.domios-inbox');
    await fs.mkdir(inboxDir, { recursive: true });

    const srcWav = path.join(dir, 'src-tone.wav');
    const inboxOgg = path.join(inboxDir, 'drop-ogg-1.ogg');
    await fs.writeFile(srcWav, encodeWav(makeSinePcm(44100, 0.3, 2, 440), '16'));
    await execFileAsync(
      ffmpegPath,
      ['-y', '-i', srcWav, '-c:a', 'libvorbis', '-q:a', '4', inboxOgg],
      { windowsHide: true, timeout: 30_000 },
    );

    const res = await app.request('/api/projects/ogg-inbox/samples/import-inbox', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: inboxOgg, name: 'Warm OGG.ogg' }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as any;
    expect(body.sample.name).toBe('Warm OGG.ogg');
    expect(body.sample.channels).toBe(2);
    await expect(fs.access(inboxOgg)).rejects.toThrow();
  });

  it('refuses paths outside .domios-inbox, traversal segments, and symlink escapes with path_not_allowed', async () => {
    const dir = await makeTempDir();
    const outsideDir = await makeTempDir();
    const { app, store } = await createServerApp({ workspaceDir: dir });
    await store.create('sec-proj', 'Security Project');

    const inboxDir = path.join(dir, '.domios-inbox');
    await fs.mkdir(inboxDir, { recursive: true });

    const wavBytes = encodeWav(makeSinePcm(48000, 0.1, 1, 440), '16');
    const wsFile = path.join(dir, 'outside-in-ws.wav');
    const externalFile = path.join(outsideDir, 'secret.wav');
    await fs.writeFile(wsFile, wavBytes);
    await fs.writeFile(externalFile, wavBytes);

    // 1. Absolute path in workspace root (outside .domios-inbox)
    const rOutsideWs = await app.request('/api/projects/sec-proj/samples/import-inbox', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: wsFile, name: 'outside-in-ws.wav' }),
    });
    expect(rOutsideWs.status).toBe(403);
    expect(((await rOutsideWs.json()) as any).error).toBe('path_not_allowed');

    // 2. Absolute path outside workspace completely
    const rExternal = await app.request('/api/projects/sec-proj/samples/import-inbox', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: externalFile, name: 'secret.wav' }),
    });
    expect(rExternal.status).toBe(403);
    expect(((await rExternal.json()) as any).error).toBe('path_not_allowed');

    // 3. Relative and absolute traversal attempts
    for (const badPath of [
      '../outside-in-ws.wav',
      '.domios-inbox/../outside-in-ws.wav',
      path.join(inboxDir, '..', 'outside-in-ws.wav'),
    ]) {
      const rTrav = await app.request('/api/projects/sec-proj/samples/import-inbox', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: badPath, name: 'escape.wav' }),
      });
      expect(rTrav.status).toBe(403);
      expect(((await rTrav.json()) as any).error).toBe('path_not_allowed');
    }

    // 4. Directory symlink / junction inside .domios-inbox pointing outside
    const escapeDirLink = path.join(inboxDir, 'escape-dir');
    await fs.symlink(outsideDir, escapeDirLink, process.platform === 'win32' ? 'junction' : 'dir');
    const rDirSymlink = await app.request('/api/projects/sec-proj/samples/import-inbox', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: path.join(escapeDirLink, 'secret.wav'), name: 'secret.wav' }),
    });
    expect(rDirSymlink.status).toBe(403);
    expect(((await rDirSymlink.json()) as any).error).toBe('path_not_allowed');

    // Also test relative path through the symlinked dir
    const rDirSymlinkRel = await app.request('/api/projects/sec-proj/samples/import-inbox', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: '.domios-inbox/escape-dir/secret.wav', name: 'secret.wav' }),
    });
    expect(rDirSymlinkRel.status).toBe(403);
    expect(((await rDirSymlinkRel.json()) as any).error).toBe('path_not_allowed');

    // 5. File symlink inside .domios-inbox pointing outside (when permitted by OS)
    const fileLink = path.join(inboxDir, 'escape-file.wav');
    let fileSymlinkCreated = false;
    try {
      await fs.symlink(externalFile, fileLink, 'file');
      fileSymlinkCreated = true;
    } catch {
      // Unprivileged Windows accounts may block file symlinks; junction above already proved symlink escape.
    }
    if (fileSymlinkCreated) {
      const rFileSymlink = await app.request('/api/projects/sec-proj/samples/import-inbox', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: fileLink, name: 'escape-file.wav' }),
      });
      expect(rFileSymlink.status).toBe(403);
      expect(((await rFileSymlink.json()) as any).error).toBe('path_not_allowed');
    }

    // Outside files must still exist untouched and project must still have 0 samples
    await expect(fs.access(wsFile)).resolves.toBeUndefined();
    await expect(fs.access(externalFile)).resolves.toBeUndefined();
    const doc = await store.get('sec-proj');
    expect(doc.samples).toHaveLength(0);
  });
});
