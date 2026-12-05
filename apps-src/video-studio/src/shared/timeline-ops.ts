import type {
  AspectFraming,
  BeatGrid,
  CaptionCue,
  ClipKeyframe,
  ClipStatus,
  CubicBezierTuple,
  FrameRate,
  KeyframeEasing,
  TimelineClip,
  TimelineState,
  Vec2,
} from './schema';

export const MIN_CLIP_DURATION_SEC = 0.05;
export const DEFAULT_SNAP_THRESHOLD_SEC = 0.15;
export const DEFAULT_MAX_HISTORY = 100;
const TIME_EPSILON = 1e-6;

// ============================================================================
// Pure Time & Cloning Helpers
// ============================================================================

export function roundTime(sec: number): number {
  if (!Number.isFinite(sec)) return 0;
  const rounded = Math.round(sec * 1_000_000) / 1_000_000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

export function getClipEndSec(clip: TimelineClip): number {
  return roundTime(clip.startSec + clip.durationSec);
}

export function getTimelineDurationSec(timeline: TimelineState): number {
  let maxEnd = 0;
  for (const clip of timeline.clips) {
    const end = getClipEndSec(clip);
    if (end > maxEnd) maxEnd = end;
  }
  return roundTime(maxEnd);
}

export function getTrackClips(timeline: TimelineState, trackId: string): TimelineClip[] {
  return timeline.clips
    .filter((c) => c.trackId === trackId)
    .sort((a, b) => a.startSec - b.startSec || a.id.localeCompare(b.id));
}

export function hasTrackOverlap(
  timeline: TimelineState,
  trackId: string,
  epsilon = 1e-4,
): boolean {
  const clips = getTrackClips(timeline, trackId);
  for (let i = 1; i < clips.length; i++) {
    const prevEnd = getClipEndSec(clips[i - 1]);
    if (clips[i].startSec < prevEnd - epsilon) {
      return true;
    }
  }
  return false;
}

function cloneKeyframe(kf: ClipKeyframe): ClipKeyframe {
  const bezier = kf.bezier ? ([...kf.bezier] as CubicBezierTuple) : undefined;
  if (kf.property === 'position' || kf.property === 'scale') {
    return {
      ...kf,
      value: { x: kf.value.x, y: kf.value.y },
      ...(bezier ? { bezier } : {}),
    };
  }
  return {
    ...kf,
    ...(bezier ? { bezier } : {}),
  };
}

function cloneClip(clip: TimelineClip): TimelineClip {
  return {
    ...clip,
    transform: {
      ...clip.transform,
      crop: { ...clip.transform.crop },
    },
    keyframes: clip.keyframes.map(cloneKeyframe),
    transitionIn: clip.transitionIn ? { ...clip.transitionIn } : clip.transitionIn,
    transitionOut: clip.transitionOut ? { ...clip.transitionOut } : clip.transitionOut,
    sceneProps: clip.sceneProps ? { ...clip.sceneProps } : undefined,
    textContent: clip.textContent ? { ...clip.textContent } : undefined,
    framing: clip.framing
      ? Object.fromEntries(Object.entries(clip.framing).map(([k, v]) => [k, { ...v }]))
      : undefined,
    takes: clip.takes ? clip.takes.map((t) => ({ ...t })) : undefined,
  };
}

function sortKeyframes(keyframes: ClipKeyframe[]): ClipKeyframe[] {
  return [...keyframes].sort(
    (a, b) =>
      a.property.localeCompare(b.property) ||
      a.timeOffsetSec - b.timeOffsetSec ||
      a.id.localeCompare(b.id),
  );
}

/**
 * Ensures zero overlaps on `trackId` by pushing any colliding clips downstream
 * in ascending start order. Pure: returns a new array of all clips.
 */
function resolveTrackOverlapsForward(
  allClips: TimelineClip[],
  trackId: string,
  anchorClipId?: string,
): TimelineClip[] {
  const trackClips = allClips
    .filter((c) => c.trackId === trackId)
    .sort((a, b) => {
      if (a.startSec !== b.startSec) return a.startSec - b.startSec;
      if (anchorClipId) {
        if (a.id === anchorClipId) return -1;
        if (b.id === anchorClipId) return 1;
      }
      return a.id.localeCompare(b.id);
    });

  const adjustedById = new Map<string, TimelineClip>();
  let cursorEnd = 0;

  for (let i = 0; i < trackClips.length; i++) {
    const clip = trackClips[i];
    if (i > 0 && clip.startSec < cursorEnd - TIME_EPSILON) {
      const shifted: TimelineClip = {
        ...cloneClip(clip),
        startSec: roundTime(cursorEnd),
      };
      adjustedById.set(shifted.id, shifted);
      cursorEnd = getClipEndSec(shifted);
    } else {
      adjustedById.set(clip.id, clip);
      cursorEnd = getClipEndSec(clip);
    }
  }

  return allClips.map((c) => adjustedById.get(c.id) ?? c);
}

/**
 * Shifts downstream clips on `trackId` (clips starting at or after `afterSec`)
 * by `deltaSec`, then resolves any overlap to guarantee non-overlapping track invariant.
 */
function shiftDownstreamOnTrack(
  allClips: TimelineClip[],
  trackId: string,
  afterSec: number,
  deltaSec: number,
  excludeClipId?: string,
  minStartSec = 0,
): TimelineClip[] {
  if (Math.abs(deltaSec) < TIME_EPSILON) {
    return resolveTrackOverlapsForward(allClips, trackId, excludeClipId);
  }

  const shifted = allClips.map((clip) => {
    if (clip.trackId !== trackId || clip.id === excludeClipId) return clip;
    if (clip.startSec >= afterSec - TIME_EPSILON) {
      const nextStart = roundTime(Math.max(minStartSec, clip.startSec + deltaSec));
      return {
        ...cloneClip(clip),
        startSec: nextStart,
      };
    }
    return clip;
  });

  return resolveTrackOverlapsForward(shifted, trackId, excludeClipId);
}

// ============================================================================
// Magnetic Snapping
// ============================================================================

export type SnapSource = 'zero' | 'playhead' | 'clip_start' | 'clip_end' | 'beat';

export interface SnapResult {
  snappedSec: number;
  didSnap: boolean;
  snapTargetSec: number | null;
  snapSource: SnapSource | null;
}

export interface MagneticSnapOptions {
  excludeClipIds?: readonly string[];
  playheadSec?: number;
  beatTimesSec?: readonly number[];
  thresholdSec?: number;
  enabled?: boolean;
}

/**
 * Extracts sorted beat timestamps (in seconds) from a `BeatGrid` (`beat_grid.json`).
 */
export function extractBeatTimesSec(beatGrid: BeatGrid | null | undefined): number[] {
  if (!beatGrid || !Array.isArray(beatGrid.beats) || beatGrid.beats.length === 0) return [];
  const fps = beatGrid.fps > 0 ? beatGrid.fps : 30;
  const times: number[] = [];
  for (const pt of beatGrid.beats) {
    if (typeof pt === 'number' && Number.isFinite(pt) && pt >= 0) {
      times.push(roundTime(pt / fps));
    } else if (pt && typeof pt === 'object') {
      if (typeof pt.timeSec === 'number' && Number.isFinite(pt.timeSec) && pt.timeSec >= 0) {
        times.push(roundTime(pt.timeSec));
      } else if (typeof pt.frame === 'number' && Number.isFinite(pt.frame) && pt.frame >= 0) {
        times.push(roundTime(pt.frame / fps));
      }
    }
  }
  return [...new Set(times)].sort((a, b) => a - b);
}

/**
 * Computes magnetic snapping for a clip's leading or trailing edge against:
 * - timeline origin (`0`)
 * - optional playhead position
 * - start and end edges of all other clips across all tracks
 */
export function computeMagneticSnap(
  timeline: TimelineState,
  proposedStartSec: number,
  clipDurationSec: number,
  options: MagneticSnapOptions = {},
): SnapResult {
  const clampedStart = roundTime(Math.max(0, proposedStartSec));
  const enabled = options.enabled ?? timeline.snapEnabled;
  const threshold = options.thresholdSec ?? timeline.snapThresholdSec ?? DEFAULT_SNAP_THRESHOLD_SEC;

  if (!enabled || threshold <= 0) {
    return {
      snappedSec: clampedStart,
      didSnap: false,
      snapTargetSec: null,
      snapSource: null,
    };
  }

  const excluded = new Set(options.excludeClipIds ?? []);
  const targets: Array<{ sec: number; source: SnapSource }> = [{ sec: 0, source: 'zero' }];

  if (options.playheadSec !== undefined && Number.isFinite(options.playheadSec)) {
    targets.push({ sec: roundTime(Math.max(0, options.playheadSec)), source: 'playhead' });
  }

  if (options.beatTimesSec && options.beatTimesSec.length > 0) {
    for (const beatSec of options.beatTimesSec) {
      if (Number.isFinite(beatSec) && beatSec >= 0) {
        targets.push({ sec: roundTime(beatSec), source: 'beat' });
      }
    }
  }

  for (const clip of timeline.clips) {
    if (excluded.has(clip.id)) continue;
    targets.push({ sec: roundTime(clip.startSec), source: 'clip_start' });
    targets.push({ sec: getClipEndSec(clip), source: 'clip_end' });
  }

  const proposedEnd = roundTime(clampedStart + clipDurationSec);
  let bestDistance = threshold + TIME_EPSILON;
  let bestResult: SnapResult = {
    snappedSec: clampedStart,
    didSnap: false,
    snapTargetSec: null,
    snapSource: null,
  };

  for (const target of targets) {
    // Check leading edge
    const startDist = Math.abs(clampedStart - target.sec);
    if (startDist < bestDistance) {
      bestDistance = startDist;
      bestResult = {
        snappedSec: roundTime(Math.max(0, target.sec)),
        didSnap: true,
        snapTargetSec: target.sec,
        snapSource: target.source,
      };
    }

    // Check trailing edge
    const candidateStartFromEnd = roundTime(target.sec - clipDurationSec);
    if (candidateStartFromEnd >= -TIME_EPSILON) {
      const endDist = Math.abs(proposedEnd - target.sec);
      if (endDist < bestDistance) {
        bestDistance = endDist;
        bestResult = {
          snappedSec: roundTime(Math.max(0, candidateStartFromEnd)),
          didSnap: true,
          snapTargetSec: target.sec,
          snapSource: target.source,
        };
      }
    }
  }

  return bestResult;
}

// ============================================================================
// Add, Move, Trim, Split, Delete (Pure & Immutable)
// ============================================================================

export interface AddClipOptions {
  ripple?: boolean;
}

export function addClip(
  timeline: TimelineState,
  clip: TimelineClip,
  options: AddClipOptions = {},
): TimelineState {
  if (!timeline.tracks.some((t) => t.id === clip.trackId)) {
    throw new Error(`Track "${clip.trackId}" does not exist`);
  }
  if (timeline.clips.some((c) => c.id === clip.id)) {
    throw new Error(`Clip "${clip.id}" already exists`);
  }
  if (clip.durationSec < MIN_CLIP_DURATION_SEC) {
    throw new Error(`Clip duration must be at least ${MIN_CLIP_DURATION_SEC}s`);
  }
  if (clip.outSec <= clip.inSec) {
    throw new Error('Clip outSec must be greater than inSec');
  }

  const normalized: TimelineClip = {
    ...cloneClip(clip),
    startSec: roundTime(Math.max(0, clip.startSec)),
    durationSec: roundTime(clip.durationSec),
    inSec: roundTime(Math.max(0, clip.inSec)),
    outSec: roundTime(clip.outSec),
  };

  const ripple = options.ripple ?? timeline.rippleEnabled;
  let nextClips: TimelineClip[];

  if (ripple) {
    const shifted = timeline.clips.map((existing) => {
      if (existing.trackId !== normalized.trackId) return existing;
      const existingEnd = getClipEndSec(existing);
      if (existing.startSec >= normalized.startSec - TIME_EPSILON || existingEnd > normalized.startSec + TIME_EPSILON) {
        return {
          ...cloneClip(existing),
          startSec: roundTime(existing.startSec + normalized.durationSec),
        };
      }
      return existing;
    });
    nextClips = resolveTrackOverlapsForward(
      [...shifted, normalized],
      normalized.trackId,
      normalized.id,
    );
  } else {
    nextClips = [...timeline.clips, normalized];
  }

  return {
    ...timeline,
    clips: nextClips,
  };
}

export interface MoveClipOptions {
  targetTrackId?: string;
  snap?: boolean;
  playheadSec?: number;
  snapThresholdSec?: number;
  ripple?: boolean;
}

export interface MoveClipResult {
  timeline: TimelineState;
  snap: SnapResult;
}

export function moveClip(
  timeline: TimelineState,
  clipId: string,
  newStartSec: number,
  options: MoveClipOptions = {},
): MoveClipResult {
  const clip = timeline.clips.find((c) => c.id === clipId);
  if (!clip) {
    throw new Error(`Clip "${clipId}" not found`);
  }

  const targetTrackId = options.targetTrackId ?? clip.trackId;
  if (!timeline.tracks.some((t) => t.id === targetTrackId)) {
    throw new Error(`Target track "${targetTrackId}" does not exist`);
  }

  const snap = computeMagneticSnap(timeline, newStartSec, clip.durationSec, {
    excludeClipIds: [clipId],
    playheadSec: options.playheadSec,
    thresholdSec: options.snapThresholdSec,
    enabled: options.snap,
  });

  const movedClip: TimelineClip = {
    ...cloneClip(clip),
    trackId: targetTrackId,
    startSec: snap.snappedSec,
  };

  const ripple = options.ripple ?? timeline.rippleEnabled;
  let nextClips = timeline.clips.map((c) => (c.id === clipId ? movedClip : c));

  if (ripple) {
    // If moved off its original track, close the gap left behind on the old track
    if (targetTrackId !== clip.trackId) {
      nextClips = shiftDownstreamOnTrack(
        nextClips,
        clip.trackId,
        getClipEndSec(clip),
        -clip.durationSec,
        undefined,
        clip.startSec,
      );
    }
    // Guarantee zero overlaps on the destination track
    nextClips = resolveTrackOverlapsForward(nextClips, targetTrackId, movedClip.id);
  }

  return {
    timeline: {
      ...timeline,
      clips: nextClips,
    },
    snap,
  };
}

export interface TrimClipOptions {
  minDurationSec?: number;
  ripple?: boolean;
}

export function trimClipStart(
  timeline: TimelineState,
  clipId: string,
  newStartSec: number,
  options: TrimClipOptions = {},
): TimelineState {
  const clip = timeline.clips.find((c) => c.id === clipId);
  if (!clip) {
    throw new Error(`Clip "${clipId}" not found`);
  }

  const minDuration = options.minDurationSec ?? MIN_CLIP_DURATION_SEC;
  const rate = clip.playbackRate > 0 ? clip.playbackRate : 1;
  const minDeltaFromOrigin = -clip.startSec;
  const minDeltaFromSource = -clip.inSec / rate;
  const minDelta = Math.max(minDeltaFromOrigin, minDeltaFromSource);
  const maxDelta = clip.durationSec - minDuration;

  const rawDelta = newStartSec - clip.startSec;
  const appliedDelta = roundTime(clamp(rawDelta, minDelta, Math.max(minDelta, maxDelta)));
  const nextDuration = roundTime(Math.max(minDuration, clip.durationSec - appliedDelta));
  const nextInSec = roundTime(Math.max(0, clip.inSec + appliedDelta * rate));
  const ripple = options.ripple ?? timeline.rippleEnabled;

  // In ripple mode, clip stays anchored at original startSec and downstream clips shift by duration delta
  const nextStartSec = ripple ? clip.startSec : roundTime(Math.max(0, clip.startSec + appliedDelta));

  const nextKeyframes = sortKeyframes(
    clip.keyframes.map((kf) => ({
      ...cloneKeyframe(kf),
      timeOffsetSec: roundTime(clamp(kf.timeOffsetSec - appliedDelta, 0, nextDuration)),
    })),
  );

  const updatedClip: TimelineClip = {
    ...cloneClip(clip),
    startSec: nextStartSec,
    durationSec: nextDuration,
    inSec: nextInSec,
    keyframes: nextKeyframes,
  };

  let nextClips = timeline.clips.map((c) => (c.id === clipId ? updatedClip : c));

  if (ripple) {
    const durationDelta = roundTime(nextDuration - clip.durationSec);
    nextClips = shiftDownstreamOnTrack(
      nextClips,
      clip.trackId,
      getClipEndSec(clip),
      durationDelta,
      clipId,
      getClipEndSec(updatedClip),
    );
  }

  return {
    ...timeline,
    clips: nextClips,
  };
}

export function trimClipEnd(
  timeline: TimelineState,
  clipId: string,
  newEndSec: number,
  options: TrimClipOptions = {},
): TimelineState {
  const clip = timeline.clips.find((c) => c.id === clipId);
  if (!clip) {
    throw new Error(`Clip "${clipId}" not found`);
  }

  const minDuration = options.minDurationSec ?? MIN_CLIP_DURATION_SEC;
  const rate = clip.playbackRate > 0 ? clip.playbackRate : 1;
  const maxDurationFromSource =
    clip.sourceDurationSec !== undefined
      ? Math.max(minDuration, (clip.sourceDurationSec - clip.inSec) / rate)
      : Number.POSITIVE_INFINITY;

  const requestedDuration = newEndSec - clip.startSec;
  const nextDuration = roundTime(clamp(requestedDuration, minDuration, maxDurationFromSource));
  const nextOutSec = roundTime(clip.inSec + nextDuration * rate);
  const oldEndSec = getClipEndSec(clip);

  const nextKeyframes = sortKeyframes(
    clip.keyframes.map((kf) => ({
      ...cloneKeyframe(kf),
      timeOffsetSec: roundTime(clamp(kf.timeOffsetSec, 0, nextDuration)),
    })),
  );

  const updatedClip: TimelineClip = {
    ...cloneClip(clip),
    durationSec: nextDuration,
    outSec: nextOutSec,
    keyframes: nextKeyframes,
  };

  let nextClips = timeline.clips.map((c) => (c.id === clipId ? updatedClip : c));

  const ripple = options.ripple ?? timeline.rippleEnabled;
  if (ripple) {
    const durationDelta = roundTime(nextDuration - clip.durationSec);
    nextClips = shiftDownstreamOnTrack(
      nextClips,
      clip.trackId,
      oldEndSec,
      durationDelta,
      clipId,
      getClipEndSec(updatedClip),
    );
  }

  return {
    ...timeline,
    clips: nextClips,
  };
}

export interface SplitClipOptions {
  rightClipId?: string;
  minDurationSec?: number;
}

export interface SplitClipResult {
  timeline: TimelineState;
  leftClip: TimelineClip;
  rightClip: TimelineClip;
}

/**
 * Splits a clip at `playheadSec` (shortcut `S`).
 * Returns `null` if `playheadSec` is outside the splittable interior of the clip.
 */
export function splitClipAtPlayhead(
  timeline: TimelineState,
  clipId: string,
  playheadSec: number,
  options: SplitClipOptions = {},
): SplitClipResult | null {
  const clip = timeline.clips.find((c) => c.id === clipId);
  if (!clip) {
    throw new Error(`Clip "${clipId}" not found`);
  }

  const minDuration = options.minDurationSec ?? MIN_CLIP_DURATION_SEC;
  const splitSec = roundTime(playheadSec);
  const clipEndSec = getClipEndSec(clip);

  if (splitSec <= clip.startSec + minDuration - TIME_EPSILON) return null;
  if (splitSec >= clipEndSec - minDuration + TIME_EPSILON) return null;

  const leftDuration = roundTime(splitSec - clip.startSec);
  const rightDuration = roundTime(clipEndSec - splitSec);
  const rate = clip.playbackRate > 0 ? clip.playbackRate : 1;
  const splitSourceSec = roundTime(clip.inSec + leftDuration * rate);

  const existingIds = new Set(timeline.clips.map((c) => c.id));
  let rightId = options.rightClipId ?? `${clip.id}_part2`;
  if (existingIds.has(rightId)) {
    let suffix = 2;
    while (existingIds.has(`${clip.id}_part${suffix}`)) {
      suffix++;
    }
    rightId = `${clip.id}_part${suffix}`;
  }

  const leftKeyframes = sortKeyframes(
    clip.keyframes
      .filter((kf) => kf.timeOffsetSec <= leftDuration + TIME_EPSILON)
      .map(cloneKeyframe),
  );

  const rightKeyframes = sortKeyframes(
    clip.keyframes
      .filter((kf) => kf.timeOffsetSec >= leftDuration - TIME_EPSILON)
      .map((kf) => ({
        ...cloneKeyframe(kf),
        id: `${kf.id}_r`,
        timeOffsetSec: roundTime(Math.max(0, kf.timeOffsetSec - leftDuration)),
      })),
  );

  const leftClip: TimelineClip = {
    ...cloneClip(clip),
    durationSec: leftDuration,
    outSec: splitSourceSec,
    transitionOut: null,
    keyframes: leftKeyframes,
  };

  const rightClip: TimelineClip = {
    ...cloneClip(clip),
    id: rightId,
    startSec: splitSec,
    durationSec: rightDuration,
    inSec: splitSourceSec,
    outSec: clip.outSec,
    transitionIn: null,
    keyframes: rightKeyframes,
  };

  const nextClips: TimelineClip[] = [];
  for (const c of timeline.clips) {
    if (c.id === clipId) {
      nextClips.push(leftClip, rightClip);
    } else {
      nextClips.push(c);
    }
  }

  return {
    timeline: {
      ...timeline,
      clips: nextClips,
    },
    leftClip,
    rightClip,
  };
}

export interface DeleteClipOptions {
  ripple?: boolean;
}

/**
 * Deletes a clip (shortcut `Del`). When `ripple` is enabled, downstream clips
 * on the same track shift left to close the gap without creating overlaps.
 */
export function deleteClip(
  timeline: TimelineState,
  clipId: string,
  options: DeleteClipOptions = {},
): TimelineState {
  const clip = timeline.clips.find((c) => c.id === clipId);
  if (!clip) {
    return timeline;
  }

  const remaining = timeline.clips.filter((c) => c.id !== clipId);
  const ripple = options.ripple ?? timeline.rippleEnabled;

  if (!ripple) {
    return {
      ...timeline,
      clips: remaining,
    };
  }

  // Find nearest upstream clip end on the same track to prevent shifting into it
  let upstreamEnd = 0;
  for (const other of remaining) {
    if (other.trackId === clip.trackId && other.startSec < clip.startSec) {
      upstreamEnd = Math.max(upstreamEnd, getClipEndSec(other));
    }
  }

  const nextClips = shiftDownstreamOnTrack(
    remaining,
    clip.trackId,
    clip.startSec,
    -clip.durationSec,
    undefined,
    upstreamEnd,
  );

  return {
    ...timeline,
    clips: nextClips,
  };
}

/**
 * Sets or clears (`null`) a lightweight production status mark on a clip.
 * Pure & immutable.
 */
export function setClipStatus(
  timeline: TimelineState,
  clipId: string,
  status: ClipStatus | null,
): TimelineState {
  const clip = timeline.clips.find((c) => c.id === clipId);
  if (!clip) {
    throw new Error(`Clip "${clipId}" not found`);
  }

  const nextClip = cloneClip(clip);
  if (status === null) {
    delete nextClip.status;
  } else {
    nextClip.status = status;
  }

  return {
    ...timeline,
    clips: timeline.clips.map((c) => (c.id === clipId ? nextClip : c)),
  };
}

// ============================================================================
// Keyframe Upsert, Removal & Interpolation
// ============================================================================

function solveCubicBezierY(x: number, bezier: CubicBezierTuple): number {
  const [x1, y1, x2, y2] = bezier;
  const clampedX = clamp(x, 0, 1);
  if (clampedX <= 0) return 0;
  if (clampedX >= 1) return 1;

  const sampleX = (u: number) =>
    3 * (1 - u) * (1 - u) * u * x1 + 3 * (1 - u) * u * u * x2 + u * u * u;
  const sampleY = (u: number) =>
    3 * (1 - u) * (1 - u) * u * y1 + 3 * (1 - u) * u * u * y2 + u * u * u;

  let lo = 0;
  let hi = 1;
  let u = clampedX;
  for (let i = 0; i < 20; i++) {
    u = (lo + hi) * 0.5;
    const estX = sampleX(u);
    if (Math.abs(estX - clampedX) < 1e-6) break;
    if (estX < clampedX) {
      lo = u;
    } else {
      hi = u;
    }
  }
  return sampleY(u);
}

export function evaluateEasing(
  t: number,
  easing: KeyframeEasing,
  bezier?: CubicBezierTuple,
): number {
  const u = clamp(t, 0, 1);
  switch (easing) {
    case 'linear':
      return u;
    case 'easeIn':
      return u * u;
    case 'easeOut':
      return 1 - (1 - u) * (1 - u);
    case 'easeInOut':
      return u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2;
    case 'cubicBezier':
      return solveCubicBezierY(u, bezier ?? [0.25, 0.1, 0.25, 1]);
  }
}

export function upsertKeyframe(
  timeline: TimelineState,
  clipId: string,
  keyframe: ClipKeyframe,
): TimelineState {
  const clip = timeline.clips.find((c) => c.id === clipId);
  if (!clip) {
    throw new Error(`Clip "${clipId}" not found`);
  }

  const normalized: ClipKeyframe = {
    ...cloneKeyframe(keyframe),
    timeOffsetSec: roundTime(clamp(keyframe.timeOffsetSec, 0, clip.durationSec)),
  };

  const filtered = clip.keyframes.filter(
    (existing) =>
      existing.id !== normalized.id &&
      !(
        existing.property === normalized.property &&
        Math.abs(existing.timeOffsetSec - normalized.timeOffsetSec) < 1e-4
      ),
  );

  const updatedClip: TimelineClip = {
    ...cloneClip(clip),
    keyframes: sortKeyframes([...filtered, normalized]),
  };

  return {
    ...timeline,
    clips: timeline.clips.map((c) => (c.id === clipId ? updatedClip : c)),
  };
}

export function removeKeyframe(
  timeline: TimelineState,
  clipId: string,
  keyframeId: string,
): TimelineState {
  const clip = timeline.clips.find((c) => c.id === clipId);
  if (!clip) {
    throw new Error(`Clip "${clipId}" not found`);
  }

  const updatedClip: TimelineClip = {
    ...cloneClip(clip),
    keyframes: clip.keyframes.filter((kf) => kf.id !== keyframeId).map(cloneKeyframe),
  };

  return {
    ...timeline,
    clips: timeline.clips.map((c) => (c.id === clipId ? updatedClip : c)),
  };
}

export interface EvaluatedClipProperties {
  position: Vec2;
  scale: Vec2;
  opacity: number;
  rotation: number;
  volume: number;
}

function interpolateScalarTrack(
  frames: Array<{ timeOffsetSec: number; value: number; easing: KeyframeEasing; bezier?: CubicBezierTuple }>,
  t: number,
  fallback: number,
): number {
  if (frames.length === 0) return fallback;
  const sorted = [...frames].sort((a, b) => a.timeOffsetSec - b.timeOffsetSec);
  if (t <= sorted[0].timeOffsetSec) return sorted[0].value;
  const last = sorted[sorted.length - 1];
  if (t >= last.timeOffsetSec) return last.value;

  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i];
    const b = sorted[i + 1];
    if (t >= a.timeOffsetSec && t <= b.timeOffsetSec) {
      const span = b.timeOffsetSec - a.timeOffsetSec;
      if (span <= TIME_EPSILON) return b.value;
      const eased = evaluateEasing((t - a.timeOffsetSec) / span, a.easing, a.bezier);
      return a.value + (b.value - a.value) * eased;
    }
  }
  return last.value;
}

