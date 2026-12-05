import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  IconCube,
  IconDots,
  IconFileExport,
  IconMovie,
  IconMusic,
  IconPhoto,
  IconPin,
  IconPlayerPause,
  IconPlayerPlay,
  IconPlus,
  IconSearch,
  IconSparkles,
  IconUpload,
  IconX,
} from '@tabler/icons-react';
import { API_ROUTES, type LibraryItem, type LibraryItemUsage } from '../../shared/api-contract';
import type { MusicLockState } from '../../shared/schema';
import type { ImportFeedbackItem } from '../../state/studio-store';
import { MediaContextMenu, type MediaContextTarget } from './MediaContextMenu';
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

interface FilterChipDef {
  id: LibraryFilterKind;
  label: string;
  emptyNoun: string;
}

const FILTER_CHIPS: readonly FilterChipDef[] = [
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

const KIND_LABELS: Record<LibraryItemKind, string> = {
  image: 'Image',
  video: 'Video',
  audio: 'Audio',
  scene: 'Scene',
  generated: 'Generated',
  reference: 'Reference',
  render: 'Render',
};

function isItemPreviewRender(item: LibraryViewItem): boolean {
  if (item.renderCategory === 'preview') return true;
  if (item.kind !== 'render') return false;
  const lower = `${item.preset || ''} ${item.name} ${item.relPath}`.toLowerCase();
  return lower.includes('preview_540p') || lower.includes('rough-cut') || lower.includes('rough_cut');
}

function formatRenderSize(bytes?: number): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatRenderDateEnUs(iso?: string): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date(ts));
}

function formatMusicLockBadge(state?: MusicLockState): { label: string; dotClass: string } {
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

const VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|mkv)$/i;
const AUDIO_EXT_RE = /\.(mp3|wav|ogg|m4a|flac|aac)$/i;
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;
const NON_MEDIA_LIBRARY_FILE_RE = /(?:^|\/)(?:manifest\.json|jobs\.json|finish\.json)$|\.(?:json|srt|vtt|txt|log)$/i;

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

