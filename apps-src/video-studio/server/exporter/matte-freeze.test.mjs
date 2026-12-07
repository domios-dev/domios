import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCommandCapture } from '../media.mjs';
import { AddClipOpSchema, UpdateClipOpSchema } from '../ops/schemas.mjs';
import { applyClipAndAudioOp } from '../ops/mutate-clips.mjs';
import { compositionMethods } from './composition.mjs';
import { planCutSegments } from './segment-cache.mjs';
import { previewMethods } from './preview.mjs';
import { resolveExportWindow } from './frame-time.mjs';

const W = 64;
const H = 64;
const FPS = 24;
const RED = [255, 0, 0];
const BLUE = [0, 0, 255];
// Each source frame N is flat gray N*4, so a decoded level names the frame it came from.
const FRAME_LEVEL_STEP = 4;

function near(px, [r, g, b], tol = 12) {
  return Math.abs(px[0] - r) <= tol && Math.abs(px[1] - g) <= tol && Math.abs(px[2] - b) <= tol;
}

async function ffmpeg(args) {
  const res = await runCommandCapture('ffmpeg', ['-y', '-v', 'error', ...args]);
  expect(res.exitCode, res.stderr).toBe(0);
}

async function decodeRgbFrames(file, width, height) {
  const rawPath = `${file}.rgb`;
  await ffmpeg(['-i', file, '-f', 'rawvideo', '-pix_fmt', 'rgb24', rawPath]);
  const buf = await fsp.readFile(rawPath);
  const frameBytes = width * height * 3;
  const frames = [];
  for (let off = 0; off + frameBytes <= buf.length; off += frameBytes) {
    const at = (x, y) => {
      const i = off + (y * width + x) * 3;
      return [buf[i], buf[i + 1], buf[i + 2]];
    };
    frames.push(at);
  }
  return frames;
}

