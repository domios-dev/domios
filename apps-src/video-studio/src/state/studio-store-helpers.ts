import { API_ROUTES } from '../shared/api-contract';
import {
  createEmptyProjectState,
  type CaptionCue,
  type CommentBbox,
  type EditLease,
  type ExportPreset,
  type FrameRate,
  type MediaAsset,
  type MediaAssetKind,
  type ProjectState,
  type RegionComment,
  type SourceTransport,
  type StudioTheme,
  type TimelineClip,
  type TimelineState,
  type TimelineTrackKind,
} from '../shared/schema';
import type { LibraryDragPayload, LibraryViewItem } from '../features/library/LibraryView';
import { clamp, roundTime } from '../shared/timeline-ops';

export type SaveStatus = 'idle' | 'saving' | 'saved' | 'error';
export type ViewportMode = 'preview' | 'library' | 'contact-sheet';
export type InspectorTab = 'clip' | 'captions' | 'comments' | 'changes';
export type CommentDisplayState = 'queued' | 'sent' | 'working' | 'replied' | 'resolved';
export type PreviewCompareMode = 'off' | 'split' | 'side-by-side';

export interface ImportFeedbackItem {
  id: string;
  filename: string;
  progressPct: number;
  status: 'uploading' | 'done' | 'duplicate' | 'error';
  message?: string;
  existingAssetId?: string;
  assetId?: string;
}

export interface HostDragOverlayState {
  active: boolean;
  clientX?: number;
  clientY?: number;
  count?: number;
}

export interface MusicLockMismatchInfo {
  message: string;
  expected?: unknown;
  actual?: unknown;
  expectedTrack?: string;
  actualAsset?: string;
  clipId?: string;
}

export interface BatchExportRequest {
  presets?: ExportPreset[];
  all?: boolean;
  startSec?: number;
  endSec?: number;
  fps?: FrameRate;
  theme?: StudioTheme;
  includeContactSheet?: boolean;
  includePoster?: boolean;
  posterTimeSec?: number;
  concurrency?: number;
}

export const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;
export const VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|mkv)$/i;

export function getCompatibleTrackKinds(
  item: Pick<LibraryDragPayload, 'kind' | 'mimeType' | 'relPath'>,
): TimelineTrackKind[] {
  switch (item.kind) {
    case 'audio':
      return ['audio'];
    case 'scene':
      return ['scene3d'];
    case 'image':
    case 'reference':
      return ['overlay', 'video'];
    case 'generated':
      if (item.mimeType?.startsWith('image/') || IMAGE_EXT_RE.test(item.relPath)) {
        return ['overlay', 'video'];
      }
      if (item.mimeType?.startsWith('video/') || VIDEO_EXT_RE.test(item.relPath)) {
        return ['video', 'scene3d'];
      }
      return ['video', 'scene3d', 'overlay'];
    case 'video':
    case 'render':
    default:
      return ['video'];
  }
}

export function isLeaseActive(lease: EditLease | null | undefined, nowMs = Date.now()): boolean {
  if (!lease) return false;
  const exp = Date.parse(lease.expiresAt);
  return Number.isFinite(exp) && exp > nowMs;
}

export function syncProjectSlugInUrl(slug: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    const url = new URL(window.location.href);
    if (url.searchParams.get('mode') === 'capture') return;
    if (slug) {
      url.searchParams.set('project', slug);
    } else {
      url.searchParams.delete('project');
    }
    window.history.replaceState(null, '', url.toString());
  } catch {
    // ignore history errors in sandboxed frames
  }
}

export function deriveDuplicateSlug(baseSlug: string, existingSlugs: Set<string>): string {
  const stem = `${baseSlug}-copy`.slice(0, 56).replace(/-+$/, '');
  if (!existingSlugs.has(stem)) return stem;
  for (let i = 2; i < 999; i += 1) {
    const candidate = `${stem}-${i}`.slice(0, 64);
    if (!existingSlugs.has(candidate)) return candidate;
  }
  return `${baseSlug.slice(0, 48)}-${Date.now().toString(36)}`;
}