function interpolateVec2Track(
  frames: Array<{ timeOffsetSec: number; value: Vec2; easing: KeyframeEasing; bezier?: CubicBezierTuple }>,
  t: number,
  fallback: Vec2,
): Vec2 {
  if (frames.length === 0) return { x: fallback.x, y: fallback.y };
  const sorted = [...frames].sort((a, b) => a.timeOffsetSec - b.timeOffsetSec);
  if (t <= sorted[0].timeOffsetSec) return { x: sorted[0].value.x, y: sorted[0].value.y };
  const last = sorted[sorted.length - 1];
  if (t >= last.timeOffsetSec) return { x: last.value.x, y: last.value.y };

  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i];
    const b = sorted[i + 1];
    if (t >= a.timeOffsetSec && t <= b.timeOffsetSec) {
      const span = b.timeOffsetSec - a.timeOffsetSec;
      if (span <= TIME_EPSILON) return { x: b.value.x, y: b.value.y };
      const eased = evaluateEasing((t - a.timeOffsetSec) / span, a.easing, a.bezier);
      return {
        x: a.value.x + (b.value.x - a.value.x) * eased,
        y: a.value.y + (b.value.y - a.value.y) * eased,
      };
    }
  }
  return { x: last.value.x, y: last.value.y };
}

