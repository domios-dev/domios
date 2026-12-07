import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SegmentCache, buildConcatList, computeSegmentKey, planCutSegments } from './segment-cache.mjs';

const FPS = 24;
const media = new Map([
  ['m_a', { id: 'm_a', kind: 'video' }],
  ['m_b', { id: 'm_b', kind: 'image' }],
  ['m_s', { id: 'm_s', kind: 'html_scene' }],
]);
const project = { metadata: { canvas: { width: 1080, height: 1920 } }, timeline: { tracks: [], clips: [] } };

function clip(id, startFrame, frames, extra = {}) {
  return { id, trackId: 'trk_v', mediaId: 'm_a', startSec: startFrame / FPS, durationSec: frames / FPS, inSec: 0, playbackRate: 1, ...extra };
}

function plan(clips, windowEndFrame = 60) {
  return planCutSegments({
    project,
    activeVisualClips: clips,
    mediaById: media,
    windowStartFrame: 0,
    windowEndFrame,
    fps: FPS,
    presetCfg: { mode: 'master' },
    canvasWidth: 1080,
    canvasHeight: 1920,
  });
}

describe('planCutSegments', () => {
  it('splits a cut-only timeline into frame-exact clip and gap segments', () => {
    const result = plan([clip('b', 13, 2, { mediaId: 'm_b' }), clip('a', 0, 13), clip('c', 20, 30)]);
    expect(result.eligible).toBe(true);
    expect(result.segments.map((s) => [s.startFrame, s.endFrame, s.clip?.id ?? null])).toEqual([
      [0, 13, 'a'],
      [13, 15, 'b'],
      [15, 20, null],
      [20, 50, 'c'],
      [50, 60, null],
    ]);
  });

  it.each([
    ['overlap', [clip('a', 0, 14), clip('b', 13, 5)]],
    ['transition', [clip('a', 0, 13), clip('b', 13, 5, { transitionIn: { type: 'crossfade', durationSec: 0.2 } })]],
    ['blend_mode', [clip('a', 0, 13, { blendMode: 'screen' })]],
    ['overlay', [clip('a', 0, 13, { overlay: { overlayDir: 'overlays/x' } })]],
    ['text_clip', [clip('a', 0, 13, { mediaId: null, textContent: { text: 'Hi' } })]],
    ['unsupported_media', [clip('a', 0, 13, { mediaId: 'm_s' })]],
    ['reveal', [clip('a', 0, 13, { reveal: { enabled: true } })]],
  ])('falls back to the full render for %s', (reason, clips) => {
    expect(plan(clips)).toMatchObject({ eligible: false, reason });
  });
});

describe('computeSegmentKey', () => {
  const base = { fps: FPS, width: 1080, height: 1920, renderContext: { codec: ['-crf', '16'] } };
  const stat = { size: 1000, mtimeMs: 1_700_000_000_000 };
  const key = (c, overrides = {}) =>
    computeSegmentKey({
      ...base,
      segment: { startFrame: Math.round(c.startSec * FPS), endFrame: Math.round((c.startSec + c.durationSec) * FPS), clip: c, asset: media.get(c.mediaId) },
      sourceAbsPath: '/media/a.mp4',
      sourceStat: stat,
      ...overrides,
    });

  it('is stable when a cut only moves on the timeline', () => {
    expect(key(clip('a', 0, 13))).toBe(key(clip('renamed', 40, 13, { name: 'other' })));
  });

  it('changes with source, trim, length, output settings or source file updates', () => {
    const k = key(clip('a', 0, 13));
    expect(key(clip('a', 0, 13, { inSec: 0.5 }))).not.toBe(k);
    expect(key(clip('a', 0, 12))).not.toBe(k);
    expect(key(clip('a', 0, 13, { transform: { opacity: 0.5 } }))).not.toBe(k);
    expect(key(clip('a', 0, 13), { width: 1920, height: 1080 })).not.toBe(k);
    expect(key(clip('a', 0, 13), { sourceStat: { ...stat, mtimeMs: stat.mtimeMs + 1000 } })).not.toBe(k);
    expect(key(clip('a', 0, 13), { renderContext: { codec: ['-crf', '18'] } })).not.toBe(k);
  });
});

describe('SegmentCache', () => {
  let dir;
  let clock;
  let cache;

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vs-segcache-'));
    clock = 1_700_000_000_000;
    cache = new SegmentCache({ dir, capBytes: 250, now: () => new Date((clock += 1000)) });
  });

  afterEach(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });

  async function put(key, bytes) {
    const tmp = cache.tempPathFor(key);
    await fsp.writeFile(tmp, Buffer.alloc(bytes, 1));
    return cache.commit(key, tmp);
  }

  it('misses unknown keys and hits committed segments', async () => {
    expect(await cache.lookup('k1')).toBeNull();
    const committed = await put('k1', 10);
    expect(await cache.lookup('k1')).toBe(committed);
  });

  it('evicts least-recently-used segments first and keeps the current render', async () => {
    await put('old', 100);
    await put('mid', 100);
    await put('new', 100);
    await cache.lookup('old');
    const result = await cache.evict({ protectedKeys: new Set(['new']) });
    expect(result.removed).toEqual(['mid.mp4']);
    expect(result.totalBytes).toBe(200);
    expect(await cache.lookup('mid')).toBeNull();
    expect(await cache.lookup('old')).not.toBeNull();
  });

  it('never evicts protected segments even above the cap', async () => {
    await put('a', 200);
    await put('b', 200);
    const result = await cache.evict({ protectedKeys: new Set(['a', 'b']) });
    expect(result.removed).toEqual([]);
    expect(result.totalBytes).toBe(400);
  });
});

it('writes an ffconcat list with forward slashes and escaped quotes', () => {
  expect(buildConcatList(['C:\\cache\\a.mp4', "/tmp/it's.mp4"])).toBe(
    "ffconcat version 1.0\nfile 'C:/cache/a.mp4'\nfile '/tmp/it'\\''s.mp4'\n",
  );
});