describe('clip matte and freeze-frame compositing (real FFmpeg)', () => {
  let tmpRoot;
  let projectStore;
  const project = {
    metadata: { slug: 'snatch', fps: FPS, canvas: { aspectRatio: '1:1', width: W, height: H, backgroundColor: '#000000' } },
    timeline: {
      tracks: [
        { id: 'trk_bg', kind: 'video', order: 0, visible: true },
        { id: 'trk_fg', kind: 'video', order: 1, visible: true },
      ],
      clips: [],
    },
    mediaBin: [],
    captions: { tracks: [] },
  };
  const ctx = () => ({ projectStore, getLoopbackOrigin: () => null });

  beforeAll(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'vs-matte-freeze-'));
    const media = path.join(tmpRoot, 'media');
    await fsp.mkdir(media, { recursive: true });
    const src = (name) => path.join(media, name);
    await ffmpeg(['-f', 'lavfi', '-i', `color=c=0x0000ff:s=${W}x${H}`, '-frames:v', '1', src('bg.png')]);
    await ffmpeg(['-f', 'lavfi', '-i', `color=c=0xff0000:s=${W}x${H}`, '-frames:v', '1', src('fg.png')]);
    // Luma matte: white left half. Alpha matte: black RGB everywhere, opaque left half only.
    await ffmpeg(['-f', 'lavfi', '-i', `color=c=black:s=${W}x${H},format=gray,geq=lum='if(lt(X,${W / 2}),255,0)'`, '-frames:v', '1', src('matte_luma.png')]);
    await ffmpeg(['-f', 'lavfi', '-i', `color=c=black:s=${W}x${H},format=gray,geq=lum='if(lt(X,${W / 4}),255,0)'`, '-frames:v', '1', src('matte_quarter.png')]);
    await ffmpeg([
      '-f', 'lavfi', '-i', `color=c=black:s=${W}x${H},format=rgba,geq=r=0:g=0:b=0:a='if(lt(X,${W / 2}),255,0)'`,
      '-frames:v', '1', '-pix_fmt', 'rgba', src('matte_alpha.png'),
    ]);
    await ffmpeg([
      '-f', 'lavfi', '-i', `color=c=black:s=${W}x${H}:r=${FPS}:d=2.5,format=rgb24,geq=r='N*${FRAME_LEVEL_STEP}':g='N*${FRAME_LEVEL_STEP}':b='N*${FRAME_LEVEL_STEP}'`,
      '-c:v', 'libx264rgb', '-qp', '0', '-preset', 'ultrafast', src('count.mkv'),
    ]);
    project.mediaBin.push(
      { id: 'med_bg', kind: 'image', name: 'bg', relPath: 'media/bg.png' },
      { id: 'med_fg', kind: 'image', name: 'fg', relPath: 'media/fg.png' },
      { id: 'med_matte_luma', kind: 'image', name: 'matte luma', relPath: 'media/matte_luma.png' },
      { id: 'med_matte_alpha', kind: 'image', name: 'matte alpha', relPath: 'media/matte_alpha.png' },
      { id: 'med_matte_quarter', kind: 'image', name: 'matte quarter', relPath: 'media/matte_quarter.png' },
      { id: 'med_count', kind: 'video', name: 'count', relPath: 'media/count.mkv', durationSec: 2.5 },
    );
    projectStore = {
      workspaceDir: tmpRoot,
      getProject: async () => project,
      getProjectDir: async () => tmpRoot,
    };
  }, 60_000);

  afterAll(async () => {
    if (tmpRoot) await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  function clip(id, trackId, mediaId, durationFrames, extra = {}) {
    const durationSec = durationFrames / FPS;
    return { id, trackId, mediaId, name: id, startSec: 0, durationSec, inSec: 0, outSec: durationSec, playbackRate: 1, volume: 1, ...extra };
  }

  async function exportTimeline(clips, name) {
    project.timeline.clips = clips;
    const win = resolveExportWindow({ clips, fps: FPS });
    const outPath = path.join(tmpRoot, `${name}.mkv`);
    await compositionMethods.composeVisualTimeline.call(ctx(), {
      project,
      activeVisualClips: clips,
      mediaById: new Map(project.mediaBin.map((a) => [a.id, a])),
      capturedScenePaths: new Map(),
      windowStart: win.windowStart,
      windowEnd: win.windowEnd,
      durationSec: win.durationSec,
      width: W,
      height: H,
      fps: FPS,
      theme: 'dark',
      outPath,
    });
    return decodeRgbFrames(outPath, W, H);
  }

  async function previewFrame(clips, timeSec, name) {
    project.timeline.clips = clips;
    const png = await previewMethods.renderFramePng.call(ctx(), 'snatch', { timeSec, aspect: '1:1' });
    const pngPath = path.join(tmpRoot, `${name}.png`);
    await fsp.writeFile(pngPath, png);
    const [frame] = await decodeRgbFrames(pngPath, 1080, 1080);
    return frame;
  }

  it.each([
    ['luma', 'med_matte_luma', RED, BLUE],
    ['luma_invert', 'med_matte_luma', BLUE, RED],
    ['alpha', 'med_matte_alpha', RED, BLUE],
    ['alpha_invert', 'med_matte_alpha', BLUE, RED],
  ])('matteMode %s cuts the foreground over the lower track in export and preview', async (mode, matteId, left, right) => {
    const clips = [
      clip('bg', 'trk_bg', 'med_bg', 6),
      clip('fg', 'trk_fg', 'med_fg', 6, { matteMediaId: matteId, matteMode: mode }),
    ];
    const frames = await exportTimeline(clips, `matte-${mode}`);
    expect(frames).toHaveLength(6);
    for (const at of frames) {
      expect(near(at(12, 32), left), `left ${at(12, 32)}`).toBe(true);
      expect(near(at(52, 32), right), `right ${at(52, 32)}`).toBe(true);
    }

    const preview = await previewFrame(clips, 2 / FPS, `preview-${mode}`);
    expect(near(preview(200, 540), left), `preview left ${preview(200, 540)}`).toBe(true);
    expect(near(preview(880, 540), right), `preview right ${preview(880, 540)}`).toBe(true);
  }, 60_000);

  it('freezeFrameSec holds the exact source frame for the whole clip at 24 fps', async () => {
    const frames = await exportTimeline([clip('hold', 'trk_fg', 'med_count', 36, { freezeFrameSec: 48 / FPS })], 'freeze');
    expect(frames).toHaveLength(36);
    for (const at of frames) {
      const [r, g, b] = at(32, 32);
      expect(Math.abs(r - 48 * FRAME_LEVEL_STEP), `level ${r}`).toBeLessThanOrEqual(1.5);
      expect(Math.abs(g - r)).toBeLessThanOrEqual(2);
      expect(Math.abs(b - r)).toBeLessThanOrEqual(2);
    }
  }, 60_000);

  it('a frozen clip composes with its matte and animated scale keyframes', async () => {
    const clips = [
      clip('bg', 'trk_bg', 'med_bg', 30),
      clip('hold', 'trk_fg', 'med_count', 30, {
        freezeFrameSec: 48 / FPS,
        matteMediaId: 'med_matte_quarter',
        compositingKeyframes: [
          { id: 'k0', property: 'xf.scale', timeSec: 0, value: 1, easing: 'linear' },
          { id: 'k1', property: 'xf.scale', timeSec: 29 / FPS, value: 1.5, easing: 'linear' },
        ],
      }),
    ];
    const frames = await exportTimeline(clips, 'freeze-matte-keys');
    expect(frames).toHaveLength(30);
    const level = 48 * FRAME_LEVEL_STEP;
    const held = [level, level, level];
    for (const at of frames) {
      // The matte keeps the left quarter: its far edge stays held at every zoom, the right side shows the background.
      expect(near(at(4, 32), held, 3), `held ${at(4, 32)}`).toBe(true);
      expect(near(at(56, 32), BLUE), `bg ${at(56, 32)}`).toBe(true);
    }
    // Zooming 1 -> 1.5 about the centre pushes the matte edge from x=16 to x=8, so column 12 flips to background.
    expect(near(frames[0](12, 32), held, 3), `first ${frames[0](12, 32)}`).toBe(true);
    expect(near(frames[29](12, 32), BLUE), `last ${frames[29](12, 32)}`).toBe(true);

    const preview = await previewFrame(clips, 10 / FPS, 'preview-freeze');
    expect(near(preview(100, 540), held, 3), `preview held ${preview(100, 540)}`).toBe(true);
    expect(near(preview(950, 540), BLUE), `preview bg ${preview(950, 540)}`).toBe(true);
  }, 90_000);

  it('matte and freeze clips bypass the cut-only segment cache', () => {
    for (const extra of [{ matteMediaId: 'med_matte_luma' }, { freezeFrameSec: 1 }]) {
      const clips = [clip('c', 'trk_fg', 'med_count', 12, extra)];
      project.timeline.clips = clips;
      const plan = planCutSegments({
        project,
        activeVisualClips: clips,
        mediaById: new Map(project.mediaBin.map((a) => [a.id, a])),
        windowStartFrame: 0,
        windowEndFrame: 12,
        fps: FPS,
        presetCfg: {},
        canvasWidth: W,
        canvasHeight: H,
      });
      expect(plan).toMatchObject({ eligible: false, reason: 'generalized_compositing' });
    }
  });
});

