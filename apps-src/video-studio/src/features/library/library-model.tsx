import React from 'react';
import {
  IconCube,
  IconFileExport,
  IconMovie,
  IconMusic,
  IconPhoto,
  IconPin,
  IconSparkles,
} from '@tabler/icons-react';
import { API_ROUTES, type LibraryItem } from '../../shared/api-contract';
import type { MusicLockState } from '../../shared/schema';
import type { ImportFeedbackItem } from '../../state/studio-store';

import './LibraryView.css';

// ============================================================================
// Public Contracts & Types
// ============================================================================

export type LibraryItemKind = LibraryItem['kind'];
export type LibraryFilterKind = 'all' | LibraryItemKind | 'preview';

export const LIBRARY_DRAG_MIME = 'application/x-vs-library-item';

export interface LibraryItemGenerationInfo {
  status: 'queued' | 'running' | 'done' | 'failed';
  /** 0..100 progress percentage when adapter declares progress */
  progress?: number | null;
  /** When false, omit percentage from "Generating" status */
  supportsProgress?: boolean;
  prompt?: string;
  trackKind?: 'video' | 'scene3d' | 'overlay' | 'audio' | 'caption';
}

export interface LibraryViewItem extends LibraryItem {
  prompt?: string;
  thumbUrl?: string;
  posterUrl?: string;
  streamUrl?: string;
  waveformPeaks?: readonly number[];
  sceneId?: string;
  role?: string;
  generation?: LibraryItemGenerationInfo | null;
}

export interface LibraryDragPayload {
  id: string;
  kind: LibraryItemKind;
  name: string;
  relPath: string;
  durationSec?: number;
  width?: number;
  height?: number;
  sceneId?: string;
  role?: string;
  mimeType?: string;
}

export interface LibraryViewProps {
  projectSlug: string;
  items: readonly LibraryViewItem[];
  renders?: readonly LibraryViewItem[];
  projectOptions?: ReadonlyArray<{ slug: string; title: string }>;
  destinationOptions?: ReadonlyArray<{ id: string; name: string }>;
  selectedIds: readonly string[];
  onSelect: (ids: string[]) => void;
  onJumpToClip: (clipId: string, startSec: number) => void;
  onDragStartItem?: (item: LibraryViewItem, event: React.DragEvent<HTMLElement>) => void;
  onDragEndItem?: () => void;
  activeKind?: LibraryFilterKind;
  onActiveKindChange?: (kind: LibraryFilterKind) => void;
  searchQuery?: string;
  onSearchQueryChange?: (query: string) => void;
  initialScrollTop?: number;
  onScrollTopChange?: (scrollTop: number) => void;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  onAddFiles?: (files: FileList | File[]) => void | Promise<unknown>;
  onUseOnTimeline?: (item: LibraryViewItem) => void;
  onNotify?: (message: string) => void;
  importFeedbackItems?: readonly ImportFeedbackItem[];
  onDismissImportFeedback?: (id?: string) => void;
  hostDragActive?: boolean;
  onLoadRenders?: () => void | Promise<unknown>;
  className?: string;
}

// ============================================================================
// Filter Chips, Formatting & Pure Helpers
// ============================================================================

export interface FilterChipDef {
  id: LibraryFilterKind;
  label: string;
  emptyNoun: string;
}

export const FILTER_CHIPS: readonly FilterChipDef[] = [
  { id: 'all', label: 'All', emptyNoun: 'media' },
  { id: 'image', label: 'Images', emptyNoun: 'images' },
  { id: 'video', label: 'Video', emptyNoun: 'video' },
  { id: 'audio', label: 'Audio', emptyNoun: 'audio' },
  { id: 'scene', label: 'Scenes', emptyNoun: 'scenes' },
  { id: 'generated', label: 'Generated', emptyNoun: 'generated items' },
  { id: 'reference', label: 'References', emptyNoun: 'references' },
  { id: 'render', label: 'Renders', emptyNoun: 'renders' },
  { id: 'preview', label: 'Rough cuts', emptyNoun: 'rough cuts' },
];

export const KIND_LABELS: Record<LibraryItemKind, string> = {
  image: 'Image',
  video: 'Video',
  audio: 'Audio',
  scene: 'Scene',
  generated: 'Generated',
  reference: 'Reference',
  render: 'Render',
};