/**
 * Evaluates keyframed `position`, `scale`, `opacity`, `rotation`, and `volume`
 * at clip-local `timeOffsetSec`.
 */
export function interpolateClipKeyframes(
  clip: TimelineClip,
  timeOffsetSec: number,
): EvaluatedClipProperties {
  const t = clamp(timeOffsetSec, 0, clip.durationSec);

  const posFrames = clip.keyframes.filter((k) => k.property === 'position');
  const scaleFrames = clip.keyframes.filter((k) => k.property === 'scale');
  const opacityFrames = clip.keyframes.filter((k) => k.property === 'opacity');
  const rotationFrames = clip.keyframes.filter((k) => k.property === 'rotation');
  const volumeFrames = clip.keyframes.filter((k) => k.property === 'volume');

  return {
    position: interpolateVec2Track(posFrames, t, { x: clip.transform.x, y: clip.transform.y }),
    scale: interpolateVec2Track(scaleFrames, t, {
      x: clip.transform.scaleX,
      y: clip.transform.scaleY,
    }),
    opacity: clamp(interpolateScalarTrack(opacityFrames, t, clip.transform.opacity), 0, 1),
    rotation: interpolateScalarTrack(rotationFrames, t, clip.transform.rotationDeg),
    volume: clamp(interpolateScalarTrack(volumeFrames, t, clip.volume), 0, 2),
  };
}

