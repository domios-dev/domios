// Frame-rational export timing. Every timeline boundary snaps to an integer frame at the
// export fps; seconds are derived as frame / fps so cuts never drift by millisecond rounding.

export function secToFrame(sec, fps) {
  return Math.round(Number(sec || 0) * fps);
}

// Microsecond precision keeps any frame boundary far inside half a frame at 24-60 fps.
export function fmtSec(sec) {
  return Number(sec).toFixed(6);
}

// Timestamp shift expressed as a rational of the frame index, exact regardless of stream timebase.
export function ptsShiftExpr(frame, fps) {
  return `PTS+${frame}/(${fps}*TB)`;
}

// Enable window for frames [startFrame, endFrame) with half-frame guard bands, so container
// timestamp rounding (e.g. Matroska 1 ms) can never move a boundary frame across the cut.
export function frameEnableRange(startFrame, endFrame, fps) {
  return `between(t,${fmtSec((startFrame - 0.5) / fps)},${fmtSec((endFrame - 0.5) / fps)})`;
}

export function clipFrameSpan(clip, fps) {
  const startFrame = secToFrame(clip.startSec, fps);
  const endFrame = secToFrame(clip.startSec + clip.durationSec, fps);
  return { startFrame, endFrame };
}

export function clipOverlapsWindow(clip, windowStartFrame, windowEndFrame, fps) {
  const { startFrame, endFrame } = clipFrameSpan(clip, fps);
  return endFrame > startFrame && endFrame > windowStartFrame && startFrame < windowEndFrame;
}

/**
 * Resolves the export window in whole frames. The minimum export is one frame (1 / fps),
 * so 1-5 frame holds render at their exact length.
 */
export function resolveExportWindow({ clips = [], metadataDurationSec, startSec, endSec, fps }) {
  const clipEndMax = clips.reduce((max, clip) => Math.max(max, clip.startSec + clip.durationSec), 0);
  const windowStartFrame = secToFrame(startSec ?? 0, fps);
  const defaultEnd = clipEndMax > 0 ? clipEndMax : Math.min(metadataDurationSec || 3, 5);
  const windowEndFrame = Math.max(windowStartFrame + 1, secToFrame(endSec ?? defaultEnd, fps));
  const totalFrames = windowEndFrame - windowStartFrame;
  return {
    windowStartFrame,
    windowEndFrame,
    totalFrames,
    windowStart: windowStartFrame / fps,
    windowEnd: windowEndFrame / fps,
    durationSec: totalFrames / fps,
  };
}

/**
 * Frame-snapped visible span of one clip inside the export window. Relative frames count
 * from the window start; a clip always keeps at least one visible frame.
 */
export function resolveClipFrameWindow(clip, { windowStart, windowEnd, fps }) {
  const windowStartFrame = secToFrame(windowStart, fps);
  const windowEndFrame = secToFrame(windowEnd, fps);
  const { startFrame: clipStartFrame } = clipFrameSpan(clip, fps);
  const clipEndFrame = secToFrame(clip.startSec + clip.durationSec, fps);
  const visibleStartFrame = Math.max(windowStartFrame, clipStartFrame);
  const visibleEndFrame = Math.max(visibleStartFrame + 1, Math.min(windowEndFrame, clipEndFrame));
  const relStartFrame = visibleStartFrame - windowStartFrame;
  const relEndFrame = visibleEndFrame - windowStartFrame;
  const frames = visibleEndFrame - visibleStartFrame;
  const localOffsetSec = (visibleStartFrame - clipStartFrame) / fps;
  const playbackRate = clip.playbackRate || 1;
  return {
    clipStartFrame,
    clipEndFrame,
    relStartFrame,
    relEndFrame,
    frames,
    relStart: relStartFrame / fps,
    relEnd: relEndFrame / fps,
    visibleDur: frames / fps,
    clipWinStart: visibleStartFrame / fps,
    clipWinEnd: visibleEndFrame / fps,
    localOffsetSec,
    sourceInSec: (clip.inSec || 0) + localOffsetSec * playbackRate,
    sourceDurSec: (frames / fps) * playbackRate,
  };
}