export function enrichLibraryItems(
  rawItems: LibraryViewItem[],
  project: ProjectState | null,
  waveforms: Record<string, number[]>,
): LibraryViewItem[] {
  if (!project) return rawItems;
  const slug = project.metadata.slug;
  const assetById = new Map(project.mediaBin.map((a) => [a.id, a]));
  const clipsByMediaId = new Map<string, TimelineClip[]>();
  for (const clip of project.timeline.clips) {
    if (!clip.mediaId) continue;
    const list = clipsByMediaId.get(clip.mediaId) ?? [];
    list.push(clip);
    clipsByMediaId.set(clip.mediaId, list);
  }

  return rawItems.map((item) => {
    const asset = assetById.get(item.id);
    const linkedClips = clipsByMediaId.get(item.id) ?? [];
    const genClip = linkedClips.find((c) => c.generation);
    const clipGen = genClip?.generation ?? null;
    const track = genClip
      ? project.timeline.tracks.find((t) => t.id === genClip.trackId)
      : undefined;

    let thumbUrl = item.relPath?.startsWith('data:image/')
      ? item.relPath
      : (item.posterUrl && !item.posterUrl.includes('path=data%3A') ? item.posterUrl : undefined) ??
        (item.thumbUrl && !item.thumbUrl.includes('path=data%3A') ? item.thumbUrl : undefined);
    if (!thumbUrl && asset) {
      if (asset.kind === 'html_scene') {
        if (asset.thumbRelPath && !asset.relPath.startsWith('builtin:')) {
          thumbUrl = API_ROUTES.mediaThumb(slug, asset.id);
        }
      } else if (asset.thumbRelPath) {
        thumbUrl = API_ROUTES.mediaThumb(slug, asset.id);
      }
    }
    const posterUrl = item.posterUrl ?? thumbUrl;

    const mappedGenStatus =
      clipGen?.status === 'waiting_for_node' ? 'queued' : clipGen?.status;

    const generation =
      item.generation ??
      (clipGen
        ? {
            status: mappedGenStatus ?? 'done',
            progress: clipGen.progress,
            supportsProgress: true,
            prompt: clipGen.prompt,
            trackKind: track?.kind,
          }
        : null);

    const resolvedSourceTransport: SourceTransport | undefined =
      (item as LibraryViewItem & { sourceTransport?: SourceTransport }).sourceTransport ??
      asset?.sourceTransport ??
      clipGen?.sourceTransport;

    return {
      ...item,
      ...(thumbUrl ? { thumbUrl } : {}),
      ...(posterUrl ? { posterUrl } : {}),
      ...(clipGen?.prompt && !item.prompt ? { prompt: clipGen.prompt } : {}),
      ...(asset?.sceneId && !item.sceneId ? { sceneId: asset.sceneId } : {}),
      ...(waveforms[item.id] ? { waveformPeaks: waveforms[item.id] } : {}),
      ...(generation ? { generation } : {}),
      ...(resolvedSourceTransport ? { sourceTransport: resolvedSourceTransport } : {}),
    } as LibraryViewItem;
  });
}

export function buildFallbackLibraryItems(
  project: ProjectState,
  waveforms: Record<string, number[]>,
): LibraryViewItem[] {
  const tracksById = new Map(project.timeline.tracks.map((t) => [t.id, t]));
  const items: LibraryViewItem[] = project.mediaBin.map((asset) => {
    const usages = project.timeline.clips
      .filter((c) => c.mediaId === asset.id)
      .map((c) => ({
        clipId: c.id,
        clipName: c.name,
        trackId: c.trackId,
        trackName: tracksById.get(c.trackId)?.name ?? c.trackId,
        startSec: c.startSec,
        endSec: roundTime(c.startSec + c.durationSec),
      }));
    return {
      id: asset.id,
      kind: asset.kind === 'html_scene' ? 'scene' : asset.kind,
      name: asset.name,
      relPath: asset.relPath,
      mimeType: asset.mimeType,
      sizeBytes: asset.sizeBytes,
      durationSec: asset.durationSec,
      width: asset.width,
      height: asset.height,
      sceneId: asset.sceneId,
      addedAt: asset.addedAt,
      usages,
    };
  });

  // Include clip refs as reference items
  const seenRefs = new Set<string>();
  for (const clip of project.timeline.clips) {
    const track = tracksById.get(clip.trackId);
    const refs = [...(clip.refs ?? []), ...(clip.generation?.refs ?? [])];
    for (const ref of refs) {
      const key = `${ref.id}:${ref.path}`;
      if (seenRefs.has(key)) continue;
      seenRefs.add(key);
      items.push({
        id: ref.id,
        kind: 'reference',
        name: ref.label || `${ref.role}: ${ref.path.split(/[\\/]/).pop() ?? ref.path}`,
        role: ref.role,
        relPath: ref.path,
        addedAt: ref.addedAt || project.metadata.updatedAt,
        usages: [
          {
            clipId: clip.id,
            clipName: clip.name,
            trackId: clip.trackId,
            trackName: track?.name ?? clip.trackId,
            startSec: clip.startSec,
            endSec: roundTime(clip.startSec + clip.durationSec),
          },
        ],
      });
    }
  }

  return enrichLibraryItems(items, project, waveforms);
}