function isRoughCutLibraryItem(item: LibraryViewItem): boolean {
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

function resolveItemStreamUrl(projectSlug: string, item: LibraryViewItem): string | null {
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

function resolveItemThumbUrl(projectSlug: string, item: LibraryViewItem): string | null {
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

function resolveTrackHue(item: LibraryViewItem): 'video' | 'audio' | 'scene3d' | 'overlay' | 'caption' {
  if (item.generation?.trackKind) return item.generation.trackKind;
  if (item.kind === 'audio') return 'audio';
  if (item.kind === 'scene') return 'scene3d';
  if (item.kind === 'image' || item.kind === 'reference') return 'overlay';
  return 'video';
}

function buildDeterministicWaveformBars(seedText: string, count = 28): number[] {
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

function sampleWaveformBars(peaks: readonly number[] | undefined, seedText: string, count = 28): number[] {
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

function renderKindIcon(kind: LibraryItemKind, size = 20) {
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

function createTileDragGhost(title: string, thumbUrl: string | null): HTMLElement {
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

interface LibraryTileProps {
  projectSlug: string;
  item: LibraryViewItem;
  isRenderTile?: boolean;
  selected: boolean;
  isPlaying: boolean;
  thumbFailed: boolean;
  onThumbError: (id: string) => void;
  onClick: (item: LibraryViewItem, e: React.MouseEvent<HTMLDivElement>) => void;
  onDoubleClick: (item: LibraryViewItem) => void;
  onToggleInlinePlay: (item: LibraryViewItem, startRatio?: number) => void;
  onStopInlinePlay: (id: string) => void;
  onDragStart: (item: LibraryViewItem, e: React.DragEvent<HTMLDivElement>) => void;
  onDragEnd?: () => void;
  onOpenContextMenu: (item: LibraryViewItem, pos: { x: number; y: number }) => void;
  registerAudioTime?: (id: string) => number;
}

const LibraryTile: React.FC<LibraryTileProps> = ({
  projectSlug,
  item,
  isRenderTile = false,
  selected,
  isPlaying,
  thumbFailed,
  onThumbError,
  onClick,
  onDoubleClick,
  onToggleInlinePlay,
  onStopInlinePlay,
  onDragStart,
  onDragEnd,
  onOpenContextMenu,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [hoverScrubRatio, setHoverScrubRatio] = useState<number | null>(null);
  const [videoErrored, setVideoErrored] = useState(false);

  const isVideo = isItemVideoPreviewable(item);
  const isAudio = isItemAudioPreviewable(item);
  const isSceneScrubbable = item.kind === 'scene' && isVideo;
  const supportsHoverScrub = (isVideo || isSceneScrubbable || isAudio) && !isItemImageLike(item);

  const streamUrl = useMemo(() => resolveItemStreamUrl(projectSlug, item), [projectSlug, item]);
  const thumbUrl = useMemo(() => {
    if (thumbFailed) return null;
    return resolveItemThumbUrl(projectSlug, item);
  }, [projectSlug, item, thumbFailed]);

  const isGenerating =
    item.generation?.status === 'running' || item.generation?.status === 'queued';
  const trackHue = resolveTrackHue(item);

  const waveformBars = useMemo(
    () => (isAudio ? sampleWaveformBars(item.waveformPeaks, item.id, 28) : []),
    [isAudio, item.waveformPeaks, item.id],
  );

  // Sync inline video playback with sound (mutually exclusive at parent level)
  useEffect(() => {
    const vid = videoRef.current;
    if (!vid || !isVideo) return;
    if (isPlaying) {
      vid.muted = false;
      const playPromise = vid.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => {
          // Ignore autoplay restriction if user gesture expired
        });
      }
    } else {
      vid.pause();
      vid.muted = true;
    }
  }, [isPlaying, isVideo]);

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!supportsHoverScrub) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    setHoverScrubRatio(ratio);

    // Silent scrub for video / scene / render (no autoplay)
    if (isVideo && !isPlaying && videoRef.current) {
      const vid = videoRef.current;
      const dur = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : item.durationSec ?? 0;
      if (dur > 0) {
        vid.muted = true;
        try {
          vid.currentTime = ratio * dur;
        } catch {
          // Ignore seek errors before metadata is ready
        }
      }
    }
  };

  const handlePointerLeave = () => {
    setHoverScrubRatio(null);
    if (isPlaying && isVideo) {
      onStopInlinePlay(item.id);
    }
  };

  const handleThumbClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (isAudio) {
      const rect = e.currentTarget.getBoundingClientRect();
      const ratio =
        rect.width > 0 ? Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) : 0;
      onToggleInlinePlay(item, ratio);
    }
  };

  const showVideoElement = isVideo && Boolean(streamUrl) && !videoErrored && (hoverScrubRatio !== null || isPlaying);
  const musicLock = isRenderTile ? formatMusicLockBadge(item.musicLockState) : null;
  const aspectLabel = item.aspect || (item.width && item.height ? `${item.width}×${item.height}` : null);
  const renderDuration =
    typeof item.durationSec === 'number' && Number.isFinite(item.durationSec)
      ? formatLibraryDuration(item.durationSec)
      : null;
  const renderSpecsLine = [
    aspectLabel,
    item.fps ? `${item.fps} fps` : null,
    renderDuration,
  ]
    .filter(Boolean)
    .join(' · ');
  const renderSize = formatRenderSize(item.sizeBytes);
  const renderDate = formatRenderDateEnUs(item.exportedAt || item.addedAt);
  const renderProjectLabel = item.projectTitle || item.projectSlug || projectSlug;

  return (
    <div
      role="option"
      aria-selected={selected}
      aria-label={`${item.name} (${item.kind})`}
      tabIndex={-1}
      draggable
      data-agent-id={`media:${item.id}`}
      data-library-item-id={item.id}
      data-library-kind={item.kind}
      data-track-hue={trackHue}
      className={[
        'vs-library-tile',
        selected ? 'is-selected' : '',
        isGenerating ? 'is-generating' : '',
        isPlaying ? 'is-playing' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      onClick={(e) => onClick(item, e)}
      onDoubleClick={() => onDoubleClick(item)}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onOpenContextMenu(item, { x: e.clientX, y: e.clientY });
      }}
      onDragStart={(e) => onDragStart(item, e)}
      onDragEnd={() => onDragEnd?.()}
      onPointerLeave={handlePointerLeave}
    >
      <div
        className="vs-library-thumb-frame"
        onPointerMove={handlePointerMove}
        onClick={isAudio ? handleThumbClick : undefined}
      >
        {isAudio ? (
          <div className="vs-library-waveform" aria-hidden="true">
            {waveformBars.map((height, idx) => {
              const barRatio = (idx + 0.5) / waveformBars.length;
              const isPlayed = hoverScrubRatio !== null && barRatio <= hoverScrubRatio;
              return (
                <span
                  key={idx}
                  className={`vs-library-waveform-bar${isPlayed ? ' is-played' : ''}`}
                  style={{ height: `${Math.round(height * 100)}%` }}
                />
              );
            })}
          </div>
        ) : showVideoElement && streamUrl ? (
          <video
            ref={videoRef}
            src={streamUrl}
            poster={thumbUrl ?? undefined}
            muted={!isPlaying}
            playsInline
            preload="metadata"
            className="vs-library-media"
            onError={() => setVideoErrored(true)}
            onEnded={() => onStopInlinePlay(item.id)}
          />
        ) : thumbUrl ? (
          <img
            src={thumbUrl}
            alt={item.name}
            loading="eager"
            className="vs-library-media"
            onError={() => onThumbError(item.id)}
          />
        ) : (
          <span className="vs-library-fallback-icon" aria-hidden="true">
            {renderKindIcon(item.kind, 20)}
          </span>
        )}

        {/* 1px silent hover scrub line (video / scene / render / audio; never images) */}
        {supportsHoverScrub && hoverScrubRatio !== null && (
          <span
            className="vs-library-scrub-line"
            style={{ left: `${hoverScrubRatio * 100}%` }}
            aria-hidden="true"
          />
        )}

        {/* Transient hover/focus overflow menu trigger ("⋯") */}
        <button
          type="button"
          className="vs-library-menu-btn"
          aria-label={`More actions for ${item.name}`}
          onClick={(e) => {
            e.stopPropagation();
            const rect = e.currentTarget.getBoundingClientRect();
            onOpenContextMenu(item, { x: rect.left, y: rect.bottom + 4 });
          }}
        >
          <IconDots size={14} stroke={1.75} />
        </button>

        {/* Transient hover play glyph for playable items */}
        {(isVideo || isAudio) && streamUrl && (
          <button
            type="button"
            className="vs-library-play-glyph"
            aria-label={isPlaying ? `Stop ${item.name}` : `Play ${item.name}`}
            onClick={(e) => {
              e.stopPropagation();
              onToggleInlinePlay(item, hoverScrubRatio ?? undefined);
            }}
          >
            {isPlaying ? (
              <IconPlayerPause size={13} stroke={1.75} />
            ) : (
              <IconPlayerPlay size={13} stroke={1.75} />
            )}
          </button>
        )}
      </div>

      {isRenderTile ? (
        <div className="vs-library-render-meta-stack">
          <div className="vs-library-render-row">
            <span className="vs-library-render-dest" title={item.destinationName || item.name}>
              {item.destinationName || item.name}
            </span>
          </div>
          {renderSpecsLine && (
            <div className="vs-library-render-row">
              <span className="vs-library-render-specs vs-mono" title={renderSpecsLine}>
                {renderSpecsLine}
              </span>
            </div>
          )}
          <div className="vs-library-render-row">
            <span
              className="vs-library-render-project"
              title={
                typeof item.projectRevision === 'number'
                  ? `${renderProjectLabel} · r${item.projectRevision}`
                  : renderProjectLabel
              }
            >
              {renderProjectLabel}
              {typeof item.projectRevision === 'number' ? (
                <span className="vs-mono"> · r{item.projectRevision}</span>
              ) : null}
            </span>
          </div>
          <div className="vs-library-render-row">
            <span
              className="vs-library-render-date-size"
              title={[renderDate, renderSize].filter(Boolean).join(' · ')}
            >
              {renderDate}
              {renderSize ? <span className="vs-mono"> · {renderSize}</span> : null}
            </span>
            {musicLock && (
              <span className="vs-library-render-lock" title="Music lock state">
                <span className={`vs-status-dot ${musicLock.dotClass}`} aria-hidden="true" />
                <span>{musicLock.label}</span>
              </span>
            )}
          </div>
        </div>
      ) : (
        <div className="vs-library-tile-info">
          <span className="vs-library-tile-title" title={item.name}>
            {item.name}
          </span>

          {isGenerating && item.generation ? (
            <span className="vs-library-gen-status">
              <span className="vs-library-gen-dot" aria-hidden="true" />
              <span>{formatGenerationStatusLabel(item.generation)}</span>
            </span>
          ) : item.generation?.status === 'failed' ? (
            <span className="vs-library-gen-status">
              <span className="vs-library-gen-dot is-failed" aria-hidden="true" />
              <span>Failed</span>
            </span>
          ) : (
            <span className="vs-library-tile-meta">{formatLibraryItemMeta(item)}</span>
          )}
        </div>
      )}
    </div>
  );
};

// ============================================================================
// Main LibraryView Component
// ============================================================================

export const LibraryView: React.FC<LibraryViewProps> = ({
  projectSlug,
  items,
  renders,
  projectOptions,
  destinationOptions,
  selectedIds,
  onSelect,
  onJumpToClip,
  onDragStartItem,
  onDragEndItem,
  activeKind: controlledKind,
  onActiveKindChange,
  searchQuery: controlledSearchQuery,
  onSearchQueryChange,
  initialScrollTop,
  onScrollTopChange,
  loading = false,
  error = null,
  onRetry,
  onAddFiles,
  onUseOnTimeline,
  onNotify,
  importFeedbackItems,
  onDismissImportFeedback,
  hostDragActive = false,
  onLoadRenders,
  className,
}) => {
  const [internalKind, setInternalKind] = useState<LibraryFilterKind>('all');
  const [internalSearchQuery, setInternalSearchQuery] = useState('');
  const [failedThumbIds, setFailedThumbIds] = useState<Record<string, boolean>>({});
  const [playingItemId, setPlayingItemId] = useState<string | null>(null);
  const [modalItem, setModalItem] = useState<LibraryViewItem | null>(null);
  const [renderProjectFilter, setRenderProjectFilter] = useState<string>('all');
  const [renderDestinationFilter, setRenderDestinationFilter] = useState<string>('all');
  const [osDragOver, setOsDragOver] = useState(false);
  const [contextMenu, setContextMenu] = useState<{
    item: LibraryViewItem;
    x: number;
    y: number;
  } | null>(null);

  const activeKind = controlledKind ?? internalKind;
  const setActiveKind = useCallback(
    (next: LibraryFilterKind) => {
      if (onActiveKindChange) {
        onActiveKindChange(next);
      } else {
        setInternalKind(next);
      }
    },
    [onActiveKindChange],
  );

  const searchQuery = controlledSearchQuery ?? internalSearchQuery;
  const setSearchQuery = useCallback(
    (next: string) => {
      if (onSearchQueryChange) {
        onSearchQueryChange(next);
      } else {
        setInternalSearchQuery(next);
      }
    },
    [onSearchQueryChange],
  );

  const bodyRef = useRef<HTMLDivElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const anchorIndexRef = useRef<number>(0);
  const audioPlayerRef = useRef<HTMLAudioElement | null>(null);

  useLayoutEffect(() => {
    if (bodyRef.current && typeof initialScrollTop === 'number' && initialScrollTop > 0) {
      bodyRef.current.scrollTop = initialScrollTop;
    }
  }, [initialScrollTop]);

  // Refresh cross-project renders index when switching to Renders
  useEffect(() => {
    if (activeKind === 'render' && onLoadRenders) {
      void onLoadRenders();
    }
  }, [activeKind, onLoadRenders]);

  // Exclude non-media sidecar/manifest files before computing kind counts
  const mediaItems = useMemo(
    () => items.filter((item) => !isNonMediaLibraryFile(item)),
    [items],
  );

  // Merge cross-project final renders with current project final renders (newest first)
  const mergedFinalRenders = useMemo(() => {
    const byKey = new Map<string, LibraryViewItem>();
    const pushIfFinal = (entry: LibraryViewItem) => {
      if (isNonMediaLibraryFile(entry)) return;
      if (entry.kind !== 'render' || isItemPreviewRender(entry)) return;
      const key = `${entry.projectSlug || projectSlug}::${entry.relPath || entry.id}`;
      if (!byKey.has(key)) {
        byKey.set(key, entry);
      }
    };
    if (renders) {
      for (const r of renders) pushIfFinal(r);
    }
    for (const m of mediaItems) pushIfFinal(m);
    return Array.from(byKey.values()).sort((a, b) => {
      const ta = Date.parse(a.exportedAt || a.addedAt) || 0;
      const tb = Date.parse(b.exportedAt || b.addedAt) || 0;
      if (tb !== ta) return tb - ta;
      return a.name.localeCompare(b.name);
    });
  }, [mediaItems, projectSlug, renders]);

  // Per-kind counts (zero-count chips stay hidden, except Renders stays available when renders exist or endpoint is active)
  const countsByKind = useMemo(() => {
    const counts: Record<LibraryFilterKind, number> = {
      all: mediaItems.length,
      image: 0,
      video: 0,
      audio: 0,
      scene: 0,
      generated: 0,
      reference: 0,
      render: mergedFinalRenders.length,
      preview: 0,
    };
    for (const item of mediaItems) {
      if (item.kind === 'render') {
        if (isItemPreviewRender(item)) {
          counts.preview += 1;
        }
      } else if (item.kind in counts) {
        counts[item.kind] += 1;
      }
    }
    return counts;
  }, [mediaItems, mergedFinalRenders.length]);

  // Visible chips: hide zero-count kind chips; keep Renders visible whenever renders exist or cross-project renders are wired
  const visibleChips = useMemo(
    () =>
      FILTER_CHIPS.filter((chip) => {
        if (chip.id === 'all') return mediaItems.length > 0 || mergedFinalRenders.length > 0;
        if (chip.id === 'render') {
          return countsByKind.render > 0 || Boolean(renders) || activeKind === 'render';
        }
        return countsByKind[chip.id] > 0;
      }),
    [activeKind, countsByKind, mediaItems.length, mergedFinalRenders.length, renders],
  );

  // Keep effective filter valid if items drop to 0 for a kind
  const effectiveKind: LibraryFilterKind =
    activeKind === 'all' ||
    activeKind === 'render' ||
    countsByKind[activeKind] > 0
      ? activeKind
      : 'all';

  const renderProjectChoices = useMemo(() => {
    const map = new Map<string, string>();
    if (projectOptions) {
      for (const opt of projectOptions) {
        map.set(opt.slug, opt.title || opt.slug);
      }
    }
    for (const r of mergedFinalRenders) {
      const slug = r.projectSlug || projectSlug;
      if (!map.has(slug)) {
        map.set(slug, r.projectTitle || slug);
      }
    }
    return Array.from(map.entries()).map(([slug, title]) => ({ slug, title }));
  }, [mergedFinalRenders, projectOptions, projectSlug]);

  const renderDestinationChoices = useMemo(() => {
    const map = new Map<string, string>();
    if (destinationOptions) {
      for (const d of destinationOptions) {
        map.set(d.id, d.name);
      }
    }
    for (const r of mergedFinalRenders) {
      const id = r.destinationId || r.destinationName;
      if (id && !map.has(id)) {
        map.set(id, r.destinationName || id);
      }
    }
    return Array.from(map.entries()).map(([id, name]) => ({ id, name }));
  }, [destinationOptions, mergedFinalRenders]);

  const visibleItems = useMemo(() => {
    if (effectiveKind === 'render') {
      const base = filterAndSortLibraryItems(mergedFinalRenders, 'render', searchQuery);
      return base.filter((item) => {
        if (renderProjectFilter !== 'all') {
          const slug = item.projectSlug || projectSlug;
          if (slug !== renderProjectFilter) return false;
        }
        if (renderDestinationFilter !== 'all') {
          const destKey = item.destinationId || item.destinationName || '';
          if (destKey !== renderDestinationFilter) return false;
        }
        return true;
      });
    }
    return filterAndSortLibraryItems(mediaItems, effectiveKind, searchQuery);
  }, [
    effectiveKind,
    mediaItems,
    mergedFinalRenders,
    projectSlug,
    renderDestinationFilter,
    renderProjectFilter,
    searchQuery,
  ]);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  const stopAudioElement = useCallback(() => {
    if (audioPlayerRef.current) {
      audioPlayerRef.current.pause();
      audioPlayerRef.current.src = '';
      audioPlayerRef.current = null;
    }
  }, []);

  const stopInlinePlayback = useCallback(
    (id?: string) => {
      if (id && playingItemId !== id) return;
      stopAudioElement();
      setPlayingItemId(null);
    },
    [playingItemId, stopAudioElement],
  );

  const handleToggleInlinePlay = useCallback(
    (item: LibraryViewItem, startRatio?: number) => {
      if (playingItemId === item.id) {
        stopInlinePlayback(item.id);
        return;
      }

      stopAudioElement();
      const streamUrl = resolveItemStreamUrl(projectSlug, item);
      if (!streamUrl) return;

      if (isItemAudioPreviewable(item)) {
        if (typeof Audio !== 'undefined') {
          const audio = new Audio(streamUrl);
          audioPlayerRef.current = audio;
          const seekAndPlay = () => {
            if (
              typeof startRatio === 'number' &&
              Number.isFinite(audio.duration) &&
              audio.duration > 0
            ) {
              audio.currentTime = startRatio * audio.duration;
            }
            audio.play().catch(() => {
              // Ignore browser autoplay rejection
            });
          };
          audio.addEventListener('loadedmetadata', seekAndPlay, { once: true });
          audio.addEventListener('ended', () => {
            setPlayingItemId((cur) => (cur === item.id ? null : cur));
          });
          audio.play().catch(() => {
            // Will retry on loadedmetadata if needed
          });
        }
        setPlayingItemId(item.id);
        return;
      }

      if (isItemVideoPreviewable(item)) {
        setPlayingItemId(item.id);
      }
    },
    [playingItemId, projectSlug, stopAudioElement, stopInlinePlayback],
  );

  // Cleanup audio on unmount
  useEffect(() => {
    return () => {
      stopAudioElement();
    };
  }, [stopAudioElement]);

  // Global Esc closes modal or stops inline playback
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (modalItem) {
        e.preventDefault();
        e.stopPropagation();
        setModalItem(null);
      } else if (playingItemId) {
        e.preventDefault();
        e.stopPropagation();
        stopInlinePlayback();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [modalItem, playingItemId, stopInlinePlayback]);

  const handleThumbError = useCallback((id: string) => {
    setFailedThumbIds((prev) => (prev[id] ? prev : { ...prev, [id]: true }));
  }, []);

  const handleTileClick = useCallback(
    (item: LibraryViewItem, e: React.MouseEvent<HTMLDivElement>) => {
      const idx = visibleItems.findIndex((i) => i.id === item.id);
      if (idx === -1) return;

      if (e.shiftKey && visibleItems.length > 0) {
        const start = Math.min(anchorIndexRef.current, idx);
        const end = Math.max(anchorIndexRef.current, idx);
        const rangeIds = visibleItems.slice(start, end + 1).map((i) => i.id);
        const merged = e.ctrlKey || e.metaKey
          ? Array.from(new Set([...selectedIds, ...rangeIds]))
          : rangeIds;
        onSelect(merged);
      } else if (e.ctrlKey || e.metaKey) {
        anchorIndexRef.current = idx;
        if (selectedSet.has(item.id)) {
          onSelect(selectedIds.filter((id) => id !== item.id));
        } else {
          onSelect([...selectedIds, item.id]);
        }
      } else {
        anchorIndexRef.current = idx;
        onSelect([item.id]);
      }

      gridRef.current?.focus();
    },
    [onSelect, selectedIds, selectedSet, visibleItems],
  );

  const handleTileDoubleClick = useCallback(
    (item: LibraryViewItem) => {
      stopInlinePlayback();
      setModalItem(item);
    },
    [stopInlinePlayback],
  );

  const handleTileDragStart = useCallback(
    (item: LibraryViewItem, e: React.DragEvent<HTMLDivElement>) => {
      const payload: LibraryDragPayload = {
        id: item.id,
        kind: item.kind,
        name: item.name,
        relPath: item.relPath,
        durationSec: item.durationSec,
        width: item.width,
        height: item.height,
        sceneId: item.sceneId,
        role: item.role,
        mimeType: item.mimeType,
      };
      e.dataTransfer.setData(LIBRARY_DRAG_MIME, JSON.stringify(payload));
      e.dataTransfer.setData('application/x-studio-media-id', item.id);
      e.dataTransfer.effectAllowed = 'copy';

      if (typeof document !== 'undefined' && typeof e.dataTransfer.setDragImage === 'function') {
        const thumbUrl = failedThumbIds[item.id] ? null : resolveItemThumbUrl(projectSlug, item);
        const ghost = createTileDragGhost(item.name, thumbUrl);
        e.dataTransfer.setDragImage(ghost, 60, 34);
        window.requestAnimationFrame(() => {
          ghost.remove();
        });
      }

      onDragStartItem?.(item, e);
    },
    [failedThumbIds, onDragStartItem, projectSlug],
  );

  const computeGridColumnCount = (): number => {
    const gridEl = gridRef.current;
    if (!gridEl) return 4;
    const width = gridEl.clientWidth;
    if (width <= 0) return 4;
    // Matches grid-template-columns: repeat(auto-fill, minmax(168px, 1fr)) with 12px gap
    return Math.max(1, Math.floor((width + 12) / (168 + 12)));
  };

  const handleGridKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (visibleItems.length === 0) return;

    const currentId = selectedIds[selectedIds.length - 1];
    let currentIdx = visibleItems.findIndex((i) => i.id === currentId);
    if (currentIdx === -1) currentIdx = 0;

    if (e.key === ' ' || e.code === 'Space') {
      e.preventDefault();
      const target = visibleItems[currentIdx];
      if (target && (isItemVideoPreviewable(target) || isItemAudioPreviewable(target))) {
        handleToggleInlinePlay(target);
      }
      return;
    }

    if (e.key === 'Enter') {
      e.preventDefault();
      const target = visibleItems[currentIdx];
      if (target) {
        stopInlinePlayback();
        setModalItem(target);
      }
      return;
    }

    if (e.key === 'Escape') {
      if (playingItemId) {
        e.preventDefault();
        stopInlinePlayback();
      }
      return;
    }

    const cols = computeGridColumnCount();
    let nextIdx: number | null = null;
    if (e.key === 'ArrowRight') nextIdx = Math.min(visibleItems.length - 1, currentIdx + 1);
    else if (e.key === 'ArrowLeft') nextIdx = Math.max(0, currentIdx - 1);
    else if (e.key === 'ArrowDown') nextIdx = Math.min(visibleItems.length - 1, currentIdx + cols);
    else if (e.key === 'ArrowUp') nextIdx = Math.max(0, currentIdx - cols);

    if (nextIdx !== null) {
      e.preventDefault();
      if (e.shiftKey) {
        const start = Math.min(anchorIndexRef.current, nextIdx);
        const end = Math.max(anchorIndexRef.current, nextIdx);
        onSelect(visibleItems.slice(start, end + 1).map((i) => i.id));
      } else {
        anchorIndexRef.current = nextIdx;
        onSelect([visibleItems[nextIdx].id]);
      }
    }
  };

  const handleShowDuplicateItem = useCallback(
    (assetId: string) => {
      setActiveKind('all');
      setSearchQuery('');
      onSelect([assetId]);
      window.requestAnimationFrame(() => {
        const el = bodyRef.current?.querySelector(`[data-library-item-id="${assetId}"]`);
        if (el instanceof HTMLElement) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      });
    },
    [onSelect, setActiveKind, setSearchQuery],
  );

  const hasOsFiles = (dt: DataTransfer | null): boolean => {
    if (!dt) return false;
    return Array.from(dt.types || []).includes('Files');
  };

  const handleOsDragEnter = (e: React.DragEvent<HTMLElement>) => {
    if (!onAddFiles || !hasOsFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setOsDragOver(true);
  };

  const handleOsDragOver = (e: React.DragEvent<HTMLElement>) => {
    if (!onAddFiles || !hasOsFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (!osDragOver) setOsDragOver(true);
  };

  const handleOsDragLeave = (e: React.DragEvent<HTMLElement>) => {
    if (!onAddFiles || !hasOsFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setOsDragOver(false);
    }
  };

  const handleOsDrop = (e: React.DragEvent<HTMLElement>) => {
    if (!onAddFiles || !hasOsFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setOsDragOver(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      void onAddFiles(e.dataTransfer.files);
    }
  };

  const handleOpenContextMenu = useCallback(
    (item: LibraryViewItem, pos: { x: number; y: number }) => {
      setContextMenu({ item, x: pos.x, y: pos.y });
    },
    [],
  );

  const emptyMessage = useMemo(() => {
    if (effectiveKind === 'render') return 'No finished renders yet.';
    if (items.length === 0) return 'Drop files here or use Add files to import media.';
    if (effectiveKind !== 'all') {
      const chip = FILTER_CHIPS.find((c) => c.id === effectiveKind);
      return `No ${chip?.emptyNoun ?? effectiveKind} yet.`;
    }
    return 'No matching media yet.';
  }, [effectiveKind, items.length]);

  const modalStreamUrl = modalItem ? resolveItemStreamUrl(projectSlug, modalItem) : null;
  const modalThumbUrl = modalItem ? resolveItemThumbUrl(projectSlug, modalItem) : null;
  const modalPrompt = modalItem?.prompt ?? modalItem?.generation?.prompt ?? null;
  const showDropHighlight = osDragOver || hostDragActive;

  const contextTarget: MediaContextTarget | null = contextMenu
    ? {
        id: contextMenu.item.id,
        name: contextMenu.item.name,
        source: 'library',
        relPath: contextMenu.item.relPath,
        absPath: contextMenu.item.absPath,
        libraryDisplayPath: contextMenu.item.relPath,
        libraryItemId: contextMenu.item.id,
      }
    : null;

  return (
    <section
      aria-label="Library"
      data-testid="library-view"
      data-agent-id="library"
      className={className ? `vs-library-view ${className}` : 'vs-library-view'}
      onDragEnter={handleOsDragEnter}
      onDragOver={handleOsDragOver}
      onDragLeave={handleOsDragLeave}
      onDrop={handleOsDrop}
    >
      {loading && <div className="vs-loading-hairline" aria-hidden="true" />}

      {/* Grid Header: Sentence-case Filter Chips + Add files + Search */}
      <header className="vs-library-header" data-agent-id="library-header">
        <div className="vs-library-chips" role="tablist" aria-label="Filter library by kind">
          {visibleChips.map((chip) => {
            const count = countsByKind[chip.id];
            const active = effectiveKind === chip.id;
            return (
              <button
                key={chip.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-filter-kind={chip.id}
                className={`vs-library-chip${active ? ' is-active' : ''}`}
                onClick={() => setActiveKind(chip.id)}
              >
                <span>{chip.label}</span>
                <span className="vs-library-chip-count">{count}</span>
              </button>
            );
          })}
        </div>

        <div className="vs-library-header-right">
          {onAddFiles && (
            <>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept="video/*,image/*,audio/*"
                aria-label="Choose media files to import"
                aria-hidden="true"
                tabIndex={-1}
                style={{ display: 'none' }}
                onChange={(e) => {
                  const files = e.target.files;
                  if (files && files.length > 0) {
                    void onAddFiles(files);
                  }
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                className="vs-btn"
                data-testid="library-add-files-btn"
                onClick={() => fileInputRef.current?.click()}
              >
                <IconPlus size={14} stroke={1.75} />
                <span>Add files</span>
              </button>
            </>
          )}

          <div className="vs-library-search-wrap">
            <span className="vs-library-search-icon" aria-hidden="true">
              <IconSearch size={14} stroke={1.75} />
            </span>
            <input
              type="text"
              aria-label="Search library"
              placeholder="Search name, prompt, or path"
              className="vs-library-search-input"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            {searchQuery && (
              <button
                type="button"
                className="vs-library-search-clear"
                aria-label="Clear search"
                onClick={() => setSearchQuery('')}
              >
                <IconX size={13} stroke={1.75} />
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Renders Filter Bar (Project & Destination) */}
      {effectiveKind === 'render' && (
        <div
          className="vs-library-renders-bar"
          data-testid="library-renders-bar"
          data-agent-id="library-renders-filters"
        >
          <div className="vs-library-renders-filters">
            <label className="vs-library-render-filter-field">
              <span>Project</span>
              <select
                className="vs-select"
                aria-label="Filter renders by project"
                value={renderProjectFilter}
                onChange={(e) => setRenderProjectFilter(e.target.value)}
              >
                <option value="all">All projects</option>
                {renderProjectChoices.map((opt) => (
                  <option key={opt.slug} value={opt.slug}>
                    {opt.title}
                  </option>
                ))}
              </select>
            </label>

            <label className="vs-library-render-filter-field">
              <span>Destination</span>
              <select
                className="vs-select"
                aria-label="Filter renders by destination"
                value={renderDestinationFilter}
                onChange={(e) => setRenderDestinationFilter(e.target.value)}
              >
                <option value="all">All destinations</option>
                {renderDestinationChoices.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <span className="vs-muted-xs">
            Newest first · <span className="vs-mono">{visibleItems.length}</span>
          </span>
        </div>
      )}

      {/* Per-file Import Progress, Error & SHA-256 Duplicate Strip */}
      {importFeedbackItems && importFeedbackItems.length > 0 && (
        <div className="vs-library-import-strip" data-testid="library-import-strip" role="status">
          {importFeedbackItems.map((entry) => {
            const dotClass =
              entry.status === 'error'
                ? 'vs-status-dot-err'
                : entry.status === 'uploading'
                  ? 'vs-status-dot-warn'
                  : entry.status === 'duplicate'
                    ? 'vs-status-dot-muted vs-library-import-dot-muted'
                    : 'vs-status-dot-ok';
            const refusal =
              entry.status === 'error'
                ? formatImportRefusal(entry.filename, entry.message)
                : null;

            return (
              <div
                key={entry.id}
                className={`vs-library-import-row${entry.status === 'error' ? ' is-error' : ''}`}
                data-import-status={entry.status}
              >
                <div className="vs-library-import-main">
                  <span className={`vs-status-dot ${dotClass}`} aria-hidden="true" />

                  {entry.status === 'error' && refusal ? (
                    <div className="vs-library-import-error-body">
                      <span
                        className="vs-library-import-error-msg"
                        data-testid="library-import-error-sentence"
                        title={entry.filename}
                      >
                        {refusal.sentence}
                      </span>
                      {refusal.details && (
                        <details
                          className="vs-library-import-details"
                          data-testid="library-import-error-details"
                        >
                          <summary>Details</summary>
                          <pre className="vs-library-import-details-pre">{refusal.details}</pre>
                        </details>
                      )}
                    </div>
                  ) : (
                    <>
                      <span className="vs-library-import-name" title={entry.filename}>
                        {entry.filename}
                      </span>

                      {entry.status === 'uploading' && (
                        <>
                          <div className="vs-library-import-bar" aria-hidden="true">
                            <div
                              className="vs-library-import-bar-fill"
                              style={{ width: `${Math.max(8, Math.min(100, entry.progressPct))}%` }}
                            />
                          </div>
                          <span className="vs-mono vs-muted-xs">
                            {Math.round(entry.progressPct)}%
                          </span>
                        </>
                      )}

                      {entry.status === 'duplicate' && (
                        <>
                          <span className="vs-muted-xs">
                            {entry.message || 'Already in Library'}
                          </span>
                          {entry.existingAssetId && (
                            <button
                              type="button"
                              className="vs-btn vs-btn-sm"
                              onClick={() => handleShowDuplicateItem(entry.existingAssetId!)}
                            >
                              Show item
                            </button>
                          )}
                        </>
                      )}

                      {entry.status === 'done' && (
                        <span className="vs-muted-xs">{entry.message || 'Imported'}</span>
                      )}
                    </>
                  )}
                </div>

                {onDismissImportFeedback && (
                  <button
                    type="button"
                    className="vs-btn vs-btn-ghost vs-btn-icon"
                    aria-label={`Dismiss ${entry.filename}`}
                    onClick={() => onDismissImportFeedback(entry.id)}
                  >
                    <IconX size={13} stroke={1.75} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Scrollable Body */}
      <div
        ref={bodyRef}
        className="vs-library-body"
        style={{ position: 'relative' }}
        onScroll={(e) => onScrollTopChange?.(e.currentTarget.scrollTop)}
      >
        {/* OS / Host Drag-and-Drop Overlay (scoped inside body so header + import strip stay visible) */}
        {showDropHighlight && (
          <div className="vs-library-drop-overlay" data-testid="library-drop-overlay">
            <IconUpload size={22} stroke={1.75} />
            <span style={{ fontSize: 13, fontWeight: 500 }}>Drop files to add to Library</span>
            <span className="vs-muted-xs">Video, images, and audio are imported into this project.</span>
          </div>
        )}
        {error ? (
          <div className="vs-library-error" role="alert">
            <div className="vs-library-error-row">
              <p className="vs-library-error-msg">Could not load library items.</p>
              {onRetry && (
                <button type="button" className="vs-btn" onClick={onRetry}>
                  Try again
                </button>
              )}
            </div>
            <details className="vs-error-details">
              <summary>Details</summary>
              <pre>{error}</pre>
            </details>
          </div>
        ) : loading && items.length === 0 ? (
          <div className="vs-library-grid" aria-label="Loading library">
            {[0, 1, 2, 3, 4, 5].map((idx) => (
              <div key={idx} className="vs-library-tile">
                <div className="vs-library-skeleton-thumb" />
                <div className="vs-library-tile-info">
                  <div className="vs-library-skeleton-line" />
                  <div className="vs-library-skeleton-line is-short" />
                </div>
              </div>
            ))}
          </div>
        ) : visibleItems.length === 0 ? (
          <div className="vs-library-empty" data-testid="library-empty-state">
            <span>{emptyMessage}</span>
          </div>
        ) : (
          <div
            ref={gridRef}
            role="listbox"
            aria-label={effectiveKind === 'render' ? 'Project renders' : 'Project media library'}
            aria-multiselectable="true"
            data-agent-id="library-grid"
            tabIndex={0}
            className={effectiveKind === 'render' ? 'vs-library-render-grid' : 'vs-library-grid'}
            onKeyDown={handleGridKeyDown}
          >
            {visibleItems.map((item) => (
              <LibraryTile
                key={`${item.projectSlug || projectSlug}-${item.id}`}
                projectSlug={item.projectSlug || projectSlug}
                item={item}
                isRenderTile={effectiveKind === 'render'}
                selected={selectedSet.has(item.id)}
                isPlaying={playingItemId === item.id}
                thumbFailed={Boolean(failedThumbIds[item.id])}
                onThumbError={handleThumbError}
                onClick={handleTileClick}
                onDoubleClick={handleTileDoubleClick}
                onToggleInlinePlay={handleToggleInlinePlay}
                onStopInlinePlay={stopInlinePlayback}
                onDragStart={handleTileDragStart}
                onDragEnd={onDragEndItem}
                onOpenContextMenu={handleOpenContextMenu}
              />
            ))}
          </div>
        )}
      </div>

      {/* Shared Non-Destructive Media Context Menu */}
      <MediaContextMenu
        open={Boolean(contextMenu && contextTarget)}
        clientX={contextMenu?.x ?? 0}
        clientY={contextMenu?.y ?? 0}
        target={contextTarget}
        onClose={() => setContextMenu(null)}
        onUseOnTimeline={
          onUseOnTimeline && contextMenu
            ? () => {
                onUseOnTimeline(contextMenu.item);
                setContextMenu(null);
              }
            : undefined
        }
        onNotify={onNotify}
      />

      {/* Large Preview Modal / Overlay (Enter or double-click, Esc closes) */}
      {modalItem && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Preview ${modalItem.name}`}
          data-testid="library-preview-modal"
          data-agent-id="library-preview-modal"
          className="vs-library-modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setModalItem(null);
          }}
        >
          <div className="vs-library-modal">
            <header className="vs-library-modal-header">
              <div className="vs-library-modal-title-group">
                <h2 className="vs-library-modal-title">{modalItem.name}</h2>
                <span className="vs-library-modal-sub">{formatLibraryItemMeta(modalItem)}</span>
              </div>
              <button
                type="button"
                className="vs-btn vs-btn-ghost vs-btn-icon"
                aria-label="Close preview"
                onClick={() => setModalItem(null)}
              >
                <IconX size={15} stroke={1.75} />
              </button>
            </header>

            <div className="vs-library-modal-stage">
              {isItemVideoPreviewable(modalItem) && modalStreamUrl ? (
                <video
                  src={modalStreamUrl}
                  poster={modalThumbUrl ?? undefined}
                  controls
                  autoPlay
                  className="vs-library-modal-media"
                />
              ) : isItemAudioPreviewable(modalItem) && modalStreamUrl ? (
                <div className="vs-library-modal-audio">
                  <div className="vs-library-modal-audio-wave">
                    <div className="vs-library-waveform" aria-hidden="true">
                      {sampleWaveformBars(modalItem.waveformPeaks, modalItem.id, 48).map(
                        (height, idx) => (
                          <span
                            key={idx}
                            className="vs-library-waveform-bar is-played"
                            style={{ height: `${Math.round(height * 100)}%` }}
                          />
                        ),
                      )}
                    </div>
                  </div>
                  <audio src={modalStreamUrl} controls autoPlay style={{ width: '100%' }} />
                </div>
              ) : modalThumbUrl && !failedThumbIds[modalItem.id] ? (
                <img
                  src={modalThumbUrl}
                  alt={modalItem.name}
                  className="vs-library-modal-media"
                />
              ) : (
                <span className="vs-library-fallback-icon" aria-hidden="true">
                  {renderKindIcon(modalItem.kind, 32)}
                </span>
              )}
            </div>

            <footer className="vs-library-modal-footer">
              <div className="vs-library-modal-meta-row">
                <span className="vs-library-modal-path" title={modalItem.relPath}>
                  {modalItem.relPath}
                </span>
              </div>

              {modalPrompt && <p className="vs-library-modal-prompt">{modalPrompt}</p>}

              {modalItem.usages.length > 0 && (
                <div className="vs-library-usages">
                  <span className="vs-library-usages-label">Used in timeline</span>
                  <div className="vs-library-usage-list">
                    {modalItem.usages.map((usage: LibraryItemUsage) => (
                      <button
                        key={`${usage.clipId}-${usage.startSec}`}
                        type="button"
                        className="vs-library-usage-btn"
                        onClick={() => {
                          onJumpToClip(usage.clipId, usage.startSec);
                          setModalItem(null);
                        }}
                      >
                        <span>{usage.clipName}</span>
                        <span className="vs-library-usage-time">
                          {formatLibraryDuration(usage.startSec)}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </footer>
          </div>
        </div>
      )}
    </section>
  );
};

export default LibraryView;