export function isItemPreviewRender(item: LibraryViewItem): boolean {
  if (item.renderCategory === 'preview') return true;
  if (item.kind !== 'render') return false;
  const lower = `${item.preset || ''} ${item.name} ${item.relPath}`.toLowerCase();
  return lower.includes('preview_540p') || lower.includes('rough-cut') || lower.includes('rough_cut');
}

export function formatRenderSize(bytes?: number): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatRenderDateEnUs(iso?: string): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date(ts));
}

export function formatMusicLockBadge(state?: MusicLockState): { label: string; dotClass: string } {
  if (state === 'locked') {
    return { label: 'Music locked', dotClass: 'vs-status-dot-ok' };
  }
  if (state === 'changed') {
    return { label: 'Music changed', dotClass: 'vs-status-dot-err' };
  }
  return { label: 'Music not locked', dotClass: 'vs-status-dot-muted' };
}

export function formatImportRefusal(
  filename: string,
  rawReason?: string,
): { sentence: string; details: string | null } {
  const cleanName = (filename || 'this file').trim();
  const raw = (rawReason || '').trim();
  let sentence = `Couldn't import ${cleanName}.`;
  if (
    /unsupported|not supported|extension|mime|file type|invalid media|allowed|disallowed|refused/i.test(
      raw,
    )
  ) {
    sentence = `Couldn't import ${cleanName}: this file type isn't supported.`;
  } else if (/too large|exceeds|size limit|413|payload/i.test(raw)) {
    sentence = `Couldn't import ${cleanName}: this file is too large.`;
  } else if (/network|fetch|offline|timeout|connection/i.test(raw)) {
    sentence = `Couldn't import ${cleanName}: the connection was interrupted.`;
  } else if (/permission|eacces|eperm|forbidden|403|outside/i.test(raw)) {
    sentence = `Couldn't import ${cleanName}: this file couldn't be accessed.`;
  } else if (/not found|enoent|404|missing/i.test(raw)) {
    sentence = `Couldn't import ${cleanName}: this file couldn't be found.`;
  }
  return {
    sentence,
    details: raw.length > 0 ? raw : null,
  };
}

export const VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|mkv)$/i;
export const AUDIO_EXT_RE = /\.(mp3|wav|ogg|m4a|flac|aac)$/i;
export const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;
export const NON_MEDIA_LIBRARY_FILE_RE = /(?:^|\/)(?:manifest\.json|jobs\.json|finish\.json)$|\.(?:json|srt|vtt|txt|log)$/i;

export function isNonMediaLibraryFile(item: Pick<LibraryViewItem, 'name' | 'relPath' | 'kind'>): boolean {
  if (item.kind === 'scene') return false;
  const rel = (item.relPath || '').replace(/\\/g, '/').trim();
  const name = (item.name || '').trim();
  return NON_MEDIA_LIBRARY_FILE_RE.test(rel) || NON_MEDIA_LIBRARY_FILE_RE.test(name);
}