export interface CommentLocalMeta {
  tIn: number;
  tOut: number;
  frameIn: number;
  frameOut: number;
  trackId?: string;
  isPoint?: boolean;
  scenePath?: string;
  sceneParams?: Record<string, unknown>;
  taskRef?: string;
  rectPx?: { x: number; y: number; w: number; h: number };
}

export interface CommentDraftSelection {
  tIn: number;
  tOut: number;
  trackId?: string | null;
  clipId?: string | null;
  /** Normalized [0..1] composition rect; null/undefined for timeline-only or clip-only */
  rect?: { x: number; y: number; w: number; h: number } | null;
  isPoint?: boolean;
  /** Viewport client coords for positioning the 320px flipping composer */
  anchorClient?: { x: number; y: number } | null;
  selectionClientRect?: {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  } | null;
  initialText?: string;
  composerOpen: boolean;
  /** Optional M5 generation action mode (regenerate / retry) */
  mode?: 'comment' | 'regenerate' | 'retry';
  regenerateMeta?: {
    clipId: string;
    engineId: string;
    recipeId: string;
    newSeed: boolean;
    settingsPayload: Record<string, unknown>;
  };
}

export interface CommentBridgeDispatch {
  sendAction: (name: string, payload?: unknown) => void;
  sendToAgent: (text: string) => void;
}

