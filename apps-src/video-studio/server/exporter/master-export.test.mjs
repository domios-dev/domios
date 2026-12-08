import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer } from '../index.mjs';
import { runCommandCapture } from '../media.mjs';

// 24 fps cut list with a 2-frame hold (13..15) and a 1-frame hold (35..36).
const CUTS = [0, 13, 15, 35, 36, 49];
const NAMES = ['red', 'green', 'blue', 'yellow', 'magenta'];
const RGB = {
  red: [255, 0, 0],
  green: [0, 255, 0],
  blue: [0, 0, 255],
  yellow: [255, 255, 0],
  magenta: [255, 0, 255],
  background: [11, 15, 23],
};

function classify(r, g, b) {
  let best = 'unknown';
  let bestDist = Infinity;
  for (const [name, [cr, cg, cb]] of Object.entries(RGB)) {
    const d = (r - cr) ** 2 + (g - cg) ** 2 + (b - cb) ** 2;
    if (d < bestDist) {
      bestDist = d;
      best = name;
    }
  }
  return best;
}

async function probeVideo(filePath) {
  const res = await runCommandCapture('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0', '-count_frames',
    '-show_entries', 'stream=width,height,nb_read_frames,color_space,color_transfer,color_primaries',
    '-of', 'json', filePath,
  ]);
  expect(res.exitCode, res.stderr).toBe(0);
  return JSON.parse(res.stdout).streams[0];
}

async function frameColors(filePath, tmpDir) {
  const rawPath = path.join(tmpDir, `${path.basename(filePath)}.rgb`);
  const res = await runCommandCapture('ffmpeg', ['-y', '-v', 'error', '-i', filePath, '-vf', 'scale=36:64', '-f', 'rawvideo', '-pix_fmt', 'rgb24', rawPath]);
  expect(res.exitCode, res.stderr).toBe(0);
  const buf = await fsp.readFile(rawPath);
  const frameBytes = 36 * 64 * 3;
  const colors = [];
  for (let off = 0; off + frameBytes <= buf.length; off += frameBytes) {
    const c = off + (32 * 36 + 18) * 3;
    colors.push(classify(buf[c], buf[c + 1], buf[c + 2]));
  }
  return colors;
}

