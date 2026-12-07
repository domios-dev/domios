import fsp from 'node:fs/promises';
import path from 'node:path';
import * as core from '../../src/shared/compositing-core.mjs';
import { resolveMediaAssetFile, runCommandCapture } from '../media.mjs';
import { ClipMatteModeSchema } from '../project-base-schema.mjs';
import { isImageAsset } from './assets.mjs';
import { fmtSec } from './frame-time.mjs';

export const CLIP_MATTE_MODES = Object.freeze([...ClipMatteModeSchema.options]);
export const DEFAULT_CLIP_MATTE_MODE = 'luma';

const MATTE_MEDIA_KINDS = new Set(['image', 'video', 'generated', 'reference']);
const FREEZE_MEDIA_KINDS = new Set(['video', 'generated']);
// Seeking a hair before the requested time keeps a frame whose PTS rounds just below it.
const FREEZE_SEEK_GUARD_SEC = 1e-4;

export function clipFreezeFrameSec(clip) {
  const v = clip?.freezeFrameSec;
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

export function clipMatteMediaId(clip) {
  const id = clip?.matteMediaId;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

export function clipUsesMatteOrFreeze(clip) {
  return clipMatteMediaId(clip) !== null || clipFreezeFrameSec(clip) !== null;
}

/** Shared compositing predicate plus the server-only matte/freeze primitives, which only the layered compositor renders. */
export function hasClipGeneralizedCompositing(clip, options) {
  return core.hasClipGeneralizedCompositing(clip, options) || clipUsesMatteOrFreeze(clip);
}

export function projectUsesGeneralizedCompositing(project) {
  if (core.projectUsesGeneralizedCompositing(project)) return true;
  const tracksById = new Map((project?.timeline?.tracks || []).map((t) => [t.id, t]));
  return (project?.timeline?.clips || []).some((clip) => {
    const tr = tracksById.get(clip.trackId);
    if (tr && (tr.kind === 'audio' || tr.visible === false)) return false;
    return clipUsesMatteOrFreeze(clip);
  });
}

export function isMatteMediaKind(asset) {
  return Boolean(asset && MATTE_MEDIA_KINDS.has(asset.kind));
}

export function isFreezableMediaKind(asset) {
  return Boolean(asset && FREEZE_MEDIA_KINDS.has(asset.kind) && !isImageAsset(asset));
}

/** Filter chain turning any matte frame into a single gray alpha plane (255 = keep). */
export function matteAlphaFilter(mode) {
  switch (mode) {
    case 'luma_invert':
      return 'format=rgb24,format=gray,negate';
    case 'alpha':
      return 'format=rgba,alphaextract';
    case 'alpha_invert':
      return 'format=rgba,alphaextract,negate';
    default:
      return 'format=rgb24,format=gray';
  }
}

/** Cover-fits a source to the compose canvas, identically for a clip and its matte so they stay registered. */
export function fitToCanvasChain({ playbackRate = 1, isStill, composeW, composeH, scaleFlags, fps }) {
  const chain = [
    !isStill && Math.abs(playbackRate - 1) > 1e-4
      ? `setpts=(PTS-STARTPTS)/${playbackRate.toFixed(4)}`
      : 'setpts=PTS-STARTPTS',
    `scale=${composeW}:${composeH}:force_original_aspect_ratio=increase:flags=${scaleFlags}`,
    `crop=${composeW}:${composeH}`,
  ];
  if (fps) chain.push(`fps=${fps}`);
  return chain;
}

/** Multiplies the RGBA stream's own alpha by the gray matte plane. */
export function buildMatteMergeFilters({ srcLabel, matteLabel, outLabel, seq }) {
  return [
    `[${srcLabel}]format=rgba,split=2[mt_rgb_${seq}][mt_as_${seq}]`,
    `[mt_as_${seq}]alphaextract[mt_a_${seq}]`,
    `[mt_a_${seq}][${matteLabel}]blend=all_expr='A*B/255'[mt_af_${seq}]`,
    `[mt_rgb_${seq}][mt_af_${seq}]alphamerge[${outLabel}]`,
  ];
}

/** Input args for a clip-timed source: still images loop, videos follow the clip's trimmed source window. */
export function layerInputArgs({ absPath, isStill, isCapturedScene = false, loopDurSec, trimStart, srcDur, playbackRate, fps }) {
  if (isStill) return ['-loop', '1', '-t', fmtSec(loopDurSec), '-i', absPath];
  if (isCapturedScene) return ['-i', absPath];
  return ['-ss', fmtSec(trimStart), '-t', fmtSec(srcDur + playbackRate / fps), '-i', absPath];
}

async function extractStillFrame({ sourcePath, atSec, outPng, signal, what }) {
  const seek = Math.max(0, atSec - FREEZE_SEEK_GUARD_SEC);
  const res = await runCommandCapture(
    'ffmpeg',
    ['-y', '-v', 'error', '-threads', '2', '-ss', fmtSec(seek), '-i', sourcePath, '-frames:v', '1', '-update', '1', outPng],
    { signal, timeoutMs: 60_000 },
  );
  const stat = await fsp.stat(outPng).catch(() => null);
  if (res.exitCode !== 0 || !stat || stat.size === 0) {
    throw new Error(`Freeze frame extract failed for ${what} at ${fmtSec(atSec)}s: ${res.stderr || 'no frame at that time'}`);
  }
  return outPng;
}

/**
 * Resolves the still/video sources the layered compositor feeds for one clip: a frozen clip
 * becomes a still of its exact source frame, and its matte (when a video) freezes at the same
 * source time so both stay registered.
 */
export async function resolveClipLayerSources({
  projectStore,
  slug,
  clip,
  asset,
  mediaById,
  sourceAbsPath,
  isImage,
  isCapturedScene,
  workDir,
  seq,
  signal,
}) {
  const freezeSec = clipFreezeFrameSec(clip);
  let source = { absPath: sourceAbsPath, isStill: isImage };
  if (freezeSec !== null && !isImage && !isCapturedScene) {
    const outPng = path.join(workDir, `freeze_${seq}.png`);
    await extractStillFrame({ sourcePath: sourceAbsPath, atSec: freezeSec, outPng, signal, what: `clip '${clip.id}'` });
    source = { absPath: outPng, isStill: true };
  }

  const matteId = clipMatteMediaId(clip);
  if (!matteId) return { source, matte: null };
  const matteAsset = mediaById.get(matteId);
  if (!isMatteMediaKind(matteAsset)) {
    throw new Error(`Matte media '${matteId}' for clip '${clip.id}' is missing or not an image/video asset`);
  }
  const resolved = await resolveMediaAssetFile(projectStore, slug, matteAsset.id);
  let matte = { absPath: resolved.absPath, isStill: isImageAsset(matteAsset, resolved.absPath) };
  if (!matte.isStill && freezeSec !== null) {
    const outPng = path.join(workDir, `freeze_matte_${seq}.png`);
    await extractStillFrame({ sourcePath: matte.absPath, atSec: freezeSec, outPng, signal, what: `matte of clip '${clip.id}'` });
    matte = { absPath: outPng, isStill: true };
  }
  const mode = CLIP_MATTE_MODES.includes(clip.matteMode) ? clip.matteMode : DEFAULT_CLIP_MATTE_MODE;
  return { source, matte: { ...matte, mode } };
}
