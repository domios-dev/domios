import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer } from './index.mjs';
import { probeMediaFile, runCommandCapture } from './media.mjs';
import { captureHtmlSceneFrames } from './capture.mjs';
import {
  buildAspectFramingFilters,
  buildDiagonalClayRevealFilter,
  buildLoudnormFilter,
  buildReelsBlurredFillFilter,
} from './exporter.mjs';
import { createComfyUiWorkflowAdapter } from './adapters/comfyui-workflow.mjs';
import { createHttpJobQueueAdapter } from './adapters/http-job-queue.mjs';

function openSseCollector(origin) {
  const events = [];
  const waiters = [];
  const controller = new AbortController();

  const readyPromise = (async () => {
    const res = await fetch(`${origin}/api/events`, {
      signal: controller.signal,
      headers: { Accept: 'text/event-stream' },
    });
    if (!res.ok || !res.body) {
      throw new Error(`SSE connection failed: HTTP ${res.status}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    // Background read loop
    void (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() || '';
          for (const frame of frames) {
            const dataLines = frame
              .split('\n')
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).trim());
            if (dataLines.length === 0) continue;
            try {
              const parsed = JSON.parse(dataLines.join('\n'));
              events.push(parsed);
              for (let i = waiters.length - 1; i >= 0; i--) {
                if (waiters[i].predicate(parsed)) {
                  const w = waiters.splice(i, 1)[0];
                  clearTimeout(w.timer);
                  w.resolve(parsed);
                }
              }
            } catch {
              // ignore non-JSON frame
            }
          }
        }
      } catch {
        // stream aborted on close
      }
    })();
  })();

  const waitFor = (predicate, timeoutMs = 15_000) => {
    const existing = events.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for SSE event after ${timeoutMs}ms (received ${events.length} events)`));
      }, timeoutMs);
      waiters.push({ predicate, resolve, timer });
    });
  };

  const close = () => {
    controller.abort();
    for (const w of waiters.splice(0)) {
      clearTimeout(w.timer);
    }
  };

  return { readyPromise, events, waitFor, close };
}