/**
 * Evaluates clip properties at global timeline time `timelineSec`.
 * Returns `null` when the clip is inactive at `timelineSec`.
 */
export function evaluateClipAtTimelineTime(
  clip: TimelineClip,
  timelineSec: number,
): EvaluatedClipProperties | null {
  if (timelineSec < clip.startSec - TIME_EPSILON) return null;
  if (timelineSec >= getClipEndSec(clip) - TIME_EPSILON) return null;
  return interpolateClipKeyframes(clip, timelineSec - clip.startSec);
}

// ============================================================================
// SRT Import / Export Helpers (Browser & Node Safe)
// ============================================================================

export function formatSrtTimestamp(sec: number): string {
  const totalMs = Math.max(0, Math.round(sec * 1000));
  const ms = totalMs % 1000;
  const totalSeconds = Math.floor(totalMs / 1000);
  const seconds = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const minutes = totalMinutes % 60;
  const hours = Math.floor(totalMinutes / 60);

  const hh = String(hours).padStart(2, '0');
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  const mmm = String(ms).padStart(3, '0');
  return `${hh}:${mm}:${ss},${mmm}`;
}

export function parseSrtTimestamp(ts: string): number {
  const match = ts.trim().match(/^(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})$/);
  if (!match) {
    throw new Error(`Invalid SRT timestamp: "${ts}"`);
  }
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const ms = Number(match[4].padEnd(3, '0'));
  return roundTime(hours * 3600 + minutes * 60 + seconds + ms / 1000);
}

