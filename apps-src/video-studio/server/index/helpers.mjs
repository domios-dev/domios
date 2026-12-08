import crypto from 'node:crypto';
import path from 'node:path';
import { HttpError } from '../projects.mjs';

export async function readJsonBody(c) {
  try {
    return await c.req.json();
  } catch {
    throw new HttpError(400, 'Malformed JSON request body', 'invalid_json');
  }
}

export function normalizeLibraryKindFilter(raw) {
  if (!raw) return null;
  const s = String(raw).trim().toLowerCase();
  if (!s || s === 'all') return null;
  const map = {
    image: 'image',
    images: 'image',
    video: 'video',
    videos: 'video',
    audio: 'audio',
    scene: 'scene',
    scenes: 'scene',
    html_scene: 'scene',
    generated: 'generated',
    gen: 'generated',
    reference: 'reference',
    references: 'reference',
    ref: 'reference',
    refs: 'reference',
    render: 'render',
    renders: 'render',
    preview: 'preview',
    previews: 'preview',
  };
  return map[s] ?? s;
}

const EXCLUDED_LIBRARY_EXTS = new Set(['.json', '.srt', '.vtt', '.txt', '.tmp', '.lock']);
const VIDEO_LIBRARY_EXTS = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv', '.avi']);

export function isExcludedLibraryFile(filenameOrPath) {
  const base = path.basename(String(filenameOrPath || '')).toLowerCase();
  if (!base || base.startsWith('.')) return true;
  if (base === 'manifest.json' || base === 'jobs.json' || base === 'finish.json') return true;
  const ext = path.extname(base);
  return EXCLUDED_LIBRARY_EXTS.has(ext);
}

export function isVideoLibraryFile(filenameOrPath, mimeType = '') {
  if (typeof mimeType === 'string' && mimeType.toLowerCase().startsWith('video/')) return true;
  const ext = path.extname(String(filenameOrPath || '')).toLowerCase();
  return VIDEO_LIBRARY_EXTS.has(ext);
}

export function renderPosterThumbRel(filename) {
  const digest = crypto.createHash('sha1').update(String(filename)).digest('hex').slice(0, 12);
  return `thumbs/render_${digest}.jpg`;
}

export function resolveToAbsolutePath(p, projectDir, workspaceDir) {
  if (!p) return p;
  if (path.isAbsolute(p)) return path.resolve(p);
  const inProject = path.resolve(projectDir, p);
  const inWorkspace = path.resolve(workspaceDir, p);
  return p.startsWith('projects/') || p.startsWith('film/') || p.startsWith('media/')
    ? inWorkspace
    : inProject;
}