export const ULID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function generateUlid(nowMs = Date.now()): string {
  let time = Math.max(0, Math.floor(nowMs));
  let timeChars = '';
  for (let i = 0; i < 10; i++) {
    timeChars = ULID_ALPHABET[time % 32] + timeChars;
    time = Math.floor(time / 32);
  }
  const randBytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(randBytes);
  } else {
    for (let i = 0; i < 16; i++) {
      randBytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let randChars = '';
  for (let i = 0; i < 16; i++) {
    randChars += ULID_ALPHABET[randBytes[i] & 31];
  }
  return timeChars + randChars;
}

export function getCommentDisplayState(
  comment: RegionComment,
  sentCommentIds: Record<string, string>,
): CommentDisplayState {
  if (comment.status === 'resolved') return 'resolved';
  if (comment.status === 'replied') return 'replied';
  if (comment.status === 'working') return 'working';
  return sentCommentIds[comment.id] ? 'sent' : 'queued';
}

export function getCommentDisplayLabel(state: CommentDisplayState): string {
  switch (state) {
    case 'queued':
      return 'Queued';
    case 'sent':
      return 'Sent';
    case 'working':
      return 'Working';
    case 'replied':
      return 'Replied';
    case 'resolved':
      return 'Resolved';
  }
}

export function normalizeCommentBbox(
  bbox: CommentBbox | undefined,
  canvasWidth = 1920,
  canvasHeight = 1080,
): { x: number; y: number; w: number; h: number; isPoint: boolean } | null {
  if (!bbox) return null;
  const isPixelSpace = bbox.x > 1 || bbox.y > 1 || bbox.w > 1 || bbox.h > 1;
  const rawX = isPixelSpace ? bbox.x / Math.max(1, canvasWidth) : bbox.x;
  const rawY = isPixelSpace ? bbox.y / Math.max(1, canvasHeight) : bbox.y;
  const rawW = isPixelSpace ? bbox.w / Math.max(1, canvasWidth) : bbox.w;
  const rawH = isPixelSpace ? bbox.h / Math.max(1, canvasHeight) : bbox.h;
  const x = clamp(rawX, 0, 1);
  const y = clamp(rawY, 0, 1);
  const w = clamp(rawW, 0.0005, 1 - x);
  const h = clamp(rawH, 0.0005, 1 - y);
  const isPoint = w <= 0.005 && h <= 0.005;
  return { x, y, w, h, isPoint };
}

export function getCommentTimeRange(
  comment: RegionComment,
  meta: CommentLocalMeta | undefined,
  clips: TimelineClip[],
): { tIn: number; tOut: number; trackId?: string; clipId?: string } {
  const tIn = meta?.tIn ?? comment.timeSec;
  if (meta && meta.tOut >= meta.tIn) {
    return {
      tIn: meta.tIn,
      tOut: meta.tOut,
      trackId: meta.trackId,
      clipId: comment.clipId,
    };
  }
  const linkedClip = comment.clipId
    ? clips.find((c) => c.id === comment.clipId)
    : undefined;
  if (linkedClip && !comment.bbox) {
    return {
      tIn: linkedClip.startSec,
      tOut: roundTime(linkedClip.startSec + linkedClip.durationSec),
      trackId: linkedClip.trackId,
      clipId: linkedClip.id,
    };
  }
  return {
    tIn,
    tOut: tIn,
    trackId: linkedClip?.trackId,
    clipId: comment.clipId,
  };
}

export function isPlayheadInCommentRange(
  playheadSec: number,
  tIn: number,
  tOut: number,
  fps = 30,
): boolean {
  const span = tOut - tIn;
  if (span > 0.02) {
    return playheadSec >= tIn - 0.01 && playheadSec <= tOut + 0.01;
  }
  const tolerance = Math.max(1 / Math.max(1, fps), 0.12);
  return Math.abs(playheadSec - tIn) <= tolerance;
}

export function formatCommentTime(sec: number): string {
  const safe = Math.max(0, sec);
  const mins = Math.floor(safe / 60);
  const rem = safe - mins * 60;
  const whole = Math.floor(rem);
  const hundredths = Math.floor((rem - whole) * 100 + 1e-6);
  return `${mins}:${String(whole).padStart(2, '0')}.${String(hundredths).padStart(2, '0')}`;
}

export function formatCommentTimeRange(tIn: number, tOut: number): string {
  if (tOut - tIn > 0.02) {
    return `${formatCommentTime(tIn)}–${formatCommentTime(tOut)}`;
  }
  return formatCommentTime(tIn);
}

export function truncateReplyBubble(text: string, maxChars = 140): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export function getTrackKindShortLabel(kind: TimelineTrackKind): string {
  switch (kind) {
    case 'scene3d':
      return '3D scene';
    case 'video':
      return 'Video';
    case 'overlay':
      return 'Overlay';
    case 'caption':
      return 'Captions';
    case 'audio':
      return 'Audio';
  }
}

export function deriveShortClipTag(clip: TimelineClip, asset?: MediaAsset | null): string {
  const candidate = asset?.sceneId || clip.id || clip.name;
  const sceneMatch = candidate.match(/s(\d{2})/i);
  if (sceneMatch) {
    return `S${sceneMatch[1]}`;
  }
  const trimmed = clip.name.trim();
  return trimmed.length > 22 ? `${trimmed.slice(0, 21)}…` : trimmed;
}

export function buildCommentContextLine(
  project: ProjectState | null,
  ctx: {
    tIn: number;
    tOut: number;
    trackId?: string | null;
    clipId?: string | null;
  },
): string {
  const parts: string[] = [formatCommentTimeRange(ctx.tIn, ctx.tOut)];
  if (!project) return parts.join(' · ');

  let clip: TimelineClip | undefined;
  if (ctx.clipId) {
    clip = project.timeline.clips.find((c) => c.id === ctx.clipId);
  }
  if (!clip) {
    // Pick active clip at tIn (prefer scene3d/video/overlay on matching track if given)
    const candidates = project.timeline.clips.filter((c) => {
      if (ctx.trackId && c.trackId !== ctx.trackId) return false;
      return ctx.tIn >= c.startSec - 0.001 && ctx.tIn <= c.startSec + c.durationSec + 0.001;
    });
    clip = candidates[0];
  }

  const track =
    (ctx.trackId
      ? project.timeline.tracks.find((t) => t.id === ctx.trackId)
      : undefined) ??
    (clip
      ? project.timeline.tracks.find((t) => t.id === clip!.trackId)
      : undefined);

  if (clip) {
    const asset = clip.mediaId
      ? project.mediaBin.find((m) => m.id === clip!.mediaId) ?? null
      : null;
    parts.push(deriveShortClipTag(clip, asset));
  }
  if (track) {
    parts.push(getTrackKindShortLabel(track.kind));
  }
  return parts.join(' · ');
}

export function readLocalJsonRecord<T>(key: string): Record<string, T> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, T>) : {};
  } catch {
    return {};
  }
}

export function writeLocalJsonRecord<T>(key: string, value: Record<string, T>): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // ignore storage quota / sandbox restrictions
  }
}

export function sentStorageKey(slug: string): string {
  return `vs:sent-comments:${slug}`;
}

export function metaStorageKey(slug: string): string {
  return `vs:comment-meta:${slug}`;
}