function rawHttpGet(origin, rawPath) {
  return new Promise((resolve, reject) => {
    const url = new URL(origin);
    const req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: rawPath,
        method: 'GET',
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function hasFaststartMoovBeforeMdat(mp4Path) {
  const buf = await fsp.readFile(mp4Path);
  let offset = 0;
  let moovOffset = -1;
  let mdatOffset = -1;
  while (offset + 8 <= buf.length) {
    let size = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    if (size === 1 && offset + 16 <= buf.length) {
      size = Number(buf.readBigUInt64BE(offset + 8));
    } else if (size === 0) {
      size = buf.length - offset;
    }
    if (type === 'moov' && moovOffset < 0) moovOffset = offset;
    if (type === 'mdat' && mdatOffset < 0) mdatOffset = offset;
    if (size < 8) break;
    offset += size;
  }
  return moovOffset >= 0 && mdatOffset >= 0 && moovOffset < mdatOffset;
}

describe('Managed App Backend (server/*)', () => {
  let tempRoot;
  let srv;
  let sampleVideoPath;

  beforeAll(async () => {
    tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'domios-video-studio-test-'));
    await fsp.mkdir(path.join(tempRoot, 'fixtures'), { recursive: true });
    sampleVideoPath = path.join(tempRoot, 'fixtures', 'sample-clip.mp4');

    // Generate a tiny real 1.5s 1280x720 H.264 + AAC test clip using host ffmpeg
    const gen = await runCommandCapture(
      'ffmpeg',
      [
        '-y',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=1280x720:rate=30:duration=1.5',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=48000:duration=1.5',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '128k',
        '-movflags',
        '+faststart',
        sampleVideoPath,
      ],
      { timeoutMs: 30_000 },
    );
    if (gen.exitCode !== 0) {
      throw new Error(`Failed to synthesize test video: ${gen.stderr}`);
    }

    srv = await startServer({
      host: '127.0.0.1',
      port: 0,
      workspaceDir: tempRoot,
      projectsDir: path.join(tempRoot, 'projects'),
      appId: 'test-app-id',
      keepaliveMs: 2000,
    });
  }, 60_000);

  afterAll(async () => {
    if (srv) {
      await srv.close();
    }
    if (tempRoot) {
      await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('binds strictly to 127.0.0.1, serves /api/health with ffmpeg 7.1.1, and rejects unsafe bindings & path traversal', async () => {
    expect(srv.host).toBe('127.0.0.1');
    expect(srv.port).toBeGreaterThan(0);

    // Non-loopback host and Domios port 7685 must be refused
    await expect(startServer({ host: '0.0.0.0', port: 0, workspaceDir: tempRoot })).rejects.toThrow(/non-loopback/i);
    await expect(startServer({ host: '127.0.0.1', port: 7685, workspaceDir: tempRoot })).rejects.toThrow(/7685/);

    const healthRes = await fetch(`${srv.origin}/api/health`);
    expect(healthRes.status).toBe(200);
    const health = await healthRes.json();
    expect(health.ok).toBe(true);
    expect(health.appId).toBe('test-app-id');
    expect(health.workspace).toBe(path.resolve(tempRoot));
    expect(health.ffmpeg.available).toBe(true);
    expect(health.ffmpeg.version).toMatch(/^7\.1/);
    expect(health.ffmpegVersion).toMatch(/^7\.1/);
    expect(health.ffprobe.available).toBe(true);
    expect(health.browser.available).toBe(true);

    // Path traversal probes must be rejected with 400 or 403
    const traversalPaths = [
      '/api/projects/../package.json',
      '/api/projects/%2e%2e/package.json',
      '/api/projects/demo/renders/../../package.json',
      '/api/projects/demo/scenes/hero/../../../package.json',
    ];
    for (const badPath of traversalPaths) {
      const resp = await rawHttpGet(srv.origin, badPath);
      expect([400, 403]).toContain(resp.status);
    }
  });

  it('persists projects atomically to projects/<slug>/project.json and reloads identically across server restart', async () => {
    const createRes = await fetch(`${srv.origin}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug: 'persist-demo',
        title: 'Persistence Demo Film',
        description: 'Verifies atomic writes and reload across restart',
        fps: 30,
        aspectRatio: '16:9',
        theme: 'dark',
      }),
    });
    expect(createRes.status).toBe(201);
    const created = await createRes.json();
    expect(created.ok).toBe(true);
    expect(created.project.metadata.slug).toBe('persist-demo');

    // Update project with captions & revision check
    const updatedProject = structuredClone(created.project);
    updatedProject.metadata.title = 'Persistence Demo Film v2';
    updatedProject.captions.tracks[0].cues = [
      { id: 'cue_1', startSec: 0.1, endSec: 1.2, text: 'Survives restarts cleanly.' },
    ];

    const putRes = await fetch(`${srv.origin}/api/projects/persist-demo`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: updatedProject, expectedRevision: 0 }),
    });
    expect(putRes.status).toBe(200);
    const saved = await putRes.json();
    expect(saved.ok).toBe(true);
    expect(saved.revision).toBe(1);

    // Stale revision must return 409 Conflict
    const staleRes = await fetch(`${srv.origin}/api/projects/persist-demo`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: updatedProject, expectedRevision: 0 }),
    });
    expect(staleRes.status).toBe(409);

    // Verify file exists atomically on disk
    const projectJsonPath = path.join(tempRoot, 'projects', 'persist-demo', 'project.json');
    const diskJson = JSON.parse(await fsp.readFile(projectJsonPath, 'utf8'));
    expect(diskJson.metadata.title).toBe('Persistence Demo Film v2');

    // Restart server cleanly on a new ephemeral port and verify identical reload
    await srv.close();
    srv = await startServer({
      host: '127.0.0.1',
      port: 0,
      workspaceDir: tempRoot,
      projectsDir: path.join(tempRoot, 'projects'),
      appId: 'test-app-id',
      keepaliveMs: 2000,
    });

    const listRes = await fetch(`${srv.origin}/api/projects`);
    const listData = await listRes.json();
    expect(listData.projects.some((p) => p.slug === 'persist-demo')).toBe(true);

    const getRes = await fetch(`${srv.origin}/api/projects/persist-demo`);
    expect(getRes.status).toBe(200);
    const reloaded = await getRes.json();
    expect(reloaded).toEqual(saved.project);

    // Delete project cleanly
    const delRes = await fetch(`${srv.origin}/api/projects/persist-demo`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    const afterDel = await fetch(`${srv.origin}/api/projects/persist-demo`);
    expect(afterDel.status).toBe(404);
  });

  it('handles media upload/import, ffprobe metadata, HTTP 206 Range streaming, thumbnails, and waveforms', async () => {
    await fetch(`${srv.origin}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'media-demo', title: 'Media Demo' }),
    });

    // Reject importing paths outside workspace root
    const badImport = await fetch(`${srv.origin}/api/projects/media-demo/media/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourcePath: '../../etc/passwd' }),
    });
    expect([400, 403]).toContain(badImport.status);

    // Upload real MP4 via multipart/form-data
    const mp4Bytes = await fsp.readFile(sampleVideoPath);
    const form = new FormData();
    form.append('file', new Blob([mp4Bytes], { type: 'video/mp4' }), 'sample-clip.mp4');

    const uploadRes = await fetch(`${srv.origin}/api/projects/media-demo/media/upload`, {
      method: 'POST',
      body: form,
    });
    expect(uploadRes.status).toBe(201);
    const { asset } = await uploadRes.json();
    expect(asset.kind).toBe('video');
    expect(asset.width).toBe(1280);
    expect(asset.height).toBe(720);
    expect(asset.hasAudio).toBe(true);
    expect(asset.codecVideo).toBe('h264');
    expect(asset.codecAudio).toBe('aac');

    // Probe endpoint
    const probeRes = await fetch(`${srv.origin}/api/projects/media-demo/media/${asset.id}/probe`);
    expect(probeRes.status).toBe(200);
    const probeData = await probeRes.json();
    expect(probeData.width).toBe(1280);
    expect(probeData.height).toBe(720);
    expect(probeData.hasAudio).toBe(true);
    expect(probeData.durationSec).toBeGreaterThan(1.0);

    // HTTP 206 Partial Content Range streaming
    const rangeRes = await fetch(`${srv.origin}/api/projects/media-demo/media/${asset.id}/stream`, {
      headers: { Range: 'bytes=0-1023' },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get('accept-ranges')).toBe('bytes');
    expect(rangeRes.headers.get('content-range')).toBe(`bytes 0-1023/${mp4Bytes.length}`);
    expect(rangeRes.headers.get('content-length')).toBe('1024');
    const sliceBuf = Buffer.from(await rangeRes.arrayBuffer());
    expect(sliceBuf.length).toBe(1024);
    expect(sliceBuf.equals(mp4Bytes.subarray(0, 1024))).toBe(true);

    // Out-of-bounds range must return 416
    const badRange = await fetch(`${srv.origin}/api/projects/media-demo/media/${asset.id}/stream`, {
      headers: { Range: `bytes=${mp4Bytes.length + 100}-` },
    });
    expect(badRange.status).toBe(416);

    // Thumbnail JPEG
    const thumbRes = await fetch(`${srv.origin}/api/projects/media-demo/media/${asset.id}/thumb`);
    expect(thumbRes.status).toBe(200);
    expect(thumbRes.headers.get('content-type')).toContain('image/jpeg');
    const thumbBytes = Buffer.from(await thumbRes.arrayBuffer());
    expect(thumbBytes[0]).toBe(0xff);
    expect(thumbBytes[1]).toBe(0xd8);

    // Audio waveform peaks JSON
    const waveRes = await fetch(`${srv.origin}/api/projects/media-demo/media/${asset.id}/waveform`);
    expect(waveRes.status).toBe(200);
    const waveData = await waveRes.json();
    expect(waveData.mediaId).toBe(asset.id);
    expect(Array.isArray(waveData.peaks)).toBe(true);
    expect(waveData.peaks.length).toBeGreaterThan(10);
    expect(Math.max(...waveData.peaks)).toBeGreaterThan(0.1);
  }, 60_000);

  it('supports ClipStatus PATCH & timeline_sync set_clip_status with SSE, rejects removed /board & board_update, and strips legacy productionBoard', async () => {
    const createRes = await fetch(`${srv.origin}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'events-demo', title: 'Events & Clip Status Demo' }),
    });
    expect(createRes.status).toBe(201);
    const { project } = await createRes.json();
    expect('productionBoard' in project).toBe(false);

    // Seed a clip in the project
    const withClip = structuredClone(project);
    withClip.timeline.clips.push({
      id: 'clip_status_1',
      trackId: 'trk_video_1',
      mediaId: null,
      name: 'Intro Shot',
      startSec: 0,
      durationSec: 4,
      inSec: 0,
      outSec: 4,
      playbackRate: 1,
      volume: 1,
      muted: false,
    });
    const seedRes = await fetch(`${srv.origin}/api/projects/events-demo`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: withClip }),
    });
    expect(seedRes.status).toBe(200);

    // Removed /board routes must return 404
    expect((await fetch(`${srv.origin}/api/projects/events-demo/board`)).status).toBe(404);
    expect(
      (
        await fetch(`${srv.origin}/api/projects/events-demo/board/update`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ op: 'upsert_card', card: { id: 'shot-1' } }),
        })
      ).status,
    ).toBe(404);

    // board_update handle must be rejected with 400
    const badHandleRes = await fetch(`${srv.origin}/api/projects/events-demo/handles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        handle: 'board_update',
        payload: { projectSlug: 'events-demo', op: 'upsert_card', card: { id: 'shot-1' } },
      }),
    });
    expect(badHandleRes.status).toBe(400);

    const sse = openSseCollector(srv.origin);
    await sse.readyPromise;

    try {
      // 1. PATCH /api/projects/:slug/clips/:clipId/status cycles in_progress -> in_review -> done -> null
      for (const nextStatus of ['in_progress', 'in_review', 'done', null]) {
        const evtPromise = sse.waitFor(
          (e) =>
            e.type === 'timeline_synced' &&
            e.projectSlug === 'events-demo' &&
            e.op === 'set_clip_status' &&
            e.clipId === 'clip_status_1' &&
            e.status === nextStatus,
        );
        const patchRes = await fetch(
          `${srv.origin}/api/projects/events-demo/clips/clip_status_1/status`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ status: nextStatus }),
          },
        );
        expect(patchRes.status).toBe(200);
        const patchJson = await patchRes.json();
        expect(patchJson.ok).toBe(true);
        expect(patchJson.status).toBe(nextStatus);

        const evt = await evtPromise;
        expect(evt.clipId).toBe('clip_status_1');
        expect(evt.status).toBe(nextStatus);

        // Verify persistence on reload from disk
        const reloaded = await (await fetch(`${srv.origin}/api/projects/events-demo`)).json();
        const reloadedClip = reloaded.timeline.clips.find((c) => c.id === 'clip_status_1');
        if (nextStatus === null) {
          expect(reloadedClip.status).toBeUndefined();
        } else {
          expect(reloadedClip.status).toBe(nextStatus);
        }
      }

      // Invalid status returns 400; unknown clip or project returns 404
      const invalidStatusRes = await fetch(
        `${srv.origin}/api/projects/events-demo/clips/clip_status_1/status`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'bogus_status' }),
        },
      );
      expect(invalidStatusRes.status).toBe(400);

      const unknownClipRes = await fetch(
        `${srv.origin}/api/projects/events-demo/clips/missing_clip/status`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'done' }),
        },
      );
      expect(unknownClipRes.status).toBe(404);

      const unknownProjRes = await fetch(
        `${srv.origin}/api/projects/no-such-project/clips/clip_status_1/status`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'done' }),
        },
      );
      expect(unknownProjRes.status).toBe(404);

      // 2. Open handle: timeline_sync set_clip_status updates clip status live
      const handleStatusEvtPromise = sse.waitFor(
        (e) =>
          e.type === 'timeline_synced' &&
          e.projectSlug === 'events-demo' &&
          e.op === 'set_clip_status' &&
          e.clipId === 'clip_status_1' &&
          e.status === 'in_review',
      );
      const hStatusRes = await fetch(`${srv.origin}/api/projects/events-demo/handles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          handle: 'timeline_sync',
          payload: {
            projectSlug: 'events-demo',
            op: 'set_clip_status',
            clipId: 'clip_status_1',
            status: 'in_review',
          },
        }),
      });
      expect(hStatusRes.status).toBe(200);
      const hStatusEvt = await handleStatusEvtPromise;
      expect(hStatusEvt.status).toBe('in_review');

      const afterHandleReload = await (await fetch(`${srv.origin}/api/projects/events-demo`)).json();
      expect(afterHandleReload.timeline.clips.find((c) => c.id === 'clip_status_1')?.status).toBe('in_review');

      // 3. Open handle: scene_register
      const sceneEvtPromise = sse.waitFor((e) => e.type === 'scene_registered' && e.projectSlug === 'events-demo');
      const hSceneRes = await fetch(`${srv.origin}/api/projects/events-demo/handles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          handle: 'scene_register',
          payload: {
            projectSlug: 'events-demo',
            scene: {
              id: 'hero-orbit',
              name: 'Hero Orbit Scene',
              kind: 'webgl-three-scene',
              entry: 'scenes/hero-orbit/index.html',
              durationSec: 4.0,
              fps: 30,
              supportsAspectRatios: ['16:9', '9:16', '4:5'],
              supportsThemes: ['dark', 'light'],
              appBuildRef: 'sha-test-123',
            },
          },
        }),
      });
      expect(hSceneRes.status).toBe(200);
      const sceneEvt = await sceneEvtPromise;
      expect(sceneEvt.asset.sceneId).toBe('hero-orbit');

      // 4. Open handle: timeline_sync seek
      const timelineEvtPromise = sse.waitFor(
        (e) => e.type === 'timeline_synced' && e.projectSlug === 'events-demo' && e.op === 'seek',
      );
      const hTimeRes = await fetch(`${srv.origin}/api/projects/events-demo/handles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          handle: 'timeline_sync',
          payload: {
            projectSlug: 'events-demo',
            op: 'seek',
            timeSec: 3.5,
          },
        }),
      });
      expect(hTimeRes.status).toBe(200);
      const timelineEvt = await timelineEvtPromise;
      expect(timelineEvt.op).toBe('seek');

      // 5. Open handle: render_progress
      const renderEvtPromise = sse.waitFor((e) => e.type === 'export_progress' && e.job?.jobId === 'ext_job_01');
      const hRenderRes = await fetch(`${srv.origin}/api/projects/events-demo/handles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          handle: 'render_progress',
          payload: {
            projectSlug: 'events-demo',
            jobId: 'ext_job_01',
            preset: 'instagram_4x5_feed',
            status: 'encoding',
            frame: 45,
            totalFrames: 90,
            progress: 0.5,
            etaSec: 4.2,
          },
        }),
      });
      expect(hRenderRes.status).toBe(200);
      const renderEvt = await renderEvtPromise;
      expect(renderEvt.job.progressPct).toBe(50);
      expect(renderEvt.job.preset).toBe('instagram_4x5_feed');

      // Verify persisted render job via /api/projects/:slug/exports
      const jobsRes = await fetch(`${srv.origin}/api/projects/events-demo/exports`);
      expect(jobsRes.status).toBe(200);
      const jobsData = await jobsRes.json();
      expect(jobsData.jobs.some((j) => j.jobId === 'ext_job_01')).toBe(true);

      // 6. Legacy project.json containing productionBoard loads cleanly and strips productionBoard
      const legacyJsonPath = path.join(tempRoot, 'projects', 'events-demo', 'project.json');
      const diskObj = JSON.parse(await fsp.readFile(legacyJsonPath, 'utf8'));
      diskObj.productionBoard = {
        scriptVersion: 'v1.0-legacy',
        columns: ['storyboard', 'built', 'qa'],
        shots: [{ id: 'legacy-shot', title: 'Old Shot', column: 'built' }],
      };
      await fsp.writeFile(legacyJsonPath, JSON.stringify(diskObj, null, 2), 'utf8');

      const legacyGetRes = await fetch(`${srv.origin}/api/projects/events-demo`);
      expect(legacyGetRes.status).toBe(200);
      const legacyLoaded = await legacyGetRes.json();
      expect(legacyLoaded.metadata.slug).toBe('events-demo');
      expect('productionBoard' in legacyLoaded).toBe(false);
    } finally {
      sse.close();
    }
  });

  it('captures deterministic HTML render(t) scenes via Playwright, fails loudly on missing assets, and exports ffprobe-verified master + 9:16 share MP4s', async () => {
    // Write a deterministic HTML scene and a broken missing-asset scene into workspace
    const goodSceneDir = path.join(tempRoot, 'film', 'scenes', 'demo-orbit');
    await fsp.mkdir(goodSceneDir, { recursive: true });
    await fsp.writeFile(
      path.join(goodSceneDir, 'index.html'),
      `<!doctype html>
<html>
<head><meta charset="utf-8"><style>
  html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; background: #0b0f17; }
  canvas { display: block; width: 100%; height: 100%; }
</style></head>
<body>
  <canvas id="c"></canvas>
  <script>
    const canvas = document.getElementById('c');
    const ctx = canvas.getContext('2d');
    window.render = function(t, opts) {
      const w = opts.width || 1920;
      const h = opts.height || 1080;
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      ctx.fillStyle = opts.theme === 'light' ? '#f8fafc' : '#0b0f17';
      ctx.fillRect(0, 0, w, h);
      const cx = w * 0.25 + (t * w * 0.4);
      const cy = h * 0.5;
      ctx.fillStyle = '#3b82f6';
      ctx.beginPath();
      ctx.arc(cx, cy, Math.min(w, h) * 0.12, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = opts.theme === 'light' ? '#0f172a' : '#f8fafc';
      ctx.font = 'bold 48px sans-serif';
      ctx.fillText('DOMIOS STUDIO t=' + t.toFixed(2) + 's', 80, 120);
    };
  </script>
</body>
</html>`,
      'utf8',
    );

    const brokenScenePath = path.join(tempRoot, 'film', 'scenes', 'broken-scene', 'index.html');
    await fsp.mkdir(path.dirname(brokenScenePath), { recursive: true });
    await fsp.writeFile(
      brokenScenePath,
      `<!doctype html><html><body><div data-missing-asset="true" data-asset-id="hero-texture"></div><script>window.render = () => {};</script></body></html>`,
      'utf8',
    );

    // Assert deterministic capture fails loudly when missing-asset marker exists
    await expect(
      captureHtmlSceneFrames({
        sceneUrl: new URL(`file:///${brokenScenePath.replace(/\\/g, '/')}`).href,
        width: 320,
        height: 180,
        fps: 24,
        startSec: 0,
        durationSec: 0.1,
      }),
    ).rejects.toThrow(/missing-asset/i);

    // Create export project
    const createRes = await fetch(`${srv.origin}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug: 'export-smoke',
        title: 'Domios Launch Smoke',
        fps: 24,
        aspectRatio: '16:9',
      }),
    });
    expect(createRes.status).toBe(201);

    // Import HTML scene & sample MP4 from workspace
    const sceneImportRes = await fetch(`${srv.origin}/api/projects/export-smoke/media/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourcePath: 'film/scenes/demo-orbit/index.html', name: 'Demo Orbit Scene' }),
    });
    expect(sceneImportRes.status).toBe(201);
    const { asset: sceneAsset } = await sceneImportRes.json();
    expect(sceneAsset.kind).toBe('html_scene');

    const videoImportRes = await fetch(`${srv.origin}/api/projects/export-smoke/media/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourcePath: 'fixtures/sample-clip.mp4', name: 'Sample Footage' }),
    });
    expect(videoImportRes.status).toBe(201);
    const { asset: videoAsset } = await videoImportRes.json();

    // Verify scene asset serving route
    const sceneHtmlRes = await fetch(`${srv.origin}/api/projects/export-smoke/scenes/demo-orbit/index.html`);
    expect(sceneHtmlRes.status).toBe(200);
    expect(await sceneHtmlRes.text()).toContain('window.render');

    // Assemble multi-track timeline (scene + video + text overlay + captions + audio)
    const projRes = await fetch(`${srv.origin}/api/projects/export-smoke`);
    const proj = await projRes.json();
    proj.metadata.durationSec = 1.0;
    proj.metadata.containerTags = {
      title: 'Domios Launch Smoke',
      creator: 'Domios Studio QA',
      year: '2026',
      copyright: 'Copyright 2026 Domios',
    };
    proj.timeline.clips = [
      {
        id: 'clip_scene',
        trackId: 'trk_scene3d_1',
        mediaId: sceneAsset.id,
        name: 'Demo Orbit Scene',
        startSec: 0,
        durationSec: 0.5,
        inSec: 0,
        outSec: 0.5,
        playbackRate: 1,
        volume: 1,
        muted: false,
      },
      {
        id: 'clip_vid',
        trackId: 'trk_video_1',
        mediaId: videoAsset.id,
        name: 'Sample Footage',
        startSec: 0.5,
        durationSec: 0.5,
        inSec: 0,
        outSec: 0.5,
        playbackRate: 1,
        volume: 0.8,
        muted: false,
        transitionIn: { type: 'fade', durationSec: 0.15, easing: 'easeInOut' },
      },
      {
        id: 'clip_title',
        trackId: 'trk_overlay_1',
        mediaId: null,
        name: 'Hero Title',
        startSec: 0.0,
        durationSec: 0.8,
        inSec: 0,
        outSec: 0.8,
        playbackRate: 1,
        volume: 1,
        muted: false,
        textContent: {
          text: 'DOMIOS VIDEO STUDIO',
          fontSizePx: 42,
        },
      },
    ];
    proj.captions.tracks[0].cues = [
      { id: 'cue_1', startSec: 0.05, endSec: 0.95, text: 'Domios Video Studio deterministic export.' },
    ];

    const saveRes = await fetch(`${srv.origin}/api/projects/export-smoke`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: proj }),
    });
    expect(saveRes.status).toBe(200);

    // 1. Export 16:9 Master (soft mov_text + .srt + metadata tags + poster + manifest)
    const sse = openSseCollector(srv.origin);
    await sse.readyPromise;
    try {
      const expRes = await fetch(`${srv.origin}/api/projects/export-smoke/exports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          preset: 'hero_16x9_master',
          startSec: 0,
          endSec: 1.0,
          fps: 24,
          includePoster: true,
        }),
      });
      expect(expRes.status).toBe(202);
      const { jobId } = await expRes.json();

      const doneEvt = await sse.waitFor(
        (e) => (e.type === 'export_complete' || e.type === 'export_failed') && e.job?.jobId === jobId,
        90_000,
      );
      if (doneEvt.type === 'export_failed') {
        throw new Error(`Master export failed: ${doneEvt.job.error}\nLogs:\n${doneEvt.job.logs.join('\n')}`);
      }
      expect(doneEvt.job.status).toBe('completed');

      const jobCheck = await (await fetch(`${srv.origin}/api/jobs/${jobId}`)).json();
      expect(jobCheck.status).toBe('completed');
      const videoOut = jobCheck.outputs.find((o) => o.kind === 'video');
      const srtOut = jobCheck.outputs.find((o) => o.kind === 'captions_srt');
      const posterOut = jobCheck.outputs.find((o) => o.kind === 'poster');
      const manifestOut = jobCheck.outputs.find((o) => o.kind === 'manifest');
      expect(videoOut).toBeDefined();
      expect(srtOut).toBeDefined();
      expect(posterOut).toBeDefined();
      expect(manifestOut).toBeDefined();

      const mp4Abs = path.join(tempRoot, 'projects', 'export-smoke', videoOut.relPath);
      const srtAbs = path.join(tempRoot, 'projects', 'export-smoke', srtOut.relPath);
      const srtText = await fsp.readFile(srtAbs, 'utf8');
      expect(srtText).toContain('Domios Video Studio deterministic export.');

      // Validate MP4 with ffprobe: h264, yuv420p, aac, mov_text, metadata tags, +faststart
      const probed = await probeMediaFile(mp4Abs, 'master');
      const streams = probed.raw.streams;
      const vStream = streams.find((s) => s.codec_type === 'video');
      const aStream = streams.find((s) => s.codec_type === 'audio');
      const sStream = streams.find((s) => s.codec_type === 'subtitle');

      expect(vStream.codec_name).toBe('h264');
      expect(vStream.pix_fmt).toBe('yuv420p');
      expect(vStream.width).toBe(1920);
      expect(vStream.height).toBe(1080);
      expect(aStream.codec_name).toBe('aac');
      expect(sStream.codec_name).toBe('mov_text');
      expect(sStream.tags?.language).toBe('eng');

      const tags = probed.raw.format?.tags || {};
      expect(tags.title).toBe('Domios Launch Smoke');
      expect(tags.artist).toBe('Domios Studio QA');
      expect(tags.date).toBe('2026');
      expect(tags.copyright).toBe('Copyright 2026 Domios');

      expect(await hasFaststartMoovBeforeMdat(mp4Abs)).toBe(true);

      // Verify render artifact download supports HTTP 206 Range
      const dlRes = await fetch(`${srv.origin}/api/projects/export-smoke/renders/${videoOut.filename}`, {
        headers: { Range: 'bytes=0-255' },
      });
      expect(dlRes.status).toBe(206);

      // 2. Export 9:16 vertical cut (<25 MB, sidecar .srt)
      const cutRes = await fetch(`${srv.origin}/api/projects/export-smoke/exports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          preset: 'short_9x16_cut',
          startSec: 0.5,
          endSec: 1.0,
          fps: 24,
        }),
      });
      expect(cutRes.status).toBe(202);
      const { jobId: cutJobId } = await cutRes.json();

      const cutEvt = await sse.waitFor(
        (e) => (e.type === 'export_complete' || e.type === 'export_failed') && e.job?.jobId === cutJobId,
        90_000,
      );
      if (cutEvt.type === 'export_failed') {
        throw new Error(`9:16 export failed: ${cutEvt.job.error}\nLogs:\n${cutEvt.job.logs.join('\n')}`);
      }
      const cutVideoOut = cutEvt.job.outputs.find((o) => o.kind === 'video');
      const cutSrtOut = cutEvt.job.outputs.find((o) => o.kind === 'captions_srt');
      expect(cutVideoOut).toBeDefined();
      expect(cutSrtOut).toBeDefined();
      expect(cutVideoOut.under25Mb).toBe(true);
      expect(cutVideoOut.sizeBytes).toBeLessThan(25 * 1024 * 1024);

      const cutMp4Abs = path.join(tempRoot, 'projects', 'export-smoke', cutVideoOut.relPath);
      const cutProbe = await probeMediaFile(cutMp4Abs, 'cut9x16');
      const cutV = cutProbe.raw.streams.find((s) => s.codec_type === 'video');
      const cutA = cutProbe.raw.streams.find((s) => s.codec_type === 'audio');
      expect(cutV.codec_name).toBe('h264');
      expect(cutV.pix_fmt).toBe('yuv420p');
      expect(cutV.width).toBe(1080);
      expect(cutV.height).toBe(1920);
      expect(cutA.codec_name).toBe('aac');
      expect(await hasFaststartMoovBeforeMdat(cutMp4Abs)).toBe(true);

      // 3. Export 16x9-share alias (<25 MB, 1920x1080, burned-in captions + .srt) + manifest + captions SRT endpoints
      const shareRes = await fetch(`${srv.origin}/api/projects/export-smoke/exports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          preset: '16x9-share',
          startSec: 0.5,
          endSec: 1.0,
          fps: 24,
        }),
      });
      expect(shareRes.status).toBe(202);
      const { jobId: shareJobId } = await shareRes.json();
      const shareEvt = await sse.waitFor(
        (e) => (e.type === 'export_complete' || e.type === 'export_failed') && e.job?.jobId === shareJobId,
        90_000,
      );
      if (shareEvt.type === 'export_failed') {
        throw new Error(`16:9 share export failed: ${shareEvt.job.error}\nLogs:\n${shareEvt.job.logs.join('\n')}`);
      }
      const shareVideoOut = shareEvt.job.outputs.find((o) => o.kind === 'video');
      expect(shareVideoOut.under25Mb).toBe(true);
      const shareMp4Abs = path.join(tempRoot, 'projects', 'export-smoke', shareVideoOut.relPath);
      const shareProbe = await probeMediaFile(shareMp4Abs, 'share16x9');
      const shareV = shareProbe.raw.streams.find((s) => s.codec_type === 'video');
      expect(shareV.width).toBe(1920);
      expect(shareV.height).toBe(1080);
      expect(shareV.codec_name).toBe('h264');
      expect(shareV.pix_fmt).toBe('yuv420p');
      expect(await hasFaststartMoovBeforeMdat(shareMp4Abs)).toBe(true);

      // Delivery manifest & SRT download/import endpoints
      const manifestRes = await fetch(`${srv.origin}/api/projects/export-smoke/manifest`);
      expect(manifestRes.status).toBe(200);
      const manifestData = await manifestRes.json();
      expect(manifestData.projectSlug).toBe('export-smoke');
      expect(manifestData.scenes.length).toBeGreaterThanOrEqual(1);
      expect(manifestData.captions.length).toBe(1);

      const srtDownloadRes = await fetch(`${srv.origin}/api/projects/export-smoke/captions/cap_en.srt`);
      expect(srtDownloadRes.status).toBe(200);
      const downloadedSrt = await srtDownloadRes.text();
      expect(downloadedSrt).toContain('Domios Video Studio deterministic export.');

      const importCapRes = await fetch(`${srv.origin}/api/projects/export-smoke/captions/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          trackId: 'cap_en',
          format: 'srt',
          content: downloadedSrt,
        }),
      });
      expect(importCapRes.status).toBe(200);
      const importedCap = await importCapRes.json();
      expect(importedCap.cueCount).toBe(1);
    } finally {
      sse.close();
    }
  }, 120_000);

  it('creates a 4:5 (1080x1350) project and exports ffprobe-verified instagram_4x5_feed MP4 (<25 MB, burned captions + .srt)', async () => {
    const createRes = await fetch(`${srv.origin}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug: 'ig-feed-4x5',
        title: 'Instagram 4:5 Feed Spot',
        fps: 30,
        aspectRatio: '4:5',
      }),
    });
    expect(createRes.status).toBe(201);
    const { project } = await createRes.json();
    expect(project.metadata.canvas.aspectRatio).toBe('4:5');
    expect(project.metadata.canvas.width).toBe(1080);
    expect(project.metadata.canvas.height).toBe(1350);

    // Import sample video and add clip + captions
    const videoImportRes = await fetch(`${srv.origin}/api/projects/ig-feed-4x5/media/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourcePath: 'fixtures/sample-clip.mp4', name: 'Sample Footage' }),
    });
    expect(videoImportRes.status).toBe(201);
    const { asset: videoAsset } = await videoImportRes.json();

    const proj = await (await fetch(`${srv.origin}/api/projects/ig-feed-4x5`)).json();
    proj.metadata.durationSec = 0.6;
    proj.timeline.clips = [
      {
        id: 'clip_ig_1',
        trackId: 'trk_video_1',
        mediaId: videoAsset.id,
        name: 'Feed Hero Clip',
        startSec: 0,
        durationSec: 0.6,
        inSec: 0,
        outSec: 0.6,
        playbackRate: 1,
        volume: 1,
        muted: false,
        status: 'done',
      },
    ];
    proj.captions.tracks[0].cues = [
      { id: 'cue_ig_1', startSec: 0.05, endSec: 0.55, text: 'Instagram 4:5 Feed ready.' },
    ];
    const saveRes = await fetch(`${srv.origin}/api/projects/ig-feed-4x5`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: proj }),
    });
    expect(saveRes.status).toBe(200);

    const sse = openSseCollector(srv.origin);
    await sse.readyPromise;
    try {
      const expRes = await fetch(`${srv.origin}/api/projects/ig-feed-4x5/exports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          preset: 'instagram_4x5_feed',
          startSec: 0,
          endSec: 0.6,
          fps: 30,
        }),
      });
      expect(expRes.status).toBe(202);
      const { jobId } = await expRes.json();

      const doneEvt = await sse.waitFor(
        (e) => (e.type === 'export_complete' || e.type === 'export_failed') && e.job?.jobId === jobId,
        90_000,
      );
      if (doneEvt.type === 'export_failed') {
        throw new Error(`4:5 export failed: ${doneEvt.job.error}\nLogs:\n${doneEvt.job.logs.join('\n')}`);
      }
      expect(doneEvt.job.status).toBe('completed');
      expect(doneEvt.job.preset).toBe('instagram_4x5_feed');

      const videoOut = doneEvt.job.outputs.find((o) => o.kind === 'video');
      const srtOut = doneEvt.job.outputs.find((o) => o.kind === 'captions_srt');
      const manifestOut = doneEvt.job.outputs.find((o) => o.kind === 'manifest');
      expect(videoOut).toBeDefined();
      expect(srtOut).toBeDefined();
      expect(manifestOut).toBeDefined();
      expect(videoOut.under25Mb).toBe(true);
      expect(videoOut.sizeBytes).toBeLessThan(25 * 1024 * 1024);

      const mp4Abs = path.join(tempRoot, 'projects', 'ig-feed-4x5', videoOut.relPath);
      const srtAbs = path.join(tempRoot, 'projects', 'ig-feed-4x5', srtOut.relPath);
      const srtText = await fsp.readFile(srtAbs, 'utf8');
      expect(srtText).toContain('Instagram 4:5 Feed ready.');

      const probed = await probeMediaFile(mp4Abs, 'ig4x5');
      const vStream = probed.raw.streams.find((s) => s.codec_type === 'video');
      const aStream = probed.raw.streams.find((s) => s.codec_type === 'audio');
      expect(vStream.codec_name).toBe('h264');
      expect(vStream.pix_fmt).toBe('yuv420p');
      expect(vStream.width).toBe(1080);
      expect(vStream.height).toBe(1350);
      expect(aStream.codec_name).toBe('aac');
      expect(await hasFaststartMoovBeforeMdat(mp4Abs)).toBe(true);
    } finally {
      sse.close();
    }
  }, 90_000);

  it('supports M2 Ops API (core, blends, generations, Clip Lab, 409 conflicts, 10s owner cut rule, undo/log, duplicate/rename/lease, summary SSE)', async () => {
    // 1. Machine-readable /api/schema
    const schemaRes = await fetch(`${srv.origin}/api/schema`);
    expect(schemaRes.status).toBe(200);
    const schemaJson = await schemaRes.json();
    expect(schemaJson.project).toBeDefined();
    expect(schemaJson.ops).toBeDefined();
    expect(schemaJson.sceneJson).toBeDefined();
    expect(schemaJson.regionFeedback).toBeDefined();
    expect(schemaJson.generation).toBeDefined();
    expect(schemaJson.exportCamera).toBeDefined();
    expect(schemaJson.supportedOps.length).toBeGreaterThanOrEqual(30);

    // 2. Create project + open summary SSE stream
    const createRes = await fetch(`${srv.origin}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'm2-ops-demo', title: 'M2 Ops Demo' }),
    });
    expect(createRes.status).toBe(201);

    // Open summary SSE and verify initial project_summary
    const summaryController = new AbortController();
    const summaryRes = await fetch(`${srv.origin}/api/events?scope=summary`, {
      signal: summaryController.signal,
      headers: { Accept: 'text/event-stream' },
    });
    expect(summaryRes.status).toBe(200);
    const summaryReader = summaryRes.body.getReader();
    const dec = new TextDecoder();
    let summaryText = '';
    for (let i = 0; i < 4 && !summaryText.includes('project_summary'); i++) {
      const { value, done } = await summaryReader.read();
      if (done) break;
      summaryText += dec.decode(value, { stream: true });
    }
    summaryController.abort();
    expect(summaryText).toContain('project_summary');

    // 3. Apply batch of core + blend + generation + Clip Lab ops
    const sse = openSseCollector(srv.origin);
    await sse.readyPromise;
    try {
      const opsEvtPromise = sse.waitFor(
        (e) => e.type === 'ops_applied' && e.projectSlug === 'm2-ops-demo',
      );
      const batch1Res = await fetch(`${srv.origin}/api/projects/m2-ops-demo/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedRevision: 0,
          actor: { kind: 'agent', name: 'backend-agent', tab: 'tab_1', task: 'task_m2' },
          ops: [
            { op: 'add_clip', id: 'clip_lower', trackId: 'trk_video_1', name: 'Lower Clip', startSec: 0, durationSec: 6 },
            { op: 'add_clip', id: 'clip_upper', trackId: 'trk_overlay_1', name: 'Upper Clip', startSec: 2, durationSec: 4 },
            { op: 'set_blend_mode', clipId: 'clip_upper', blendMode: 'screen' },
            { op: 'set_blend_region', upperClipId: 'clip_upper', lowerClipId: 'clip_lower', duration: 1.5, curve: 'easeInOut', align: 'start' },
            { op: 'add_generation', id: 'gen_01', clipId: 'clip_gen_01', name: 'Clay Gen', nodeName: 'node-alpha', gpuLabel: 'GPU-24GB', seed: 42, cfg: 7.5, union: 0.85, durationSec: 4 },
            { op: 'set_music_lock', track: 'domios-beat.wav', startS: 0, dropFrame: 24, fps: 24 },
            { op: 'set_beat_grid', bpm: 120, fps: 24, beats: [0, 12, 24, 36] },
            { op: 'set_reveal', clipId: 'clip_gen_01', reveal: { enabled: true, startFrame: 12, endFrame: 36, direction: 'se', angleDeg: 25 } },
            { op: 'set_shot_card', clipId: 'clip_gen_01', shotCard: { idea: 'Clay to neon reveal', version: 'v2', stage: 'render', ownerAgent: 'worker-a' } },
          ],
        }),
      });
      expect(batch1Res.status).toBe(200);
      const batch1 = await batch1Res.json();
      expect(batch1.ok).toBe(true);
      expect(batch1.previousRevision).toBe(0);
      expect(batch1.revision).toBe(1);
      expect(batch1.entry.actor.name).toBe('backend-agent');
      const upperClip = batch1.project.timeline.clips.find((c) => c.id === 'clip_upper');
      expect(upperClip.blendMode).toBe('screen');
      expect(upperClip.blendRegion.generatedKeyIds.length).toBe(2);
      expect(upperClip.keyframes.filter((k) => k.property === 'opacity').length).toBe(2);

      const opsEvt = await opsEvtPromise;
      expect(opsEvt.revision).toBe(1);
      expect(opsEvt.changedClipIds).toContain('clip_upper');

      // 4. Stale expectedRevision returns 409 revision_conflict
      const staleRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedRevision: 0,
          actor: { kind: 'agent', name: 'backend-agent' },
          ops: [{ op: 'add_marker', timeSec: 1.0, label: 'Stale' }],
        }),
      });
      expect(staleRes.status).toBe(409);
      const staleJson = await staleRes.json();
      expect(staleJson.error).toBe('revision_conflict');
      expect(staleJson.currentRevision).toBe(1);
      expect(staleJson.expectedRevision).toBe(0);

      // 5. Owner 10-second Cut Conflict Rule (Design Review Resolution #8)
      const ownerTransRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          actor: { kind: 'owner', name: 'owner' },
          ops: [
            {
              op: 'set_transition',
              clipId: 'clip_lower',
              edge: 'in',
              transition: { type: 'crossfade', durationSec: 0.4, easing: 'easeInOut' },
            },
          ],
        }),
      });
      expect(ownerTransRes.status).toBe(200);

      const agentCutConflictRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          actor: { kind: 'agent', name: 'backend-agent' },
          ops: [{ op: 'move_clip', clipId: 'clip_lower', startSec: 1.0 }],
        }),
      });
      expect(agentCutConflictRes.status).toBe(409);
      const cutConflictJson = await agentCutConflictRes.json();
      expect(cutConflictJson.code).toBe('owner_cut_conflict');
      expect(cutConflictJson.error).toMatch(/cut recently edited by owner/i);

      // Non-cut-conflicting op by agent still succeeds!
      const nonConflictingRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          actor: { kind: 'agent', name: 'backend-agent' },
          ops: [{ op: 'add_marker', id: 'm_1', timeSec: 2.5, label: 'Beat Drop' }],
        }),
      });
      expect(nonConflictingRes.status).toBe(200);
      const markerApplied = await nonConflictingRes.json();

      // 6. Log & Undo
      const logRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/log`);
      expect(logRes.status).toBe(200);
      const logJson = await logRes.json();
      expect(logJson.entries.length).toBeGreaterThanOrEqual(3);

      const undoRes = await fetch(
        `${srv.origin}/api/projects/m2-ops-demo/ops/${markerApplied.entry.id}/undo`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
      );
      expect(undoRes.status).toBe(200);
      const undone = await undoRes.json();
      expect((undone.project.markers || []).some((m) => m.id === 'm_1')).toBe(false);

      // 7. Pinned original_reference immutability (403) + keyframe off-by-one lint check + /clips/:id/generation absolute paths
      const refRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          actor: { kind: 'agent', name: 'worker-a' },
          ops: [
            { op: 'attach_ref', clipId: 'clip_gen_01', ref: { id: 'ref_orig', role: 'original_reference', path: 'sources/original_ref.png', sha256: 'sha256_canonical_001' } },
            { op: 'attach_ref', clipId: 'clip_gen_01', ref: { id: 'ref_kf_bad', role: 'keyframe', path: 'sources/kf-f005.png', keyframeIndex: 5, sourceClayFrame: 5, sobelFrameIndex: 5 } },
          ],
        }),
      });
      expect(refRes.status).toBe(200);

      // Substituting pinned original_reference must fail with HTTP 403 { error: 'original_reference_pinned' }
      const subOrigRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          actor: { kind: 'agent', name: 'rogue' },
          ops: [
            { op: 'attach_ref', clipId: 'clip_gen_01', ref: { role: 'original_reference', path: 'sources/fake_ref.png' } },
          ],
        }),
      });
      expect(subOrigRes.status).toBe(403);
      const subOrigJson = await subOrigRes.json();
      expect(subOrigJson.error).toBe('original_reference_pinned');

      // Removing pinned original_reference must ALSO fail with HTTP 403 { error: 'original_reference_pinned' }
      const rmOrigRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/ops`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          actor: { kind: 'agent', name: 'rogue' },
          ops: [{ op: 'remove_ref', clipId: 'clip_gen_01', refId: 'ref_orig', force: true }],
        }),
      });
      expect(rmOrigRes.status).toBe(403);
      expect((await rmOrigRes.json()).error).toBe('original_reference_pinned');

      // GET /clips/:id/generation resolves refs[].path to absolute paths
      const genGetRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/clips/clip_gen_01/generation`);
      expect(genGetRes.status).toBe(200);
      const genGet = await genGetRes.json();
      expect(path.isAbsolute(genGet.generation.refs[0].path)).toBe(true);

      // GET /lint flags keyframe_clay_off_by_one, sobel_frame_off_by_one, and pending_generation
      const lintRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/lint`);
      expect(lintRes.status).toBe(200);
      const lintJson = await lintRes.json();
      expect(lintJson.issues.some((i) => i.code === 'keyframe_clay_off_by_one')).toBe(true);
      expect(lintJson.issues.some((i) => i.code === 'sobel_frame_off_by_one')).toBe(true);
      expect(lintJson.issues.some((i) => i.code === 'pending_generation')).toBe(true);

      // 8. Unified /library?kind=&q= with usages[]
      const libRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/library?kind=reference&q=original_ref`);
      expect(libRes.status).toBe(200);
      const libJson = await libRes.json();
      expect(libJson.items.length).toBeGreaterThanOrEqual(1);
      expect(libJson.items[0].usages[0].clipId).toBe('clip_gen_01');

      // 9. Comments API (idempotent ULID, absolute paths, reply 140-char shortReply, resolve, reopen, top-level aliases)
      const cCreateRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
          timeSec: 1.2,
          bbox: { x: 0.1, y: 0.2, w: 0.3, h: 0.2 },
          text: 'Tighten headline kerning',
        }),
      });
      expect(cCreateRes.status).toBe(201);
      const cCreated = await cCreateRes.json();
      expect(path.isAbsolute(cCreated.comment.framePath)).toBe(true);
      expect(path.isAbsolute(cCreated.comment.cropPath)).toBe(true);

      // Idempotent retry returns 200 without duplicating
      const cDupRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
          timeSec: 1.2,
          text: 'Tighten headline kerning',
        }),
      });
      expect(cDupRes.status).toBe(200);
      expect((await cDupRes.json()).idempotent).toBe(true);

      const stillRes = await fetch(
        `${srv.origin}/api/projects/m2-ops-demo/comments/01ARZ3NDEKTSV4RRFFQ69G5FAV/still?kind=crop`,
      );
      expect(stillRes.status).toBe(200);
      expect(stillRes.headers.get('content-type')).toContain('image/png');

      // Top-level alias reply + resolve
      const longReply = 'A'.repeat(180);
      const aliasReplyRes = await fetch(`${srv.origin}/api/comments/01ARZ3NDEKTSV4RRFFQ69G5FAV/reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: longReply, status: 'working' }),
      });
      expect(aliasReplyRes.status).toBe(200);
      const aliasReply = await aliasReplyRes.json();
      expect(aliasReply.reply.shortReply.length).toBe(140);

      const aliasResolveRes = await fetch(`${srv.origin}/api/comments/01ARZ3NDEKTSV4RRFFQ69G5FAV/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Adjusted tracking.' }),
      });
      expect(aliasResolveRes.status).toBe(200);
      expect((await aliasResolveRes.json()).comment.status).toBe('resolved');

      // 10. Duplicate, Rename & Lease
      const dupProjRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/duplicate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ newSlug: 'm2-ops-copy', title: 'M2 Ops Copy' }),
      });
      expect(dupProjRes.status).toBe(201);

      const renameRes = await fetch(`${srv.origin}/api/projects/m2-ops-copy/rename`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'M2 Ops Renamed' }),
      });
      expect(renameRes.status).toBe(200);
      expect((await renameRes.json()).project.metadata.title).toBe('M2 Ops Renamed');

      const leaseRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/lease`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ holder: { kind: 'agent', name: 'backend-agent', tab: 'tab_a' }, ttlSec: 60 }),
      });
      expect(leaseRes.status).toBe(200);
      const leaseConflict = await fetch(`${srv.origin}/api/projects/m2-ops-demo/lease`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ holder: { kind: 'agent', name: 'other', tab: 'tab_b' }, ttlSec: 60 }),
      });
      expect(leaseConflict.status).toBe(409);
      const leaseDel = await fetch(`${srv.origin}/api/projects/m2-ops-demo/lease`, { method: 'DELETE' });
      expect(leaseDel.status).toBe(200);

      // 11. Frame PNG & 540p Preview MP4 & Export Camera
      const frameRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/frame?t=1.0&aspect=9:16`);
      expect(frameRes.status).toBe(200);
      expect(frameRes.headers.get('content-type')).toContain('image/png');
      const frameBuf = Buffer.from(await frameRes.arrayBuffer());
      expect(frameBuf[0]).toBe(0x89);
      expect(frameBuf[1]).toBe(0x50);

      const previewRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/render/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ startSec: 0, endSec: 0.4, fps: 24, wait: true }),
      });
      expect(previewRes.status).toBe(200);
      const previewJson = await previewRes.json();
      expect(previewJson.job.status).toBe('completed');
      expect(previewJson.job.preset).toBe('preview_540p');

      // Camera export via Playwright on a scene with window.__vs.getCamera
      const camSceneDir = path.join(tempRoot, 'film', 'scenes', 'cam-orbit');
      await fsp.mkdir(camSceneDir, { recursive: true });
      await fsp.writeFile(
        path.join(camSceneDir, 'index.html'),
        `<!doctype html><html><body><script>
          window.render = function(t) { window.__t = t; };
          window.__vs = {
            seek: (t) => window.render(t),
            setParams: () => {},
            getCamera: (t) => ({ position: [Math.sin(t)*5, 1, Math.cos(t)*5], target: [0,0,0], up: [0,1,0], fov: 45, aspect: 16/9, near: 0.1, far: 100 })
          };
        </script></body></html>`,
        'utf8',
      );
      await fetch(`${srv.origin}/api/projects/m2-ops-demo/media/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourcePath: 'film/scenes/cam-orbit/index.html', name: 'Cam Orbit' }),
      });
      const camRes = await fetch(`${srv.origin}/api/projects/m2-ops-demo/scenes/cam-orbit/export-camera`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tIn: 0, tOut: 0.25, fps: 12, depth: true, normals: true }),
      });
      expect(camRes.status).toBe(200);
      const camJson = await camRes.json();
      expect(camJson.camera.nativeCamera).toBe(true);
      expect(camJson.camera.frames.length).toBeGreaterThanOrEqual(3);
      expect(path.isAbsolute(camJson.path)).toBe(true);
    } finally {
      sse.close();
    }
  }, 90_000);

  it('supports Studio Config (studio.config.json, secret hygiene, immutable templates, node test) and Model-Agnostic Engine Adapter Manifests + fake transports', async () => {
    // 1. GET /api/schema exposes studioConfig & engineAdapterManifest
    const schemaRes = await fetch(`${srv.origin}/api/schema`);
    expect(schemaRes.status).toBe(200);
    const schemaJson = await schemaRes.json();
    expect(schemaJson.studioConfig).toBeDefined();
    expect(schemaJson.engineAdapterManifest).toBeDefined();
    expect(schemaJson.supportedOps).toContain('set_drop');
    expect(schemaJson.supportedOps).toContain('set_active_take');
    expect(schemaJson.supportedOps).toContain('set_framing');

    // 2. GET /api/config returns defaults with built-in immutable destination templates (ZERO startup network calls)
    const cfgRes = await fetch(`${srv.origin}/api/config`);
    expect(cfgRes.status).toBe(200);
    const cfgJson = await cfgRes.json();
    expect(cfgJson.config.project.defaultFps).toBe(30);
    expect(cfgJson.config.renderNodes).toEqual([]);
    expect(cfgJson.config.destinations.some((d) => d.id === 'reply_4x5' && d.targetLufs === -16 && d.template === true)).toBe(true);
    expect(cfgJson.config.destinations.some((d) => d.id === 'reels_9x16' && d.blurredFill === true && d.targetLufs === -14)).toBe(true);
    expect(cfgJson.config.destinations.some((d) => d.id === 'threads_9x16' && d.safeZone?.centered4x5 === true)).toBe(true);

    // 3. Rejects raw secrets in PATCH /api/config
    const rawSecretRes = await fetch(`${srv.origin}/api/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        renderNodes: [{ id: 'n1', name: 'Node 1', address: 'http://127.0.0.1:9999', apiKey: 'raw-secret-123' }],
      }),
    });
    expect(rawSecretRes.status).toBe(400);

    // 4. Rejects mutating immutable destination templates (403)
    const mutatedDestinations = structuredClone(cfgJson.config.destinations).map((d) =>
      d.id === 'reply_4x5' ? { ...d, targetLufs: -10 } : d,
    );
    const mutateTplRes = await fetch(`${srv.origin}/api/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ destinations: mutatedDestinations }),
    });
    expect(mutateTplRes.status).toBe(403);

    // 5. Duplicating a template with a new id + adding node with "Uses secret ..." succeeds and persists to studio.config.json
    const customDestinations = [
      ...cfgJson.config.destinations,
      {
        ...cfgJson.config.destinations.find((d) => d.id === 'reply_4x5'),
        id: 'custom_4x5_v2',
        name: 'Custom 4:5 Feed',
        template: false,
      },
    ];
    const patchRes = await fetch(`${srv.origin}/api/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project: { defaultFps: 24 },
        libraries: [{ id: 'lib_stock', name: 'Stock Library', root: './fixtures', readOnly: true, importMode: 'copy' }],
        renderNodes: [
          {
            id: 'node_offline',
            name: 'Synthetic Node',
            address: 'http://127.0.0.1:1',
            engines: ['prism-oddity'],
            concurrency: 2,
            gpuLabel: 'SynthGPU 24GB',
            status: 'not_tested',
            authSecretRef: 'Uses secret NODE_TOKEN',
          },
        ],
        gates: [{ id: 'gate_qa', name: 'Visual Gate', stage: 'review', verdictWords: ['Pass', 'Fail'], blocks: 'export' }],
        destinations: customDestinations,
      }),
    });
    expect(patchRes.status).toBe(200);
    const patched = await patchRes.json();
    expect(patched.config.project.defaultFps).toBe(24);
    expect(patched.config.destinations.some((d) => d.id === 'custom_4x5_v2')).toBe(true);

    // 6. POST /api/config/nodes/:id/test returns safe 1-sentence offline check
    const nodeTestRes = await fetch(`${srv.origin}/api/config/nodes/node_offline/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(nodeTestRes.status).toBe(200);
    const nodeTest = await nodeTestRes.json();
    expect(nodeTest.status).toBe('offline');
    expect(nodeTest.reachable).toBe(false);
    expect(nodeTest.message).toMatch(/Synthetic Node/);
    expect(nodeTest.message).not.toContain('\n');

    // 7. POST /api/engines/validate returns RFC 6901 JSON-pointer errors on invalid manifest
    const invalidManifest = {
      id: 'bad_engine',
      name: 'Broken Engine',
      version: '1.0.0',
      inputs: [{ id: 'slot_a', kind: 'reference_image', role: 'original_reference' }],
      parameters: [
        { id: 'bad_enum', type: 'enum', default: 'invalid_choice', options: ['alpha', 'beta'] },
        { id: 'bad_range', type: 'number', default: 10, min: 5, max: 2 },
      ],
      outputs: { kind: 'video' },
      transport: { kind: 'http-job-queue' },
    };
    const valBadRes = await fetch(`${srv.origin}/api/engines/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(invalidManifest),
    });
    expect(valBadRes.status).toBe(200);
    const valBad = await valBadRes.json();
    expect(valBad.valid).toBe(false);
    expect(valBad.errors.some((e) => e.pointer === '/parameters/0/default')).toBe(true);
    expect(valBad.errors.some((e) => e.pointer === '/parameters/1/min')).toBe(true);

    // 8. Register a synthetic adapter manifest with unusual slots & params + recipes
    const weirdManifest = {
      id: 'prism-oddity',
      name: 'Prism Oddity Synthetic Engine',
      version: '2.3.0',
      inputs: [
        { id: 'hero_ref', kind: 'reference_image', role: 'original_reference', cardinality: 'single', required: true },
        { id: 'guide_strip', kind: 'structure_video', role: 'guide_pass', cardinality: 'single', required: false },
        { id: 'anchor_frames', kind: 'keyframes', role: 'keyframe', cardinality: 'multiple', required: false },
        { id: 'beat_bed', kind: 'audio', role: 'audio', cardinality: 'single', required: false },
        { id: 'direction_text', kind: 'prompt_block', role: 'prompt', cardinality: 'single', required: true },
      ],
      parameters: [
        { id: 'prism_dispersion', type: 'number', default: 0.42, min: 0, max: 1, step: 0.01, unit: 'idx' },
        { id: 'harmonic_mode', type: 'enum', default: 'crystalline', options: ['crystalline', 'matte', 'velvet'] },
        { id: 'substeps', type: 'integer', default: 12, min: 4, max: 64, step: 4 },
      ],
      outputs: { kind: 'video', mimeTypes: ['video/mp4'] },
      capabilities: { progress: true, eta: true, thumbnail: true, cancel: true },
      transport: {
        kind: 'comfyui-workflow',
        submitPath: '/prompt',
        statusPath: '/history/{id}',
        cancelPath: '/interrupt',
        fieldMappings: {
          'inputs.hero_ref': ['1', 'inputs', 'image'],
          'params.prism_dispersion': ['2', 'inputs', 'dispersion'],
        },
      },
      recipes: [{ id: 'base-prism', name: 'Base Prism', params: { prism_dispersion: 0.55, harmonic_mode: 'velvet' } }],
    };

    const addEngRes = await fetch(`${srv.origin}/api/engines`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(weirdManifest),
    });
    expect(addEngRes.status).toBe(201);

    const listEngRes = await fetch(`${srv.origin}/api/engines`);
    const listEng = await listEngRes.json();
    expect(listEng.engines.some((e) => e.id === 'prism-oddity')).toBe(true);

    const addRecipeRes = await fetch(`${srv.origin}/api/engines/prism-oddity/recipes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'hero-gloss', name: 'Hero Gloss', params: { substeps: 32 } }),
    });
    expect(addRecipeRes.status).toBe(201);
    const listRecRes = await fetch(`${srv.origin}/api/engines/prism-oddity/recipes`);
    expect((await listRecRes.json()).recipes.length).toBe(2);

    // 9. Test ComfyUI & HTTP Job Queue adapters with fake transports (success + unreachable -> waiting_for_node)
    const fakeComfyFetch = async (url, init) => {
      if (String(url).endsWith('/prompt')) {
        const body = JSON.parse(init.body);
        expect(body.prompt['1'].inputs.image).toBe('sources/ref.png');
        expect(body.prompt['2'].inputs.dispersion).toBe(0.65);
        return new Response(JSON.stringify({ prompt_id: 'p_123', number: 1 }), { status: 200 });
      }
      if (String(url).includes('/history/p_123')) {
        return new Response(
          JSON.stringify({ p_123: { status: { completed: true }, outputs: { '9': { videos: [{ filename: 'out.mp4' }] } } } }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 200 });
    };
    const comfy = createComfyUiWorkflowAdapter({ fetchImpl: fakeComfyFetch });
    const subOk = await comfy.submit({
      manifest: weirdManifest,
      node: { id: 'n1', name: 'FakeNode', address: 'http://fake.local' },
      inputs: { hero_ref: 'sources/ref.png' },
      params: { prism_dispersion: 0.65 },
      workflowTemplate: { '1': { inputs: {} }, '2': { inputs: {} } },
    });
    expect(subOk.ok).toBe(true);
    expect(subOk.remoteJobId).toBe('p_123');
    const pollOk = await comfy.poll({
      manifest: weirdManifest,
      node: { id: 'n1', name: 'FakeNode', address: 'http://fake.local' },
      remoteJobId: 'p_123',
    });
    expect(pollOk.status).toBe('done');
    expect(pollOk.outputs[0].filename).toBe('out.mp4');

    const unreachableFetch = async () => {
      const err = new Error('connect ECONNREFUSED');
      err.code = 'ECONNREFUSED';
      throw err;
    };
    const comfyOffline = createComfyUiWorkflowAdapter({ fetchImpl: unreachableFetch });
    const waitRes1 = await comfyOffline.submit({
      manifest: weirdManifest,
      node: { id: 'n2', name: 'OfflineNode', address: 'http://offline.local' },
      inputs: {},
      params: {},
    });
    expect(waitRes1.status).toBe('waiting_for_node');

    const httpQueueOffline = createHttpJobQueueAdapter({ fetchImpl: unreachableFetch });
    const waitRes2 = await httpQueueOffline.submit({
      manifest: { ...weirdManifest, transport: { kind: 'http-job-queue', submitPath: '/jobs' } },
      node: { id: 'n2', name: 'OfflineNode', address: 'http://offline.local' },
      inputs: {},
      params: {},
    });
    expect(waitRes2.status).toBe('waiting_for_node');
  });

  it('enforces Design Review ops (set_drop, set_active_take, stale_version 409, original_reference hash mismatch block) and M7 finish exports, batch export, FPS down-convert & audio verification', async () => {
    // 1. Unit assertions on M7 FFmpeg filter builders
    expect(buildLoudnormFilter('hero_16x9_master')).toContain('loudnorm=I=-14:TP=-1');
    expect(buildLoudnormFilter('youtube_16x9_4k')).toContain('loudnorm=I=-14:TP=-1');
    expect(buildLoudnormFilter('short_9x16_cut')).toContain('loudnorm=I=-14:TP=-1');
    expect(buildLoudnormFilter('square_1x1')).toContain('loudnorm=I=-14:TP=-1');
    expect(buildLoudnormFilter('threads_9x16')).toContain('loudnorm=I=-14:TP=-1');
    expect(buildLoudnormFilter('instagram_4x5_feed')).toContain('loudnorm=I=-16:TP=-1');

    const framingFilters = buildAspectFramingFilters({
      targetW: 1080,
      targetH: 1350,
      framing: { x: 0.25, y: -0.1, scale: 1.2 },
    });
    expect(framingFilters[0]).toContain('flags=lanczos');
    expect(framingFilters[1]).toContain('crop=1080:1350');

    const reelsFilter = buildReelsBlurredFillFilter('v4x5', 'vout');
    expect(reelsFilter).toContain('boxblur=');
    expect(reelsFilter).toContain('overlay=x=0:y=285');

    const revealSe = buildDiagonalClayRevealFilter({ startFrame: 4, lengthFrames: 12, direction: 'se' });
    const revealSw = buildDiagonalClayRevealFilter({ startFrame: 4, lengthFrames: 12, direction: 'sw' });
    expect(revealSe).toContain('clip((N-4)/12,0,1)');
    expect(revealSw).toContain('(W-X)/W');

    // 2. Create 60fps project to test integer-ratio down-convert (60->30 ok, 60->24 refused) + crossfades + music ducking + set_drop + takes
    const createRes = await fetch(`${srv.origin}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'm7-finish-demo', title: 'M7 Finish Demo', fps: 60, aspectRatio: '4:5' }),
    });
    expect(createRes.status).toBe(201);

    const vidImport = await fetch(`${srv.origin}/api/projects/m7-finish-demo/media/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourcePath: 'fixtures/sample-clip.mp4', name: 'hero-shot.mp4' }),
    });
    const { asset: vidAsset } = await vidImport.json();

    const audImport = await fetch(`${srv.origin}/api/projects/m7-finish-demo/media/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourcePath: 'fixtures/sample-clip.mp4', name: 'locked-anthem.mp4', kind: 'audio' }),
    });
    const { asset: audAsset } = await audImport.json();

    // Seed two adjacent Main Video clips with crossfade, per-aspect framing, music clip, music.lock, diagonal clay reveal, and waiting_for_node generation
    const seedOps = await fetch(`${srv.origin}/api/projects/m7-finish-demo/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'owner', name: 'director' },
        ops: [
          { op: 'add_clip', id: 'v_shot_1', trackId: 'trk_video_1', mediaId: vidAsset.id, name: 'Shot 1', startSec: 0, durationSec: 0.4 },
          { op: 'add_clip', id: 'v_shot_2', trackId: 'trk_video_1', mediaId: vidAsset.id, name: 'Shot 2', startSec: 0.4, durationSec: 0.4 },
          { op: 'set_transition', clipId: 'v_shot_2', edge: 'in', transition: { type: 'crossfade', durationSec: 0.15, easing: 'easeInOut' } },
          { op: 'set_framing', clipId: 'v_shot_1', aspect: '4:5', framing: { x: 0.1, y: 0, scale: 1.15 } },
          { op: 'add_clip', id: 'a_music', trackId: 'trk_audio_1', mediaId: audAsset.id, name: 'locked-anthem.mp4', startSec: 0, durationSec: 0.8 },
          { op: 'set_music_lock', track: 'locked-anthem.mp4', startS: 0, dropFrame: 0, fps: 60 },
          { op: 'add_captions', cues: [{ id: 'c_duck', startSec: 0.2, endSec: 0.5, text: 'Ducking test line' }] },
          { op: 'set_duck', clipId: 'a_music', enabled: true, targetDb: -12 },
          { op: 'set_reveal', startFrame: 2, lengthFrames: 10, direction: 'sw', enabled: true },
          { op: 'add_generation', id: 'g_take', clipId: 'c_take', name: 'Take Stack Shot', status: 'waiting_for_node', version: 3, durationSec: 0.4 },
          { op: 'attach_ref', clipId: 'c_take', ref: { id: 'r_orig', role: 'original_reference', path: 'sources/ref.png', sha256: 'hash_good_111' } },
        ],
      }),
    });
    expect(seedOps.status).toBe(200);
    const seeded = await seedOps.json();
    const duckedMusic = seeded.project.timeline.clips.find((c) => c.id === 'a_music');
    expect(duckedMusic.keyframes.some((k) => k.property === 'volume' && k.value === 0.251)).toBe(true);

    // Test set_drop shifts locked music clip and writes project's music.lock copy
    const dropRes = await fetch(`${srv.origin}/api/projects/m7-finish-demo/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'owner', name: 'director' },
        ops: [{ op: 'set_drop', dropFrame: 12, fps: 60 }],
      }),
    });
    expect(dropRes.status).toBe(200);
    const afterDrop = await dropRes.json();
    expect(afterDrop.project.musicLock.dropFrame).toBe(12);
    expect(afterDrop.project.timeline.clips.find((c) => c.id === 'a_music').startSec).toBeCloseTo(0.2, 3);
    const lockCopyText = await fsp.readFile(path.join(tempRoot, 'projects', 'm7-finish-demo', 'music.lock'), 'utf8');
    expect(JSON.parse(lockCopyText).dropFrame).toBe(12);

    // Shift drop back to 0 for clean export window
    await fetch(`${srv.origin}/api/projects/m7-finish-demo/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ actor: { kind: 'owner' }, ops: [{ op: 'set_drop', dropFrame: 0, fps: 60 }] }),
    });

    // Test take stack + set_active_take + stale_version 409 + pinned original_reference hash mismatch blocking export & lint
    const takesRes = await fetch(`${srv.origin}/api/projects/m7-finish-demo/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'agent', name: 'worker-b' },
        ops: [
          { op: 'complete_generation', clipId: 'c_take', takeId: 'take_v3_pass', mediaId: vidAsset.id, originalRefHash: 'hash_good_111', engineId: 'prism-oddity', nodeName: 'node-alpha', gateVerdict: 'Pass', version: 3 },
          { op: 'complete_generation', clipId: 'c_take', takeId: 'take_v4_bad_hash', mediaId: vidAsset.id, originalRefHash: 'hash_mismatched_999', engineId: 'prism-oddity', nodeName: 'node-alpha', gateVerdict: 'Fail', version: 4 },
        ],
      }),
    });
    expect(takesRes.status).toBe(200);

    // Stale version queue_add (v2 < passed v3) must return 409 stale_version
    const staleQueueRes = await fetch(`${srv.origin}/api/projects/m7-finish-demo/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'agent', name: 'worker-b' },
        ops: [{ op: 'queue_add', clipId: 'c_take', version: 2 }],
      }),
    });
    expect(staleQueueRes.status).toBe(409);
    expect((await staleQueueRes.json()).error).toBe('stale_version');

    // Lint flags original_reference_hash_mismatch and active take with mismatched hash blocks export (409)
    const hashLint = await (await fetch(`${srv.origin}/api/projects/m7-finish-demo/lint?preset=threads_9x16`)).json();
    expect(hashLint.issues.some((i) => i.code === 'original_reference_hash_mismatch')).toBe(true);

    const blockedHashExport = await fetch(`${srv.origin}/api/projects/m7-finish-demo/exports`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset: 'instagram_4x5_feed', startSec: 0, endSec: 0.6, fps: 30 }),
    });
    expect(blockedHashExport.status).toBe(409);
    expect((await blockedHashExport.json()).error).toBe('original_reference_hash_mismatch');

    // Switch active take back to the valid take_v3_pass via set_active_take
    const switchTakeRes = await fetch(`${srv.origin}/api/projects/m7-finish-demo/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'owner' },
        ops: [{ op: 'set_active_take', clipId: 'c_take', takeId: 'take_v3_pass' }],
      }),
    });
    expect(switchTakeRes.status).toBe(200);

    // Non-integer FPS down-convert (60 -> 24) refused with HTTP 400 and 1 clear sentence
    const badFpsRes = await fetch(`${srv.origin}/api/projects/m7-finish-demo/exports`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset: 'instagram_4x5_feed', startSec: 0, endSec: 0.6, fps: 24 }),
    });
    expect(badFpsRes.status).toBe(400);
    const badFpsJson = await badFpsRes.json();
    expect(badFpsJson.code).toBe('invalid_export_fps');
    expect(badFpsJson.error).toMatch(/integer ratio/i);

    // Multi-destination batch export at valid integer-ratio down-convert (60 -> 30): Reply 4:5 + Reels 9:16
    const sse = openSseCollector(srv.origin);
    await sse.readyPromise;
    try {
      const batchRes = await fetch(`${srv.origin}/api/projects/m7-finish-demo/exports/batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          presets: ['reply_4x5', 'reels_9x16'],
          startSec: 0,
          endSec: 0.6,
          fps: 30,
        }),
      });
      expect(batchRes.status).toBe(202);
      const batchJson = await batchRes.json();
      expect(batchJson.jobs).toHaveLength(2);

      for (const jobStub of batchJson.jobs) {
        const doneEvt = await sse.waitFor(
          (e) => (e.type === 'export_complete' || e.type === 'export_failed') && e.job?.jobId === jobStub.jobId,
          90_000,
        );
        if (doneEvt.type === 'export_failed') {
          throw new Error(`Batch job ${jobStub.preset} failed: ${doneEvt.job.error}\n${doneEvt.job.logs.join('\n')}`);
        }
        expect(doneEvt.job.audioVerified).toBeDefined();
        expect(doneEvt.job.audioVerified.ok).toBe(true);
        expect(doneEvt.job.audioVerified.summary).toMatch(/Audio verified/i);

        if (doneEvt.job.preset === 'instagram_4x5_feed') {
          expect(doneEvt.job.outputs.some((o) => o.kind === 'finish_json')).toBe(true);
          const finishDisk = JSON.parse(
            await fsp.readFile(path.join(tempRoot, 'projects', 'm7-finish-demo', 'renders', 'finish.json'), 'utf8'),
          );
          expect(finishDisk.targetLufs).toBe(-16);
          expect(finishDisk.width).toBe(1080);
          expect(finishDisk.height).toBe(1350);
          expect(finishDisk.scaleFilter).toBe('lanczos');
          expect(finishDisk.reveal?.direction).toBe('sw');
        }
        if (doneEvt.job.preset === 'short_9x16_cut') {
          const vOut = doneEvt.job.outputs.find((o) => o.kind === 'video');
          const probed = await probeMediaFile(path.join(tempRoot, 'projects', 'm7-finish-demo', vOut.relPath), 'reels');
          const vs = probed.raw.streams.find((s) => s.codec_type === 'video');
          expect(vs.width).toBe(1080);
          expect(vs.height).toBe(1920);
        }
      }
    } finally {
      sse.close();
    }

    // Music lock mismatch returns 409 { error: 'music_lock_mismatch', expected, actual } with NO bypass
    await fetch(`${srv.origin}/api/projects/m7-finish-demo/ops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor: { kind: 'owner' },
        ops: [{ op: 'set_music_lock', track: 'different-track.wav', startS: 0, dropFrame: 0 }],
      }),
    });
    const lockFailRes = await fetch(`${srv.origin}/api/projects/m7-finish-demo/exports`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset: 'instagram_4x5_feed', force: true }),
    });
    expect(lockFailRes.status).toBe(409);
    const lockFailJson = await lockFailRes.json();
    expect(lockFailJson.error).toBe('music_lock_mismatch');
    expect(lockFailJson.expected.track).toBe('different-track.wav');
    expect(lockFailJson.actual.clipId).toBe('a_music');
  }, 120_000);
});