describe('matte and freeze clip ops', () => {
  const actor = { kind: 'agent', name: 'test' };
  const newResult = () => ({ inverseOps: [], addedClipIds: [], updatedClipIds: [], removedClipIds: [], changedFields: [] });
  const newDraft = () => ({
    timeline: { tracks: [{ id: 'trk_v', kind: 'video', order: 0, visible: true }], clips: [] },
    mediaBin: [
      { id: 'med_raw', kind: 'video', name: 'raw', relPath: 'media/raw.mp4', durationSec: 4 },
      { id: 'med_matte', kind: 'image', name: 'matte', relPath: 'media/m.png' },
      { id: 'med_song', kind: 'audio', name: 'song', relPath: 'media/s.wav', durationSec: 4 },
    ],
  });
  const apply = (draft, op, schema) => applyClipAndAudioOp(draft, schema.parse(op), { actor, nowIso: '', nowMs: 0 }, newResult());

  it('adds, updates and clears a matte and freeze frame', async () => {
    const draft = newDraft();
    await apply(
      draft,
      { op: 'add_clip', id: 'c1', trackId: 'trk_v', mediaId: 'med_raw', durationSec: 1.5, matteMediaId: 'med_matte', matteMode: 'alpha', freezeFrameSec: 2 },
      AddClipOpSchema,
    );
    expect(draft.timeline.clips[0]).toMatchObject({ matteMediaId: 'med_matte', matteMode: 'alpha', freezeFrameSec: 2 });

    await apply(draft, { op: 'update_clip', clipId: 'c1', matteMode: 'luma_invert', freezeFrameSec: 3 }, UpdateClipOpSchema);
    expect(draft.timeline.clips[0]).toMatchObject({ matteMode: 'luma_invert', freezeFrameSec: 3 });

    await apply(draft, { op: 'update_clip', clipId: 'c1', matteMediaId: null, freezeFrameSec: null }, UpdateClipOpSchema);
    expect(draft.timeline.clips[0]).not.toHaveProperty('matteMediaId');
    expect(draft.timeline.clips[0]).not.toHaveProperty('matteMode');
    expect(draft.timeline.clips[0]).not.toHaveProperty('freezeFrameSec');
  });

  it('refuses unknown or audio mattes, freezes on stills and freezes past the source end', async () => {
    const draft = newDraft();
    const add = (extra) =>
      apply(draft, { op: 'add_clip', trackId: 'trk_v', mediaId: 'med_raw', durationSec: 1, ...extra }, AddClipOpSchema);
    await expect(add({ matteMediaId: 'med_missing' })).rejects.toMatchObject({ code: 'invalid_matte_media' });
    await expect(add({ matteMediaId: 'med_song' })).rejects.toMatchObject({ code: 'invalid_matte_media' });
    await expect(add({ freezeFrameSec: 4 })).rejects.toMatchObject({ code: 'invalid_freeze_frame' });
    await expect(
      apply(draft, { op: 'add_clip', trackId: 'trk_v', mediaId: 'med_matte', durationSec: 1, freezeFrameSec: 0 }, AddClipOpSchema),
    ).rejects.toMatchObject({ code: 'invalid_freeze_frame' });
    expect(() => AddClipOpSchema.parse({ op: 'add_clip', matteMode: 'chroma' })).toThrow();
  });
});