export function formatLibraryDuration(sec?: number): string {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function isRoughCutLibraryItem(item: LibraryViewItem): boolean {
  if (item.preset === 'rough_cut' || item.destinationId === 'rough_cut') return true;
  const lower = `${item.name || ''} ${item.relPath || ''} ${item.destinationName || ''}`.toLowerCase();
  return lower.includes('rough-cut') || lower.includes('rough_cut') || lower.includes('rough cut');
}

export function formatLibraryItemMeta(item: LibraryViewItem): string {
  if (isRoughCutLibraryItem(item)) {
    if (typeof item.durationSec === 'number' && Number.isFinite(item.durationSec)) {
      return `Rough cut · ${formatLibraryDuration(item.durationSec)}`;
    }
    return 'Rough cut';
  }
  const kindLabel = KIND_LABELS[item.kind] ?? 'Media';
  if (item.kind === 'video' || item.kind === 'audio' || item.kind === 'scene' || item.kind === 'render') {
    if (typeof item.durationSec === 'number' && Number.isFinite(item.durationSec)) {
      return `${kindLabel} · ${formatLibraryDuration(item.durationSec)}`;
    }
    if (item.width && item.height) {
      return `${kindLabel} · ${item.width}×${item.height}`;
    }
    return kindLabel;
  }
  if (item.width && item.height) {
    return `${kindLabel} · ${item.width}×${item.height}`;
  }
  if (typeof item.durationSec === 'number' && Number.isFinite(item.durationSec)) {
    return `${kindLabel} · ${formatLibraryDuration(item.durationSec)}`;
  }
  return kindLabel;
}

export function formatGenerationStatusLabel(gen: LibraryItemGenerationInfo): string {
  if (gen.status === 'queued') return 'Queued';
  if (gen.status === 'failed') return 'Failed';
  if (gen.status === 'done') return 'Ready';
  if (
    gen.supportsProgress !== false &&
    typeof gen.progress === 'number' &&
    Number.isFinite(gen.progress)
  ) {
    const clamped = Math.max(0, Math.min(100, Math.round(gen.progress)));
    return `Generating ${clamped}%`;
  }
  return 'Generating';
}

export function isItemVideoPreviewable(item: LibraryViewItem): boolean {
  if (item.kind === 'video') return true;
  if (item.kind === 'render') {
    if (item.mimeType?.startsWith('video/')) return true;
    return VIDEO_EXT_RE.test(item.relPath);
  }
  if (item.kind === 'scene') {
    if (item.mimeType?.startsWith('video/')) return true;
    return VIDEO_EXT_RE.test(item.relPath);
  }
  if (item.kind === 'generated') {
    if (item.mimeType?.startsWith('video/')) return true;
    return VIDEO_EXT_RE.test(item.relPath);
  }
  return false;
}

export function isItemAudioPreviewable(item: LibraryViewItem): boolean {
  if (item.kind === 'audio') return true;
  if (item.mimeType?.startsWith('audio/')) return true;
  return AUDIO_EXT_RE.test(item.relPath);
}

export function isItemImageLike(item: LibraryViewItem): boolean {
  if (item.kind === 'image') return true;
  if (item.mimeType?.startsWith('image/')) return true;
  if (item.kind === 'reference' || item.kind === 'generated') {
    return IMAGE_EXT_RE.test(item.relPath);
  }
  return false;
}

export function resolveItemStreamUrl(projectSlug: string, item: LibraryViewItem): string | null {
  if (item.streamUrl) return item.streamUrl;
  const slug = item.projectSlug || projectSlug;
  if (item.kind === 'render') {
    const filename = item.relPath.replace(/^renders\//, '');
    return filename ? API_ROUTES.renderArtifact(slug, filename) : null;
  }
  if (item.kind === 'scene' && item.sceneId && !VIDEO_EXT_RE.test(item.relPath)) {
    return null;
  }
  if (item.kind === 'reference') {
    return null;
  }
  return API_ROUTES.mediaStream(slug, item.id);
}

export function resolveItemThumbUrl(projectSlug: string, item: LibraryViewItem): string | null {
  if (item.relPath?.startsWith('data:image/')) return item.relPath;
  if (item.posterUrl && !item.posterUrl.includes('path=data%3A')) return item.posterUrl;
  if (item.thumbUrl && !item.thumbUrl.includes('path=data%3A')) return item.thumbUrl;
  const slug = item.projectSlug || projectSlug;
  if (item.kind === 'audio') return null;
  if (item.kind === 'image') return API_ROUTES.mediaStream(slug, item.id);
  if (item.kind === 'generated' && isItemImageLike(item)) {
    return API_ROUTES.mediaStream(slug, item.id);
  }
  if (item.kind === 'render' && item.relPath) {
    return `./api/projects/${encodeURIComponent(slug)}/library/thumb?path=${encodeURIComponent(item.relPath)}`;
  }
  return null;
}

export function resolveTrackHue(item: LibraryViewItem): 'video' | 'audio' | 'scene3d' | 'overlay' | 'caption' {
  if (item.generation?.trackKind) return item.generation.trackKind;
  if (item.kind === 'audio') return 'audio';
  if (item.kind === 'scene') return 'scene3d';
  if (item.kind === 'image' || item.kind === 'reference') return 'overlay';
  return 'video';
}

export function buildDeterministicWaveformBars(seedText: string, count = 28): number[] {
  let hash = 2166136261;
  for (let i = 0; i < seedText.length; i += 1) {
    hash ^= seedText.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const bars: number[] = [];
  for (let i = 0; i < count; i += 1) {
    hash ^= (i + 1) * 2654435761;
    hash = Math.imul(hash, 16777619);
    const normalized = ((hash >>> 0) % 1000) / 1000;
    const envelope = Math.sin(((i + 1) / (count + 1)) * Math.PI);
    bars.push(Math.max(0.18, Math.min(0.96, 0.22 + normalized * 0.72 * (0.45 + 0.55 * envelope))));
  }
  return bars;
}

export function sampleWaveformBars(peaks: readonly number[] | undefined, seedText: string, count = 28): number[] {
  if (!peaks || peaks.length === 0) return buildDeterministicWaveformBars(seedText, count);
  if (peaks.length <= count) {
    return peaks.map((p) => Math.max(0.12, Math.min(1, p)));
  }
  const step = peaks.length / count;
  const out: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const start = Math.floor(i * step);
    const end = Math.max(start + 1, Math.floor((i + 1) * step));
    let maxPeak = 0;
    for (let j = start; j < end && j < peaks.length; j += 1) {
      if (peaks[j] > maxPeak) maxPeak = peaks[j];
    }
    out.push(Math.max(0.12, Math.min(1, maxPeak)));
  }
  return out;
}

export function filterAndSortLibraryItems(
  items: readonly LibraryViewItem[],
  kind: LibraryFilterKind,
  query: string,
): LibraryViewItem[] {
  const q = query.trim().toLowerCase();
  const filtered = items.filter((item) => {
    if (isNonMediaLibraryFile(item)) return false;
    if (kind === 'render') {
      if (item.kind !== 'render' || isItemPreviewRender(item)) return false;
    } else if (kind === 'preview') {
      if (item.kind !== 'render' || !isItemPreviewRender(item)) return false;
    } else if (kind !== 'all' && item.kind !== kind) {
      return false;
    }
    if (!q) return true;
    const nameHit = item.name.toLowerCase().includes(q);
    const destHit = (item.destinationName || '').toLowerCase().includes(q);
    const projHit = (item.projectTitle || item.projectSlug || '').toLowerCase().includes(q);
    const pathHit =
      item.relPath.toLowerCase().includes(q) ||
      (item.absPath ? item.absPath.toLowerCase().includes(q) : false);
    const promptText = (item.prompt ?? item.generation?.prompt ?? '').toLowerCase();
    const promptHit = promptText.includes(q);
    return nameHit || destHit || projHit || pathHit || promptHit;
  });

  return filtered.sort((a, b) => {
    const ta = Date.parse(a.exportedAt || a.addedAt) || 0;
    const tb = Date.parse(b.exportedAt || b.addedAt) || 0;
    if (tb !== ta) return tb - ta;
    return a.name.localeCompare(b.name);
  });
}

export function renderKindIcon(kind: LibraryItemKind, size = 20) {
  switch (kind) {
    case 'image':
      return <IconPhoto size={size} stroke={1.75} />;
    case 'video':
      return <IconMovie size={size} stroke={1.75} />;
    case 'audio':
      return <IconMusic size={size} stroke={1.75} />;
    case 'scene':
      return <IconCube size={size} stroke={1.75} />;
    case 'generated':
      return <IconSparkles size={size} stroke={1.75} />;
    case 'reference':
      return <IconPin size={size} stroke={1.75} />;
    case 'render':
      return <IconFileExport size={size} stroke={1.75} />;
  }
}

export function createTileDragGhost(title: string, thumbUrl: string | null): HTMLElement {
  const ghost = document.createElement('div');
  ghost.style.position = 'fixed';
  ghost.style.top = '-9999px';
  ghost.style.left = '-9999px';
  ghost.style.width = '120px';
  ghost.style.height = '68px';
  ghost.style.opacity = '0.9';
  ghost.style.borderRadius = '6px';
  ghost.style.overflow = 'hidden';
  ghost.style.display = 'flex';
  ghost.style.alignItems = 'center';
  ghost.style.justifyContent = 'center';
  ghost.style.padding = '6px';
  ghost.style.background = 'var(--ct-bg-elev, var(--vs-surface-elevated))';
  ghost.style.border = '1px solid var(--ct-accent, var(--vs-accent))';
  ghost.style.color = 'var(--ct-fg, var(--vs-fg))';
  ghost.style.fontFamily = 'var(--ct-font-ui, var(--vs-font-ui))';
  ghost.style.fontSize = '11px';
  ghost.style.pointerEvents = 'none';

  if (thumbUrl) {
    const img = document.createElement('img');
    img.src = thumbUrl;
    img.style.width = '100%';
    img.style.height = '100%';
    img.style.objectFit = 'contain';
    ghost.appendChild(img);
  } else {
    const label = document.createElement('span');
    label.textContent = title;
    label.style.overflow = 'hidden';
    label.style.textOverflow = 'ellipsis';
    label.style.whiteSpace = 'nowrap';
    ghost.appendChild(label);
  }

  document.body.appendChild(ghost);
  return ghost;
}

// ============================================================================
// Library Tile Subcomponent
// ============================================================================
