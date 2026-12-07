import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCommandCapture } from '../media.mjs';
import { renderCompositedVideoTrack } from '../compositing-export.mjs';
import { compositionMethods } from './composition.mjs';
import { resolveClipFrameWindow, resolveExportWindow } from './frame-time.mjs';

const W = 64;
const H = 64;
const COLORS = {
  red: [255, 0, 0],
  green: [0, 255, 0],
  blue: [0, 0, 255],
  yellow: [255, 255, 0],
  magenta: [255, 0, 255],
  background: [11, 15, 23],
};

// Boundaries chosen so millisecond rounding lands on the wrong side (13/24 s -> 0.542).
function buildCutTimeline(fps, frameCuts) {
  const names = ['red', 'green', 'blue', 'yellow', 'magenta'];
  const clips = [];
  for (let i = 0; i < frameCuts.length - 1; i += 1) {
    clips.push({
      id: `clip_${i}`,
      trackId: 'trk_v',
      mediaId: `med_${names[i]}`,
      name: names[i],
      startSec: frameCuts[i] / fps,
      durationSec: (frameCuts[i + 1] - frameCuts[i]) / fps,
      inSec: i === 2 ? 0.5 : 0,
      playbackRate: 1,
      volume: 1,
    });
  }
  return { clips, expected: frameCuts.slice(0, -1).flatMap((f, i) => Array(frameCuts[i + 1] - f).fill(names[i])) };
}

function classify(r, g, b) {
  let best = 'unknown';
  let bestDist = Infinity;
  for (const [name, [cr, cg, cb]] of Object.entries(COLORS)) {
    const d = (r - cr) ** 2 + (g - cg) ** 2 + (b - cb) ** 2;
    if (d < bestDist) {
      bestDist = d;
      best = name;
    }
  }
  return best;
}

async function decodeFrameColors(videoPath) {
  const rawPath = `${videoPath}.rgb`;
  const res = await runCommandCapture('ffmpeg', ['-y', '-v', 'error', '-i', videoPath, '-f', 'rawvideo', '-pix_fmt', 'rgb24', rawPath]);
  expect(res.exitCode, res.stderr).toBe(0);
  const buf = await fsp.readFile(rawPath);
  const frameBytes = W * H * 3;
  const out = [];
  for (let off = 0; off + frameBytes <= buf.length; off += frameBytes) {
    const center = off + ((H / 2) * W + W / 2) * 3;
    out.push(classify(buf[center], buf[center + 1], buf[center + 2]));
  }
  return out;
}

describe('frame-accurate cut export', () => {
  let tmpRoot;
  let projectStore;
  const project = {
    metadata: { slug: 'cuts', fps: 24, canvas: { aspectRatio: '1:1', width: W, height: H, backgroundColor: '#0b0f17' } },
    timeline: { tracks: [{ id: 'trk_v', kind: 'video', order: 0, visible: true }], clips: [] },
    mediaBin: [],
    captions: { tracks: [] },
  };

  beforeAll(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'vs-frame-acc-'));
    await fsp.mkdir(path.join(tmpRoot, 'media'), { recursive: true });
    for (const name of ['red', 'green', 'blue', 'yellow', 'magenta']) {
      const [r, g, b] = COLORS[name];
      const hex = `0x${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
      const rel = `media/${name}.mp4`;
      const res = await runCommandCapture('ffmpeg', [
        '-y', '-v', 'error', '-f', 'lavfi', '-i', `color=c=${hex}:s=${W}x${H}:r=30:d=3`,
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', path.join(tmpRoot, rel),
      ]);
      expect(res.exitCode, res.stderr).toBe(0);
      project.mediaBin.push({ id: `med_${name}`, kind: 'video', name, relPath: rel, durationSec: 3 });
    }
    projectStore = {
      workspaceDir: tmpRoot,
      getProject: async () => project,
      getProjectDir: async () => tmpRoot,
    };
  }, 60_000);

  afterAll(async () => {
    if (tmpRoot) await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  async function renderBothPipelines(fps, frameCuts) {
    const { clips, expected } = buildCutTimeline(fps, frameCuts);
    project.timeline.clips = clips;
    const win = resolveExportWindow({ clips, fps });
    const common = {
      project,
      activeVisualClips: clips,
      mediaById: new Map(project.mediaBin.map((a) => [a.id, a])),
      capturedScenePaths: new Map(),
      windowStart: win.windowStart,
      windowEnd: win.windowEnd,
      durationSec: win.durationSec,
      width: W,
      height: H,
      fps,
      theme: 'dark',
    };
    const simpleOut = path.join(tmpRoot, `simple-${fps}.mkv`);
    await compositionMethods.composeVisualTimeline.call({ projectStore }, { ...common, outPath: simpleOut });
    const layeredOut = path.join(tmpRoot, `layered-${fps}.mkv`);
    await renderCompositedVideoTrack({ ...common, projectStore, outPath: layeredOut, tmpDir: tmpRoot });
    return { expected, simple: await decodeFrameColors(simpleOut), layered: await decodeFrameColors(layeredOut) };
  }

  it.each([
    [24, [0, 13, 15, 35, 37, 49]],
    [25, [0, 13, 15, 36, 38, 50]],
    [30, [0, 17, 19, 41, 44, 60]],
    [60, [0, 31, 33, 70, 71, 90]],
  ])('every cut lands on its exact frame at %i fps (including 1-2 frame holds)', async (fps, cuts) => {
    const { expected, simple, layered } = await renderBothPipelines(fps, cuts);
    expect(simple).toEqual(expected);
    expect(layered).toEqual(expected);
  }, 60_000);
});

describe('frame-rational export window', () => {
  it('keeps a 2-frame hold at 24 fps instead of clamping it to 0.25 s', () => {
    const win = resolveExportWindow({ clips: [], startSec: 1, endSec: 1 + 2 / 24, fps: 24 });
    expect(win.totalFrames).toBe(2);
    expect(win.durationSec).toBeCloseTo(0.083333, 6);
  });

  it('never exports fewer than one frame', () => {
    const win = resolveExportWindow({ clips: [], startSec: 2, endSec: 2, fps: 30 });
    expect(win.totalFrames).toBe(1);
    expect(win.durationSec).toBeCloseTo(1 / 30, 9);
  });

  it('derives the default window from the last clip end in whole frames', () => {
    const clips = [{ startSec: 0, durationSec: 2103 / 24 }];
    const win = resolveExportWindow({ clips, fps: 24 });
    expect(win.totalFrames).toBe(2103);
  });

  it('snaps clip spans to integer frames with exact source offsets', () => {
    const clip = { startSec: 13 / 24, durationSec: 2 / 24, inSec: 0.5, playbackRate: 1 };
    const span = resolveClipFrameWindow(clip, { windowStart: 0, windowEnd: 49 / 24, fps: 24 });
    expect(span.relStartFrame).toBe(13);
    expect(span.relEndFrame).toBe(15);
    expect(span.frames).toBe(2);
    expect(span.sourceInSec).toBe(0.5);
    const late = resolveClipFrameWindow(clip, { windowStart: 14 / 24, windowEnd: 49 / 24, fps: 24 });
    expect(late.relStartFrame).toBe(0);
    expect(late.frames).toBe(1);
    expect(late.sourceInSec).toBeCloseTo(0.5 + 1 / 24, 9);
  });
});