export function sortCommentsNewestFirst(list: RegionComment[]): RegionComment[] {
  return [...list].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function upsertCommentInList(list: RegionComment[], comment: RegionComment): RegionComment[] {
  const exists = list.some((c) => c.id === comment.id);
  const next = exists
    ? list.map((c) => (c.id === comment.id ? comment : c))
    : [comment, ...list];
  return sortCommentsNewestFirst(next);
}

/**
 * In-memory object URLs for locally uploaded files when running standalone
 * without a backend server. Kept outside project.json so persistence stays clean.
 */
export const localBlobUrlRegistry = new Map<string, string>();

export function revokeLocalBlobUrls(assetIds?: Iterable<string>): void {
  if (typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') {
    if (!assetIds) localBlobUrlRegistry.clear();
    return;
  }
  if (!assetIds) {
    for (const url of localBlobUrlRegistry.values()) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore
      }
    }
    localBlobUrlRegistry.clear();
    return;
  }
  for (const id of assetIds) {
    const url = localBlobUrlRegistry.get(id);
    if (url) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore
      }
      localBlobUrlRegistry.delete(id);
    }
  }
}

export function getMediaStreamUrl(projectSlug: string, asset: MediaAsset): string {
  const localUrl = localBlobUrlRegistry.get(asset.id);
  if (localUrl) return localUrl;
  return API_ROUTES.mediaStream(projectSlug, asset.id);
}

export function getMediaThumbUrl(projectSlug: string, asset: MediaAsset): string | null {
  const localUrl = localBlobUrlRegistry.get(asset.id);
  if (localUrl && (asset.kind === 'image' || asset.kind === 'generated')) {
    return localUrl;
  }
  if (asset.thumbRelPath) {
    return API_ROUTES.mediaThumb(projectSlug, asset.id);
  }
  return null;
}

export function makeId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

/**
 * Creates a rich starter project when the backend has no projects yet or is offline,
 * demonstrating a deterministic 3D scene clip, overlay title, and English captions.
 */
