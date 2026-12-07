import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { hasClipGeneralizedCompositing, projectUsesGeneralizedCompositing } from '../../src/shared/compositing-core.mjs';
import { secToFrame } from './frame-time.mjs';

export const SEGMENT_CACHE_VERSION = 1;
export const DEFAULT_SEGMENT_CACHE_CAP_BYTES = 512 * 1024 * 1024;

const SEGMENT_MEDIA_KINDS = new Set(['video', 'image', 'generated', 'reference']);
// Clip fields that position a clip on the timeline but never change its rendered pixels.
const PLACEMENT_ONLY_CLIP_FIELDS = new Set(['id', 'name', 'startSec', 'trackId']);

function ineligible(reason) {
  return { eligible: false, reason, segments: [] };
}

/**
 * Splits a cut-only timeline into back-to-back frame segments, one per clip plus background
 * gaps. Anything that blends across a cut (transitions, overlaps, overlays, blend modes,
 * generalized compositing, reveal, blurred fill) keeps the full-timeline render.
 */
export function planCutSegments({
  project,
  activeVisualClips,
  mediaById,
  windowStartFrame,
  windowEndFrame,
  fps,
  presetCfg,
  canvasWidth,
  canvasHeight,
}) {
  if (presetCfg?.blurredFill) return ineligible('blurred_fill');
  if (project.reveal?.enabled) return ineligible('reveal');
  if (projectUsesGeneralizedCompositing(project)) return ineligible('generalized_compositing');

  const spans = [];
  for (const clip of activeVisualClips) {
    if (clip.reveal?.enabled) return ineligible('reveal');
    if (clip.overlay) return ineligible('overlay');
    if (!clip.mediaId) return ineligible('text_clip');
    const asset = mediaById.get(clip.mediaId);
    if (!asset) return ineligible('missing_media');
    if (!SEGMENT_MEDIA_KINDS.has(asset.kind)) return ineligible('unsupported_media');
    if (hasClipGeneralizedCompositing(clip, { canvasWidth, canvasHeight })) return ineligible('generalized_compositing');
    if (clip.blendMode && clip.blendMode !== 'normal') return ineligible('blend_mode');
    if ((clip.transitionIn?.durationSec ?? 0) > 0 || (clip.transitionOut?.durationSec ?? 0) > 0) {
      return ineligible('transition');
    }
    const startFrame = Math.max(windowStartFrame, secToFrame(clip.startSec, fps));
    const endFrame = Math.min(windowEndFrame, secToFrame(clip.startSec + clip.durationSec, fps));
    if (endFrame > startFrame) spans.push({ startFrame, endFrame, clip, asset });
  }
  if (spans.length === 0) return ineligible('no_clips');

  spans.sort((a, b) => a.startFrame - b.startFrame);
  const segments = [];
  let cursor = windowStartFrame;
  for (const span of spans) {
    if (span.startFrame < cursor) return ineligible('overlap');
    if (span.startFrame > cursor) segments.push({ startFrame: cursor, endFrame: span.startFrame, clip: null, asset: null });
    segments.push(span);
    cursor = span.endFrame;
  }
  if (cursor < windowEndFrame) segments.push({ startFrame: cursor, endFrame: windowEndFrame, clip: null, asset: null });
  return { eligible: true, reason: null, segments };
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * Content address of one rendered segment: source identity (path, size, mtime), the clip's
 * render-affecting fields, its frame range relative to the clip, and every output setting.
 * Timeline position is excluded so a rippled cut still hits.
 */
export function computeSegmentKey({ segment, sourceAbsPath = null, sourceStat = null, fps, width, height, renderContext }) {
  const frames = segment.endFrame - segment.startFrame;
  let source = null;
  if (segment.clip) {
    const clipFields = Object.fromEntries(
      Object.entries(segment.clip).filter(([k]) => !PLACEMENT_ONLY_CLIP_FIELDS.has(k)),
    );
    const clipStartExact = Number(segment.clip.startSec) * fps;
    source = {
      path: sourceAbsPath ? path.resolve(sourceAbsPath).replace(/\\/g, '/') : null,
      size: sourceStat?.size ?? null,
      mtimeMs: sourceStat ? Math.round(sourceStat.mtimeMs) : null,
      kind: segment.asset?.kind ?? null,
      mimeType: segment.asset?.mimeType ?? null,
      clip: clipFields,
      offsetFrames: segment.startFrame - Math.round(clipStartExact),
      startPhase: Number((clipStartExact - Math.round(clipStartExact)).toFixed(6)),
    };
  }
  const payload = { v: SEGMENT_CACHE_VERSION, frames, fps, width, height, source, render: renderContext };
  return crypto.createHash('sha256').update(stableStringify(payload)).digest('hex').slice(0, 40);
}

/**
 * Content-addressed segment store bounded by total bytes. A hit refreshes the file mtime, so
 * eviction (oldest mtime first) is least-recently-used.
 */
export class SegmentCache {
  constructor({ dir, capBytes = DEFAULT_SEGMENT_CACHE_CAP_BYTES, now = () => new Date() }) {
    this.dir = dir;
    this.capBytes = capBytes;
    this.now = now;
  }

  pathFor(key) {
    return path.join(this.dir, `${key}.mp4`);
  }

  tempPathFor(key) {
    return path.join(this.dir, `${key}.${crypto.randomBytes(3).toString('hex')}.tmp.mp4`);
  }

  async lookup(key) {
    const filePath = this.pathFor(key);
    try {
      const st = await fsp.stat(filePath);
      if (!st.isFile() || st.size === 0) return null;
      const at = this.now();
      await fsp.utimes(filePath, at, at);
      return filePath;
    } catch {
      return null;
    }
  }

  async commit(key, tempPath) {
    const filePath = this.pathFor(key);
    try {
      await fsp.rename(tempPath, filePath);
    } catch (err) {
      // A concurrent render already committed identical content and may hold it open.
      const existing = await fsp.stat(filePath).catch(() => null);
      await fsp.rm(tempPath, { force: true }).catch(() => {});
      if (!existing?.size) throw err;
    }
    const at = this.now();
    await fsp.utimes(filePath, at, at);
    return filePath;
  }

  async evict({ protectedKeys = new Set() } = {}) {
    let names;
    try {
      names = await fsp.readdir(this.dir);
    } catch {
      return { removed: [], totalBytes: 0 };
    }
    const entries = [];
    for (const name of names) {
      if (!name.endsWith('.mp4')) continue;
      const filePath = path.join(this.dir, name);
      const st = await fsp.stat(filePath).catch(() => null);
      if (!st?.isFile()) continue;
      const isTemp = name.endsWith('.tmp.mp4');
      entries.push({ name, filePath, key: isTemp ? null : name.slice(0, -4), size: st.size, mtimeMs: st.mtimeMs, isTemp });
    }
    let totalBytes = entries.reduce((sum, e) => sum + e.size, 0);
    const removed = [];
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const entry of entries) {
      if (totalBytes <= this.capBytes) break;
      if (entry.key && protectedKeys.has(entry.key)) continue;
      await fsp.rm(entry.filePath, { force: true });
      totalBytes -= entry.size;
      removed.push(entry.name);
    }
    return { removed, totalBytes };
  }
}

function escapeConcatPath(absPath) {
  return absPath.replace(/\\/g, '/').replace(/'/g, "'\\''");
}

export function buildConcatList(segmentPaths) {
  return `ffconcat version 1.0\n${segmentPaths.map((p) => `file '${escapeConcatPath(p)}'`).join('\n')}\n`;
}
