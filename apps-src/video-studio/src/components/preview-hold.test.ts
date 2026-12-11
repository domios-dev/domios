import { describe, expect, it } from 'vitest';
import { heldStack, mergeHeldLayers } from './useHeldOutgoingLayers';
import { hasDecodedFrame } from './preview-media';
import { overlayStageLayout } from '../features/overlays/OverlayClipHost';

const layer = (id: string) => ({ clip: { id } });
const ids = (layers: readonly { clip: { id: string } }[]) => layers.map((item) => item.clip.id);

describe('holding the outgoing picture across a cut', () => {
  it('keeps a 3D scene under the incoming video until the video has a frame', () => {
    const scene = [layer('scene3d')];
    const video = [layer('clip-b')];
    const held = heldStack(scene, video, true);
    // The scene keeps its place first, so React never moves (and reloads) its iframe; the video sits above.
    expect(ids(held.layers)).toEqual(['scene3d', 'clip-b']);
    expect([...held.heldIds]).toEqual(['scene3d']);
    expect(heldStack(scene, video, false).layers).toBe(video);
  });

  it('keeps every held layer in its original slot among surviving layers', () => {
    expect(ids(mergeHeldLayers([layer('bg'), layer('clip-a'), layer('title')], [layer('bg'), layer('clip-b'), layer('title')])))
      .toEqual(['bg', 'clip-a', 'clip-b', 'title']);
    expect(ids(mergeHeldLayers([layer('clip-a')], [layer('clip-b'), layer('title')]))).toEqual(['clip-a', 'clip-b', 'title']);
  });

  it('holds nothing when the cut removed nothing', () => {
    const current = [layer('clip-a'), layer('title')];
    const result = heldStack([layer('clip-a')], current, true);
    expect(result.layers).toBe(current);
    expect(result.heldIds.size).toBe(0);
  });

  it('counts a video as ready only on a decoded frame after its seek', () => {
    expect(hasDecodedFrame({ readyState: 1, videoWidth: 0, seeking: false })).toBe(false);
    expect(hasDecodedFrame({ readyState: 2, videoWidth: 0, seeking: false })).toBe(false);
    expect(hasDecodedFrame({ readyState: 4, videoWidth: 1080, seeking: true })).toBe(false);
    expect(hasDecodedFrame({ readyState: 2, videoWidth: 1080, seeking: false })).toBe(true);
  });
});

describe('overlays on a small stage', () => {
  it('lay out at the project canvas and scale down to the stage, as in export', () => {
    const portrait = overlayStageLayout(304, 540, 1080, 1920);
    expect(portrait.layoutWidth).toBe(1080);
    expect(portrait.layoutHeight).toBe(1920);
    expect(portrait.frameStyle).toMatchObject({ width: '1080px', height: '1920px', transformOrigin: '0 0' });
    expect(Number(String(portrait.frameStyle.transform).match(/scale\(([\d.]+)\)/)?.[1])).toBeCloseTo(304 / 1080, 5);
  });

  it('render as is when the stage is the canvas (export capture) or the canvas is unknown', () => {
    expect(overlayStageLayout(1080, 1920, 1080, 1920).frameStyle).toEqual({});
    expect(overlayStageLayout(640, 360).layoutWidth).toBe(640);
  });
});