/**
 * Parses UTF-8 SRT subtitle content into sorted, validated `CaptionCue[]`.
 */
export function parseSrtToCues(srtText: string, idPrefix = 'cue'): CaptionCue[] {
  const cleaned = srtText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
  if (!cleaned) return [];

  const blocks = cleaned.split(/\n{2,}/);
  const cues: CaptionCue[] = [];

  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => l.length > 0);
    if (lines.length < 2) continue;

    // Optional sequence number on first line
    const timeLineIndex = lines[0].includes('-->') ? 0 : 1;
    const timeLine = lines[timeLineIndex];
    if (!timeLine || !timeLine.includes('-->')) continue;

    const [rawStart, rawEnd] = timeLine.split('-->').map((part) => part.trim());
    if (!rawStart || !rawEnd) continue;

    const startSec = parseSrtTimestamp(rawStart);
    const endSec = parseSrtTimestamp(rawEnd.split(/\s+/)[0]);
    if (endSec <= startSec) continue;

    const text = lines.slice(timeLineIndex + 1).join('\n').trim();
    if (!text) continue;

    cues.push({
      id: `${idPrefix}_${cues.length + 1}`,
      startSec,
      endSec,
      text,
    });
  }

  return cues
    .sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec)
    .map((cue, idx) => ({ ...cue, id: `${idPrefix}_${idx + 1}` }));
}

