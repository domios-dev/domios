/** Clip box geometry on the timeline canvas, NLE style: a box spans exactly its clip's time, so a short clip
    never spills over its neighbour; a 1 px seam keeps back-to-back clips readable as separate cuts. */
export const CLIP_SEAM_PX = 1;
/** Below this width a clip shows no title: the text could not fit inside the box. */
export const CLIP_LABEL_MIN_PX = 24;

export function clipBoxWidth(durationSec: number, zoomPxPerSec: number): number {
  return Math.max(2, durationSec * zoomPxPerSec - CLIP_SEAM_PX);
}

/** Corners shrink with the box so a thin clip stays a sliver, not a pill wider than its time. */
export function clipCornerRadius(width: number, max = 6): number {
  return Math.max(0, Math.min(max, Math.floor(width / 3)));
}

/** A caption cue already drawn as part of a clip on the captions lane: drawing it again stacks two labels. */
export function cueCoveredByClip(
  cue: { startSec: number; endSec: number },
  laneClips: readonly { startSec: number; durationSec: number }[],
): boolean {
  const eps = 1e-6;
  return laneClips.some((clip) => clip.startSec <= cue.startSec + eps && clip.startSec + clip.durationSec >= cue.endSec - eps);
}
