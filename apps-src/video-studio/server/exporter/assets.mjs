import path from 'node:path';
import { isImageFilename } from '../media.mjs';

export function buildAtempoFilters(playbackRate) {
  const filters = [];
  let r = Number(playbackRate);
  if (!Number.isFinite(r) || r <= 0 || Math.abs(r - 1) < 1e-4) return filters;
  while (r >= 2.0 - 1e-6) {
    filters.push('atempo=2.0');
    r /= 2.0;
  }
  while (r <= 0.5 + 1e-6) {
    filters.push('atempo=0.5');
    r /= 0.5;
  }
  if (Math.abs(r - 1) > 1e-4) {
    filters.push(`atempo=${Number(r.toFixed(4))}`);
  }
  return filters;
}

const VIDEO_EXTS = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv', '.avi']);

export function isImageAsset(asset, absPath = '') {
  if (!asset) return false;
  if (asset.kind === 'image' || asset.kind === 'reference') return true;
  if (asset.kind === 'video' || asset.kind === 'audio' || asset.kind === 'html_scene') return false;
  if (asset.kind === 'generated') {
    const mime = String(asset.mimeType || '').toLowerCase();
    if (mime.startsWith('image/')) return true;
    if (mime.startsWith('video/')) return false;
    const candidate = absPath || asset.relPath || asset.name || '';
    if (isImageFilename(candidate, mime)) return true;
    const ext = path.extname(String(candidate)).toLowerCase();
    if (VIDEO_EXTS.has(ext)) return false;
    return !asset.durationSec;
  }
  return false;
}

// ============================================================================