/**
 * Serializes `CaptionCue[]` to canonical UTF-8 SRT text sorted by `startSec`.
 */
export function serializeCuesToSrt(cues: readonly CaptionCue[]): string {
  const sorted = [...cues]
    .filter((c) => c.endSec > c.startSec && c.text.trim().length > 0)
    .sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);

  return sorted
    .map((cue, index) => {
      const start = formatSrtTimestamp(cue.startSec);
      const end = formatSrtTimestamp(cue.endSec);
      return `${index + 1}\n${start} --> ${end}\n${cue.text.trim()}`;
    })
    .join('\n\n');
}

// ============================================================================
// Bounded Undo / Redo History Stack (Ctrl/Cmd+Z)
// ============================================================================

export interface HistoryState<T = TimelineState> {
  readonly past: readonly T[];
  readonly present: T;
  readonly future: readonly T[];
  readonly maxSize: number;
}

export function createHistory<T = TimelineState>(
  initial: T,
  maxSize = DEFAULT_MAX_HISTORY,
): HistoryState<T> {
  if (!Number.isInteger(maxSize) || maxSize < 1) {
    throw new Error('maxSize must be an integer >= 1');
  }
  return {
    past: [],
    present: initial,
    future: [],
    maxSize,
  };
}

export function canUndo<T>(history: HistoryState<T>): boolean {
  return history.past.length > 0;
}

