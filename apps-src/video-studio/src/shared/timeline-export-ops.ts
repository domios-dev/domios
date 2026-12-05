import type { AspectFraming, ClipKeyframe, FrameRate, TimelineClip } from './schema';
import { clamp, roundTime } from './timeline-ops';

const TIME_EPSILON = 1e-6;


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
