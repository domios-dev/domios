import { describe, expect, it } from 'vitest';
import type { MediaAsset, TimelineClip } from '../shared/schema';
import { LOOKAHEAD_MAX_WARM, selectWarmClips, withWarmLayers } from './previewLookahead';

const video = { id: 'm-video', kind: 'video' } as MediaAsset;
const still = { id: 'm-still', kind: 'image' } as MediaAsset;
const assets = new Map([[video.id, video], [still.id, still]]);
const tracks = [
  { id: 'main', kind: 'video', order: 0, visible: true, muted: false },
  { id: 'cutouts', kind: 'video', order: 1, visible: true, muted: false },
  { id: 'hidden', kind: 'video', order: 2, visible: false, muted: false },
];
const clip = (id: string, trackId: string, startSec: number, mediaId = video.id, extra: Partial<TimelineClip> = {}) =>
  ({ id, trackId, startSec, durationSec: 1, inSec: 2, mediaId, ...extra }) as TimelineClip;

describe('lookahead preload', () => {
  it('warms the next clip on every visible track first, then the nearest others, at most three', () => {
    const clips = [
      clip('a1', 'main', 0), clip('a2', 'main', 1), clip('a3', 'main', 2), clip('a4', 'main', 3),
      clip('c1', 'cutouts', 4.5), clip('h1', 'hidden', 1.2), clip('s1', 'main', 1.5, still.id),
      clip('o1', 'main', 1.1, video.id, { overlay: {} as TimelineClip['overlay'] }), clip('far', 'main', 9),
    ];
    const warm = selectWarmClips(clips, tracks, assets, 0.5, new Set(['a1']));
    expect(warm.map((c) => c.id)).toEqual(['a2', 'a3', 'c1']);
    expect(warm.length).toBeLessThanOrEqual(LOOKAHEAD_MAX_WARM);
  });

  it('drops clips already on screen or behind the playhead, and finds nothing after a far scrub', () => {
    const clips = [clip('a1', 'main', 0), clip('a2', 'main', 1)];
    expect(selectWarmClips(clips, tracks, assets, 0.5, new Set(['a1', 'a2']))).toEqual([]);
    expect(selectWarmClips(clips, tracks, assets, 30, new Set())).toEqual([]);
  });

  it('places a warm layer where it will play, so promotion moves nothing above it', () => {
    const layer = (id: string, trackKind: string, trackOrder: number) => ({ clip: { id }, trackKind, trackOrder });
    const stack = [layer('scene', 'scene3d', 0), layer('v1', 'video', 0), layer('title', 'overlay', 3)];
    const out = withWarmLayers(stack, [layer('v2', 'video', 0), layer('cut', 'video', 1)]);
    expect(out.map((item) => item.clip.id)).toEqual(['scene', 'v1', 'v2', 'cut', 'title']);
    expect(withWarmLayers(stack, [])).toBe(stack);
    expect(withWarmLayers(stack, [layer('v1', 'video', 0)]).length).toBe(3);
  });
});