export function canRedo<T>(history: HistoryState<T>): boolean {
  return history.future.length > 0;
}

export function pushHistory<T>(history: HistoryState<T>, nextPresent: T): HistoryState<T> {
  if (Object.is(history.present, nextPresent)) {
    return history;
  }
  const nextPast = [...history.past, history.present];
  const boundedPast =
    nextPast.length > history.maxSize ? nextPast.slice(nextPast.length - history.maxSize) : nextPast;
  return {
    past: boundedPast,
    present: nextPresent,
    future: [],
    maxSize: history.maxSize,
  };
}

export function undoHistory<T>(history: HistoryState<T>): HistoryState<T> {
  if (history.past.length === 0) return history;
  const previous = history.past[history.past.length - 1];
  const nextPast = history.past.slice(0, -1);
  return {
    past: nextPast,
    present: previous,
    future: [history.present, ...history.future],
    maxSize: history.maxSize,
  };
}

export function redoHistory<T>(history: HistoryState<T>): HistoryState<T> {
  if (history.future.length === 0) return history;
  const [nextPresent, ...restFuture] = history.future;
  const nextPast = [...history.past, history.present];
  const boundedPast =
    nextPast.length > history.maxSize ? nextPast.slice(nextPast.length - history.maxSize) : nextPast;
  return {
    past: boundedPast,
    present: nextPresent,
    future: restFuture,
    maxSize: history.maxSize,
  };
}

// ============================================================================
// M7 Helpers: Music Ducking Keyframes, Per-Aspect Framing & FPS Validation
// ============================================================================

export interface SpeechInterval {
  startSec: number;
  endSec: number;
}

export interface MusicDuckingOptions {
  baseVolume?: number;
  duckDb?: number;
  attackSec?: number;
  releaseSec?: number;
  idPrefix?: string;
}

export type VolumeKeyframe = Extract<ClipKeyframe, { property: 'volume' }>;

/**
 * Generates visible `volume` keyframes for a music clip under `speechIntervals`
 * using `-12 dB` (`0.251`) attenuation, `200ms` attack, and `500ms` release by default
 * so browser preview and FFmpeg export match identically.
 */
export function generateMusicDuckingKeyframes(
  clip: Pick<TimelineClip, 'startSec' | 'durationSec' | 'volume'>,
  speechIntervals: readonly SpeechInterval[],
  options: MusicDuckingOptions = {},
): VolumeKeyframe[] {
  const baseVolume = clamp(options.baseVolume ?? clip.volume ?? 1, 0, 2);
  const duckDb = options.duckDb ?? -12;
  const attackSec = Math.max(0.001, options.attackSec ?? 0.2);
  const releaseSec = Math.max(0.001, options.releaseSec ?? 0.5);
  const idPrefix = options.idPrefix ?? 'kf_duck';

  const clipStart = Math.max(0, clip.startSec);
  const clipDuration = Math.max(0, clip.durationSec);
  const clipEnd = roundTime(clipStart + clipDuration);
  if (clipDuration <= TIME_EPSILON || speechIntervals.length === 0) return [];

  const duckLinear = clamp(
    Math.round(baseVolume * Math.pow(10, duckDb / 20) * 1000) / 1000,
    0,
    2,
  );

  // Clip & sort speech intervals into clip-local coordinates
  const localIntervals: Array<{ start: number; end: number }> = [];
  for (const raw of speechIntervals) {
    if (!Number.isFinite(raw.startSec) || !Number.isFinite(raw.endSec)) continue;
    if (raw.endSec <= raw.startSec) continue;
    const overlapStart = Math.max(clipStart, raw.startSec);
    const overlapEnd = Math.min(clipEnd, raw.endSec);
    if (overlapEnd <= overlapStart + TIME_EPSILON) continue;
    localIntervals.push({
      start: roundTime(overlapStart - clipStart),
      end: roundTime(overlapEnd - clipStart),
    });
  }

  if (localIntervals.length === 0) return [];
  localIntervals.sort((a, b) => a.start - b.start || a.end - b.end);

  // Merge overlapping intervals or gaps shorter than attack + release
  const merged: Array<{ start: number; end: number }> = [localIntervals[0]];
  for (let i = 1; i < localIntervals.length; i++) {
    const cur = localIntervals[i];
    const prev = merged[merged.length - 1];
    if (cur.start - prev.end <= attackSec + releaseSec + TIME_EPSILON) {
      prev.end = Math.max(prev.end, cur.end);
    } else {
      merged.push({ ...cur });
    }
  }

  const keyframes: VolumeKeyframe[] = [];
  let seq = 0;
  const pushKf = (timeOffsetSec: number, value: number) => {
    const t = roundTime(clamp(timeOffsetSec, 0, clipDuration));
    const prev = keyframes[keyframes.length - 1];
    if (prev && Math.abs(prev.timeOffsetSec - t) < 1e-4) {
      prev.value = value;
      return;
    }
    keyframes.push({
      id: `${idPrefix}_${++seq}`,
      property: 'volume',
      timeOffsetSec: t,
      value,
      easing: 'linear',
    });
  };

  for (const iv of merged) {
    if (iv.start > TIME_EPSILON) {
      const attackStart = roundTime(Math.max(0, iv.start - attackSec));
      pushKf(attackStart, baseVolume);
    }
    pushKf(iv.start, duckLinear);
    pushKf(iv.end, duckLinear);
    if (iv.end < clipDuration - TIME_EPSILON) {
      const releaseEnd = roundTime(Math.min(clipDuration, iv.end + releaseSec));
      pushKf(releaseEnd, baseVolume);
    }
  }

  return keyframes;
}