export function createStarterProject(slug = 'domios-demo'): ProjectState {
  const base = createEmptyProjectState({
    slug,
    title: 'Domios Launch Studio',
    description: 'Interactive multi-track video & deterministic WebGL 3D scene composition',
    fps: 30,
    aspectRatio: '16:9',
    theme: 'dark',
  });

  const now = base.metadata.createdAt;
  const heroSceneAsset: MediaAsset = {
    id: 'med_scene_hero',
    kind: 'html_scene',
    name: 'Hero 3D Orbit',
    relPath: 'builtin:hero-orbit',
    sceneId: 'hero-orbit',
    sceneKind: 'webgl-three-scene',
    durationSec: 10,
    fps: 30,
    supportsAspectRatios: ['16:9', '9:16', '4:5', '1:1'],
    supportsThemes: ['dark', 'light'],
    defaultProps: {
      headline: 'DOMIOS VIDEO STUDIO',
      subtitle: 'Deterministic 3D & NLE Pipeline',
      accentColor: '#3b82f6',
      variant: 'hero-orbit',
    },
    addedAt: now,
  };

  const prismSceneAsset: MediaAsset = {
    id: 'med_scene_prism',
    kind: 'html_scene',
    name: 'Studio Glass Prism',
    relPath: 'builtin:studio-prism',
    sceneId: 'studio-prism',
    sceneKind: 'webgl-three-scene',
    durationSec: 8,
    fps: 30,
    supportsAspectRatios: ['16:9', '9:16', '4:5', '1:1'],
    supportsThemes: ['dark', 'light'],
    defaultProps: {
      headline: '60 FPS CANVAS TIMELINE',
      subtitle: 'Local FFmpeg + Playwright Export',
      accentColor: '#8b5cf6',
      variant: 'studio-prism',
    },
    addedAt: now,
  };

  const clips: TimelineClip[] = [
    {
      id: 'clip_scene_01',
      trackId: 'trk_scene3d_1',
      mediaId: heroSceneAsset.id,
      name: 'Hero 3D Orbit',
      startSec: 0,
      durationSec: 10,
      inSec: 0,
      outSec: 10,
      sourceDurationSec: 30,
      playbackRate: 1,
      volume: 1,
      muted: false,
      transform: {
        x: 0,
        y: 0,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        anchorX: 0.5,
        anchorY: 0.5,
        opacity: 1,
        crop: { top: 0, right: 0, bottom: 0, left: 0 },
      },
      keyframes: [
        { id: 'kf_op_0', property: 'opacity', timeOffsetSec: 0, value: 0.2, easing: 'easeOut' },
        { id: 'kf_op_1', property: 'opacity', timeOffsetSec: 0.8, value: 1, easing: 'linear' },
        { id: 'kf_sc_0', property: 'scale', timeOffsetSec: 0, value: { x: 0.94, y: 0.94 }, easing: 'easeOut' },
        { id: 'kf_sc_1', property: 'scale', timeOffsetSec: 1.2, value: { x: 1, y: 1 }, easing: 'linear' },
      ],
      transitionIn: { type: 'fade', durationSec: 0.5, easing: 'easeOut' },
      transitionOut: { type: 'crossfade', durationSec: 0.6, easing: 'easeInOut' },
      sceneProps: { ...heroSceneAsset.defaultProps },
    },
    {
      id: 'clip_scene_02',
      trackId: 'trk_scene3d_1',
      mediaId: prismSceneAsset.id,
      name: 'Studio Glass Prism',
      startSec: 10,
      durationSec: 8,
      inSec: 0,
      outSec: 8,
      sourceDurationSec: 30,
      playbackRate: 1,
      volume: 1,
      muted: false,
      transform: {
        x: 0,
        y: 0,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        anchorX: 0.5,
        anchorY: 0.5,
        opacity: 1,
        crop: { top: 0, right: 0, bottom: 0, left: 0 },
      },
      keyframes: [],
      transitionIn: { type: 'wipe', direction: 'right', durationSec: 0.5, easing: 'easeInOut' },
      transitionOut: { type: 'fade', durationSec: 0.5, easing: 'easeIn' },
      sceneProps: { ...prismSceneAsset.defaultProps },
    },
    {
      id: 'clip_title_01',
      trackId: 'trk_overlay_1',
      mediaId: null,
      name: 'Opening Lower Third',
      startSec: 0.8,
      durationSec: 4.5,
      inSec: 0,
      outSec: 4.5,
      playbackRate: 1,
      volume: 1,
      muted: false,
      transform: {
        x: 0,
        y: 260,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        anchorX: 0.5,
        anchorY: 0.5,
        opacity: 1,
        crop: { top: 0, right: 0, bottom: 0, left: 0 },
      },
      keyframes: [],
      transitionIn: { type: 'slide', direction: 'up', durationSec: 0.4, easing: 'easeOut' },
      transitionOut: { type: 'fade', durationSec: 0.4, easing: 'easeIn' },
      textContent: {
        text: 'DOMIOS VIDEO STUDIO',
        fontFamily: 'Inter, system-ui, sans-serif',
        fontSizePx: 38,
        fontWeight: 700,
        colorDark: '#f8fafc',
        colorLight: '#0f172a',
        backgroundDark: 'rgba(15, 23, 42, 0.82)',
        backgroundLight: 'rgba(255, 255, 255, 0.92)',
        align: 'center',
      },
    },
  ];

  const cues: CaptionCue[] = [
    {
      id: 'cue_1',
      startSec: 0.3,
      endSec: 4.2,
      text: 'Domios Video Studio: deterministic 3D scenes & multi-track editing.',
    },
    {
      id: 'cue_2',
      startSec: 4.5,
      endSec: 9.6,
      text: 'Scrub in real time at 60 fps with instant dark and light theme parity.',
    },
    {
      id: 'cue_3',
      startSec: 10.2,
      endSec: 17.5,
      text: 'Export frame-exact 16:9 and 9:16 cuts locally with FFmpeg.',
    },
  ];

  return {
    ...base,
    metadata: {
      ...base.metadata,
      durationSec: 18,
    },
    mediaBin: [heroSceneAsset, prismSceneAsset],
    timeline: {
      ...base.timeline,
      clips,
    },
    captions: {
      activeTrackId: 'cap_en',
      tracks: [
        {
          ...base.captions.tracks[0],
          cues,
        },
      ],
    },
  };
}

export function findMatchingTrackId(
  timeline: TimelineState,
  preferredKind: TimelineTrackKind,
): string {
  const exact = timeline.tracks.find((t) => t.kind === preferredKind);
  if (exact) return exact.id;
  return timeline.tracks[0]?.id ?? 'trk_video_1';
}

export function assetKindToTrackKind(kind: MediaAssetKind): TimelineTrackKind {
  switch (kind) {
    case 'html_scene':
      return 'scene3d';
    case 'audio':
      return 'audio';
    case 'image':
    case 'generated':
      return 'overlay';
    case 'video':
    default:
      return 'video';
  }
}
