import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer } from './index.mjs';
import { registerServerOperationCases } from './server-operation-cases.mjs';
import { probeMediaFile, runCommandCapture } from './media.mjs';
import { captureHtmlSceneFrames } from './capture.mjs';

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

  registerServerOperationCases({
    getContext: () => ({ tempRoot, srv }),
    openSseCollector,
  });

});
