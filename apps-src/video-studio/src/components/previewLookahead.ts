import { useMemo } from 'react';
import type { MediaAsset, TimelineClip } from '../shared/schema';
import { evaluateClipAtTimelineTime } from '../shared/timeline-ops';
import { isClipGenerationActive } from '../features/generation/generation-adapter';
import { evaluateClipTransitions, isPreviewAssetVideo, type TransitionStyleResult } from './preview-media';

/** NLE-style lookahead: the next video clips are mounted ahead of the playhead, paused and seeked to their
    in-point, so a cut promotes an already-decoded <video> into the picture instead of loading one. */
export const LOOKAHEAD_WINDOW_SEC = 6;
export const LOOKAHEAD_MAX_WARM = 3;

type LookaheadTrack = { id: string; kind: string; order: number; visible: boolean; muted: boolean };

export interface WarmLayer {
  clip: TimelineClip;
  trackOrder: number;
  trackKind: string;
  trackMuted: boolean;
  asset: MediaAsset;
  localOffsetSec: number;
  sourceTimeSec: number;
  evaluated: NonNullable<ReturnType<typeof evaluateClipAtTimelineTime>>;
  transition: TransitionStyleResult;
  warm: true;
}

/** The video clips to keep warm: on each visible visual track the next clip first, then the nearest others,
    all starting within the window and none already on screen. */
export function selectWarmClips(
  clips: readonly TimelineClip[],
  tracks: readonly LookaheadTrack[],
  assetById: ReadonlyMap<string, MediaAsset>,
  playheadSec: number,
  activeIds: ReadonlySet<string>,
  windowSec = LOOKAHEAD_WINDOW_SEC,
  maxWarm = LOOKAHEAD_MAX_WARM,
): TimelineClip[] {
  const trackById = new Map(tracks.map((track) => [track.id, track]));
  const upcoming = clips
    .filter((clip) => {
      const track = trackById.get(clip.trackId);
      if (!track || !track.visible || track.kind === 'audio') return false;
      if (activeIds.has(clip.id) || clip.overlay || clip.slot || isClipGenerationActive(clip)) return false;
      const lead = clip.startSec - playheadSec;
      if (lead <= 0 || lead > windowSec) return false;
      return isPreviewAssetVideo(clip.mediaId ? assetById.get(clip.mediaId) : null);
    })
    .sort((a, b) => a.startSec - b.startSec);
  const nextPerTrack = new Set<string>();
  const first: TimelineClip[] = [];
  const rest: TimelineClip[] = [];
  for (const clip of upcoming) {
    if (nextPerTrack.has(clip.trackId)) rest.push(clip);
    else {
      nextPerTrack.add(clip.trackId);
      first.push(clip);
    }
  }
  return [...first, ...rest].slice(0, maxWarm).sort((a, b) => a.startSec - b.startSec);
}

/** A warm clip as a stack layer, evaluated at its own first frame. */
export function warmLayerFor(clip: TimelineClip, track: LookaheadTrack, asset: MediaAsset): WarmLayer | null {
  const evaluated = evaluateClipAtTimelineTime(clip, clip.startSec);
  if (!evaluated) return null;
  return {
    clip, trackOrder: track.order, trackKind: track.kind, trackMuted: track.muted, asset,
    localOffsetSec: 0, sourceTimeSec: clip.inSec, evaluated, transition: evaluateClipTransitions(clip, 0), warm: true,
  };
}

const KIND_WEIGHT: Record<string, number> = { scene3d: 10, video: 20, overlay: 30, caption: 40 };
const rank = (layer: { trackKind: string; trackOrder: number }) => [KIND_WEIGHT[layer.trackKind] ?? 20, layer.trackOrder] as const;
const atOrBefore = (a: readonly [number, number], b: readonly [number, number]) => a[0] < b[0] || (a[0] === b[0] && a[1] <= b[1]);

/** Each warm layer sits where it will play: after every stack layer of its rank or lower. When it is promoted,
    nothing above it moves, so overlay and scene iframes keep their DOM place and never reload. */
export function withWarmLayers<L extends { clip: { id: string }; trackKind: string; trackOrder: number }>(
  stack: readonly L[],
  warm: readonly L[],
): L[] {
  if (!warm.length) return stack as L[];
  const out = [...stack];
  for (const layer of warm) {
    if (out.some((item) => item.clip.id === layer.clip.id)) continue;
    let index = out.length;
    while (index > 0 && !atOrBefore(rank(out[index - 1]), rank(layer))) index -= 1;
    out.splice(index, 0, layer);
  }
  return out;
}

/** The warm layers for this frame; none in export capture, so headless capture stays deterministic. */
export function useWarmLayers(
  project: { timeline: { clips: TimelineClip[]; tracks: LookaheadTrack[] }; mediaBin: MediaAsset[] } | null | undefined,
  playheadSec: number,
  activeIds: ReadonlySet<string>,
  captureMode: boolean,
): WarmLayer[] {
  const assetById = useMemo(() => new Map((project?.mediaBin ?? []).map((asset) => [asset.id, asset])), [project?.mediaBin]);
  const ids = selectWarmClips(project?.timeline.clips ?? [], project?.timeline.tracks ?? [], assetById, playheadSec, activeIds)
    .map((clip) => clip.id).join('|');
  return useMemo(() => {
    if (captureMode || !project || !ids) return [];
    const tracks = new Map(project.timeline.tracks.map((track) => [track.id, track]));
    return ids.split('|').flatMap((id) => {
      const clip = project.timeline.clips.find((item) => item.id === id);
      const track = clip && tracks.get(clip.trackId);
      const asset = clip?.mediaId ? assetById.get(clip.mediaId) : undefined;
      const layer = clip && track && asset ? warmLayerFor(clip, track, asset) : null;
      return layer ? [layer] : [];
    });
  }, [assetById, captureMode, ids, project]);
}