export interface AspectFramingCropRect {
  scaledWidth: number;
  scaledHeight: number;
  cropX: number;
  cropY: number;
  cropWidth: number;
  cropHeight: number;
}

/**
 * Computes center-crop-default scaling and crop origin for per-aspect `framing[aspect] = { x, y, scale }`.
 * `x` and `y` in `[-1, 1]` pan proportionally across the available cover slack; values outside `[-1, 1]`
 * act as pixel offsets clamped within bounds.
 */
export function computeAspectFramingCrop(
  sourceWidth: number,
  sourceHeight: number,
  targetWidth: number,
  targetHeight: number,
  framing?: Partial<AspectFraming> | null,
): AspectFramingCropRect {
  const sw = Math.max(2, Math.round(sourceWidth));
  const sh = Math.max(2, Math.round(sourceHeight));
  const tw = Math.max(2, Math.round(targetWidth));
  const th = Math.max(2, Math.round(targetHeight));
  const scaleMul = Math.max(1, Number(framing?.scale ?? 1));
  const panX = Number.isFinite(framing?.x) ? Number(framing?.x) : 0;
  const panY = Number.isFinite(framing?.y) ? Number(framing?.y) : 0;

  const coverScale = Math.max(tw / sw, th / sh) * scaleMul;
  const scaledWidth = Math.max(tw, Math.ceil((sw * coverScale) / 2) * 2);
  const scaledHeight = Math.max(th, Math.ceil((sh * coverScale) / 2) * 2);

  const slackX = Math.max(0, scaledWidth - tw);
  const slackY = Math.max(0, scaledHeight - th);

  const offsetX = Math.abs(panX) <= 1 ? panX * (slackX / 2) : panX;
  const offsetY = Math.abs(panY) <= 1 ? panY * (slackY / 2) : panY;

  const cropX = Math.round(clamp(slackX / 2 + offsetX, 0, slackX));
  const cropY = Math.round(clamp(slackY / 2 + offsetY, 0, slackY));

  return {
    scaledWidth,
    scaledHeight,
    cropX,
    cropY,
    cropWidth: tw,
    cropHeight: th,
  };
}

export interface ExportFpsValidation {
  ok: boolean;
  projectFps: number;
  exportFps: number;
  ratio: number;
  error?: string;
}

const SUPPORTED_FPS = new Set<number>([24, 30, 60]);

/**
 * Validates project FPS (24/30/60) against requested export FPS using the
 * integer-ratio down-conversion rule (e.g. 60 -> 30 is valid, 60 -> 24 or 30 -> 24 is refused).
 */
export function validateExportFps(
  projectFps: FrameRate | number,
  requestedFps?: FrameRate | number | null,
): ExportFpsValidation {
  const proj = Number(projectFps);
  const req = requestedFps === undefined || requestedFps === null ? proj : Number(requestedFps);

  if (!SUPPORTED_FPS.has(proj)) {
    return {
      ok: false,
      projectFps: proj,
      exportFps: req,
      ratio: 0,
      error: `Project frame rate ${proj} fps is unsupported; choose 24, 30, or 60 fps.`,
    };
  }
  if (!SUPPORTED_FPS.has(req)) {
    return {
      ok: false,
      projectFps: proj,
      exportFps: req,
      ratio: 0,
      error: `Export frame rate ${req} fps is unsupported; choose 24, 30, or 60 fps.`,
    };
  }
  if (req > proj) {
    return {
      ok: false,
      projectFps: proj,
      exportFps: req,
      ratio: proj / req,
      error: `Cannot export a ${proj} fps project at ${req} fps because up-conversion is not allowed.`,
    };
  }
  if (proj % req !== 0) {
    return {
      ok: false,
      projectFps: proj,
      exportFps: req,
      ratio: proj / req,
      error: `Cannot export a ${proj} fps project at ${req} fps because ${proj}/${req} is not an integer ratio.`,
    };
  }
  return {
    ok: true,
    projectFps: proj,
    exportFps: req,
    ratio: proj / req,
  };
}