describe('9:16 master export at 24 fps with segment cache and batch import', () => {
  let tempRoot;
  let srv;
  const slug = 'city-ep1';

  async function api(method, url, body) {
    const res = await fetch(`${srv.origin}${url}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  }

  function waitForJob(jobId) {
    return new Promise((resolve) => {
      const unsubscribe = srv.sseHub.subscribe((chunk) => {
        const line = chunk.split('\n').find((l) => l.startsWith('data: '));
        if (!line) return;
        const event = JSON.parse(line.slice(6));
        if (event.job?.jobId !== jobId) return;
        if (event.type === 'export_complete' || event.type === 'export_failed') {
          queueMicrotask(() => unsubscribe());
          resolve(event.job);
        }
      });
    });
  }

  async function exportMaster() {
    const started = await api('POST', `/api/projects/${slug}/exports`, { preset: 'hero_16x9_master' });
    expect(started.status).toBe(202);
    const done = waitForJob(started.json.jobId);
    const job = await done;
    expect(job.status, job.error).toBe('completed');
    return job;
  }

  beforeAll(async () => {
    tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'vs-master-916-'));
    await fsp.mkdir(path.join(tempRoot, 'footage'), { recursive: true });
    for (const name of NAMES) {
      const hex = `0x${RGB[name].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
      const res = await runCommandCapture('ffmpeg', [
        '-y', '-v', 'error', '-f', 'lavfi', '-i', `color=c=${hex}:s=72x128:r=24:d=3`,
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', path.join(tempRoot, 'footage', `${name}.mp4`),
      ]);
      expect(res.exitCode, res.stderr).toBe(0);
    }
    srv = await startServer({
      host: '127.0.0.1',
      port: 0,
      workspaceDir: tempRoot,
      projectsDir: path.join(tempRoot, 'projects'),
      keepaliveMs: 5000,
    });
    const created = await api('POST', '/api/projects', { slug, title: 'Domios City Ep1', fps: 24, aspectRatio: '9:16' });
    expect(created.status).toBe(201);
  }, 60_000);

  afterAll(async () => {
    if (srv) await srv.close();
    if (tempRoot) await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  });

  it('batch-imports clips in input order and refuses any path outside the workspace', async () => {
    const escaped = await api('POST', `/api/projects/${slug}/media/import-batch`, {
      paths: ['footage/red.mp4', '../outside.mp4'],
    });
    expect(escaped.status).toBe(403);
    const before = await api('GET', `/api/projects/${slug}?relink=0`);
    expect(before.json.mediaBin).toHaveLength(0);

    const paths = [...NAMES.map((n) => `footage/${n}.mp4`), 'footage/missing.mp4', 'footage/red.mp4'];
    const res = await api('POST', `/api/projects/${slug}/media/import-batch`, { paths, concurrency: 4 });
    expect(res.status).toBe(201);
    expect(res.json.concurrency).toBe(4);
    expect(res.json.results.map((r) => r.path)).toEqual(paths);
    expect(res.json.imported.map((a) => a.name)).toEqual(NAMES.map((n) => `${n}.mp4`));
    expect(res.json.failed).toEqual([expect.objectContaining({ path: 'footage/missing.mp4', status: 404 })]);
    expect(res.json.results[6]).toMatchObject({ ok: true, duplicate: true });
    const after = await api('GET', `/api/projects/${slug}?relink=0`);
    expect(after.json.mediaBin).toHaveLength(NAMES.length);
  }, 60_000);

  it('masters a 9:16 project at 1080x1920 with exact 24 fps cuts, BT.709 tags and cached segments', async () => {
    const project = (await api('GET', `/api/projects/${slug}?relink=0`)).json;
    const mediaByName = new Map(project.mediaBin.map((a) => [a.name, a.id]));
    const ops = NAMES.map((name, i) => ({
      op: 'add_clip',
      id: `cut_${i}`,
      trackId: 'trk_video_1',
      mediaId: mediaByName.get(`${name}.mp4`),
      startSec: CUTS[i] / 24,
      durationSec: (CUTS[i + 1] - CUTS[i]) / 24,
    }));
    expect((await api('POST', `/api/projects/${slug}/ops`, { ops })).status).toBe(200);

    const first = await exportMaster();
    expect(first.segmentCache).toEqual({ hits: 0, misses: NAMES.length, evicted: 0 });
    const video = first.outputs.find((o) => o.kind === 'video');
    expect(video.filename).toMatch(new RegExp(`^${slug}-9x16-master-`));
    const stream = await probeVideo(video.absPath);
    expect(stream).toMatchObject({
      width: 1080,
      height: 1920,
      color_space: 'bt709',
      color_transfer: 'bt709',
      color_primaries: 'bt709',
    });
    expect(Number(stream.nb_read_frames)).toBe(CUTS.at(-1));
    const expected = CUTS.slice(0, -1).flatMap((f, i) => Array(CUTS[i + 1] - f).fill(NAMES[i]));
    expect(await frameColors(video.absPath, tempRoot)).toEqual(expected);

    // Ripple-free retime of one cut: only that segment re-encodes.
    const retime = await api('POST', `/api/projects/${slug}/ops`, {
      ops: [{ op: 'update_clip', clipId: 'cut_4', durationSec: 14 / 24 }],
    });
    expect(retime.status, JSON.stringify(retime.json)).toBe(200);
    const second = await exportMaster();
    expect(second.segmentCache).toEqual({ hits: NAMES.length - 1, misses: 1, evicted: 0 });
    const secondVideo = second.outputs.find((o) => o.kind === 'video');
    expect(Number((await probeVideo(secondVideo.absPath)).nb_read_frames)).toBe(CUTS.at(-1) + 1);

    const cacheDir = path.join(tempRoot, 'projects', slug, 'cache', 'segments');
    expect((await fsp.readdir(cacheDir)).filter((n) => n.endsWith('.mp4'))).toHaveLength(NAMES.length + 1);

    // A cross-cut transition falls back to the full-timeline render with the same delivery contract.
    const fade = await api('POST', `/api/projects/${slug}/ops`, {
      ops: [{ op: 'set_transition', clipId: 'cut_3', edge: 'in', transition: { type: 'crossfade', durationSec: 1 / 24 } }],
    });
    expect(fade.status, JSON.stringify(fade.json)).toBe(200);
    const third = await exportMaster();
    expect(third.segmentCache).toBeUndefined();
    expect(third.logs.join('\n')).toContain('Segment cache bypassed (transition)');
    const thirdStream = await probeVideo(third.outputs.find((o) => o.kind === 'video').absPath);
    expect(thirdStream).toMatchObject({ width: 1080, height: 1920, color_space: 'bt709', color_transfer: 'bt709', color_primaries: 'bt709' });
    expect(Number(thirdStream.nb_read_frames)).toBe(CUTS.at(-1) + 1);
  }, 180_000);
});
