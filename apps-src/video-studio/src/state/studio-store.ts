import { create } from 'zustand';
import { formatLinkedAppName, openLinkedApp } from '../bridge/domios-bridge';
import {
  API_ROUTES,
  StudioSseEventSchema,
  type CreateExportRequest,
  type CreateProjectRequest,
  type DomiosStudioStateSnapshot,
  type HealthResponse,
  type LintIssue,
  type ProjectSummary,
  type StudioSseEvent,
} from '../shared/api-contract';
import {
  ASPECT_RATIO_DIMENSIONS,
  PROJECT_SCHEMA_VERSION,
  STUDIO_STATE_SCHEMA_VERSION,
  createEmptyProjectState,
  safeParseProjectState,
  type AspectRatio,
  type CaptionCue,
  type ChangeLogEntry,
  type ClayReveal,
  type ClipKeyframe,
  type ClipStatus,
  type ClipTransition,
  type CommentBbox,
  type EditLease,
  type ExportJob,
  type ExportPreset,
  type FrameRate,
  type Generation,
  type MediaAsset,
  type MediaAssetKind,
  type OpenHandlePayload,
  type ProjectState,
  type RegionComment,
  type SceneRegistration,
  type SourceTransport,
  type StudioConfig,
  type StudioTheme,
  type TimelineClip,
  type TimelineState,
  type TimelineTrackKind,
} from '../shared/schema';
import {
  buildGenerationSettingsJson,
  findAdapterForGeneration,
  formatRecipeShortName,
  isClipGenerationActive,
  resolveActiveRecipe,
  resolveAdapterCapabilities,
  resolveGenerationThumbUrl,
  type GenerationEngineManifest,
} from '../features/generation/generation-adapter';
import type {
  LibraryDragPayload,
  LibraryFilterKind,
  LibraryViewItem,
} from '../features/library/LibraryView';
import type {
  ProjectAttention,
  ProjectLiveActivity,
} from '../features/projects/ProjectSwitcher';
import type { SettingsSectionId } from '../features/settings/SettingsView';
import {
  addClip,
  canRedo,
  canUndo,
  clamp,
  createHistory,
  deleteClip,
  getTimelineDurationSec,
  moveClip,
  parseSrtToCues,
  pushHistory,
  redoHistory,
  removeKeyframe,
  roundTime,
  splitClipAtPlayhead,
  trimClipEnd,
  trimClipStart,
  undoHistory,
  upsertKeyframe,
  type HistoryState,
  type MoveClipOptions,
} from '../shared/timeline-ops';
import {
  detectInitialTheme,
  type DomiosControllerInfo,
  type DomiosMessageMeta,
} from '../bridge/domios-bridge';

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

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;
const VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|mkv)$/i;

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

function deriveDuplicateSlug(baseSlug: string, existingSlugs: Set<string>): string {
  const stem = `${baseSlug}-copy`.slice(0, 56).replace(/-+$/, '');
  if (!existingSlugs.has(stem)) return stem;
  for (let i = 2; i < 999; i += 1) {
    const candidate = `${stem}-${i}`.slice(0, 64);
    if (!existingSlugs.has(candidate)) return candidate;
  }
  return `${baseSlug.slice(0, 48)}-${Date.now().toString(36)}`;
}

function enrichLibraryItems(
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

function buildFallbackLibraryItems(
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

const ULID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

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

function getTrackKindShortLabel(kind: TimelineTrackKind): string {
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

function deriveShortClipTag(clip: TimelineClip, asset?: MediaAsset | null): string {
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

function readLocalJsonRecord<T>(key: string): Record<string, T> {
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

function writeLocalJsonRecord<T>(key: string, value: Record<string, T>): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // ignore storage quota / sandbox restrictions
  }
}

function sentStorageKey(slug: string): string {
  return `vs:sent-comments:${slug}`;
}

function metaStorageKey(slug: string): string {
  return `vs:comment-meta:${slug}`;
}

function sortCommentsNewestFirst(list: RegionComment[]): RegionComment[] {
  return [...list].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function upsertCommentInList(list: RegionComment[], comment: RegionComment): RegionComment[] {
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
const localBlobUrlRegistry = new Map<string, string>();

function revokeLocalBlobUrls(assetIds?: Iterable<string>): void {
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

function makeId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

/**
 * Creates a rich starter project when the backend has no projects yet or is offline,
 * demonstrating a deterministic 3D scene clip, overlay title, and English captions.
 */
function createStarterProject(slug = 'domios-demo'): ProjectState {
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

function findMatchingTrackId(
  timeline: TimelineState,
  preferredKind: TimelineTrackKind,
): string {
  const exact = timeline.tracks.find((t) => t.kind === preferredKind);
  if (exact) return exact.id;
  return timeline.tracks[0]?.id ?? 'trk_video_1';
}

function assetKindToTrackKind(kind: MediaAssetKind): TimelineTrackKind {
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

export interface PanelErrorState {
  message: string;
  detail: string;
  retrySlug?: string | null;
}

export interface StudioStoreState {
  projects: ProjectSummary[];
  activeProject: ProjectState | null;
  timelineHistory: HistoryState<TimelineState>;
  theme: StudioTheme;
  themeRevision: number;
  exportDialogOpen: boolean;

  selectedClipId: string | null;
  selectedBlendRegionId: string | null;
  selectedEffectRegionId: string | null;
  selectedTrackId: string | null;
  selectedCueId: string | null;
  inspectorOpen: boolean;
  inspectorTab: InspectorTab;

  // M8 Blends, Curves, Compare & Takes Viewer
  showOpacityCurvesByTrack: Record<string, boolean>;
  previewViewMode: string;
  previewCompareMode: PreviewCompareMode;
  previewComparePassId: string | null;
  previewWipePos: number;
  takesCompareClipId: string | null;
  lastExportMusicLockError: MusicLockMismatchInfo | null;

  // Viewport, Library & Settings
  viewportMode: ViewportMode;
  settingsOpen: boolean;
  settingsInitialSection: SettingsSectionId;
  libraryItems: LibraryViewItem[];
  libraryRenders: LibraryViewItem[];
  libraryRendersLoading: boolean;
  libraryLoading: boolean;
  libraryError: string | null;
  selectedLibraryItemIds: string[];
  libraryFilterKind: LibraryFilterKind;
  librarySearchQuery: string;
  libraryScrollTop: number;
  draggingLibraryItem: LibraryDragPayload | null;
  importFeedbackItems: ImportFeedbackItem[];
  hostDragState: HostDragOverlayState | null;

  // Multi-Project Summary & Live Activity
  projectAttentionBySlug: Record<string, ProjectAttention>;
  projectActivityBySlug: Record<string, ProjectLiveActivity>;

  // C12 Changes, Lease & Clip Outline Fade
  changeLog: ChangeLogEntry[];
  activeLease: EditLease | null;
  followChanges: boolean;
  recentChangedClipIds: Record<string, number>;

  // M5 Model-Agnostic Engines, Studio Config, Lint & Live Generation State
  engines: GenerationEngineManifest[];
  studioConfig: StudioConfig | null;
  lintIssues: LintIssue[];
  completingGenerationClips: Record<string, number>;
  generationThumbCache: Record<string, { url: string; updatedAtMs: number }>;

  // Region Feedback Comments
  comments: RegionComment[];
  commentMetaById: Record<string, CommentLocalMeta>;
  sentCommentIds: Record<string, string>;
  commentMode: boolean;
  commentDraft: CommentDraftSelection | null;
  selectedCommentId: string | null;
  openThreadCommentId: string | null;
  hoveredCommentId: string | null;
  controllerTabId: string | null;
  controllerTabTitle: string | null;
  commentBridgeDispatch: CommentBridgeDispatch | null;

  playheadSec: number;
  isPlaying: boolean;
  shuttleRate: number;
  aspectRatio: AspectRatio;
  previewVolume: number;
  previewMuted: boolean;
  showSafeGuides: boolean;

  exportJobs: ExportJob[];
  activeExportJobId: string | null;
  mediaWaveforms: Record<string, number[]>;
  health: HealthResponse | null;

  loading: boolean;
  saveStatus: SaveStatus;
  backendConnected: boolean;
  sseConnected: boolean;
  toastMessage: string | null;
  loadError: PanelErrorState | null;
  mediaError: PanelErrorState | null;

  // Lifecycle & Networking
  initializeStudio: (initialSlug?: string | null) => Promise<void>;
  refreshProjects: () => Promise<void>;
  loadProject: (slug: string) => Promise<void>;
  refreshActiveProjectSilently: (slug?: string, followClipIds?: string[]) => Promise<void>;
  createProject: (req: CreateProjectRequest) => Promise<ProjectState | null>;
  duplicateProject: (slug: string) => Promise<ProjectState | null>;
  renameProject: (slug: string, newTitle: string) => Promise<ProjectState | null>;
  deleteProject: (slug: string) => Promise<boolean>;
  clearProjectAttention: (slugs: string[]) => void;
  saveProjectNow: () => Promise<void>;
  connectSse: () => () => void;

  // Viewport, Library & Settings
  setViewportMode: (mode: ViewportMode) => void;
  toggleLibraryView: () => void;
  setSettingsOpen: (open: boolean, section?: SettingsSectionId) => void;
  loadLibrary: (slug?: string) => Promise<void>;
  loadRenders: (opts?: { project?: string; destination?: string }) => Promise<void>;
  setSelectedLibraryItemIds: (ids: string[]) => void;
  setLibraryFilterKind: (kind: LibraryFilterKind) => void;
  setLibrarySearchQuery: (query: string) => void;
  setLibraryScrollTop: (scrollTop: number) => void;
  setDraggingLibraryItem: (item: LibraryDragPayload | null) => void;
  setHostDragState: (state: HostDragOverlayState | null) => void;
  dismissImportFeedback: (id?: string) => void;
  openInLibrary: (itemId: string) => void;
  askAgentUseOnTimeline: (item: { id: string; name: string; relPath?: string | null }) => void;
  uploadMediaFilesWithFeedback: (
    files: FileList | File[],
    placeOnTimeline?: { trackId: string; startSec: number },
  ) => Promise<MediaAsset[]>;
  importInboxFilesWithFeedback: (
    paths: string[],
    placeOnTimeline?: { trackId: string; startSec: number },
  ) => Promise<MediaAsset[]>;

  // C12 Ops, Changes & Owner-Only Undo
  loadChangeLog: (slug?: string) => Promise<void>;
  setFollowChanges: (follow: boolean) => void;
  dropLibraryItemToTimeline: (
    payload: LibraryDragPayload,
    options: { trackId: string; startSec: number },
  ) => Promise<TimelineClip | null>;
  setCutTransition: (
    clipId: string,
    edge: 'in' | 'out',
    transition: ClipTransition | null,
  ) => Promise<boolean>;
  setOverlayParam: (clipId: string, key: string, value: unknown) => Promise<boolean>;
  setEffectParam: (effectId: string, key: string, value: unknown) => Promise<boolean>;
  setSlotOwnerNote: (clipId: string, ownerNote: string) => Promise<boolean>;
  holdSlot: (clipId: string, reason: string) => Promise<boolean>;
  releaseSlotHold: (clipId: string) => Promise<boolean>;
  selectSlotTake: (clipId: string, takeId: string) => Promise<boolean>;
  exportRoughCut: () => Promise<{ ok: boolean; path?: string; libraryItemId?: string; error?: string }>;
  exportContactSheetPng: (per?: 'act' | 'lane') => Promise<{ ok: boolean; url?: string; error?: string }>;
  setActiveTake: (clipId: string, takeId: string) => Promise<boolean>;
  setMusicDrop: (dropFrame: number, fps?: number) => Promise<boolean>;
  setRevealConfig: (reveal: ClayReveal | null, clipId?: string) => Promise<boolean>;
  undoOwnerOp: (entryId?: string) => Promise<boolean>;
  askToRevertAgentOp: (entry: ChangeLogEntry) => void;
  askToRestoreMusicLock: (mismatch?: MusicLockMismatchInfo | null) => void;
  askToRestoreOriginalRef: (clipId: string) => void;
  askToGenerate: (clipId: string) => void;
  askToUseTake: (clipId: string, takeId: string, takeLabel: string) => void;
  askAboutTransition: (rightClipId: string, leftLabel: string, rightLabel: string) => void;
  askAboutClip: (clipId: string, prefill: string) => void;
  askAboutTrackLock: (trackId: string, trackLabel: string, currentlyLocked: boolean) => void;
  askAboutDropMarker: (dropFrame?: number | null) => void;
  updateContainerTags: (tags: {
    title: string;
    creator: string;
    year: string;
    copyright: string;
  }) => Promise<boolean>;
  loadExportJobs: (slug?: string) => Promise<void>;
  setInspectorOpen: (open: boolean) => void;
  closeInspectorAndClearSelection: () => void;
  openLinkedAudioClip: (
    clipId: string,
  ) => Promise<{ opened: boolean; fallbackComment?: string }>;

  // M8 Blends, Curves, Compare & Takes Actions
  setSelectedBlendRegionId: (regionId: string | null) => void;
  setSelectedEffectRegionId: (regionId: string | null) => void;
  toggleTrackCurves: (trackId: string) => void;
  setPreviewViewMode: (mode: string) => void;
  setPreviewCompareMode: (mode: PreviewCompareMode) => void;
  setPreviewComparePassId: (passId: string | null) => void;
  setPreviewWipePos: (pos: number) => void;
  setTakesCompareClipId: (clipId: string | null) => void;
  clearExportMusicLockError: () => void;

  // UI & Theme
  setTheme: (theme: StudioTheme) => void;
  setExportDialogOpen: (open: boolean) => void;
  setSelectedClipId: (clipId: string | null) => void;
  setSelectedTrackId: (trackId: string | null) => void;
  setSelectedCueId: (cueId: string | null) => void;
  setAspectRatio: (ratio: AspectRatio) => void;
  setPreviewVolume: (vol: number) => void;
  togglePreviewMuted: () => void;
  toggleSafeGuides: () => void;
  showToast: (msg: string) => void;
  clearToast: () => void;
  clearLoadError: () => void;
  clearMediaError: () => void;
  updateProjectSettings: (patch: {
    title?: string;
    fps?: FrameRate;
    aspectRatio?: AspectRatio;
    backgroundColor?: string;
  }) => void;

  // Transport & NLE Shuttle
  setPlayheadSec: (sec: number) => void;
  stepFrames: (frames: number) => void;
  play: () => void;
  pause: () => void;
  togglePlay: () => void;
  shuttleReverse: () => void;
  shuttlePause: () => void;
  shuttleForward: () => void;

  // Timeline Mutations (all routed through src/shared/timeline-ops.ts)
  addClipToTimeline: (clip: TimelineClip) => void;
  insertMediaAssetToTimeline: (
    asset: MediaAsset,
    options?: { trackId?: string; startSec?: number },
  ) => void;
  addTitleOverlayClip: (text?: string, startSec?: number) => void;
  moveClipOnTimeline: (
    clipId: string,
    newStartSec: number,
    options?: MoveClipOptions,
  ) => void;
  trimClipStartOnTimeline: (clipId: string, newStartSec: number) => void;
  trimClipEndOnTimeline: (clipId: string, newEndSec: number) => void;
  splitClipAtCurrentPlayhead: (clipId?: string | null) => boolean;
  deleteSelectedClip: (clipId?: string | null) => void;
  updateClipProperties: (
    clipId: string,
    updater: (clip: TimelineClip) => TimelineClip,
  ) => void;
  upsertClipKeyframe: (clipId: string, keyframe: ClipKeyframe) => void;
  removeClipKeyframe: (clipId: string, keyframeId: string) => void;
  undo: () => void;
  redo: () => void;
  canUndoTimeline: () => boolean;
  canRedoTimeline: () => boolean;
  toggleSnap: () => void;
  toggleRipple: () => void;
  setZoomPxPerSec: (zoom: number) => void;
  toggleTrackMute: (trackId: string) => void;
  toggleTrackVisible: (trackId: string) => void;
  toggleTrackLocked: (trackId: string) => void;

  // Captions
  addCaptionCue: (text?: string, startSec?: number, durationSec?: number) => void;
  updateCaptionCue: (cueId: string, patch: Partial<Omit<CaptionCue, 'id'>>) => void;
  deleteCaptionCue: (cueId: string) => void;
  importCaptionsText: (content: string, format: 'srt' | 'vtt') => Promise<void>;

  // Media & Scenes
  uploadMediaFiles: (files: FileList | File[]) => Promise<MediaAsset[]>;
  importWorkspaceMedia: (
    sourcePath: string,
    kind?: 'video' | 'image' | 'audio' | 'generated',
    name?: string,
  ) => Promise<MediaAsset | null>;
  registerScene: (
    scene: SceneRegistration,
    autoInsertTrackId?: string,
  ) => Promise<MediaAsset | null>;
  fetchWaveform: (mediaId: string) => Promise<number[] | null>;

  // Clip Status & Exports
  setClipStatus: (clipId: string, status: ClipStatus | null) => Promise<void>;
  startExport: (request: CreateExportRequest) => Promise<ExportJob | null>;
  startBatchExport: (request: BatchExportRequest) => Promise<ExportJob[]>;
  cancelExport: (jobId: string) => Promise<void>;

  // Region Feedback Comments & Controller Routing
  setInspectorTab: (tab: InspectorTab) => void;
  setCommentBridge: (dispatch: CommentBridgeDispatch | null) => void;
  setControllerInfo: (info: DomiosControllerInfo) => void;
  setCommentMode: (active: boolean) => void;
  toggleCommentMode: () => void;
  setCommentDraft: (draft: CommentDraftSelection | null) => void;
  updateCommentDraft: (patch: Partial<CommentDraftSelection>) => void;
  setSelectedCommentId: (commentId: string | null) => void;
  setOpenThreadCommentId: (commentId: string | null) => void;
  setHoveredCommentId: (commentId: string | null) => void;
  loadComments: (slug?: string) => Promise<void>;
  createComment: (input: {
    text: string;
    frameBase64?: string;
    cropBase64?: string;
    draft?: CommentDraftSelection;
    extraPayload?: Record<string, unknown>;
  }) => Promise<RegionComment | null>;
  loadStudioEnginesAndConfig: () => Promise<void>;
  loadProjectLint: (slug?: string) => Promise<void>;
  openRegenerateComment: (
    clipId: string,
    options?: {
      isRetry?: boolean;
      anchorClient?: { x: number; y: number } | null;
    },
  ) => void;
  cancelGenerationBox: (clipId: string) => Promise<RegionComment | null>;
  flushQueuedComments: () => void;
  replyToComment: (
    commentId: string,
    text: string,
    status?: 'working' | 'replied',
  ) => Promise<RegionComment | null>;
  resolveComment: (
    commentId: string,
    text?: string,
    revision?: number,
  ) => Promise<RegionComment | null>;
  reopenComment: (commentId: string) => Promise<RegionComment | null>;
  jumpToComment: (commentId: string) => void;
  showChangeForComment: (commentId: string) => void;

  // Live Updates (Domios Open Handles & SSE)
  applyOpenHandle: (event: OpenHandlePayload, meta?: DomiosMessageMeta) => void;
  applySseEvent: (event: StudioSseEvent) => void;
  getStudioStateSnapshot: () => DomiosStudioStateSnapshot;
}

let autoSaveTimer: ReturnType<typeof setTimeout> | null = null;
let toastTimer: ReturnType<typeof setTimeout> | null = null;

const emptyTimeline: TimelineState = {
  snapEnabled: true,
  snapThresholdPx: 8,
  snapThresholdSec: 0.15,
  rippleEnabled: false,
  zoomPxPerSec: 80,
  tracks: [],
  clips: [],
};

export const useStudioStore = create<StudioStoreState>((set, get) => {
  const scheduleAutoSave = () => {
    if (autoSaveTimer) clearTimeout(autoSaveTimer);
    autoSaveTimer = setTimeout(() => {
      autoSaveTimer = null;
      void get().saveProjectNow();
    }, 650);
  };

  const commitTimeline = (nextTimeline: TimelineState, recordHistory = true) => {
    const state = get();
    const project = state.activeProject;
    if (!project) return;

    const nextHistory = recordHistory
      ? pushHistory(state.timelineHistory, nextTimeline)
      : { ...state.timelineHistory, present: nextTimeline };

    const computedDuration = Math.max(
      10,
      getTimelineDurationSec(nextTimeline),
    );

    set({
      timelineHistory: nextHistory,
      activeProject: {
        ...project,
        metadata: {
          ...project.metadata,
          durationSec: Math.max(project.metadata.durationSec, computedDuration),
          updatedAt: new Date().toISOString(),
        },
        timeline: nextTimeline,
      },
    });
    scheduleAutoSave();
  };

  const applyClipStatusLocally = (
    clipId: string,
    status: ClipStatus | null,
    revision?: number,
  ) => {
    set((s) => {
      if (!s.activeProject) return s;
      const updateList = (clips: TimelineClip[]) =>
        clips.map((clip) => {
          if (clip.id !== clipId) return clip;
          const next = { ...clip };
          if (status === null) {
            delete next.status;
          } else {
            next.status = status;
          }
          return next;
        });

      const nextTimeline: TimelineState = {
        ...s.activeProject.timeline,
        clips: updateList(s.activeProject.timeline.clips),
      };

      return {
        timelineHistory: {
          ...s.timelineHistory,
          present: nextTimeline,
        },
        activeProject: {
          ...s.activeProject,
          metadata: {
            ...s.activeProject.metadata,
            revision:
              revision !== undefined
                ? Math.max(s.activeProject.metadata.revision, revision)
                : s.activeProject.metadata.revision,
            updatedAt: new Date().toISOString(),
          },
          timeline: nextTimeline,
        },
      };
    });
  };

  return {
    projects: [],
    activeProject: null,
    timelineHistory: createHistory(emptyTimeline),
    theme: detectInitialTheme(),
    themeRevision: 0,
    exportDialogOpen: false,

    selectedClipId: null,
    selectedBlendRegionId: null,
    selectedEffectRegionId: null,
    selectedTrackId: null,
    selectedCueId: null,
    inspectorOpen: false,
    inspectorTab: 'clip',

    showOpacityCurvesByTrack: {},
    previewViewMode: 'final',
    previewCompareMode: 'off',
    previewComparePassId: null,
    previewWipePos: 0.5,
    takesCompareClipId: null,
    lastExportMusicLockError: null,

    viewportMode: 'preview',
    settingsOpen: false,
    settingsInitialSection: 'project',
    libraryItems: [],
    libraryRenders: [],
    libraryRendersLoading: false,
    libraryLoading: false,
    libraryError: null,
    selectedLibraryItemIds: [],
    libraryFilterKind: 'all',
    librarySearchQuery: '',
    libraryScrollTop: 0,
    draggingLibraryItem: null,
    importFeedbackItems: [],
    hostDragState: null,

    projectAttentionBySlug: {},
    projectActivityBySlug: {},

    changeLog: [],
    activeLease: null,
    followChanges: false,
    recentChangedClipIds: {},

    engines: [],
    studioConfig: null,
    lintIssues: [],
    completingGenerationClips: {},
    generationThumbCache: {},

    comments: [],
    commentMetaById: {},
    sentCommentIds: {},
    commentMode: false,
    commentDraft: null,
    selectedCommentId: null,
    openThreadCommentId: null,
    hoveredCommentId: null,
    controllerTabId: null,
    controllerTabTitle: null,
    commentBridgeDispatch: null,

    playheadSec: 0,
    isPlaying: false,
    shuttleRate: 1,
    aspectRatio: '16:9',
    previewVolume: 1,
    previewMuted: false,
    showSafeGuides: false,

    exportJobs: [],
    activeExportJobId: null,
    mediaWaveforms: {},
    health: null,

    loading: true,
    saveStatus: 'idle',
    backendConnected: false,
    sseConnected: false,
    toastMessage: null,
    loadError: null,
    mediaError: null,

    showToast(msg: string) {
      if (toastTimer) clearTimeout(toastTimer);
      set({ toastMessage: msg });
      toastTimer = setTimeout(() => {
        toastTimer = null;
        set({ toastMessage: null });
      }, 4000);
    },

    clearToast() {
      if (toastTimer) clearTimeout(toastTimer);
      set({ toastMessage: null });
    },

    clearLoadError() {
      set({ loadError: null });
    },

    clearMediaError() {
      set({ mediaError: null });
    },

    async initializeStudio(initialSlug?: string | null) {
      set({ loading: true });

      // 1. Check backend health (strictly relative ./api/health)
      let backendOk = false;
      try {
        const hRes = await fetch(API_ROUTES.health());
        if (hRes.ok) {
          const hData = (await hRes.json()) as HealthResponse;
          if (hData && hData.ok) {
            backendOk = true;
            set({ health: hData, backendConnected: true });
          }
        }
      } catch {
        set({ backendConnected: false });
      }

      // 2. Load studio config & engine adapter manifests (strictly relative ./api/engines & ./api/config)
      if (backendOk) {
        void get().loadStudioEnginesAndConfig();
      }

      // 3. Load projects list & active project
      if (backendOk) {
        try {
          await get().refreshProjects();
          const list = get().projects;
          const targetSlug =
            initialSlug ||
            (list.length > 0 ? list[0].slug : null);

          if (targetSlug) {
            await get().loadProject(targetSlug);
          } else {
            // Initialize a default starter project on the backend
            const created = await get().createProject({
              slug: 'domios-demo',
              title: 'Domios Launch Studio',
              description: 'Multi-track video & deterministic WebGL 3D scene project',
              fps: 30,
              aspectRatio: '16:9',
              theme: 'dark',
            });
            if (!created) {
              const fallback = createStarterProject();
              set({
                activeProject: fallback,
                timelineHistory: createHistory(fallback.timeline),
                aspectRatio: fallback.metadata.canvas.aspectRatio,
                selectedClipId: fallback.timeline.clips[0]?.id ?? null,
              });
            }
          }

          // Load existing export jobs & derive initial per-project rendering/failed activity
          try {
            const exRes = await fetch(API_ROUTES.exports());
            if (exRes.ok) {
              const exData = (await exRes.json()) as { jobs?: ExportJob[] };
              if (Array.isArray(exData.jobs)) {
                const activityMap: Record<string, ProjectLiveActivity> = {
                  ...get().projectActivityBySlug,
                };
                for (const job of exData.jobs) {
                  const prev = activityMap[job.projectSlug] ?? {};
                  if (
                    job.status === 'queued' ||
                    job.status === 'capturing' ||
                    job.status === 'encoding' ||
                    job.status === 'muxing'
                  ) {
                    activityMap[job.projectSlug] = {
                      ...prev,
                      renderingPct: job.progressPct,
                    };
                  }
                }
                set({ exportJobs: exData.jobs, projectActivityBySlug: activityMap });
              }
            }
          } catch {
            // ignore
          }
        } catch {
          const fallback = createStarterProject(initialSlug || 'domios-demo');
          set({
            activeProject: fallback,
            timelineHistory: createHistory(fallback.timeline),
            aspectRatio: fallback.metadata.canvas.aspectRatio,
            selectedClipId: fallback.timeline.clips[0]?.id ?? null,
            libraryItems: buildFallbackLibraryItems(fallback, {}),
          });
        }
      } else {
        // Standalone / offline starter project
        const fallback = createStarterProject(initialSlug || 'domios-demo');
        set({
          projects: [
            {
              slug: fallback.metadata.slug,
              title: fallback.metadata.title,
              updatedAt: fallback.metadata.updatedAt,
              durationSec: fallback.metadata.durationSec,
              aspectRatio: fallback.metadata.canvas.aspectRatio,
              revision: fallback.metadata.revision,
            },
          ],
          activeProject: fallback,
          timelineHistory: createHistory(fallback.timeline),
          aspectRatio: fallback.metadata.canvas.aspectRatio,
          selectedClipId: fallback.timeline.clips[0]?.id ?? null,
          libraryItems: buildFallbackLibraryItems(fallback, {}),
        });
      }

      set({ loading: false });
    },

    async refreshProjects() {
      try {
        const res = await fetch(API_ROUTES.projects());
        if (!res.ok) return;
        const data = (await res.json()) as { projects?: ProjectSummary[] };
        if (Array.isArray(data.projects)) {
          set({ projects: data.projects, backendConnected: true });
        }
      } catch {
        // ignore
      }
    },

    async loadProject(slug: string) {
      set({ loading: true, loadError: null });
      try {
        const res = await fetch(API_ROUTES.project(slug));
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const raw = await res.json();
        const candidate =
          raw && typeof raw === 'object' && 'project' in raw
            ? (raw as { project: unknown }).project
            : raw;
        const parsed = safeParseProjectState(candidate);
        if (!parsed.success) {
          console.warn('[studio-store] Project schema parse warning:', parsed.error);
          throw new Error('Invalid project schema');
        }
        const project = parsed.data;
        const storedMeta = readLocalJsonRecord<CommentLocalMeta>(
          metaStorageKey(project.metadata.slug),
        );
        const storedSent = readLocalJsonRecord<string>(
          sentStorageKey(project.metadata.slug),
        );
        const initialComments = sortCommentsNewestFirst(project.comments ?? []);
        const initialLog = [...(project.changeLog ?? [])].reverse();
        const lease = isLeaseActive(project.lease) ? project.lease ?? null : null;
        const fallbackLibrary = buildFallbackLibraryItems(project, get().mediaWaveforms);

        syncProjectSlugInUrl(project.metadata.slug);

        set((s) => {
          const nextAttention = { ...s.projectAttentionBySlug };
          delete nextAttention[project.metadata.slug];
          return {
            activeProject: project,
            timelineHistory: createHistory(project.timeline),
            aspectRatio: project.metadata.canvas.aspectRatio,
            selectedClipId: null,
            selectedBlendRegionId: null,
            selectedEffectRegionId: null,
            selectedLibraryItemIds: [],
            selectedCueId: null,
            inspectorOpen: false,
            exportJobs: [],
            activeExportJobId: null,
            comments: initialComments,
            commentMetaById: storedMeta,
            sentCommentIds: storedSent,
            commentDraft: null,
            selectedCommentId: null,
            openThreadCommentId: null,
            hoveredCommentId: null,
            changeLog: initialLog,
            activeLease: lease,
            libraryItems: fallbackLibrary,
            libraryError: null,
            projectAttentionBySlug: nextAttention,
            playheadSec: 0,
            isPlaying: false,
            saveStatus: 'saved',
            loading: false,
            loadError: null,
          };
        });
        void get().loadComments(project.metadata.slug);
        void get().loadLibrary(project.metadata.slug);
        void get().loadChangeLog(project.metadata.slug);
        void get().loadProjectLint(project.metadata.slug);
        void get().loadExportJobs(project.metadata.slug);
      } catch (err) {
        console.warn(`[studio-store] Failed to load project "${slug}":`, err);
        const detail = err instanceof Error ? err.message : String(err);
        if (!get().activeProject && !get().backendConnected) {
          const fallback = createStarterProject(slug);
          set({
            activeProject: fallback,
            timelineHistory: createHistory(fallback.timeline),
            aspectRatio: fallback.metadata.canvas.aspectRatio,
            selectedClipId: fallback.timeline.clips[0]?.id ?? null,
            libraryItems: buildFallbackLibraryItems(fallback, get().mediaWaveforms),
            loading: false,
          });
          return;
        }
        set({
          loading: false,
          loadError: {
            message: 'Couldn\u2019t load this project.',
            detail,
            retrySlug: slug,
          },
        });
      }
    },

    async refreshActiveProjectSilently(slug?: string, followClipIds?: string[]) {
      const targetSlug = slug ?? get().activeProject?.metadata.slug;
      if (!targetSlug) return;
      try {
        const res = await fetch(API_ROUTES.project(targetSlug));
        if (!res.ok) return;
        const raw = await res.json();
        const candidate =
          raw && typeof raw === 'object' && 'project' in raw
            ? (raw as { project: unknown }).project
            : raw;
        const parsed = safeParseProjectState(candidate);
        if (!parsed.success) return;
        const project = parsed.data;
        if (get().activeProject?.metadata.slug !== targetSlug) return;

        const nextLog = [...(project.changeLog ?? [])].reverse();
        const lease = isLeaseActive(project.lease) ? project.lease ?? null : null;
        const nextComments = sortCommentsNewestFirst(project.comments ?? []);

        const prevClips = get().activeProject?.timeline.clips ?? [];
        const nowMs = Date.now();
        const completingPatch: Record<string, number> = {};
        for (const clip of project.timeline.clips) {
          const prevClip = prevClips.find((c) => c.id === clip.id);
          if (
            prevClip?.generation &&
            prevClip.generation.status !== 'done' &&
            clip.generation?.status === 'done'
          ) {
            completingPatch[clip.id] = nowMs;
          }
        }

        set((s) => ({
          activeProject: project,
          timelineHistory: { ...s.timelineHistory, present: project.timeline },
          aspectRatio: project.metadata.canvas.aspectRatio,
          comments: nextComments,
          changeLog: nextLog,
          activeLease: lease,
          saveStatus: 'saved',
          ...(Object.keys(completingPatch).length > 0
            ? {
                completingGenerationClips: {
                  ...s.completingGenerationClips,
                  ...completingPatch,
                },
              }
            : {}),
        }));

        if (Object.keys(completingPatch).length > 0) {
          setTimeout(() => {
            set((s) => {
              const next = { ...s.completingGenerationClips };
              for (const cid of Object.keys(completingPatch)) {
                if (next[cid] === nowMs) delete next[cid];
              }
              return { completingGenerationClips: next };
            });
          }, 280);
        }
        void get().loadProjectLint(targetSlug);

        if (get().followChanges && followClipIds && followClipIds.length > 0) {
          const changedClip = project.timeline.clips.find((c) =>
            followClipIds.includes(c.id),
          );
          if (changedClip) {
            get().setPlayheadSec(changedClip.startSec);
          }
        }
      } catch {
        // silent background refresh
      }
    },

    async createProject(req: CreateProjectRequest) {
      try {
        const res = await fetch(API_ROUTES.projects(), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(req),
        });
        if (res.ok) {
          const raw = await res.json();
          const candidate =
            raw && typeof raw === 'object' && 'project' in raw
              ? (raw as { project: unknown }).project
              : raw;
          const parsed = safeParseProjectState(candidate);
          if (parsed.success) {
            const project = parsed.data;
            syncProjectSlugInUrl(project.metadata.slug);
            set({
              activeProject: project,
              timelineHistory: createHistory(project.timeline),
              aspectRatio: project.metadata.canvas.aspectRatio,
              selectedClipId: null,
              selectedLibraryItemIds: [],
              changeLog: [...(project.changeLog ?? [])].reverse(),
              activeLease: isLeaseActive(project.lease) ? project.lease ?? null : null,
              libraryItems: buildFallbackLibraryItems(project, get().mediaWaveforms),
              playheadSec: 0,
              isPlaying: false,
              saveStatus: 'saved',
            });
            await get().refreshProjects();
            void get().loadLibrary(project.metadata.slug);
            get().showToast(`Created project "${project.metadata.title}"`);
            return project;
          }
        }
      } catch {
        // offline creation fallback
      }

      const localProject = createEmptyProjectState({
        slug: req.slug,
        title: req.title,
        description: req.description,
        fps: req.fps,
        aspectRatio: req.aspectRatio,
        theme: req.theme ?? 'dark',
      });
      syncProjectSlugInUrl(localProject.metadata.slug);
      set((s) => ({
        projects: [
          ...s.projects.filter((p) => p.slug !== localProject.metadata.slug),
          {
            slug: localProject.metadata.slug,
            title: localProject.metadata.title,
            updatedAt: localProject.metadata.updatedAt,
            durationSec: localProject.metadata.durationSec,
            aspectRatio: localProject.metadata.canvas.aspectRatio,
            revision: localProject.metadata.revision,
          },
        ],
        activeProject: localProject,
        timelineHistory: createHistory(localProject.timeline),
        aspectRatio: localProject.metadata.canvas.aspectRatio,
        selectedClipId: null,
        selectedLibraryItemIds: [],
        changeLog: [],
        activeLease: null,
        libraryItems: [],
        playheadSec: 0,
        isPlaying: false,
      }));
      return localProject;
    },

    async duplicateProject(slug: string) {
      const existing = get().projects;
      const source = existing.find((p) => p.slug === slug);
      const slugSet = new Set(existing.map((p) => p.slug));
      const newSlug = deriveDuplicateSlug(slug, slugSet);
      const newTitle = source ? `${source.title} copy` : `${slug} copy`;

      try {
        const res = await fetch(API_ROUTES.projectDuplicate(slug), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ newSlug, title: newTitle }),
        });
        if (!res.ok) return null;
        const data = (await res.json()) as { slug?: string; project?: unknown };
        await get().refreshProjects();
        const targetSlug = data.slug ?? newSlug;
        await get().loadProject(targetSlug);
        return get().activeProject;
      } catch {
        return null;
      }
    },

    async renameProject(slug: string, newTitle: string) {
      const trimmed = newTitle.trim();
      if (!trimmed) return null;
      try {
        const res = await fetch(API_ROUTES.projectRename(slug), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: trimmed }),
        });
        if (!res.ok) return null;
        const data = (await res.json()) as { project?: unknown };
        const parsed = data.project ? safeParseProjectState(data.project) : null;
        set((s) => ({
          projects: s.projects.map((p) =>
            p.slug === slug ? { ...p, title: trimmed } : p,
          ),
          activeProject:
            s.activeProject?.metadata.slug === slug
              ? parsed?.success
                ? parsed.data
                : {
                    ...s.activeProject,
                    metadata: { ...s.activeProject.metadata, title: trimmed },
                  }
              : s.activeProject,
        }));
        await get().refreshProjects();
        return get().activeProject;
      } catch {
        return null;
      }
    },

    async deleteProject(slug: string) {
      try {
        const res = await fetch(API_ROUTES.project(slug), {
          method: 'DELETE',
        });
        if (!res.ok) {
          const errJson = (await res.json().catch(() => null)) as { error?: string } | null;
          get().showToast(errJson?.error ?? 'Could not delete project.');
          return false;
        }
        const wasActive = get().activeProject?.metadata.slug === slug;
        if (wasActive) {
          const prevAssetIds = (get().activeProject?.mediaBin ?? []).map((m) => m.id);
          revokeLocalBlobUrls(prevAssetIds);
        }
        set((s) => {
          const nextAttention = { ...s.projectAttentionBySlug };
          delete nextAttention[slug];
          const nextActivity = { ...s.projectActivityBySlug };
          delete nextActivity[slug];
          return {
            projects: s.projects.filter((p) => p.slug !== slug),
            projectAttentionBySlug: nextAttention,
            projectActivityBySlug: nextActivity,
          };
        });
        await get().refreshProjects();
        if (wasActive) {
          const remaining = get().projects;
          if (remaining.length > 0) {
            await get().loadProject(remaining[0].slug);
          } else {
            revokeLocalBlobUrls();
            syncProjectSlugInUrl(null);
            set({
              activeProject: null,
              selectedClipId: null,
              selectedLibraryItemIds: [],
              libraryItems: [],
              changeLog: [],
              activeLease: null,
              comments: [],
            });
          }
        }
        return true;
      } catch {
        return false;
      }
    },

    clearProjectAttention(slugs: string[]) {
      if (slugs.length === 0) return;
      set((s) => {
        const next = { ...s.projectAttentionBySlug };
        for (const slug of slugs) {
          delete next[slug];
        }
        return { projectAttentionBySlug: next };
      });
    },

    async saveProjectNow() {
      const project = get().activeProject;
      if (!project || !get().backendConnected) return;

      set({ saveStatus: 'saving' });
      try {
        const res = await fetch(API_ROUTES.project(project.metadata.slug), {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            project: {
              ...project,
              schemaVersion: PROJECT_SCHEMA_VERSION,
            },
            expectedRevision: project.metadata.revision,
          }),
        });

        if (res.status === 409) {
          // Never blindly retry full-project PUT without expectedRevision: reload latest revision instead.
          try {
            const latestRes = await fetch(API_ROUTES.project(project.metadata.slug));
            if (latestRes.ok) {
              const latestJson = await latestRes.json();
              const parsedLatest = safeParseProjectState(latestJson);
              if (parsedLatest.success) {
                const latestProj = parsedLatest.data;
                set((s) => ({
                  saveStatus: 'saved',
                  activeProject: latestProj,
                  timelineHistory: { ...s.timelineHistory, present: latestProj.timeline },
                  changeLog: [...(latestProj.changeLog ?? [])].reverse(),
                  activeLease: isLeaseActive(latestProj.lease) ? latestProj.lease ?? null : null,
                }));
                get().showToast(
                  'Project was updated elsewhere. Loaded the latest revision to avoid overwriting edits.',
                );
                return;
              }
            }
          } catch {
            // fall through to error status if reload fails
          }
          set({ saveStatus: 'error' });
          get().showToast('Revision conflict detected. Reload to sync the latest edits.');
          return;
        }

        if (!res.ok) {
          set({ saveStatus: 'error' });
          return;
        }

        const data = (await res.json()) as {
          revision?: number;
          updatedAt?: string;
        };
        set((s) =>
          s.activeProject
            ? {
                saveStatus: 'saved',
                activeProject: {
                  ...s.activeProject,
                  metadata: {
                    ...s.activeProject.metadata,
                    revision: data.revision ?? s.activeProject.metadata.revision + 1,
                    updatedAt: data.updatedAt ?? s.activeProject.metadata.updatedAt,
                  },
                },
              }
            : s,
        );
      } catch {
        set({ saveStatus: 'error' });
      }
    },

    connectSse() {
      if (typeof EventSource === 'undefined') {
        return () => {};
      }

      // Single strictly relative "./api/events" EventSource per tab (handles active + summary events)
      const source = new EventSource(API_ROUTES.events());

      source.onopen = () => {
        set({ sseConnected: true, backendConnected: true });
      };

      const handleRawEvent = (rawData: string) => {
        try {
          const json = JSON.parse(rawData);
          const parsed = StudioSseEventSchema.safeParse(json);
          if (parsed.success) {
            get().applySseEvent(parsed.data);
          }
        } catch {
          // ignore keepalive / non-JSON chunks
        }
      };

      source.onmessage = (ev) => {
        handleRawEvent(ev.data);
      };

      const eventTypes = [
        'project_saved',
        'project_summary',
        'ops_applied',
        'comment_updated',
        'generation_updated',
        'lease_updated',
        'media_ready',
        'scene_registered',
        'timeline_synced',
        'export_progress',
        'export_complete',
        'export_failed',
      ] as const;

      for (const evtType of eventTypes) {
        source.addEventListener(evtType, (ev) => {
          const msg = ev as MessageEvent<string>;
          handleRawEvent(msg.data);
        });
      }

      source.onerror = () => {
        set({ sseConnected: false });
      };

      return () => {
        source.close();
        set({ sseConnected: false });
      };
    },

    setViewportMode(mode: ViewportMode) {
      set({ viewportMode: mode });
      if (mode === 'library') {
        void get().loadLibrary();
      }
    },

    toggleLibraryView() {
      const next: ViewportMode = get().viewportMode === 'library' ? 'preview' : 'library';
      get().setViewportMode(next);
    },

    setSettingsOpen(open: boolean, section?: SettingsSectionId) {
      const wasOpen = get().settingsOpen;
      set((s) => ({
        settingsOpen: open,
        settingsInitialSection: section ?? s.settingsInitialSection,
      }));
      if (wasOpen && !open && get().backendConnected) {
        void get().loadStudioEnginesAndConfig();
      }
    },

    async loadStudioEnginesAndConfig() {
      try {
        const [engRes, cfgRes] = await Promise.all([
          fetch(API_ROUTES.engines()).catch(() => null),
          fetch(API_ROUTES.config()).catch(() => null),
        ]);
        const patch: Partial<StudioStoreState> = {};
        if (engRes && engRes.ok) {
          const engData = (await engRes.json()) as { engines?: GenerationEngineManifest[] };
          if (Array.isArray(engData.engines)) {
            patch.engines = engData.engines;
          }
        }
        if (cfgRes && cfgRes.ok) {
          const cfgData = (await cfgRes.json()) as { config?: StudioConfig };
          if (cfgData.config) {
            patch.studioConfig = cfgData.config;
          }
        }
        if (Object.keys(patch).length > 0) {
          set(patch);
        }
      } catch {
        // ignore offline engine/config fetch
      }
    },

    async loadProjectLint(slug?: string) {
      const targetSlug = slug ?? get().activeProject?.metadata.slug;
      if (!targetSlug || !get().backendConnected) return;
      try {
        const res = await fetch(API_ROUTES.projectLint(targetSlug));
        if (!res.ok) return;
        const data = (await res.json()) as { issues?: LintIssue[] };
        if (get().activeProject?.metadata.slug !== targetSlug) return;
        if (Array.isArray(data.issues)) {
          set({ lintIssues: data.issues });
        }
      } catch {
        // ignore lint fetch errors
      }
    },

    async loadLibrary(slug?: string) {
      const targetSlug = slug ?? get().activeProject?.metadata.slug;
      if (!targetSlug) {
        set({ libraryItems: [], libraryLoading: false, libraryError: null });
        return;
      }

      if (!get().backendConnected) {
        const proj = get().activeProject;
        set({
          libraryItems: proj ? buildFallbackLibraryItems(proj, get().mediaWaveforms) : [],
          libraryLoading: false,
          libraryError: null,
        });
        return;
      }

      set({ libraryLoading: true, libraryError: null });
      try {
        const res = await fetch(API_ROUTES.projectLibrary(targetSlug));
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as { items?: LibraryViewItem[] };
        if (get().activeProject?.metadata.slug !== targetSlug) return;
        const rawItems = Array.isArray(data.items) ? data.items : [];
        const enriched = enrichLibraryItems(
          rawItems,
          get().activeProject,
          get().mediaWaveforms,
        );
        set({
          libraryItems: enriched,
          libraryLoading: false,
          libraryError: null,
        });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        const proj = get().activeProject;
        if (proj && proj.metadata.slug === targetSlug) {
          set({
            libraryItems: buildFallbackLibraryItems(proj, get().mediaWaveforms),
            libraryLoading: false,
            libraryError: null,
          });
        } else {
          set({ libraryLoading: false, libraryError: detail });
        }
      }
    },

    setSelectedLibraryItemIds(ids: string[]) {
      set((s) => ({
        selectedLibraryItemIds: ids,
        ...(ids.length > 0
          ? {
              selectedClipId: null,
              selectedBlendRegionId: null,
              selectedEffectRegionId: null,
              inspectorOpen: true,
              inspectorTab: 'clip' as InspectorTab,
            }
          : {}),
        ...(ids.length === 0 ? { inspectorTab: s.inspectorTab } : {}),
      }));
    },

    setLibraryFilterKind(kind: LibraryFilterKind) {
      set({ libraryFilterKind: kind });
    },

    setLibrarySearchQuery(query: string) {
      set({ librarySearchQuery: query });
    },

    setLibraryScrollTop(scrollTop: number) {
      set({ libraryScrollTop: scrollTop });
    },

    setDraggingLibraryItem(item: LibraryDragPayload | null) {
      set({ draggingLibraryItem: item });
    },

    setHostDragState(hostDragState: HostDragOverlayState | null) {
      set({ hostDragState });
    },

    dismissImportFeedback(id?: string) {
      if (!id) {
        set({ importFeedbackItems: [] });
      } else {
        set((s) => ({
          importFeedbackItems: s.importFeedbackItems.filter((item) => item.id !== id),
        }));
      }
    },

    async loadRenders(opts?: { project?: string; destination?: string }) {
      if (!get().backendConnected) {
        const localRenders = get().libraryItems.filter(
          (i) => i.kind === 'render' && i.renderCategory !== 'preview',
        );
        set({ libraryRenders: localRenders, libraryRendersLoading: false });
        return;
      }
      set({ libraryRendersLoading: true });
      try {
        const res = await fetch(API_ROUTES.renders(opts));
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as { renders?: LibraryViewItem[]; items?: LibraryViewItem[] };
        const rawList = Array.isArray(data.renders)
          ? data.renders
          : Array.isArray(data.items)
            ? data.items
            : [];
        set({ libraryRenders: rawList, libraryRendersLoading: false });
      } catch {
        set({ libraryRendersLoading: false });
      }
    },

    openInLibrary(itemId: string) {
      set({
        viewportMode: 'library',
        libraryFilterKind: 'all',
        librarySearchQuery: '',
        selectedLibraryItemIds: [itemId],
        selectedClipId: null,
        selectedBlendRegionId: null,
        selectedEffectRegionId: null,
        inspectorOpen: true,
        inspectorTab: 'clip',
      });
    },

    askAgentUseOnTimeline(item: { id: string; name: string; relPath?: string | null }) {
      const state = get();
      const tIn = roundTime(state.playheadSec);
      const prefill = `Place ${item.name} on timeline: `;
      state.pause();
      set({
        viewportMode: 'preview',
        commentDraft: {
          tIn,
          tOut: tIn,
          trackId: null,
          clipId: null,
          rect: null,
          isPoint: false,
          anchorClient: null,
          selectionClientRect: null,
          initialText: prefill,
          composerOpen: true,
        },
      });
    },

    async uploadMediaFilesWithFeedback(
      files: FileList | File[],
      placeOnTimeline?: { trackId: string; startSec: number },
    ) {
      const fileArr = Array.from(files ?? []);
      const project = get().activeProject;
      if (!project || fileArr.length === 0) return [];
      const slug = project.metadata.slug;
      const importedAssets: MediaAsset[] = [];

      const updateFeedback = (id: string, patch: Partial<ImportFeedbackItem>) => {
        set((s) => ({
          importFeedbackItems: s.importFeedbackItems.map((it) =>
            it.id === id ? { ...it, ...patch } : it,
          ),
        }));
      };

      const uploadOne = (file: File, feedbackId: string) =>
        new Promise<{
          ok: boolean;
          duplicate?: boolean;
          asset?: MediaAsset;
          existingAsset?: MediaAsset;
          error?: string;
        }>((resolve) => {
          const url = API_ROUTES.mediaUpload(slug);
          const form = new FormData();
          form.append('file', file, file.name);
          form.append('name', file.name);

          if (typeof XMLHttpRequest !== 'undefined') {
            const xhr = new XMLHttpRequest();
            xhr.open('POST', url, true);
            xhr.setRequestHeader('x-studio-actor', 'owner');
            xhr.upload.onprogress = (ev) => {
              if (ev.lengthComputable && ev.total > 0) {
                const pct = Math.max(5, Math.min(95, Math.round((ev.loaded / ev.total) * 100)));
                updateFeedback(feedbackId, { progressPct: pct });
              }
            };
            xhr.onload = () => {
              try {
                const json = JSON.parse(xhr.responseText || '{}') as {
                  ok?: boolean;
                  duplicate?: boolean;
                  asset?: MediaAsset;
                  existingAsset?: MediaAsset;
                  error?: string;
                  message?: string;
                };
                if (xhr.status >= 200 && xhr.status < 300 && json.asset) {
                  resolve({
                    ok: true,
                    duplicate: Boolean(json.duplicate),
                    asset: json.asset,
                    existingAsset: json.existingAsset ?? json.asset,
                  });
                } else {
                  resolve({
                    ok: false,
                    error: json.error || json.message || `Could not upload ${file.name}.`,
                  });
                }
              } catch {
                resolve({ ok: false, error: `Could not upload ${file.name}.` });
              }
            };
            xhr.onerror = () => resolve({ ok: false, error: `Network error uploading ${file.name}.` });
            xhr.send(form);
            return;
          }

          void fetch(url, { method: 'POST', body: form })
            .then(async (res) => {
              const json = (await res.json().catch(() => ({}))) as {
                duplicate?: boolean;
                asset?: MediaAsset;
                existingAsset?: MediaAsset;
                error?: string;
                message?: string;
              };
              if (res.ok && json.asset) {
                resolve({
                  ok: true,
                  duplicate: Boolean(json.duplicate),
                  asset: json.asset,
                  existingAsset: json.existingAsset ?? json.asset,
                });
              } else {
                resolve({
                  ok: false,
                  error: json.error || json.message || `Could not upload ${file.name}.`,
                });
              }
            })
            .catch(() => resolve({ ok: false, error: `Network error uploading ${file.name}.` }));
        });

      const initialEntries: ImportFeedbackItem[] = fileArr.map((f) => ({
        id: makeId('imp'),
        filename: f.name,
        progressPct: 10,
        status: 'uploading',
      }));
      set((s) => ({
        importFeedbackItems: [...initialEntries, ...s.importFeedbackItems].slice(0, 12),
      }));

      let curStart = placeOnTimeline?.startSec ?? 0;

      for (let i = 0; i < fileArr.length; i += 1) {
        const file = fileArr[i];
        const fb = initialEntries[i];
        const res = await uploadOne(file, fb.id);
        if (!res.ok || !res.asset) {
          updateFeedback(fb.id, {
            progressPct: 100,
            status: 'error',
            message: res.error || `Could not upload ${file.name}.`,
          });
          continue;
        }
        importedAssets.push(res.asset);
        if (res.duplicate) {
          updateFeedback(fb.id, {
            progressPct: 100,
            status: 'duplicate',
            message: 'Already in Library',
            existingAssetId: res.existingAsset?.id ?? res.asset.id,
            assetId: res.asset.id,
          });
        } else {
          updateFeedback(fb.id, {
            progressPct: 100,
            status: 'done',
            message: 'Added to Library',
            assetId: res.asset.id,
          });
        }

        if (placeOnTimeline) {
          const asset = res.asset;
          const payload: LibraryDragPayload = {
            id: asset.id,
            kind: asset.kind === 'html_scene' ? 'scene' : asset.kind,
            name: asset.name,
            relPath: asset.relPath,
            durationSec: asset.durationSec,
            width: asset.width,
            height: asset.height,
            sceneId: asset.sceneId,
            mimeType: asset.mimeType,
          };
          const placed = await get().dropLibraryItemToTimeline(payload, {
            trackId: placeOnTimeline.trackId,
            startSec: curStart,
          });
          if (placed) {
            curStart = roundTime(curStart + placed.durationSec);
            get().commentBridgeDispatch?.sendAction('media_imported_to_timeline', {
              projectSlug: slug,
              mediaId: asset.id,
              clipId: placed.id,
              trackId: placed.trackId,
              startSec: placed.startSec,
            });
          }
        }
      }

      if (importedAssets.length > 0) {
        await get().refreshActiveProjectSilently(slug);
        await get().loadLibrary(slug);
      }
      return importedAssets;
    },

    async importInboxFilesWithFeedback(
      paths: string[],
      placeOnTimeline?: { trackId: string; startSec: number },
    ) {
      const project = get().activeProject;
      if (!project || paths.length === 0) return [];
      const slug = project.metadata.slug;
      const importedAssets: MediaAsset[] = [];

      const initialEntries: ImportFeedbackItem[] = paths.map((p) => ({
        id: makeId('inbox'),
        filename: p.split(/[\\/]/).pop() || p,
        progressPct: 25,
        status: 'uploading',
      }));
      set((s) => ({
        importFeedbackItems: [...initialEntries, ...s.importFeedbackItems].slice(0, 12),
      }));

      const updateFeedback = (id: string, patch: Partial<ImportFeedbackItem>) => {
        set((s) => ({
          importFeedbackItems: s.importFeedbackItems.map((it) =>
            it.id === id ? { ...it, ...patch } : it,
          ),
        }));
      };

      try {
        const res = await fetch(API_ROUTES.mediaImportInbox(slug), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            paths,
            actor: { kind: 'owner', name: 'Owner' },
          }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          results?: Array<{
            path?: string;
            ok?: boolean;
            duplicate?: boolean;
            asset?: MediaAsset;
            existingAsset?: MediaAsset;
            error?: string;
          }>;
          asset?: MediaAsset;
          existingAsset?: MediaAsset;
          duplicate?: boolean;
          error?: string;
        };

        if (!res.ok && !Array.isArray(data.results)) {
          for (const fb of initialEntries) {
            updateFeedback(fb.id, {
              progressPct: 100,
              status: 'error',
              message: data.error || `Could not import ${fb.filename}.`,
            });
          }
          return [];
        }

        const results = Array.isArray(data.results)
          ? data.results
          : data.asset
            ? [{ path: paths[0], ok: true, duplicate: data.duplicate, asset: data.asset, existingAsset: data.existingAsset }]
            : [];

        let curStart = placeOnTimeline?.startSec ?? 0;

        for (let i = 0; i < initialEntries.length; i += 1) {
          const fb = initialEntries[i];
          const itemRes = results[i];
          if (!itemRes || itemRes.ok === false || !itemRes.asset) {
            updateFeedback(fb.id, {
              progressPct: 100,
              status: 'error',
              message: itemRes?.error || `Could not import ${fb.filename}.`,
            });
            continue;
          }
          importedAssets.push(itemRes.asset);
          if (itemRes.duplicate) {
            updateFeedback(fb.id, {
              progressPct: 100,
              status: 'duplicate',
              message: 'Already in Library',
              existingAssetId: itemRes.existingAsset?.id ?? itemRes.asset.id,
              assetId: itemRes.asset.id,
            });
          } else {
            updateFeedback(fb.id, {
              progressPct: 100,
              status: 'done',
              message: 'Added to Library',
              assetId: itemRes.asset.id,
            });
          }

          if (placeOnTimeline) {
            const asset = itemRes.asset;
            const payload: LibraryDragPayload = {
              id: asset.id,
              kind: asset.kind === 'html_scene' ? 'scene' : asset.kind,
              name: asset.name,
              relPath: asset.relPath,
              durationSec: asset.durationSec,
              width: asset.width,
              height: asset.height,
              sceneId: asset.sceneId,
              mimeType: asset.mimeType,
            };
            const placed = await get().dropLibraryItemToTimeline(payload, {
              trackId: placeOnTimeline.trackId,
              startSec: curStart,
            });
            if (placed) {
              curStart = roundTime(curStart + placed.durationSec);
              get().commentBridgeDispatch?.sendAction('media_imported_to_timeline', {
                projectSlug: slug,
                mediaId: asset.id,
                clipId: placed.id,
                trackId: placed.trackId,
                startSec: placed.startSec,
              });
            }
          }
        }
      } catch {
        for (const fb of initialEntries) {
          updateFeedback(fb.id, {
            progressPct: 100,
            status: 'error',
            message: `Could not import ${fb.filename}.`,
          });
        }
      }

      if (importedAssets.length > 0) {
        await get().refreshActiveProjectSilently(slug);
        await get().loadLibrary(slug);
      }
      return importedAssets;
    },

    async loadChangeLog(slug?: string) {
      const targetSlug = slug ?? get().activeProject?.metadata.slug;
      if (!targetSlug || !get().backendConnected) return;
      try {
        const res = await fetch(API_ROUTES.projectLog(targetSlug));
        if (!res.ok) return;
        const data = (await res.json()) as { entries?: ChangeLogEntry[] };
        if (get().activeProject?.metadata.slug !== targetSlug) return;
        if (Array.isArray(data.entries)) {
          set({ changeLog: data.entries });
        }
      } catch {
        // ignore log fetch failure
      }
    },

    setFollowChanges(follow: boolean) {
      set({ followChanges: follow });
    },

    async dropLibraryItemToTimeline(payload, options) {
      const project = get().activeProject;
      if (!project) return null;
      const slug = project.metadata.slug;
      const startSec = roundTime(Math.max(0, options.startSec));
      const defaultDur =
        payload.kind === 'image' || payload.kind === 'reference'
          ? 5
          : payload.kind === 'generated'
            ? 5
            : 8;
      const durationSec = roundTime(Math.max(0.5, payload.durationSec ?? defaultDur));
      const mediaAsset = project.mediaBin.find((m) => m.id === payload.id);
      const clipId = makeId('clip');

      const opPayload = {
        op: 'add_clip' as const,
        id: clipId,
        trackId: options.trackId,
        mediaId: mediaAsset ? mediaAsset.id : payload.kind === 'reference' || payload.kind === 'render' ? null : payload.id,
        name: payload.name,
        startSec,
        durationSec,
        inSec: 0,
        outSec: durationSec,
        ...(mediaAsset?.defaultProps ? { sceneProps: { ...mediaAsset.defaultProps } } : {}),
      };

      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.projectOps(slug), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              expectedRevision: project.metadata.revision,
              actor: { kind: 'owner', name: 'Owner' },
              ops: [opPayload],
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as {
              project?: unknown;
              entry?: ChangeLogEntry;
            };
            const parsed = data.project ? safeParseProjectState(data.project) : null;
            if (parsed?.success) {
              const nextProject = parsed.data;
              const nowMs = Date.now();
              const nextLog = [...(nextProject.changeLog ?? [])].reverse();
              set((s) => ({
                activeProject: nextProject,
                timelineHistory: { ...s.timelineHistory, present: nextProject.timeline },
                selectedClipId: clipId,
                selectedLibraryItemIds: [],
                changeLog: nextLog,
                saveStatus: 'saved',
                recentChangedClipIds: { ...s.recentChangedClipIds, [clipId]: nowMs },
              }));
              void get().loadLibrary(slug);
              return nextProject.timeline.clips.find((c) => c.id === clipId) ?? null;
            }
          }
          // Explicit HTTP 4xx/5xx rejection: do NOT diverge local state; surface error & resync
          const errJson = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
          get().showToast(errJson?.message || errJson?.error || `Could not add clip (HTTP ${res.status}).`);
          void get().refreshActiveProjectSilently(slug);
          return null;
        } catch (err) {
          if (!(err instanceof TypeError)) {
            console.warn('[studio-store] dropLibraryItemToTimeline ops failed:', err);
            get().showToast('Could not add clip to timeline.');
            void get().refreshActiveProjectSilently(slug);
            return null;
          }
          console.warn('[studio-store] dropLibraryItemToTimeline offline fallback:', err);
        }
      }

      // Offline fallback
      const newClip: TimelineClip = {
        id: clipId,
        trackId: options.trackId,
        mediaId: opPayload.mediaId ?? null,
        name: payload.name,
        startSec,
        durationSec,
        inSec: 0,
        outSec: durationSec,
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
        transitionIn: null,
        transitionOut: null,
        createdBy: { kind: 'owner', name: 'Owner' },
        updatedBy: { kind: 'owner', name: 'Owner' },
      };
      const nextTimeline = addClip(project.timeline, newClip);
      const nowIso = new Date().toISOString();
      const entry: ChangeLogEntry = {
        id: `chg_${generateUlid()}`,
        revision: project.metadata.revision + 1,
        at: nowIso,
        actor: { kind: 'owner', name: 'Owner' },
        ops: [opPayload],
        inverseOps: [{ op: 'remove_clip', clipId }],
        changedClipIds: [clipId],
        summary: `add_clip ${clipId}`,
      };
      set((s) => ({
        activeProject: s.activeProject
          ? {
              ...s.activeProject,
              metadata: {
                ...s.activeProject.metadata,
                revision: entry.revision,
                updatedAt: nowIso,
              },
              timeline: nextTimeline,
              changeLog: [...(s.activeProject.changeLog ?? []), entry],
            }
          : null,
        timelineHistory: { ...s.timelineHistory, present: nextTimeline },
        changeLog: [entry, ...s.changeLog],
        selectedClipId: clipId,
        selectedLibraryItemIds: [],
        recentChangedClipIds: { ...s.recentChangedClipIds, [clipId]: Date.now() },
      }));
      return newClip;
    },

    async setCutTransition(clipId, edge, transition) {
      const project = get().activeProject;
      if (!project) return false;
      const slug = project.metadata.slug;
      const opPayload = {
        op: 'set_transition' as const,
        clipId,
        edge,
        transition,
      };

      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.projectOps(slug), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              expectedRevision: project.metadata.revision,
              actor: { kind: 'owner', name: 'Owner' },
              ops: [opPayload],
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as { project?: unknown };
            const parsed = data.project ? safeParseProjectState(data.project) : null;
            if (parsed?.success) {
              const nextProject = parsed.data;
              set((s) => ({
                activeProject: nextProject,
                timelineHistory: { ...s.timelineHistory, present: nextProject.timeline },
                changeLog: [...(nextProject.changeLog ?? [])].reverse(),
                saveStatus: 'saved',
                recentChangedClipIds: { ...s.recentChangedClipIds, [clipId]: Date.now() },
              }));
              return true;
            }
          }
          const errJson = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
          get().showToast(errJson?.message || errJson?.error || `Could not update transition (HTTP ${res.status}).`);
          void get().refreshActiveProjectSilently(slug);
          return false;
        } catch (err) {
          if (!(err instanceof TypeError)) {
            console.warn('[studio-store] setCutTransition failed:', err);
            get().showToast('Could not update transition.');
            void get().refreshActiveProjectSilently(slug);
            return false;
          }
          console.warn('[studio-store] setCutTransition offline fallback:', err);
        }
      }

      // Offline fallback
      const prevClip = project.timeline.clips.find((c) => c.id === clipId);
      if (!prevClip) return false;
      const nextClips = project.timeline.clips.map((c) =>
        c.id === clipId
          ? {
              ...c,
              ...(edge === 'out' ? { transitionOut: transition } : { transitionIn: transition }),
              updatedBy: { kind: 'owner' as const, name: 'Owner' },
            }
          : c,
      );
      const nextTimeline: TimelineState = { ...project.timeline, clips: nextClips };
      const nowIso = new Date().toISOString();
      const entry: ChangeLogEntry = {
        id: `chg_${generateUlid()}`,
        revision: project.metadata.revision + 1,
        at: nowIso,
        actor: { kind: 'owner', name: 'Owner' },
        ops: [opPayload],
        inverseOps: [{ op: 'restore_clip', clip: prevClip }],
        changedClipIds: [clipId],
        summary: `set_transition ${clipId}`,
      };
      set((s) => ({
        activeProject: s.activeProject
          ? {
              ...s.activeProject,
              metadata: {
                ...s.activeProject.metadata,
                revision: entry.revision,
                updatedAt: nowIso,
              },
              timeline: nextTimeline,
              changeLog: [...(s.activeProject.changeLog ?? []), entry],
            }
          : null,
        timelineHistory: { ...s.timelineHistory, present: nextTimeline },
        changeLog: [entry, ...s.changeLog],
        recentChangedClipIds: { ...s.recentChangedClipIds, [clipId]: Date.now() },
      }));
      return true;
    },

    async setActiveTake(clipId: string, takeId: string) {
      const project = get().activeProject;
      if (!project) return false;
      const slug = project.metadata.slug;
      const opPayload = {
        op: 'set_active_take' as const,
        clipId,
        takeId,
      };

      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.projectOps(slug), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              expectedRevision: project.metadata.revision,
              actor: { kind: 'owner', name: 'Owner' },
              ops: [opPayload],
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as { project?: unknown };
            const parsed = data.project ? safeParseProjectState(data.project) : null;
            if (parsed?.success) {
              const nextProject = parsed.data;
              set((s) => ({
                activeProject: nextProject,
                timelineHistory: { ...s.timelineHistory, present: nextProject.timeline },
                changeLog: [...(nextProject.changeLog ?? [])].reverse(),
                saveStatus: 'saved',
                recentChangedClipIds: { ...s.recentChangedClipIds, [clipId]: Date.now() },
              }));
              void get().loadProjectLint(slug);
              return true;
            }
          }
          const errJson = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
          get().showToast(errJson?.message || errJson?.error || `Could not switch take (HTTP ${res.status}).`);
          void get().refreshActiveProjectSilently(slug);
          return false;
        } catch (err) {
          if (!(err instanceof TypeError)) {
            console.warn('[studio-store] setActiveTake failed:', err);
            get().showToast('Could not switch active take.');
            void get().refreshActiveProjectSilently(slug);
            return false;
          }
          console.warn('[studio-store] setActiveTake offline fallback:', err);
        }
      }

      // Offline fallback
      const prevClip = project.timeline.clips.find((c) => c.id === clipId);
      const take = prevClip?.takes?.find((t) => t.id === takeId);
      if (!prevClip || !take) return false;
      const nextClips = project.timeline.clips.map((c) =>
        c.id === clipId
          ? {
              ...c,
              activeTakeId: takeId,
              ...(take.mediaId ? { mediaId: take.mediaId } : {}),
              updatedBy: { kind: 'owner' as const, name: 'Owner' },
            }
          : c,
      );
      const nextTimeline: TimelineState = { ...project.timeline, clips: nextClips };
      set((s) => ({
        activeProject: s.activeProject
          ? { ...s.activeProject, timeline: nextTimeline }
          : null,
        timelineHistory: { ...s.timelineHistory, present: nextTimeline },
        recentChangedClipIds: { ...s.recentChangedClipIds, [clipId]: Date.now() },
      }));
      return true;
    },

    async setMusicDrop(dropFrame: number, fps?: number) {
      const project = get().activeProject;
      if (!project) return false;
      const slug = project.metadata.slug;
      const safeFrame = Math.max(0, Math.round(dropFrame));
      const effectiveFps = fps ?? project.musicLock?.fps ?? project.metadata.fps ?? 30;
      const opPayload = {
        op: 'set_drop' as const,
        dropFrame: safeFrame,
        fps: effectiveFps,
      };

      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.projectOps(slug), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              expectedRevision: project.metadata.revision,
              actor: { kind: 'owner', name: 'Owner' },
              ops: [opPayload],
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as { project?: unknown };
            const parsed = data.project ? safeParseProjectState(data.project) : null;
            if (parsed?.success) {
              const nextProject = parsed.data;
              set((s) => ({
                activeProject: nextProject,
                timelineHistory: { ...s.timelineHistory, present: nextProject.timeline },
                changeLog: [...(nextProject.changeLog ?? [])].reverse(),
                saveStatus: 'saved',
              }));
              void get().loadProjectLint(slug);
              return true;
            }
          }
          const errJson = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
          get().showToast(errJson?.message || errJson?.error || `Could not update drop frame (HTTP ${res.status}).`);
          void get().refreshActiveProjectSilently(slug);
          return false;
        } catch (err) {
          if (!(err instanceof TypeError)) {
            console.warn('[studio-store] setMusicDrop failed:', err);
            get().showToast('Could not update drop frame.');
            void get().refreshActiveProjectSilently(slug);
            return false;
          }
          console.warn('[studio-store] setMusicDrop offline fallback:', err);
        }
      }

      // Offline fallback
      set((s) => ({
        activeProject: s.activeProject
          ? {
              ...s.activeProject,
              musicLock: {
                track: s.activeProject.musicLock?.track || 'music',
                ...(s.activeProject.musicLock ?? {}),
                startS: s.activeProject.musicLock?.startS ?? 0,
                dropFrame: safeFrame,
                fps: effectiveFps,
              },
            }
          : null,
      }));
      return true;
    },

    async setRevealConfig(reveal: ClayReveal | null, clipId?: string) {
      const project = get().activeProject;
      if (!project) return false;
      const slug = project.metadata.slug;
      const opPayload = {
        op: 'set_reveal' as const,
        ...(clipId ? { clipId } : {}),
        reveal,
      };

      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.projectOps(slug), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              expectedRevision: project.metadata.revision,
              actor: { kind: 'owner', name: 'Owner' },
              ops: [opPayload],
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as { project?: unknown };
            const parsed = data.project ? safeParseProjectState(data.project) : null;
            if (parsed?.success) {
              const nextProject = parsed.data;
              set((s) => ({
                activeProject: nextProject,
                timelineHistory: { ...s.timelineHistory, present: nextProject.timeline },
                changeLog: [...(nextProject.changeLog ?? [])].reverse(),
                saveStatus: 'saved',
              }));
              return true;
            }
          }
          const errJson = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
          get().showToast(errJson?.message || errJson?.error || `Could not update reveal (HTTP ${res.status}).`);
          void get().refreshActiveProjectSilently(slug);
          return false;
        } catch (err) {
          if (!(err instanceof TypeError)) {
            console.warn('[studio-store] setRevealConfig failed:', err);
            get().showToast('Could not update reveal settings.');
            void get().refreshActiveProjectSilently(slug);
            return false;
          }
          console.warn('[studio-store] setRevealConfig offline fallback:', err);
        }
      }

      // Offline fallback
      set((s) => {
        if (!s.activeProject) return {};
        if (clipId) {
          const nextClips = s.activeProject.timeline.clips.map((c) =>
            c.id === clipId ? { ...c, reveal } : c,
          );
          const nextTimeline = { ...s.activeProject.timeline, clips: nextClips };
          return {
            activeProject: { ...s.activeProject, timeline: nextTimeline },
            timelineHistory: { ...s.timelineHistory, present: nextTimeline },
          };
        }
        return {
          activeProject: { ...s.activeProject, reveal },
        };
      });
      return true;
    },

    async setOverlayParam(clipId: string, key: string, value: unknown) {
      const project = get().activeProject;
      if (!project) return false;
      const slug = project.metadata.slug;
      const opPayload = {
        op: 'set_overlay_param' as const,
        clipId,
        key,
        value,
      };

      // Immediate optimistic update so sliders/color pickers feel instant
      set((s) => {
        if (!s.activeProject) return s;
        const nextClips = s.activeProject.timeline.clips.map((c) =>
          c.id === clipId && c.overlay
            ? {
                ...c,
                overlay: {
                  ...c.overlay,
                  params: { ...(c.overlay.params ?? {}), [key]: value },
                },
              }
            : c,
        );
        return {
          activeProject: {
            ...s.activeProject,
            timeline: { ...s.activeProject.timeline, clips: nextClips },
          },
        };
      });

      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.projectOps(slug), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              expectedRevision: project.metadata.revision,
              actor: { kind: 'owner', name: 'Owner' },
              ops: [opPayload],
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as { project?: unknown };
            const parsed = data.project ? safeParseProjectState(data.project) : null;
            if (parsed?.success) {
              const nextProject = parsed.data;
              set((s) => ({
                activeProject: nextProject,
                timelineHistory: { ...s.timelineHistory, present: nextProject.timeline },
                changeLog: [...(nextProject.changeLog ?? [])].reverse(),
                saveStatus: 'saved',
                recentChangedClipIds: { ...s.recentChangedClipIds, [clipId]: Date.now() },
              }));
              return true;
            }
          }
          const errJson = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
          get().showToast(errJson?.message || errJson?.error || `Could not update overlay parameter.`);
          void get().refreshActiveProjectSilently(slug);
          return false;
        } catch (err) {
          if (!(err instanceof TypeError)) {
            void get().refreshActiveProjectSilently(slug);
            return false;
          }
        }
      }
      return true;
    },

    async setEffectParam(effectId: string, key: string, value: unknown) {
      const project = get().activeProject;
      if (!project) return false;
      const slug = project.metadata.slug;
      const opPayload = {
        op: 'set_effect_param' as const,
        effectId,
        key,
        value,
      };

      set((s) => {
        if (!s.activeProject) return s;
        const nextRegions = (s.activeProject.timeline.effectRegions ?? []).map((r) =>
          r.id === effectId ? { ...r, params: { ...(r.params ?? {}), [key]: value } } : r,
        );
        return {
          activeProject: {
            ...s.activeProject,
            timeline: { ...s.activeProject.timeline, effectRegions: nextRegions },
          },
        };
      });

      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.projectOps(slug), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              expectedRevision: project.metadata.revision,
              actor: { kind: 'owner', name: 'Owner' },
              ops: [opPayload],
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as { project?: unknown };
            const parsed = data.project ? safeParseProjectState(data.project) : null;
            if (parsed?.success) {
              const nextProject = parsed.data;
              set((s) => ({
                activeProject: nextProject,
                timelineHistory: { ...s.timelineHistory, present: nextProject.timeline },
                changeLog: [...(nextProject.changeLog ?? [])].reverse(),
                saveStatus: 'saved',
              }));
              return true;
            }
          }
          const errJson = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
          get().showToast(errJson?.message || errJson?.error || 'Could not update effect parameter.');
          void get().refreshActiveProjectSilently(slug);
          return false;
        } catch (err) {
          if (!(err instanceof TypeError)) {
            void get().refreshActiveProjectSilently(slug);
            return false;
          }
        }
      }
      return true;
    },

    async setSlotOwnerNote(clipId: string, ownerNote: string) {
      const project = get().activeProject;
      if (!project) return false;
      const slug = project.metadata.slug;
      const opPayload = {
        op: 'slot_set' as const,
        clipId,
        ownerNote,
      };
      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.projectOps(slug), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              expectedRevision: project.metadata.revision,
              actor: { kind: 'owner', name: 'Owner' },
              ops: [opPayload],
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as { project?: unknown };
            const parsed = data.project ? safeParseProjectState(data.project) : null;
            if (parsed?.success) {
              const nextProject = parsed.data;
              set((s) => ({
                activeProject: nextProject,
                timelineHistory: { ...s.timelineHistory, present: nextProject.timeline },
                changeLog: [...(nextProject.changeLog ?? [])].reverse(),
                saveStatus: 'saved',
                recentChangedClipIds: { ...s.recentChangedClipIds, [clipId]: Date.now() },
              }));
              get().showToast('Saved owner note');
              return true;
            }
          }
        } catch {
          // fallback below
        }
      }
      set((s) => {
        if (!s.activeProject) return s;
        return {
          activeProject: {
            ...s.activeProject,
            timeline: {
              ...s.activeProject.timeline,
              clips: s.activeProject.timeline.clips.map((c) =>
                c.id === clipId && c.slot ? { ...c, slot: { ...c.slot, ownerNote } } : c,
              ),
            },
          },
        };
      });
      return true;
    },

    async holdSlot(clipId: string, reason: string) {
      const project = get().activeProject;
      if (!project) return false;
      const slug = project.metadata.slug;
      const opPayload = {
        op: 'slot_hold' as const,
        clipId,
        reason,
      };
      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.projectOps(slug), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              expectedRevision: project.metadata.revision,
              actor: { kind: 'owner', name: 'Owner' },
              ops: [opPayload],
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as { project?: unknown };
            const parsed = data.project ? safeParseProjectState(data.project) : null;
            if (parsed?.success) {
              const nextProject = parsed.data;
              set((s) => ({
                activeProject: nextProject,
                timelineHistory: { ...s.timelineHistory, present: nextProject.timeline },
                changeLog: [...(nextProject.changeLog ?? [])].reverse(),
                saveStatus: 'saved',
                recentChangedClipIds: { ...s.recentChangedClipIds, [clipId]: Date.now() },
              }));
              void get().loadProjectLint(slug);
              get().showToast('Shot placed on HOLD');
              return true;
            }
          }
          const errJson = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
          get().showToast(errJson?.message || errJson?.error || 'Could not place shot on HOLD.');
          return false;
        } catch {
          // fallback below
        }
      }
      set((s) => {
        if (!s.activeProject) return s;
        return {
          activeProject: {
            ...s.activeProject,
            timeline: {
              ...s.activeProject.timeline,
              clips: s.activeProject.timeline.clips.map((c) =>
                c.id === clipId && c.slot
                  ? {
                      ...c,
                      slot: {
                        ...c.slot,
                        status: 'hold' as const,
                        holdReason: reason,
                        selectedTakeId: null,
                      },
                    }
                  : c,
              ),
            },
          },
        };
      });
      return true;
    },

    async releaseSlotHold(clipId: string) {
      const project = get().activeProject;
      if (!project) return false;
      const slug = project.metadata.slug;
      const opPayload = {
        op: 'slot_release' as const,
        clipId,
        status: 'take_qa' as const,
      };
      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.projectOps(slug), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              expectedRevision: project.metadata.revision,
              actor: { kind: 'owner', name: 'Owner' },
              ops: [opPayload],
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as { project?: unknown };
            const parsed = data.project ? safeParseProjectState(data.project) : null;
            if (parsed?.success) {
              const nextProject = parsed.data;
              set((s) => ({
                activeProject: nextProject,
                timelineHistory: { ...s.timelineHistory, present: nextProject.timeline },
                changeLog: [...(nextProject.changeLog ?? [])].reverse(),
                saveStatus: 'saved',
                recentChangedClipIds: { ...s.recentChangedClipIds, [clipId]: Date.now() },
              }));
              void get().loadProjectLint(slug);
              get().showToast('Released HOLD on shot');
              return true;
            }
          }
        } catch {
          // fallback below
        }
      }
      set((s) => {
        if (!s.activeProject) return s;
        return {
          activeProject: {
            ...s.activeProject,
            timeline: {
              ...s.activeProject.timeline,
              clips: s.activeProject.timeline.clips.map((c) =>
                c.id === clipId && c.slot
                  ? { ...c, slot: { ...c.slot, status: 'take_qa' as const, holdReason: undefined } }
                  : c,
              ),
            },
          },
        };
      });
      return true;
    },

    async selectSlotTake(clipId: string, takeId: string) {
      const project = get().activeProject;
      if (!project) return false;
      const slug = project.metadata.slug;
      const opPayload = {
        op: 'slot_take_select' as const,
        clipId,
        takeId,
      };
      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.projectOps(slug), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              expectedRevision: project.metadata.revision,
              actor: { kind: 'owner', name: 'Owner' },
              ops: [opPayload],
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as { project?: unknown };
            const parsed = data.project ? safeParseProjectState(data.project) : null;
            if (parsed?.success) {
              const nextProject = parsed.data;
              set((s) => ({
                activeProject: nextProject,
                timelineHistory: { ...s.timelineHistory, present: nextProject.timeline },
                changeLog: [...(nextProject.changeLog ?? [])].reverse(),
                saveStatus: 'saved',
                recentChangedClipIds: { ...s.recentChangedClipIds, [clipId]: Date.now() },
              }));
              void get().loadProjectLint(slug);
              return true;
            }
          }
          const errJson = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
          get().showToast(errJson?.message || errJson?.error || 'Could not select take.');
          return false;
        } catch {
          // fallback below
        }
      }
      return false;
    },

    async exportRoughCut() {
      const project = get().activeProject;
      if (!project) return { ok: false, error: 'No active project.' };
      const slug = project.metadata.slug;
      try {
        const res = await fetch(API_ROUTES.roughCutExport(slug), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          relPath?: string;
          filename?: string;
          libraryItemId?: string;
          job?: ExportJob;
          error?: string;
        };
        if (!res.ok || data.ok === false) {
          const msg = data.error || `Rough cut failed (HTTP ${res.status}).`;
          return { ok: false, error: msg };
        }
        const label = data.relPath || data.filename || 'rough cut';
        if (data.job) {
          set((s) => ({
            exportJobs: [
              data.job!,
              ...s.exportJobs.filter((j) => j.jobId !== data.job!.jobId),
            ],
          }));
        } else {
          void get().loadExportJobs(slug);
        }
        await get().loadLibrary(slug);
        return {
          ok: true,
          path: label,
          libraryItemId:
            data.libraryItemId ||
            (data.filename ? `render_${slug}_${data.filename}` : undefined),
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Rough cut export failed.';
        return { ok: false, error: msg };
      }
    },

    async exportContactSheetPng(per: 'act' | 'lane' = 'act') {
      const project = get().activeProject;
      if (!project) return { ok: false, error: 'No active project.' };
      const slug = project.metadata.slug;
      try {
        const res = await fetch(
          `${API_ROUTES.projectContactSheet(slug)}?per=${encodeURIComponent(per)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ per, width: 480 }),
          },
        );
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          url?: string;
          filename?: string;
          error?: string;
        };
        if (!res.ok || data.ok === false) {
          const msg = data.error || `Could not export contact sheet (HTTP ${res.status}).`;
          get().showToast(msg);
          return { ok: false, error: msg };
        }
        get().showToast(`Contact sheet PNG saved`);
        return { ok: true, url: data.url };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Contact sheet export failed.';
        get().showToast(msg);
        return { ok: false, error: msg };
      }
    },

    setSelectedBlendRegionId(regionId: string | null) {
      set((s) => ({
        selectedBlendRegionId: regionId,
        selectedEffectRegionId: regionId,
        ...(regionId
          ? {
              selectedClipId: null,
              selectedLibraryItemIds: [],
              inspectorOpen: true,
              inspectorTab: 'clip' as InspectorTab,
            }
          : { inspectorTab: s.inspectorTab }),
      }));
    },

    setSelectedEffectRegionId(regionId: string | null) {
      set((s) => ({
        selectedEffectRegionId: regionId,
        selectedBlendRegionId: regionId,
        ...(regionId
          ? {
              selectedClipId: null,
              selectedLibraryItemIds: [],
              inspectorOpen: true,
              inspectorTab: 'clip' as InspectorTab,
            }
          : { inspectorTab: s.inspectorTab }),
      }));
    },

    toggleTrackCurves(trackId: string) {
      set((s) => ({
        showOpacityCurvesByTrack: {
          ...s.showOpacityCurvesByTrack,
          [trackId]: !s.showOpacityCurvesByTrack[trackId],
        },
      }));
    },

    setPreviewViewMode(mode: string) {
      set({ previewViewMode: mode });
    },

    setPreviewCompareMode(mode: PreviewCompareMode | 'single' | 'wipe') {
      const normalized: PreviewCompareMode =
        mode === 'single' ? 'off' : mode === 'wipe' ? 'split' : mode;
      set({ previewCompareMode: normalized });
    },

    setPreviewComparePassId(passId: string | null) {
      set({ previewComparePassId: passId });
    },

    setPreviewWipePos(pos: number) {
      set({ previewWipePos: clamp(pos, 0.05, 0.95) });
    },

    setTakesCompareClipId(clipId: string | null) {
      set({ takesCompareClipId: clipId });
    },

    clearExportMusicLockError() {
      set({ lastExportMusicLockError: null });
    },

    async undoOwnerOp(entryId?: string) {
      const state = get();
      const project = state.activeProject;
      if (!project) return false;
      const slug = project.metadata.slug;

      // Strictly undo ONLY owner ops (never silently undo agent ops)
      const target = entryId
        ? state.changeLog.find(
            (e) =>
              e.id === entryId &&
              e.actor.kind === 'owner' &&
              !e.undoneAt &&
              Array.isArray(e.inverseOps) &&
              e.inverseOps.length > 0,
          )
        : state.changeLog.find(
            (e) =>
              e.actor.kind === 'owner' &&
              !e.undoneAt &&
              !e.summary.startsWith('undo ') &&
              Array.isArray(e.inverseOps) &&
              e.inverseOps.length > 0,
          );

      if (!target) return false;

      if (state.backendConnected) {
        try {
          const res = await fetch(API_ROUTES.projectOpsUndo(slug, target.id), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ actor: { kind: 'owner', name: 'Owner' } }),
          });
          if (res.ok) {
            const data = (await res.json()) as {
              project?: unknown;
              entry?: ChangeLogEntry;
            };
            const parsed = data.project ? safeParseProjectState(data.project) : null;
            if (parsed?.success) {
              const nextProject = parsed.data;
              const nowMs = Date.now();
              const fadeMap: Record<string, number> = {};
              for (const cid of data.entry?.changedClipIds ?? target.changedClipIds ?? []) {
                fadeMap[cid] = nowMs;
              }
              set((s) => ({
                activeProject: nextProject,
                timelineHistory: { ...s.timelineHistory, present: nextProject.timeline },
                changeLog: [...(nextProject.changeLog ?? [])].reverse(),
                saveStatus: 'saved',
                recentChangedClipIds: { ...s.recentChangedClipIds, ...fadeMap },
                selectedClipId:
                  s.selectedClipId &&
                  nextProject.timeline.clips.some((c) => c.id === s.selectedClipId)
                    ? s.selectedClipId
                    : nextProject.timeline.clips[0]?.id ?? null,
              }));
              void get().loadLibrary(slug);
              return true;
            }
          }
        } catch (err) {
          console.warn('[studio-store] undoOwnerOp failed:', err);
        }
      }

      return false;
    },

    askToRevertAgentOp(entry: ChangeLogEntry) {
      const state = get();
      const project = state.activeProject;
      if (!project) return;

      const firstClipId = entry.changedClipIds[0] ?? null;
      const clip = firstClipId
        ? project.timeline.clips.find((c) => c.id === firstClipId) ?? null
        : null;
      const tIn = clip ? roundTime(clip.startSec) : state.playheadSec;
      const tOut = clip ? roundTime(clip.startSec + clip.durationSec) : tIn;
      const actorLabel = entry.actor.name || 'agent';
      const clipPart = clip ? ` on "${clip.name}"` : '';
      const prefill = `Please revert r${entry.revision} (${entry.summary}${clipPart} by ${actorLabel}).`;

      state.pause();
      if (clip) {
        state.setPlayheadSec(clip.startSec);
      }
      set({
        viewportMode: 'preview',
        ...(clip ? { selectedClipId: clip.id, selectedLibraryItemIds: [] } : {}),
        commentDraft: {
          tIn,
          tOut,
          trackId: clip?.trackId ?? null,
          clipId: clip?.id ?? null,
          rect: null,
          isPoint: false,
          anchorClient: null,
          selectionClientRect: null,
          initialText: prefill,
          composerOpen: true,
        },
      });
    },

    askToRestoreMusicLock(mismatch?: MusicLockMismatchInfo | null) {
      const state = get();
      const project = state.activeProject;
      if (!project) return;
      const audioTrack = project.timeline.tracks.find((t) => t.kind === 'audio') ?? null;
      const targetClip = mismatch?.clipId
        ? project.timeline.clips.find((c) => c.id === mismatch.clipId) ?? null
        : audioTrack
          ? project.timeline.clips.find((c) => c.trackId === audioTrack.id) ?? null
          : null;
      const expectedTrack =
        mismatch?.expectedTrack ||
        (mismatch?.expected && typeof mismatch.expected === 'object' && 'track' in mismatch.expected
          ? String((mismatch.expected as { track?: unknown }).track ?? '')
          : '') ||
        project.musicLock?.track ||
        'the locked track';
      const tIn = targetClip ? roundTime(targetClip.startSec) : state.playheadSec;
      const tOut = targetClip ? roundTime(targetClip.startSec + targetClip.durationSec) : tIn;
      const prefill = `Please restore the Music lock audio track (${expectedTrack}) so exports can proceed.`;

      state.pause();
      if (targetClip) {
        state.setPlayheadSec(targetClip.startSec);
      }
      set({
        exportDialogOpen: false,
        viewportMode: 'preview',
        ...(targetClip ? { selectedClipId: targetClip.id, selectedLibraryItemIds: [] } : {}),
        commentDraft: {
          tIn,
          tOut,
          trackId: targetClip?.trackId ?? audioTrack?.id ?? null,
          clipId: targetClip?.id ?? null,
          rect: null,
          isPoint: false,
          anchorClient: null,
          selectionClientRect: null,
          initialText: prefill,
          composerOpen: true,
        },
      });
    },

    askToRestoreOriginalRef(clipId: string) {
      const state = get();
      const project = state.activeProject;
      if (!project) return;
      const clip = project.timeline.clips.find((c) => c.id === clipId) ?? null;
      const tIn = clip ? roundTime(clip.startSec) : state.playheadSec;
      const tOut = clip ? roundTime(clip.startSec + clip.durationSec) : tIn;
      const clipLabel = clip ? `"${clip.name}"` : clipId;
      const prefill = `Please restore the pinned original reference on ${clipLabel} so exports are unblocked.`;

      state.pause();
      if (clip) {
        state.setPlayheadSec(clip.startSec);
      }
      set({
        viewportMode: 'preview',
        ...(clip ? { selectedClipId: clip.id, selectedLibraryItemIds: [] } : {}),
        commentDraft: {
          tIn,
          tOut,
          trackId: clip?.trackId ?? null,
          clipId: clip?.id ?? null,
          rect: null,
          isPoint: false,
          anchorClient: null,
          selectionClientRect: null,
          initialText: prefill,
          composerOpen: true,
        },
      });
    },

    async openLinkedAudioClip(clipId: string) {
      const state = get();
      const project = state.activeProject;
      if (!project) return { opened: false };
      const clip = project.timeline.clips.find((c) => c.id === clipId) ?? null;
      if (!clip?.appLink) return { opened: false };

      const result = await openLinkedApp(clip.appLink.app, clip.appLink.project);
      if (result.opened) {
        state.showToast(`Opened ${formatLinkedAppName(clip.appLink.app)}`);
        return result;
      }

      const fallbackText =
        result.fallbackComment ?? `Owner wants to edit linked audio ${clip.appLink.project}`;
      const tIn = roundTime(clip.startSec);
      const tOut = roundTime(clip.startSec + clip.durationSec);

      state.pause();
      state.setPlayheadSec(clip.startSec);
      set({
        viewportMode: 'preview',
        selectedClipId: clip.id,
        selectedLibraryItemIds: [],
        commentDraft: {
          tIn,
          tOut,
          trackId: clip.trackId,
          clipId: clip.id,
          rect: null,
          isPoint: false,
          anchorClient: null,
          selectionClientRect: null,
          initialText: fallbackText,
          composerOpen: true,
        },
      });
      return { opened: false, fallbackComment: fallbackText };
    },

    setTheme(theme: StudioTheme) {
      // UI chrome theme is strictly independent of activeProject.metadata.theme (content).
      // Always increment themeRevision so Konva repaints on every onTheme vars push
      // even when mode stays the same (e.g. Emerald -> Dark).
      set((s) => ({
        theme,
        themeRevision: s.themeRevision + 1,
      }));
    },

    setExportDialogOpen(open: boolean) {
      set({ exportDialogOpen: open });
    },

    setSelectedClipId(clipId: string | null) {
      const state = get();
      const targetClip = clipId
        ? state.activeProject?.timeline.clips.find((c) => c.id === clipId) ?? null
        : null;
      const shouldMovePlayhead = Boolean(targetClip && !state.isPlaying);
      set((s) => ({
        selectedClipId: clipId,
        ...(clipId
          ? {
              selectedLibraryItemIds: [],
              selectedBlendRegionId: null,
              selectedEffectRegionId: null,
              inspectorOpen: true,
            }
          : {}),
        ...(shouldMovePlayhead && targetClip
          ? { playheadSec: roundTime(Math.max(0, targetClip.startSec)) }
          : {}),
        inspectorTab: s.inspectorTab,
      }));
    },

    setInspectorOpen(open: boolean) {
      set({ inspectorOpen: open });
    },

    closeInspectorAndClearSelection() {
      set({
        inspectorOpen: false,
        selectedClipId: null,
        selectedBlendRegionId: null,
        selectedEffectRegionId: null,
        selectedLibraryItemIds: [],
      });
    },

    async loadExportJobs(slug?: string) {
      const targetSlug = slug ?? get().activeProject?.metadata.slug;
      if (!targetSlug || !get().backendConnected) return;
      try {
        const res = await fetch(API_ROUTES.projectExports(targetSlug));
        if (!res.ok) return;
        const data = (await res.json()) as { jobs?: ExportJob[] };
        if (Array.isArray(data.jobs)) {
          // Guard against stale async fetch if user switched projects mid-flight
          if (get().activeProject?.metadata.slug === targetSlug) {
            set({
              exportJobs: data.jobs.filter((j) => j.projectSlug === targetSlug),
            });
          }
        }
      } catch {
        // ignore
      }
    },

    async updateContainerTags(tags: {
      title: string;
      creator: string;
      year: string;
      copyright: string;
    }) {
      const project = get().activeProject;
      if (!project) return false;
      const slug = project.metadata.slug;
      const normalized = {
        title: tags.title,
        creator: tags.creator,
        year: tags.year,
        copyright: tags.copyright,
      };
      set((s) => ({
        activeProject: s.activeProject
          ? {
              ...s.activeProject,
              metadata: {
                ...s.activeProject.metadata,
                containerTags: normalized,
              },
            }
          : null,
      }));
      if (!get().backendConnected) return true;
      try {
        const res = await fetch(API_ROUTES.projectMetadata(slug), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ containerTags: normalized }),
        });
        if (!res.ok) return false;
        const data = (await res.json().catch(() => null)) as { project?: unknown } | null;
        if (data?.project) {
          const parsed = safeParseProjectState(data.project);
          if (parsed.success) {
            set({ activeProject: parsed.data, saveStatus: 'saved' });
          }
        }
        return true;
      } catch {
        return false;
      }
    },

    askAboutClip(clipId: string, prefill: string) {
      const state = get();
      const project = state.activeProject;
      if (!project) return;
      const clip = project.timeline.clips.find((c) => c.id === clipId) ?? null;
      const tIn = clip ? roundTime(clip.startSec) : state.playheadSec;
      const tOut = clip ? roundTime(clip.startSec + clip.durationSec) : tIn;
      state.pause();
      if (clip) {
        state.setPlayheadSec(clip.startSec);
      }
      set({
        viewportMode: 'preview',
        ...(clip
          ? {
              selectedClipId: clip.id,
              selectedLibraryItemIds: [],
              selectedBlendRegionId: null,
              selectedEffectRegionId: null,
            }
          : {}),
        commentDraft: {
          tIn,
          tOut,
          trackId: clip?.trackId ?? null,
          clipId: clip?.id ?? null,
          rect: null,
          isPoint: false,
          anchorClient: null,
          selectionClientRect: null,
          initialText: prefill,
          composerOpen: true,
        },
      });
    },

    askToGenerate(clipId: string) {
      const project = get().activeProject;
      const clip = project?.timeline.clips.find((c) => c.id === clipId);
      const label = clip ? (clip.slot ? `${clip.slot.shotId} · ${clip.name}` : clip.name) : clipId;
      get().askAboutClip(clipId, `Generate ${label}: `);
    },

    askToUseTake(clipId: string, _takeId: string, takeLabel: string) {
      const project = get().activeProject;
      const clip = project?.timeline.clips.find((c) => c.id === clipId);
      const label = clip ? (clip.slot ? `${clip.slot.shotId} · ${clip.name}` : clip.name) : clipId;
      set({ takesCompareClipId: null });
      get().askAboutClip(clipId, `Use ${takeLabel} on ${label}: `);
    },

    askAboutTransition(rightClipId: string, leftLabel: string, rightLabel: string) {
      get().askAboutClip(rightClipId, `Change transition at ${leftLabel} → ${rightLabel}: `);
    },

    askAboutTrackLock(trackId: string, trackLabel: string, currentlyLocked: boolean) {
      const state = get();
      const tIn = roundTime(state.playheadSec);
      const verb = currentlyLocked ? 'Unlock' : 'Lock';
      state.pause();
      set({
        viewportMode: 'preview',
        commentDraft: {
          tIn,
          tOut: tIn,
          trackId,
          clipId: null,
          rect: null,
          isPoint: false,
          anchorClient: null,
          selectionClientRect: null,
          initialText: `${verb} ${trackLabel}: `,
          composerOpen: true,
        },
      });
    },

    askAboutDropMarker(dropFrame?: number | null) {
      const state = get();
      const project = state.activeProject;
      const fps = project?.metadata.fps ?? 30;
      const tIn =
        typeof dropFrame === 'number' && Number.isFinite(dropFrame)
          ? roundTime(dropFrame / fps)
          : roundTime(state.playheadSec);
      state.pause();
      set({
        viewportMode: 'preview',
        commentDraft: {
          tIn,
          tOut: tIn,
          trackId: null,
          clipId: null,
          rect: null,
          isPoint: false,
          anchorClient: null,
          selectionClientRect: null,
          initialText: `Move Drop marker from ${formatCommentTime(tIn)}: `,
          composerOpen: true,
        },
      });
    },

    setSelectedTrackId(trackId: string | null) {
      set({ selectedTrackId: trackId });
    },

    setSelectedCueId(cueId: string | null) {
      set({ selectedCueId: cueId });
    },

    setAspectRatio(ratio: AspectRatio) {
      const dims = ASPECT_RATIO_DIMENSIONS[ratio];
      set((s) => ({
        aspectRatio: ratio,
        activeProject: s.activeProject
          ? {
              ...s.activeProject,
              metadata: {
                ...s.activeProject.metadata,
                canvas: {
                  ...s.activeProject.metadata.canvas,
                  aspectRatio: ratio,
                  width: dims.width,
                  height: dims.height,
                },
              },
            }
          : null,
      }));
      scheduleAutoSave();
    },

    setPreviewVolume(vol: number) {
      set({ previewVolume: clamp(vol, 0, 1), previewMuted: vol <= 0 });
    },

    togglePreviewMuted() {
      set((s) => ({ previewMuted: !s.previewMuted }));
    },

    toggleSafeGuides() {
      set((s) => ({ showSafeGuides: !s.showSafeGuides }));
    },

    updateProjectSettings(patch) {
      set((s) => {
        if (!s.activeProject) return s;
        const nextAspect = patch.aspectRatio ?? s.activeProject.metadata.canvas.aspectRatio;
        const dims = ASPECT_RATIO_DIMENSIONS[nextAspect];
        return {
          aspectRatio: nextAspect,
          activeProject: {
            ...s.activeProject,
            metadata: {
              ...s.activeProject.metadata,
              title: patch.title ?? s.activeProject.metadata.title,
              fps: patch.fps ?? s.activeProject.metadata.fps,
              canvas: {
                ...s.activeProject.metadata.canvas,
                aspectRatio: nextAspect,
                width: dims.width,
                height: dims.height,
                backgroundColor:
                  patch.backgroundColor ?? s.activeProject.metadata.canvas.backgroundColor,
              },
              updatedAt: new Date().toISOString(),
            },
          },
        };
      });
      scheduleAutoSave();
    },

    setPlayheadSec(sec: number) {
      const project = get().activeProject;
      const maxDur = project
        ? Math.max(project.metadata.durationSec, getTimelineDurationSec(project.timeline), 1)
        : 60;
      set({ playheadSec: roundTime(clamp(sec, 0, maxDur)) });
    },

    stepFrames(frames: number) {
      const fps = get().activeProject?.metadata.fps ?? 30;
      const delta = frames / fps;
      get().setPlayheadSec(get().playheadSec + delta);
    },

    play() {
      set((s) => ({
        isPlaying: true,
        shuttleRate: s.shuttleRate === 0 ? 1 : s.shuttleRate,
      }));
    },

    pause() {
      set({ isPlaying: false, shuttleRate: 1 });
    },

    togglePlay() {
      const state = get();
      if (state.isPlaying) {
        set({ isPlaying: false, shuttleRate: 1 });
      } else {
        set({ isPlaying: true, shuttleRate: 1 });
      }
    },

    shuttleReverse() {
      const { isPlaying, shuttleRate } = get();
      if (!isPlaying || shuttleRate > 0) {
        set({ isPlaying: true, shuttleRate: -1 });
      } else if (shuttleRate === -1) {
        set({ isPlaying: true, shuttleRate: -2 });
      } else {
        set({ isPlaying: true, shuttleRate: -4 });
      }
    },

    shuttlePause() {
      set({ isPlaying: false, shuttleRate: 1 });
    },

    shuttleForward() {
      const { isPlaying, shuttleRate } = get();
      if (!isPlaying || shuttleRate < 0) {
        set({ isPlaying: true, shuttleRate: 1 });
      } else if (shuttleRate === 1) {
        set({ isPlaying: true, shuttleRate: 2 });
      } else {
        set({ isPlaying: true, shuttleRate: 4 });
      }
    },

    addClipToTimeline(clip: TimelineClip) {
      const project = get().activeProject;
      if (!project) return;
      try {
        const nextTimeline = addClip(project.timeline, clip);
        commitTimeline(nextTimeline, true);
        set({ selectedClipId: clip.id });
      } catch (err) {
        console.warn('[studio-store] addClip failed:', err);
      }
    },

    insertMediaAssetToTimeline(asset, options) {
      const project = get().activeProject;
      if (!project) return;

      const targetTrackId =
        options?.trackId ??
        findMatchingTrackId(project.timeline, assetKindToTrackKind(asset.kind));
      const startSec = roundTime(
        Math.max(0, options?.startSec ?? get().playheadSec),
      );
      const durationSec = roundTime(
        Math.max(0.5, asset.durationSec ?? (asset.kind === 'image' || asset.kind === 'generated' ? 5 : 8)),
      );

      const newClip: TimelineClip = {
        id: makeId('clip'),
        trackId: targetTrackId,
        mediaId: asset.id,
        name: asset.name,
        startSec,
        durationSec,
        inSec: 0,
        outSec: durationSec,
        sourceDurationSec:
          asset.kind === 'image' || asset.kind === 'generated' || asset.kind === 'html_scene'
            ? Math.max(durationSec, 60)
            : asset.durationSec ?? durationSec,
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
        transitionIn: { type: 'fade', durationSec: 0.35, easing: 'easeOut' },
        transitionOut: null,
        sceneProps: asset.defaultProps ? { ...asset.defaultProps } : undefined,
      };

      const nextTimeline = addClip(project.timeline, newClip);
      commitTimeline(nextTimeline, true);
      set({ selectedClipId: newClip.id });
      get().showToast(`Added "${asset.name}" to timeline`);
    },

    addTitleOverlayClip(text = 'Title Overlay', startSec) {
      const project = get().activeProject;
      if (!project) return;
      const trackId = findMatchingTrackId(project.timeline, 'overlay');
      const atSec = roundTime(Math.max(0, startSec ?? get().playheadSec));
      const clip: TimelineClip = {
        id: makeId('clip_title'),
        trackId,
        mediaId: null,
        name: text.slice(0, 28) || 'Title Card',
        startSec: atSec,
        durationSec: 4,
        inSec: 0,
        outSec: 4,
        playbackRate: 1,
        volume: 1,
        muted: false,
        transform: {
          x: 0,
          y: 220,
          scaleX: 1,
          scaleY: 1,
          rotationDeg: 0,
          anchorX: 0.5,
          anchorY: 0.5,
          opacity: 1,
          crop: { top: 0, right: 0, bottom: 0, left: 0 },
        },
        keyframes: [],
        transitionIn: { type: 'slide', direction: 'up', durationSec: 0.35, easing: 'easeOut' },
        transitionOut: { type: 'fade', durationSec: 0.35, easing: 'easeIn' },
        textContent: {
          text,
          fontFamily: 'Inter, system-ui, sans-serif',
          fontSizePx: 42,
          fontWeight: 700,
          colorDark: '#f8fafc',
          colorLight: '#0f172a',
          backgroundDark: 'rgba(15, 23, 42, 0.82)',
          backgroundLight: 'rgba(255, 255, 255, 0.92)',
          align: 'center',
        },
      };
      const nextTimeline = addClip(project.timeline, clip);
      commitTimeline(nextTimeline, true);
      set({ selectedClipId: clip.id });
    },

    moveClipOnTimeline(clipId, newStartSec, options) {
      const project = get().activeProject;
      if (!project) return;
      const targetClip = project.timeline.clips.find((c) => c.id === clipId);
      if (isClipGenerationActive(targetClip)) return;
      try {
        const result = moveClip(project.timeline, clipId, newStartSec, {
          playheadSec: get().playheadSec,
          ...options,
        });
        commitTimeline(result.timeline, true);
      } catch (err) {
        console.warn('[studio-store] moveClip failed:', err);
      }
    },

    trimClipStartOnTimeline(clipId, newStartSec) {
      const project = get().activeProject;
      if (!project) return;
      const targetClip = project.timeline.clips.find((c) => c.id === clipId);
      if (isClipGenerationActive(targetClip)) return;
      try {
        const nextTimeline = trimClipStart(project.timeline, clipId, newStartSec);
        commitTimeline(nextTimeline, true);
      } catch (err) {
        console.warn('[studio-store] trimClipStart failed:', err);
      }
    },

    trimClipEndOnTimeline(clipId, newEndSec) {
      const project = get().activeProject;
      if (!project) return;
      const targetClip = project.timeline.clips.find((c) => c.id === clipId);
      if (isClipGenerationActive(targetClip)) return;
      try {
        const nextTimeline = trimClipEnd(project.timeline, clipId, newEndSec);
        commitTimeline(nextTimeline, true);
      } catch (err) {
        console.warn('[studio-store] trimClipEnd failed:', err);
      }
    },

    splitClipAtCurrentPlayhead(clipId) {
      const state = get();
      const project = state.activeProject;
      if (!project) return false;

      const t = state.playheadSec;
      const targetId =
        clipId ??
        state.selectedClipId ??
        project.timeline.clips.find(
          (c) => t > c.startSec + 0.05 && t < c.startSec + c.durationSec - 0.05,
        )?.id;

      if (!targetId) return false;

      try {
        const splitResult = splitClipAtPlayhead(project.timeline, targetId, t);
        if (!splitResult) {
          return false;
        }
        commitTimeline(splitResult.timeline, true);
        set({ selectedClipId: splitResult.rightClip.id });
        return true;
      } catch {
        return false;
      }
    },

    deleteSelectedClip(clipId) {
      const state = get();
      const project = state.activeProject;
      const targetId = clipId ?? state.selectedClipId;
      if (!project || !targetId) return;

      const nextTimeline = deleteClip(project.timeline, targetId);
      commitTimeline(nextTimeline, true);
      if (state.selectedClipId === targetId) {
        set({ selectedClipId: null });
      }
    },

    updateClipProperties(clipId, updater) {
      const project = get().activeProject;
      if (!project) return;
      const exists = project.timeline.clips.some((c) => c.id === clipId);
      if (!exists) return;

      const nextTimeline: TimelineState = {
        ...project.timeline,
        clips: project.timeline.clips.map((clip) =>
          clip.id === clipId ? updater(clip) : clip,
        ),
      };
      commitTimeline(nextTimeline, true);
    },

    upsertClipKeyframe(clipId, keyframe) {
      const project = get().activeProject;
      if (!project) return;
      try {
        const nextTimeline = upsertKeyframe(project.timeline, clipId, keyframe);
        commitTimeline(nextTimeline, true);
      } catch (err) {
        console.warn('[studio-store] upsertKeyframe failed:', err);
      }
    },

    removeClipKeyframe(clipId, keyframeId) {
      const project = get().activeProject;
      if (!project) return;
      try {
        const nextTimeline = removeKeyframe(project.timeline, clipId, keyframeId);
        commitTimeline(nextTimeline, true);
      } catch (err) {
        console.warn('[studio-store] removeKeyframe failed:', err);
      }
    },

    undo() {
      const state = get();
      if (!state.activeProject || !canUndo(state.timelineHistory)) return;
      const nextHistory = undoHistory(state.timelineHistory);
      set({
        timelineHistory: nextHistory,
        activeProject: {
          ...state.activeProject,
          timeline: nextHistory.present,
          metadata: {
            ...state.activeProject.metadata,
            updatedAt: new Date().toISOString(),
          },
        },
      });
      scheduleAutoSave();
    },

    redo() {
      const state = get();
      if (!state.activeProject || !canRedo(state.timelineHistory)) return;
      const nextHistory = redoHistory(state.timelineHistory);
      set({
        timelineHistory: nextHistory,
        activeProject: {
          ...state.activeProject,
          timeline: nextHistory.present,
          metadata: {
            ...state.activeProject.metadata,
            updatedAt: new Date().toISOString(),
          },
        },
      });
      scheduleAutoSave();
    },

    canUndoTimeline() {
      return canUndo(get().timelineHistory);
    },

    canRedoTimeline() {
      return canRedo(get().timelineHistory);
    },

    toggleSnap() {
      const project = get().activeProject;
      if (!project) return;
      commitTimeline(
        { ...project.timeline, snapEnabled: !project.timeline.snapEnabled },
        false,
      );
    },

    toggleRipple() {
      const project = get().activeProject;
      if (!project) return;
      commitTimeline(
        { ...project.timeline, rippleEnabled: !project.timeline.rippleEnabled },
        false,
      );
    },

    setZoomPxPerSec(zoom: number) {
      const project = get().activeProject;
      if (!project) return;
      const clamped = clamp(Math.round(zoom), 15, 300);
      commitTimeline({ ...project.timeline, zoomPxPerSec: clamped }, false);
    },

    toggleTrackMute(trackId: string) {
      const project = get().activeProject;
      if (!project) return;
      commitTimeline(
        {
          ...project.timeline,
          tracks: project.timeline.tracks.map((t) =>
            t.id === trackId ? { ...t, muted: !t.muted } : t,
          ),
        },
        false,
      );
    },

    toggleTrackVisible(trackId: string) {
      const project = get().activeProject;
      if (!project) return;
      commitTimeline(
        {
          ...project.timeline,
          tracks: project.timeline.tracks.map((t) =>
            t.id === trackId ? { ...t, visible: !t.visible } : t,
          ),
        },
        false,
      );
    },

    toggleTrackLocked(trackId: string) {
      const project = get().activeProject;
      if (!project) return;
      commitTimeline(
        {
          ...project.timeline,
          tracks: project.timeline.tracks.map((t) =>
            t.id === trackId ? { ...t, locked: !t.locked } : t,
          ),
        },
        false,
      );
    },

    addCaptionCue(text = 'New English caption', startSec, durationSec = 3) {
      const project = get().activeProject;
      if (!project) return;
      const atSec = roundTime(Math.max(0, startSec ?? get().playheadSec));
      const newCue: CaptionCue = {
        id: makeId('cue'),
        startSec: atSec,
        endSec: roundTime(atSec + Math.max(0.5, durationSec)),
        text,
      };
      const activeId =
        project.captions.activeTrackId ?? project.captions.tracks[0]?.id ?? 'cap_en';
      const hasTrack = project.captions.tracks.some((t) => t.id === activeId);
      const nextTracks = hasTrack
        ? project.captions.tracks.map((t) =>
            t.id === activeId
              ? {
                  ...t,
                  cues: [...t.cues, newCue].sort((a, b) => a.startSec - b.startSec),
                }
              : t,
          )
        : [
            ...project.captions.tracks,
            {
              id: activeId,
              language: 'en',
              label: 'English',
              burnInStyle: {
                fontName: 'Arial',
                fontSize: 22,
                primaryColor: '&H00FFFFFF',
                outlineColor: '&H0010141C',
                backColor: '&H80000000',
                outline: 2,
                shadow: 1,
                marginV16x9: 44,
                marginV9x16: 220,
                marginV4x5: 110,
              },
              cues: [newCue],
            },
          ];

      set({
        selectedCueId: newCue.id,
        activeProject: {
          ...project,
          captions: {
            activeTrackId: activeId,
            tracks: nextTracks,
          },
        },
      });
      scheduleAutoSave();
    },

    updateCaptionCue(cueId, patch) {
      const project = get().activeProject;
      if (!project) return;
      const nextTracks = project.captions.tracks.map((track) => ({
        ...track,
        cues: track.cues
          .map((cue) => {
            if (cue.id !== cueId) return cue;
            const nextStart = roundTime(Math.max(0, patch.startSec ?? cue.startSec));
            const nextEnd = roundTime(
              Math.max(nextStart + 0.1, patch.endSec ?? cue.endSec),
            );
            return {
              ...cue,
              ...patch,
              startSec: nextStart,
              endSec: nextEnd,
            };
          })
          .sort((a, b) => a.startSec - b.startSec),
      }));

      set({
        activeProject: {
          ...project,
          captions: { ...project.captions, tracks: nextTracks },
        },
      });
      scheduleAutoSave();
    },

    deleteCaptionCue(cueId) {
      const project = get().activeProject;
      if (!project) return;
      set((s) => ({
        selectedCueId: s.selectedCueId === cueId ? null : s.selectedCueId,
        activeProject: s.activeProject
          ? {
              ...s.activeProject,
              captions: {
                ...s.activeProject.captions,
                tracks: s.activeProject.captions.tracks.map((track) => ({
                  ...track,
                  cues: track.cues.filter((c) => c.id !== cueId),
                })),
              },
            }
          : null,
      }));
      scheduleAutoSave();
    },

    async importCaptionsText(content: string, format: 'srt' | 'vtt') {
      const project = get().activeProject;
      if (!project) return;
      const trackId = project.captions.activeTrackId ?? 'cap_en';

      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.captionsImport(project.metadata.slug), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              trackId,
              language: 'en',
              label: 'English',
              content,
              format,
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as { cues?: CaptionCue[] };
            if (Array.isArray(data.cues)) {
              set((s) => {
                if (!s.activeProject) return s;
                return {
                  activeProject: {
                    ...s.activeProject,
                    captions: {
                      activeTrackId: trackId,
                      tracks: s.activeProject.captions.tracks.map((t) =>
                        t.id === trackId ? { ...t, cues: data.cues! } : t,
                      ),
                    },
                  },
                };
              });
              get().showToast(`Imported ${data.cues.length} caption cues`);
              return;
            }
          }
        } catch {
          // fallback to client parser
        }
      }

      const cues = parseSrtToCues(content.replace(/^WEBVTT\s*/i, ''), 'cue');
      set((s) => {
        if (!s.activeProject) return s;
        return {
          activeProject: {
            ...s.activeProject,
            captions: {
              activeTrackId: trackId,
              tracks: s.activeProject.captions.tracks.map((t) =>
                t.id === trackId ? { ...t, cues } : t,
              ),
            },
          },
        };
      });
      scheduleAutoSave();
      get().showToast(`Imported ${cues.length} caption cues`);
    },

    async uploadMediaFiles(files: FileList | File[]) {
      const project = get().activeProject;
      if (!project) return [];
      const list = Array.from(files);
      const added: MediaAsset[] = [];

      for (const file of list) {
        let uploadedAsset: MediaAsset | null = null;

        if (get().backendConnected) {
          try {
            const formData = new FormData();
            formData.append('file', file);
            const res = await fetch(
              API_ROUTES.mediaUpload(project.metadata.slug),
              {
                method: 'POST',
                body: formData,
              },
            );
            if (res.ok) {
              const data = (await res.json()) as { asset?: MediaAsset };
              if (data.asset) {
                uploadedAsset = data.asset;
              }
            }
          } catch {
            // fallback to local object URL
          }
        }

        if (!uploadedAsset) {
          const kind: MediaAssetKind = file.type.startsWith('video/')
            ? 'video'
            : file.type.startsWith('audio/')
              ? 'audio'
              : 'image';
          const id = makeId('med');
          const blobUrl = URL.createObjectURL(file);
          localBlobUrlRegistry.set(id, blobUrl);

          uploadedAsset = {
            id,
            kind,
            name: file.name,
            relPath: `sources/${file.name}`,
            mimeType: file.type || undefined,
            sizeBytes: file.size,
            durationSec: kind === 'image' ? 5 : 10,
            addedAt: new Date().toISOString(),
          };
        }

        added.push(uploadedAsset);
        set((s) => {
          if (!s.activeProject) return s;
          const exists = s.activeProject.mediaBin.some(
            (m) => m.id === uploadedAsset!.id,
          );
          return {
            activeProject: {
              ...s.activeProject,
              mediaBin: exists
                ? s.activeProject.mediaBin.map((m) =>
                    m.id === uploadedAsset!.id ? uploadedAsset! : m,
                  )
                : [...s.activeProject.mediaBin, uploadedAsset!],
            },
          };
        });
      }

      if (added.length > 0) {
        get().showToast(`Imported ${added.length} media file${added.length > 1 ? 's' : ''}`);
      }
      return added;
    },

    async importWorkspaceMedia(sourcePath, kind, name) {
      const project = get().activeProject;
      if (!project || !sourcePath.trim()) return null;
      set({ mediaError: null });

      try {
        const res = await fetch(API_ROUTES.mediaImport(project.metadata.slug), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sourcePath: sourcePath.trim(),
            kind,
            name: name?.trim() || undefined,
          }),
        });
        if (res.ok) {
          const data = (await res.json()) as { asset?: MediaAsset };
          if (data.asset) {
            set((s) => {
              if (!s.activeProject) return s;
              const exists = s.activeProject.mediaBin.some(
                (m) => m.id === data.asset!.id,
              );
              return {
                mediaError: null,
                activeProject: {
                  ...s.activeProject,
                  mediaBin: exists
                    ? s.activeProject.mediaBin.map((m) =>
                        m.id === data.asset!.id ? data.asset! : m,
                      )
                    : [...s.activeProject.mediaBin, data.asset!],
                },
              };
            });
            get().showToast(`Imported "${data.asset.name}"`);
            return data.asset;
          }
        }
        set({
          mediaError: {
            message: 'Couldn\u2019t import that file.',
            detail: `HTTP ${res.status} importing "${sourcePath.trim()}"`,
          },
        });
      } catch (err) {
        set({
          mediaError: {
            message: 'Couldn\u2019t import that file.',
            detail: err instanceof Error ? err.message : String(err),
          },
        });
      }
      return null;
    },

    async registerScene(scene: SceneRegistration, autoInsertTrackId?: string) {
      const project = get().activeProject;
      if (!project) return null;

      let registered: MediaAsset | null = null;

      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.scenesRegister(project.metadata.slug), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ scene, autoInsertTrackId }),
          });
          if (res.ok) {
            const data = (await res.json()) as { asset?: MediaAsset };
            if (data.asset) {
              registered = data.asset;
            }
          }
        } catch {
          // fallback to local registration
        }
      }

      if (!registered) {
        registered = {
          id: `med_scene_${scene.id}`,
          kind: 'html_scene',
          name: scene.name,
          relPath: scene.entry,
          sceneId: scene.id,
          sceneKind: scene.kind,
          durationSec: scene.durationSec,
          fps: scene.fps,
          supportsAspectRatios: scene.supportsAspectRatios,
          supportsThemes: scene.supportsThemes,
          appBuildRef: scene.appBuildRef,
          defaultProps: scene.defaultProps,
          thumbRelPath: scene.posterPath,
          addedAt: new Date().toISOString(),
        };
      }

      set((s) => {
        if (!s.activeProject) return s;
        const exists = s.activeProject.mediaBin.some(
          (m) => m.id === registered!.id || m.sceneId === registered!.sceneId,
        );
        return {
          activeProject: {
            ...s.activeProject,
            mediaBin: exists
              ? s.activeProject.mediaBin.map((m) =>
                  m.id === registered!.id || m.sceneId === registered!.sceneId
                    ? registered!
                    : m,
                )
              : [...s.activeProject.mediaBin, registered!],
          },
        };
      });

      if (autoInsertTrackId) {
        get().insertMediaAssetToTimeline(registered, {
          trackId: autoInsertTrackId,
        });
      } else {
        scheduleAutoSave();
      }
      get().showToast(`Registered scene "${registered.name}"`);
      return registered;
    },

    async fetchWaveform(mediaId: string) {
      const existing = get().mediaWaveforms[mediaId];
      if (existing) return existing;
      const project = get().activeProject;
      if (!project || !get().backendConnected) return null;

      try {
        const res = await fetch(
          API_ROUTES.mediaWaveform(project.metadata.slug, mediaId),
        );
        if (!res.ok) return null;
        const data = (await res.json()) as { peaks?: number[] };
        if (Array.isArray(data.peaks)) {
          set((s) => ({
            mediaWaveforms: { ...s.mediaWaveforms, [mediaId]: data.peaks! },
          }));
          return data.peaks;
        }
      } catch {
        // ignore
      }
      return null;
    },

    async setClipStatus(clipId: string, status: ClipStatus | null) {
      const project = get().activeProject;
      if (!project) return;
      const exists = project.timeline.clips.some((c) => c.id === clipId);
      if (!exists) return;

      applyClipStatusLocally(clipId, status);

      if (!get().backendConnected) {
        scheduleAutoSave();
        return;
      }

      try {
        const res = await fetch(
          API_ROUTES.clipStatus(project.metadata.slug, clipId),
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ status }),
          },
        );
        if (res.ok) {
          const data = (await res.json()) as {
            revision?: number;
            status?: ClipStatus | null;
          };
          applyClipStatusLocally(
            clipId,
            data.status !== undefined ? data.status : status,
            data.revision,
          );
          set({ saveStatus: 'saved' });
        }
      } catch {
        // keep optimistic local state if offline
      }
    },

    async startExport(request: CreateExportRequest) {
      const project = get().activeProject;
      if (!project) return null;

      await get().saveProjectNow();
      set({ lastExportMusicLockError: null });

      try {
        const res = await fetch(
          API_ROUTES.projectExports(project.metadata.slug),
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(request),
          },
        );
        if (!res.ok) {
          if (res.status === 409) {
            const errBody = (await res.json().catch(() => null)) as {
              error?: string;
              code?: string;
              message?: string;
              expected?: unknown;
              actual?: unknown;
              details?: {
                expected?: unknown;
                actual?: unknown;
                expectedTrack?: string;
                actualAsset?: string;
                clipId?: string;
              };
            } | null;
            if (errBody?.error === 'music_lock_mismatch' || errBody?.code === 'music_lock_mismatch') {
              set({
                lastExportMusicLockError: {
                  message: errBody.message || 'Audio track differs from Music lock.',
                  expected: errBody.expected ?? errBody.details?.expected,
                  actual: errBody.actual ?? errBody.details?.actual,
                  expectedTrack: errBody.details?.expectedTrack,
                  actualAsset: errBody.details?.actualAsset,
                  clipId: errBody.details?.clipId,
                },
              });
              return null;
            }
          }
          return null;
        }
        const data = (await res.json()) as { job?: ExportJob; jobId?: string };
        if (data.job) {
          set((s) => ({
            exportJobs: [
              data.job!,
              ...s.exportJobs.filter((j) => j.jobId !== data.job!.jobId),
            ],
            activeExportJobId: data.job!.jobId,
          }));
          return data.job;
        }
      } catch {
        // Export sheet renders inline error state
      }
      return null;
    },

    async startBatchExport(request: BatchExportRequest) {
      const project = get().activeProject;
      if (!project) return [];

      await get().saveProjectNow();
      set({ lastExportMusicLockError: null });

      try {
        const res = await fetch(
          API_ROUTES.projectExportsBatch(project.metadata.slug),
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(request),
          },
        );
        if (!res.ok) {
          if (res.status === 409) {
            const errBody = (await res.json().catch(() => null)) as {
              error?: string;
              code?: string;
              message?: string;
              expected?: unknown;
              actual?: unknown;
              details?: {
                expected?: unknown;
                actual?: unknown;
                expectedTrack?: string;
                actualAsset?: string;
                clipId?: string;
              };
            } | null;
            if (errBody?.error === 'music_lock_mismatch' || errBody?.code === 'music_lock_mismatch') {
              set({
                lastExportMusicLockError: {
                  message: errBody.message || 'Audio track differs from Music lock.',
                  expected: errBody.expected ?? errBody.details?.expected,
                  actual: errBody.actual ?? errBody.details?.actual,
                  expectedTrack: errBody.details?.expectedTrack,
                  actualAsset: errBody.details?.actualAsset,
                  clipId: errBody.details?.clipId,
                },
              });
              return [];
            }
          }
          return [];
        }
        const data = (await res.json()) as { jobs?: ExportJob[] };
        const createdJobs = Array.isArray(data.jobs) ? data.jobs : [];
        if (createdJobs.length > 0) {
          set((s) => {
            const existingFiltered = s.exportJobs.filter(
              (j) => !createdJobs.some((cj) => cj.jobId === j.jobId),
            );
            return {
              exportJobs: [...createdJobs, ...existingFiltered],
              activeExportJobId: createdJobs[0].jobId,
            };
          });
        }
        return createdJobs;
      } catch {
        return [];
      }
    },

    async cancelExport(jobId: string) {
      try {
        await fetch(API_ROUTES.exportCancel(jobId), { method: 'POST' });
        set((s) => ({
          exportJobs: s.exportJobs.map((j) =>
            j.jobId === jobId ? { ...j, status: 'cancelled' } : j,
          ),
        }));
      } catch {
        // ignore
      }
    },

    setInspectorTab(tab: InspectorTab) {
      set({ inspectorTab: tab });
    },

    setCommentBridge(dispatch: CommentBridgeDispatch | null) {
      set({ commentBridgeDispatch: dispatch });
      if (dispatch && get().controllerTabId) {
        get().flushQueuedComments();
      }
    },

    setControllerInfo(info: DomiosControllerInfo) {
      const prevTabId = get().controllerTabId;
      set({
        controllerTabId: info.controllerTabId,
        controllerTabTitle: info.controllerTabTitle,
      });
      if (info.controllerTabId && info.controllerTabId !== prevTabId) {
        get().flushQueuedComments();
      }
    },

    setCommentMode(active: boolean) {
      if (active) {
        get().pause();
        set((s) => ({
          commentMode: true,
          ...(s.viewportMode === 'library' ? { viewportMode: 'preview' as ViewportMode } : {}),
          selectedCommentId: null,
          openThreadCommentId: null,
        }));
      } else {
        set({
          commentMode: false,
          commentDraft: null,
        });
      }
    },

    toggleCommentMode() {
      get().setCommentMode(!get().commentMode);
    },

    setCommentDraft(draft: CommentDraftSelection | null) {
      set({ commentDraft: draft });
    },

    updateCommentDraft(patch: Partial<CommentDraftSelection>) {
      set((s) => {
        if (!s.commentDraft) return s;
        return {
          commentDraft: { ...s.commentDraft, ...patch },
        };
      });
    },

    setSelectedCommentId(commentId: string | null) {
      set({ selectedCommentId: commentId });
    },

    setOpenThreadCommentId(commentId: string | null) {
      set({
        openThreadCommentId: commentId,
        ...(commentId ? { selectedCommentId: commentId } : {}),
      });
    },

    setHoveredCommentId(commentId: string | null) {
      set({ hoveredCommentId: commentId });
    },

    async loadComments(slug?: string) {
      const targetSlug = slug ?? get().activeProject?.metadata.slug;
      if (!targetSlug || !get().backendConnected) return;
      try {
        const res = await fetch(API_ROUTES.projectComments(targetSlug, 'all'));
        if (!res.ok) return;
        const data = (await res.json()) as { comments?: RegionComment[] };
        if (Array.isArray(data.comments)) {
          const sorted = sortCommentsNewestFirst(data.comments);
          set((s) => {
            if (s.activeProject?.metadata.slug !== targetSlug) return s;
            return {
              comments: sorted,
              activeProject: {
                ...s.activeProject,
                comments: sorted,
              },
            };
          });
          if (get().controllerTabId) {
            get().flushQueuedComments();
          }
        }
      } catch {
        // ignore network hiccups
      }
    },

    flushQueuedComments() {
      const state = get();
      const project = state.activeProject;
      const bridge = state.commentBridgeDispatch;
      if (!project || !state.controllerTabId || !bridge) return;

      const slug = project.metadata.slug;
      const fps = project.metadata.fps || 30;
      const canvasW = project.metadata.canvas.width || 1920;
      const canvasH = project.metadata.canvas.height || 1080;

      const queued = state.comments.filter(
        (c) => c.status === 'open' && !state.sentCommentIds[c.id],
      );
      if (queued.length === 0) return;

      const nextSent = { ...state.sentCommentIds };
      for (const comment of queued) {
        const meta = state.commentMetaById[comment.id];
        const range = getCommentTimeRange(comment, meta, project.timeline.clips);
        const normRect = normalizeCommentBbox(comment.bbox, canvasW, canvasH);
        const rectPx =
          meta?.rectPx ??
          (normRect
            ? {
                x: Math.round(normRect.x * canvasW),
                y: Math.round(normRect.y * canvasH),
                w: Math.max(1, Math.round(normRect.w * canvasW)),
                h: Math.max(1, Math.round(normRect.h * canvasH)),
              }
            : undefined);
        const clip = range.clipId
          ? project.timeline.clips.find((cl) => cl.id === range.clipId)
          : undefined;
        const asset = clip?.mediaId
          ? project.mediaBin.find((m) => m.id === clip.mediaId)
          : undefined;
        const contextLine = buildCommentContextLine(project, {
          tIn: range.tIn,
          tOut: range.tOut,
          trackId: range.trackId,
          clipId: range.clipId,
        });
        const payload = {
          action: 'create',
          id: comment.id,
          commentId: comment.id,
          projectSlug: slug,
          tIn: range.tIn,
          tOut: range.tOut,
          timeSec: range.tIn,
          frameIn: meta?.frameIn ?? Math.round(range.tIn * fps),
          frameOut: meta?.frameOut ?? Math.round(range.tOut * fps),
          fps,
          aspectRatio: comment.aspectRatio ?? project.metadata.canvas.aspectRatio,
          rect: normRect
            ? { x: normRect.x, y: normRect.y, w: normRect.w, h: normRect.h }
            : null,
          rectPx: rectPx ?? null,
          bbox: comment.bbox ?? null,
          isPoint: meta?.isPoint ?? normRect?.isPoint ?? false,
          trackId: range.trackId ?? null,
          clipId: range.clipId ?? null,
          scenePath: meta?.scenePath ?? asset?.relPath ?? null,
          sceneParams: meta?.sceneParams ?? clip?.sceneProps ?? null,
          taskRef: meta?.taskRef ?? null,
          framePath: comment.framePath ?? null,
          cropPath: comment.cropPath ?? null,
          text: comment.text,
        };
        const firstLine = `Comment [${contextLine}] (${comment.id}): ${comment.text}`;
        const agentText = `${firstLine}\n\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``;
        bridge.sendAction('region_feedback', payload);
        bridge.sendToAgent(agentText);
        nextSent[comment.id] = state.controllerTabId;
      }

      writeLocalJsonRecord(sentStorageKey(slug), nextSent);
      set({ sentCommentIds: nextSent });
    },

    async createComment(input) {
      const state = get();
      const project = state.activeProject;
      if (!project) return null;
      const trimmedText = input.text.trim();
      if (!trimmedText) return null;

      const draft = input.draft ?? state.commentDraft;
      const slug = project.metadata.slug;
      const fps = project.metadata.fps || 30;
      const canvasW = project.metadata.canvas.width || 1920;
      const canvasH = project.metadata.canvas.height || 1080;

      const tIn = roundTime(Math.max(0, draft ? Math.min(draft.tIn, draft.tOut) : state.playheadSec));
      const tOut = roundTime(Math.max(tIn, draft ? Math.max(draft.tIn, draft.tOut) : state.playheadSec));
      const frameIn = Math.round(tIn * fps);
      const frameOut = Math.round(tOut * fps);

      // Resolve clip/track/scene metadata
      let clipId = draft?.clipId ?? undefined;
      let trackId = draft?.trackId ?? undefined;
      let matchedClip: TimelineClip | undefined = clipId
        ? project.timeline.clips.find((c) => c.id === clipId)
        : undefined;
      if (!matchedClip) {
        matchedClip = project.timeline.clips.find((c) => {
          if (trackId && c.trackId !== trackId) return false;
          return tIn >= c.startSec - 0.001 && tIn <= c.startSec + c.durationSec + 0.001;
        });
        if (matchedClip) {
          clipId = matchedClip.id;
          if (!trackId) trackId = matchedClip.trackId;
        }
      } else if (!trackId) {
        trackId = matchedClip.trackId;
      }

      const matchedAsset = matchedClip?.mediaId
        ? project.mediaBin.find((m) => m.id === matchedClip!.mediaId)
        : undefined;

      const isPoint = Boolean(draft?.isPoint);
      let bbox: CommentBbox | undefined;
      let rectPx: { x: number; y: number; w: number; h: number } | undefined;
      if (draft?.rect) {
        const rx = clamp(draft.rect.x, 0, 1);
        const ry = clamp(draft.rect.y, 0, 1);
        const rw = isPoint
          ? 0.001
          : clamp(draft.rect.w, 0.005, Math.max(0.005, 1 - rx));
        const rh = isPoint
          ? 0.001
          : clamp(draft.rect.h, 0.005, Math.max(0.005, 1 - ry));
        bbox = {
          x: Number(rx.toFixed(4)),
          y: Number(ry.toFixed(4)),
          w: Number(rw.toFixed(4)),
          h: Number(rh.toFixed(4)),
        };
        rectPx = {
          x: Math.round(rx * canvasW),
          y: Math.round(ry * canvasH),
          w: Math.max(1, Math.round(rw * canvasW)),
          h: Math.max(1, Math.round(rh * canvasH)),
        };
      }

      const id = generateUlid();
      const nowIso = new Date().toISOString();
      const localMeta: CommentLocalMeta = {
        tIn,
        tOut,
        frameIn,
        frameOut,
        ...(trackId ? { trackId } : {}),
        ...(isPoint ? { isPoint: true } : {}),
        ...(matchedAsset?.relPath ? { scenePath: matchedAsset.relPath } : {}),
        ...(matchedClip?.sceneProps ? { sceneParams: matchedClip.sceneProps } : {}),
        ...(rectPx ? { rectPx } : {}),
      };

      const optimisticComment: RegionComment = {
        id,
        timeSec: tIn,
        aspectRatio: state.aspectRatio,
        ...(bbox ? { bbox } : {}),
        ...(clipId ? { clipId } : {}),
        text: trimmedText,
        author: { kind: 'owner' },
        status: 'open',
        replies: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      const nextMetaById = { ...state.commentMetaById, [id]: localMeta };
      writeLocalJsonRecord(metaStorageKey(slug), nextMetaById);

      // Immediately close composer and show pin with zero toast
      set((s) => {
        const nextComments = upsertCommentInList(s.comments, optimisticComment);
        return {
          comments: nextComments,
          commentMetaById: nextMetaById,
          commentDraft: null,
          activeProject: s.activeProject
            ? { ...s.activeProject, comments: nextComments }
            : null,
        };
      });

      let persistedComment: RegionComment = optimisticComment;

      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.projectComments(slug), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              id,
              timeSec: tIn,
              aspectRatio: state.aspectRatio,
              ...(bbox ? { bbox } : {}),
              ...(clipId ? { clipId } : {}),
              text: trimmedText,
              author: { kind: 'owner' },
              ...(input.frameBase64 ? { frameBase64: input.frameBase64 } : {}),
              ...(input.cropBase64 ? { cropBase64: input.cropBase64 } : {}),
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as { comment?: RegionComment };
            if (data.comment) {
              persistedComment = data.comment;
              set((s) => {
                const nextComments = upsertCommentInList(s.comments, persistedComment);
                return {
                  comments: nextComments,
                  activeProject: s.activeProject
                    ? { ...s.activeProject, comments: nextComments }
                    : null,
                };
              });
            }
          }
        } catch (err) {
          console.warn('[studio-store] Failed to persist comment:', err);
        }
      }

      // Deliver immediately if a controller tab is bound; otherwise keep Queued
      const latest = get();
      if (latest.controllerTabId && latest.commentBridgeDispatch) {
        const contextLine = buildCommentContextLine(project, {
          tIn,
          tOut,
          trackId,
          clipId,
        });
        const payload = {
          action: 'create',
          id: persistedComment.id,
          commentId: persistedComment.id,
          projectSlug: slug,
          tIn,
          tOut,
          timeSec: tIn,
          frameIn,
          frameOut,
          fps,
          aspectRatio: persistedComment.aspectRatio ?? state.aspectRatio,
          rect: bbox ?? null,
          rectPx: rectPx ?? null,
          bbox: bbox ?? null,
          isPoint,
          trackId: trackId ?? null,
          clipId: clipId ?? null,
          scenePath: localMeta.scenePath ?? null,
          sceneParams: localMeta.sceneParams ?? null,
          taskRef: localMeta.taskRef ?? null,
          framePath: persistedComment.framePath ?? null,
          cropPath: persistedComment.cropPath ?? null,
          text: trimmedText,
          ...(input.extraPayload ?? {}),
        };
        const firstLine = `Comment [${contextLine}] (${persistedComment.id}): ${trimmedText}`;
        const agentText = `${firstLine}\n\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``;
        latest.commentBridgeDispatch.sendAction('region_feedback', payload);
        latest.commentBridgeDispatch.sendToAgent(agentText);

        const nextSent = { ...latest.sentCommentIds, [persistedComment.id]: latest.controllerTabId };
        writeLocalJsonRecord(sentStorageKey(slug), nextSent);
        set({ sentCommentIds: nextSent });
      }

      return persistedComment;
    },

    openRegenerateComment(clipId, options) {
      const state = get();
      const project = state.activeProject;
      if (!project) return;
      const clip = project.timeline.clips.find((c) => c.id === clipId);
      if (!clip) return;

      const gen = clip.generation ?? null;
      const adapter = findAdapterForGeneration(gen, state.engines);
      const activeRecipe = resolveActiveRecipe(gen, adapter);
      const mergedRefs = [...(clip.refs ?? []), ...(gen?.refs ?? [])];
      const dedupRefs = Array.from(new Map(mergedRefs.map((r) => [r.id, r])).values());
      const settingsPayload = buildGenerationSettingsJson(clip, gen, adapter, dedupRefs);
      const isRetry = Boolean(options?.isRetry);

      state.pause();
      state.setPlayheadSec(clip.startSec);
      set({
        selectedClipId: clip.id,
        selectedLibraryItemIds: [],
        commentDraft: {
          tIn: roundTime(clip.startSec),
          tOut: roundTime(clip.startSec + clip.durationSec),
          trackId: clip.trackId,
          clipId: clip.id,
          rect: null,
          isPoint: false,
          anchorClient: options?.anchorClient ?? null,
          selectionClientRect: null,
          initialText: isRetry ? `Retry generation for "${clip.name}" with identical settings.` : '',
          composerOpen: true,
          mode: isRetry ? 'retry' : 'regenerate',
          regenerateMeta: {
            clipId: clip.id,
            engineId: adapter?.id ?? gen?.engineId ?? state.engines[0]?.id ?? '',
            recipeId: activeRecipe?.id ?? formatRecipeShortName(gen?.recipe) ?? '',
            newSeed: !isRetry,
            settingsPayload,
          },
        },
      });
    },

    async cancelGenerationBox(clipId) {
      const state = get();
      const project = state.activeProject;
      if (!project) return null;
      const clip = project.timeline.clips.find((c) => c.id === clipId);
      if (!clip || !clip.generation) return null;
      const adapter = findAdapterForGeneration(clip.generation, state.engines);
      const caps = resolveAdapterCapabilities(adapter);
      if (!caps.cancel) return null;

      return get().createComment({
        text: `Cancel generation for "${clip.name}" (${clip.generation.id}).`,
        draft: {
          tIn: roundTime(clip.startSec),
          tOut: roundTime(clip.startSec + clip.durationSec),
          trackId: clip.trackId,
          clipId: clip.id,
          rect: null,
          isPoint: false,
          anchorClient: null,
          selectionClientRect: null,
          composerOpen: false,
        },
        extraPayload: {
          intent: 'cancel_generation',
          generationId: clip.generation.id,
          engineId: clip.generation.engineId ?? adapter?.id ?? null,
        },
      });
    },

    async replyToComment(commentId, text, status = 'replied') {
      const project = get().activeProject;
      if (!project || !text.trim()) return null;
      const slug = project.metadata.slug;
      const nowIso = new Date().toISOString();

      let updated: RegionComment | null = null;
      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.projectCommentReply(slug, commentId), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text: text.trim(),
              status,
              author: { kind: 'owner' },
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as { comment?: RegionComment };
            if (data.comment) updated = data.comment;
          }
        } catch {
          // fallback locally
        }
      }

      if (!updated) {
        const existing = get().comments.find((c) => c.id === commentId);
        if (!existing) return null;
        updated = {
          ...existing,
          status,
          updatedAt: nowIso,
          replies: [
            ...existing.replies,
            {
              id: generateUlid(),
              text: text.trim(),
              shortReply: truncateReplyBubble(text.trim(), 140),
              status,
              author: { kind: 'owner' },
              at: nowIso,
            },
          ],
        };
      }

      set((s) => {
        const nextComments = upsertCommentInList(s.comments, updated!);
        return {
          comments: nextComments,
          activeProject: s.activeProject
            ? { ...s.activeProject, comments: nextComments }
            : null,
        };
      });
      return updated;
    },

    async resolveComment(commentId, text, revision) {
      const project = get().activeProject;
      if (!project) return null;
      const slug = project.metadata.slug;
      const nowIso = new Date().toISOString();

      // Optimistic local resolve
      set((s) => {
        const nextComments = s.comments.map((c) =>
          c.id === commentId
            ? {
                ...c,
                status: 'resolved' as const,
                resolvedAt: nowIso,
                resolvedRevision: revision ?? c.resolvedRevision,
                updatedAt: nowIso,
              }
            : c,
        );
        return {
          comments: nextComments,
          selectedCommentId:
            s.selectedCommentId === commentId ? null : s.selectedCommentId,
          openThreadCommentId:
            s.openThreadCommentId === commentId ? null : s.openThreadCommentId,
          activeProject: s.activeProject
            ? { ...s.activeProject, comments: nextComments }
            : null,
        };
      });

      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.projectCommentResolve(slug, commentId), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              ...(text ? { text } : {}),
              ...(revision !== undefined ? { revision } : {}),
              author: { kind: 'owner' },
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as { comment?: RegionComment };
            if (data.comment) {
              set((s) => {
                const nextComments = upsertCommentInList(s.comments, data.comment!);
                return {
                  comments: nextComments,
                  activeProject: s.activeProject
                    ? { ...s.activeProject, comments: nextComments }
                    : null,
                };
              });
              return data.comment;
            }
          }
        } catch {
          // keep optimistic state
        }
      }

      return get().comments.find((c) => c.id === commentId) ?? null;
    },

    async reopenComment(commentId) {
      const project = get().activeProject;
      if (!project) return null;
      const slug = project.metadata.slug;
      const nowIso = new Date().toISOString();

      set((s) => {
        const nextComments = s.comments.map((c) => {
          if (c.id !== commentId) return c;
          const next = { ...c, status: 'open' as const, updatedAt: nowIso };
          delete next.resolvedAt;
          delete next.resolvedRevision;
          return next;
        });
        const nextSent = { ...s.sentCommentIds };
        if (!s.controllerTabId) {
          delete nextSent[commentId];
          writeLocalJsonRecord(sentStorageKey(slug), nextSent);
        }
        return {
          comments: nextComments,
          sentCommentIds: nextSent,
          activeProject: s.activeProject
            ? { ...s.activeProject, comments: nextComments }
            : null,
        };
      });

      if (get().backendConnected) {
        try {
          const res = await fetch(API_ROUTES.projectCommentReopen(slug, commentId), {
            method: 'POST',
          });
          if (res.ok) {
            const data = (await res.json()) as { comment?: RegionComment };
            if (data.comment) {
              set((s) => {
                const nextComments = upsertCommentInList(s.comments, data.comment!);
                return {
                  comments: nextComments,
                  activeProject: s.activeProject
                    ? { ...s.activeProject, comments: nextComments }
                    : null,
                };
              });
              return data.comment;
            }
          }
        } catch {
          // keep optimistic state
        }
      }

      return get().comments.find((c) => c.id === commentId) ?? null;
    },

    jumpToComment(commentId) {
      const state = get();
      const project = state.activeProject;
      const comment = state.comments.find((c) => c.id === commentId);
      if (!comment || !project) return;

      const meta = state.commentMetaById[comment.id];
      const range = getCommentTimeRange(comment, meta, project.timeline.clips);
      state.pause();
      state.setPlayheadSec(range.tIn);
      if (range.clipId) {
        set({ selectedClipId: range.clipId, selectedCommentId: commentId });
      } else {
        set({ selectedCommentId: commentId });
      }
    },

    showChangeForComment(commentId) {
      const state = get();
      const project = state.activeProject;
      const comment = state.comments.find((c) => c.id === commentId);
      if (!comment || !project) return;

      state.pause();

      // Look up linked changeLog entry for resolvedRevision first
      let targetClipId: string | null = comment.clipId ?? null;
      if (comment.resolvedRevision !== undefined && project.changeLog?.length) {
        const entry = project.changeLog.find(
          (e) => e.revision === comment.resolvedRevision,
        );
        if (entry?.changedClipIds?.length) {
          targetClipId = entry.changedClipIds[0];
        }
      }

      const clip = targetClipId
        ? project.timeline.clips.find((c) => c.id === targetClipId)
        : undefined;

      if (clip) {
        const meta = state.commentMetaById[comment.id];
        const range = getCommentTimeRange(comment, meta, project.timeline.clips);
        const targetSec =
          range.tIn >= clip.startSec && range.tIn <= clip.startSec + clip.durationSec
            ? range.tIn
            : clip.startSec;
        state.setPlayheadSec(targetSec);
        set({
          selectedClipId: clip.id,
          inspectorTab: 'clip',
        });
      } else {
        state.setPlayheadSec(comment.timeSec);
      }
    },

    applyOpenHandle(event: OpenHandlePayload, _meta?: DomiosMessageMeta) {
      const state = get();
      const project = state.activeProject;
      const now = new Date().toISOString();

      switch (event.handle) {
        case 'render_progress': {
          const p = event.payload;
          const pct =
            p.progressPct !== undefined
              ? p.progressPct
              : p.progress !== undefined
                ? Math.round(p.progress * 100)
                : 0;
          const existing = state.exportJobs.find((j) => j.jobId === p.jobId);
          const updated: ExportJob = {
            jobId: p.jobId,
            projectSlug: p.projectSlug,
            preset: p.preset,
            status: p.status,
            phase: p.phase ?? p.status,
            progressPct: clamp(pct, 0, 100),
            etaSeconds: p.etaSeconds ?? p.etaSec ?? null,
            frame: p.frame,
            totalFrames: p.totalFrames,
            fps: p.fps,
            logs: existing?.logs ?? [],
            outputs: existing?.outputs ?? [],
            error: p.error,
            createdAt: existing?.createdAt ?? now,
            updatedAt: now,
          };
          set({
            exportJobs: [
              updated,
              ...state.exportJobs.filter((j) => j.jobId !== p.jobId),
            ],
            activeExportJobId: p.jobId,
          });
          break;
        }

        case 'scene_register': {
          if (!project || event.payload.projectSlug !== project.metadata.slug) return;
          const s = event.payload.scene;
          const asset: MediaAsset = {
            id: `med_scene_${s.id}`,
            kind: 'html_scene',
            name: s.name,
            relPath: s.entry,
            sceneId: s.id,
            sceneKind: s.kind,
            durationSec: s.durationSec,
            fps: s.fps,
            supportsAspectRatios: s.supportsAspectRatios,
            supportsThemes: s.supportsThemes,
            appBuildRef: s.appBuildRef,
            defaultProps: s.defaultProps,
            thumbRelPath: s.posterPath,
            addedAt: now,
          };
          const exists = project.mediaBin.some(
            (m) => m.id === asset.id || m.sceneId === asset.sceneId,
          );
          set({
            activeProject: {
              ...project,
              mediaBin: exists
                ? project.mediaBin.map((m) =>
                    m.id === asset.id || m.sceneId === asset.sceneId ? asset : m,
                  )
                : [...project.mediaBin, asset],
            },
          });
          if (event.payload.autoInsertTrackId) {
            get().insertMediaAssetToTimeline(asset, {
              trackId: event.payload.autoInsertTrackId,
            });
          }
          break;
        }

        case 'timeline_sync': {
          if (!project || event.payload.projectSlug !== project.metadata.slug) return;
          const p = event.payload;
          if (p.op === 'seek' && p.timeSec !== undefined) {
            get().setPlayheadSec(p.timeSec);
          } else if (p.op === 'add_clip' && p.clip) {
            get().addClipToTimeline(p.clip);
          } else if (p.op === 'update_clip' && p.clip) {
            get().updateClipProperties(p.clip.id, () => p.clip!);
          } else if (p.op === 'remove_clip' && p.clipId) {
            get().deleteSelectedClip(p.clipId);
          } else if (p.op === 'split_clip' && p.clipId && p.splitAtSec !== undefined) {
            const res = splitClipAtPlayhead(project.timeline, p.clipId, p.splitAtSec);
            if (res) commitTimeline(res.timeline, true);
          } else if (p.op === 'set_clip_status' && p.clipId && p.status !== undefined) {
            applyClipStatusLocally(p.clipId, p.status);
          } else if (p.op === 'upsert_captions' && p.captions) {
            const trackId = project.captions.activeTrackId ?? 'cap_en';
            set({
              activeProject: {
                ...project,
                captions: {
                  activeTrackId: trackId,
                  tracks: project.captions.tracks.map((t) =>
                    t.id === trackId ? { ...t, cues: p.captions! } : t,
                  ),
                },
              },
            });
          } else if (p.op === 'replace_cut_list' && p.clips) {
            commitTimeline({ ...project.timeline, clips: p.clips }, true);
          }
          break;
        }

        case 'region_feedback': {
          const p = event.payload;
          if (!project || (p.projectSlug && p.projectSlug !== project.metadata.slug)) {
            return;
          }
          const cid = p.commentId || p.id;
          if (p.action === 'reply' && cid && p.text) {
            const replyStatus = p.status === 'working' ? 'working' : 'replied';
            const replyObj = {
              id: generateUlid(),
              text: p.text,
              shortReply: truncateReplyBubble(p.text, 140),
              status: replyStatus as 'working' | 'replied',
              author: p.author ?? { kind: 'agent' as const },
              at: now,
            };
            set((s) => {
              const nextComments = s.comments.map((c) =>
                c.id === cid
                  ? {
                      ...c,
                      status: replyStatus as 'working' | 'replied',
                      replies: [...c.replies, replyObj],
                      updatedAt: now,
                    }
                  : c,
              );
              return {
                comments: nextComments,
                activeProject: s.activeProject
                  ? { ...s.activeProject, comments: nextComments }
                  : null,
              };
            });
          } else if (p.action === 'resolve' && cid) {
            set((s) => {
              const nextComments = s.comments.map((c) => {
                if (c.id !== cid) return c;
                const nextReplies =
                  p.text && p.text.trim()
                    ? [
                        ...c.replies,
                        {
                          id: generateUlid(),
                          text: p.text.trim(),
                          shortReply: truncateReplyBubble(p.text.trim(), 140),
                          status: 'resolved' as const,
                          author: p.author ?? { kind: 'agent' as const },
                          at: now,
                        },
                      ]
                    : c.replies;
                return {
                  ...c,
                  status: 'resolved' as const,
                  replies: nextReplies,
                  resolvedRevision: p.revision ?? c.resolvedRevision,
                  resolvedAt: now,
                  updatedAt: now,
                };
              });
              return {
                comments: nextComments,
                activeProject: s.activeProject
                  ? { ...s.activeProject, comments: nextComments }
                  : null,
              };
            });
          } else if (p.action === 'reopen' && cid) {
            set((s) => {
              const nextComments = s.comments.map((c) => {
                if (c.id !== cid) return c;
                const next = { ...c, status: 'open' as const, updatedAt: now };
                delete next.resolvedAt;
                delete next.resolvedRevision;
                return next;
              });
              return {
                comments: nextComments,
                activeProject: s.activeProject
                  ? { ...s.activeProject, comments: nextComments }
                  : null,
              };
            });
          } else if (p.action === 'create' && p.text) {
            const newComment: RegionComment = {
              id: cid || generateUlid(),
              timeSec: p.timeSec ?? state.playheadSec,
              aspectRatio: p.aspectRatio ?? state.aspectRatio,
              ...(p.bbox ? { bbox: p.bbox } : {}),
              ...(p.clipId ? { clipId: p.clipId } : {}),
              text: p.text,
              author: p.author ?? { kind: 'agent' },
              status: p.status ?? 'open',
              replies: [],
              createdAt: now,
              updatedAt: now,
            };
            set((s) => {
              const nextComments = upsertCommentInList(s.comments, newComment);
              return {
                comments: nextComments,
                activeProject: s.activeProject
                  ? { ...s.activeProject, comments: nextComments }
                  : null,
              };
            });
          }
          break;
        }

        case 'generation': {
          const p = event.payload;
          if (!project || (p.projectSlug && p.projectSlug !== project.metadata.slug)) {
            return;
          }
          const targetClipId = p.clipId || (p.generationId ? `clip_${p.generationId}` : undefined);
          if (!targetClipId) return;

          const existingClip = project.timeline.clips.find(
            (c) => c.id === targetClipId || (p.generationId && c.generation?.id === p.generationId),
          );
          const nextStatus: Generation['status'] =
            p.action === 'complete'
              ? 'done'
              : p.action === 'fail'
                ? 'failed'
                : p.status ?? existingClip?.generation?.status ?? 'queued';
          const transitioningToDone = Boolean(
            existingClip?.generation &&
              existingClip.generation.status !== 'done' &&
              nextStatus === 'done',
          );
          const nowMs = Date.now();

          if (existingClip) {
            const nextGen: Generation = {
              id: p.generationId ?? existingClip.generation?.id ?? `gen_${existingClip.id}`,
              ...(existingClip.generation ?? { progress: 0, refs: existingClip.refs ?? [] }),
              status: nextStatus,
              ...(p.engineId !== undefined ? { engineId: p.engineId } : {}),
              ...(p.generator !== undefined ? { generator: p.generator } : {}),
              ...(p.model !== undefined ? { model: p.model } : {}),
              ...(p.workflow !== undefined ? { workflow: p.workflow } : {}),
              ...(p.nodeId !== undefined ? { nodeId: p.nodeId } : {}),
              ...(p.nodeName !== undefined ? { nodeName: p.nodeName } : {}),
              ...(p.gpuLabel !== undefined ? { gpuLabel: p.gpuLabel } : {}),
              ...(p.machine !== undefined ? { machine: p.machine } : {}),
              ...(p.gpu !== undefined ? { gpu: p.gpu } : {}),
              ...(p.queuePosition !== undefined ? { queuePosition: p.queuePosition } : {}),
              ...(p.progress !== undefined ? { progress: p.progress } : {}),
              ...(p.eta !== undefined ? { eta: p.eta } : {}),
              ...(p.thumbPath !== undefined ? { thumbPath: p.thumbPath } : {}),
              ...(p.reason !== undefined ? { reason: p.reason } : {}),
              ...(nextStatus === 'done' ? { progress: 100, completedAt: now } : {}),
              updatedAt: now,
            };

            const nextClip: TimelineClip = {
              ...existingClip,
              ...(p.mediaId ? { mediaId: p.mediaId } : {}),
              ...(nextStatus === 'done' ? { status: 'in_review' as ClipStatus } : {}),
              generation: nextGen,
            };

            const nextThumbUrl = resolveGenerationThumbUrl(
              project.metadata.slug,
              nextClip,
              project.mediaBin,
            );
            const prevThumb = state.generationThumbCache[existingClip.id];
            const shouldUpdateThumb =
              Boolean(nextThumbUrl) &&
              (!prevThumb ||
                (prevThumb.url !== nextThumbUrl && nowMs - prevThumb.updatedAtMs >= 1000));

            set((s) => {
              if (!s.activeProject) return s;
              return {
                activeProject: {
                  ...s.activeProject,
                  timeline: {
                    ...s.activeProject.timeline,
                    clips: s.activeProject.timeline.clips.map((c) =>
                      c.id === existingClip.id ? nextClip : c,
                    ),
                  },
                },
                ...(transitioningToDone
                  ? {
                      completingGenerationClips: {
                        ...s.completingGenerationClips,
                        [existingClip.id]: nowMs,
                      },
                    }
                  : {}),
                ...(shouldUpdateThumb && nextThumbUrl
                  ? {
                      generationThumbCache: {
                        ...s.generationThumbCache,
                        [existingClip.id]: { url: nextThumbUrl, updatedAtMs: nowMs },
                      },
                    }
                  : {}),
              };
            });

            if (transitioningToDone) {
              setTimeout(() => {
                set((s) => {
                  const next = { ...s.completingGenerationClips };
                  if (next[existingClip.id] === nowMs) delete next[existingClip.id];
                  return { completingGenerationClips: next };
                });
              }, 280);
            }
          } else if (p.action === 'add') {
            const trackId =
              p.trackId ??
              project.timeline.tracks.find((t) => t.kind === 'video')?.id ??
              project.timeline.tracks[0]?.id ??
              'trk_video_1';
            const durationSec = p.durationSec ?? 5;
            const newClip: TimelineClip = {
              id: targetClipId,
              trackId,
              mediaId: p.mediaId ?? null,
              name: p.name ?? p.model ?? `Generation ${targetClipId}`,
              startSec: p.startSec ?? 0,
              durationSec,
              inSec: 0,
              outSec: durationSec,
              playbackRate: 1,
              volume: 1,
              muted: false,
              status: 'in_progress',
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
              generation: {
                id: p.generationId ?? `gen_${targetClipId}`,
                status: nextStatus,
                progress: p.progress ?? 0,
                refs: [],
                ...(p.engineId ? { engineId: p.engineId } : {}),
                ...(p.generator ? { generator: p.generator } : {}),
                ...(p.model ? { model: p.model } : {}),
                ...(p.workflow ? { workflow: p.workflow } : {}),
                ...(p.nodeId ? { nodeId: p.nodeId } : {}),
                ...(p.nodeName ? { nodeName: p.nodeName } : {}),
                ...(p.gpuLabel ? { gpuLabel: p.gpuLabel } : {}),
                ...(p.eta !== undefined ? { eta: p.eta } : {}),
                ...(p.thumbPath ? { thumbPath: p.thumbPath } : {}),
                startedAt: now,
                updatedAt: now,
              },
            };
            set((s) =>
              s.activeProject
                ? {
                    activeProject: {
                      ...s.activeProject,
                      timeline: {
                        ...s.activeProject.timeline,
                        clips: [...s.activeProject.timeline.clips, newClip],
                      },
                    },
                  }
                : s,
            );
          }
          break;
        }

        case 'open_project': {
          const p = event.payload;
          const targetSlug = p.project ?? p.projectSlug ?? p.slug;
          if (!targetSlug) return;
          void get()
            .loadProject(targetSlug)
            .then(() => {
              const st = get();
              const loaded = st.activeProject;
              if (!loaded || loaded.metadata.slug !== targetSlug) return;
              if (p.clipId) {
                st.setSelectedClipId(p.clipId);
              } else if (p.shotId) {
                const match = loaded.timeline.clips.find((c) => c.slot?.shotId === p.shotId);
                if (match) st.setSelectedClipId(match.id);
              }
              if (typeof p.timeSec === 'number' && Number.isFinite(p.timeSec)) {
                st.setPlayheadSec(p.timeSec);
              }
            });
          break;
        }
      }
    },

    applySseEvent(event: StudioSseEvent) {
      const state = get();
      const project = state.activeProject;

      switch (event.type) {
        case 'project_summary': {
          set({ projects: event.projects, backendConnected: true });
          break;
        }

        case 'media_ready':
        case 'media_imported':
        case 'scene_registered': {
          if (!project || event.projectSlug !== project.metadata.slug) return;
          const exists = project.mediaBin.some((m) => m.id === event.asset.id);
          set({
            activeProject: {
              ...project,
              mediaBin: exists
                ? project.mediaBin.map((m) =>
                    m.id === event.asset.id ? event.asset : m,
                  )
                : [...project.mediaBin, event.asset],
            },
          });
          void get().loadLibrary(event.projectSlug);
          break;
        }

        case 'timeline_synced': {
          if (!project || event.projectSlug !== project.metadata.slug) return;
          if (
            event.op === 'set_clip_status' &&
            event.clipId &&
            event.status !== undefined
          ) {
            applyClipStatusLocally(event.clipId, event.status, event.revision);
          } else if (event.op === 'seek' && event.timeSec !== undefined) {
            get().setPlayheadSec(event.timeSec);
          } else if (event.revision > project.metadata.revision) {
            void get().refreshActiveProjectSilently(event.projectSlug);
            void get().loadLibrary(event.projectSlug);
          }
          break;
        }

        case 'project_saved': {
          void get().refreshProjects();
          if (!project || event.projectSlug !== project.metadata.slug) return;
          if (event.revision > project.metadata.revision) {
            set({
              activeProject: {
                ...project,
                metadata: {
                  ...project.metadata,
                  revision: event.revision,
                  updatedAt: event.updatedAt,
                },
              },
            });
            void get().loadLibrary(event.projectSlug);
          }
          break;
        }

        case 'comment_updated': {
          if (!project || event.projectSlug !== project.metadata.slug) {
            if (event.comment.status !== 'resolved') {
              set((s) => {
                if (s.projectAttentionBySlug[event.projectSlug] === 'failed') return s;
                return {
                  projectAttentionBySlug: {
                    ...s.projectAttentionBySlug,
                    [event.projectSlug]: 'reply',
                  },
                };
              });
            }
            return;
          }
          set((s) => {
            const nextComments = upsertCommentInList(s.comments, event.comment);
            return {
              comments: nextComments,
              activeProject: s.activeProject
                ? { ...s.activeProject, comments: nextComments }
                : null,
            };
          });
          break;
        }

        case 'lease_updated': {
          const active = isLeaseActive(event.lease);
          set((s) => {
            const prevAct = s.projectActivityBySlug[event.projectSlug] ?? {};
            const isCurrent = s.activeProject?.metadata.slug === event.projectSlug;
            return {
              ...(isCurrent ? { activeLease: active ? event.lease : null } : {}),
              projectActivityBySlug: {
                ...s.projectActivityBySlug,
                [event.projectSlug]: {
                  ...prevAct,
                  workingAgentsCount: active ? 1 : 0,
                },
              },
              ...(isCurrent && s.activeProject
                ? { activeProject: { ...s.activeProject, lease: event.lease } }
                : {}),
            };
          });
          break;
        }

        case 'generation_updated': {
          const isCurrent = project && event.projectSlug === project.metadata.slug;
          if (isCurrent && project) {
            const prevClip = project.timeline.clips.find((c) => c.id === event.clipId);
            const transitioningToDone = Boolean(
              prevClip?.generation &&
                prevClip.generation.status !== 'done' &&
                event.generation.status === 'done',
            );
            const nowMs = Date.now();

            set((s) => {
              if (!s.activeProject) return s;
              const nextClips = s.activeProject.timeline.clips.map((c) =>
                c.id === event.clipId
                  ? {
                      ...c,
                      ...(event.generation.outputMediaId
                        ? { mediaId: event.generation.outputMediaId }
                        : {}),
                      generation: event.generation,
                    }
                  : c,
              );
              const updatedClip = nextClips.find((c) => c.id === event.clipId);
              const thumbUrl = updatedClip
                ? resolveGenerationThumbUrl(
                    s.activeProject.metadata.slug,
                    updatedClip,
                    s.activeProject.mediaBin,
                  )
                : null;
              const prevThumb = s.generationThumbCache[event.clipId];
              const shouldUpdateThumb =
                Boolean(thumbUrl) &&
                (!prevThumb ||
                  (prevThumb.url !== thumbUrl && nowMs - prevThumb.updatedAtMs >= 1000));

              return {
                activeProject: {
                  ...s.activeProject,
                  timeline: { ...s.activeProject.timeline, clips: nextClips },
                },
                ...(transitioningToDone
                  ? {
                      completingGenerationClips: {
                        ...s.completingGenerationClips,
                        [event.clipId]: nowMs,
                      },
                    }
                  : {}),
                ...(shouldUpdateThumb && thumbUrl
                  ? {
                      generationThumbCache: {
                        ...s.generationThumbCache,
                        [event.clipId]: { url: thumbUrl, updatedAtMs: nowMs },
                      },
                    }
                  : {}),
              };
            });

            if (transitioningToDone) {
              setTimeout(() => {
                set((s) => {
                  const next = { ...s.completingGenerationClips };
                  if (next[event.clipId] === nowMs) delete next[event.clipId];
                  return { completingGenerationClips: next };
                });
              }, 280);
            }

            void get().loadLibrary(event.projectSlug);
            void get().loadProjectLint(event.projectSlug);
          } else {
            const genStatus = event.generation.status;
            set((s) => {
              const prev = s.projectActivityBySlug[event.projectSlug] ?? {};
              const curCount = prev.generatingCount ?? 0;
              let nextCount = curCount;
              let failed = prev.failed;
              if (
                genStatus === 'running' ||
                genStatus === 'queued' ||
                genStatus === 'waiting_for_node'
              ) {
                nextCount = Math.max(1, curCount);
                failed = false;
              } else if (genStatus === 'done') {
                nextCount = Math.max(0, curCount - 1);
              } else if (genStatus === 'failed') {
                nextCount = Math.max(0, curCount - 1);
                failed = true;
              }
              return {
                projectActivityBySlug: {
                  ...s.projectActivityBySlug,
                  [event.projectSlug]: { ...prev, generatingCount: nextCount, failed },
                },
                ...(genStatus === 'failed'
                  ? {
                      projectAttentionBySlug: {
                        ...s.projectAttentionBySlug,
                        [event.projectSlug]: 'failed' as ProjectAttention,
                      },
                    }
                  : {}),
              };
            });
          }
          break;
        }

        case 'ops_applied': {
          // ZERO toast on ops_applied; 1.2s accent outline fade on changed clips;
          // owner playhead NEVER moves unless optional followChanges is turned on.
          if (!project || event.projectSlug !== project.metadata.slug) return;
          const nowMs = Date.now();
          const fadePatch: Record<string, number> = {};
          for (const cid of event.changedClipIds) {
            fadePatch[cid] = nowMs;
          }
          const needsRefresh = event.revision > project.metadata.revision;
          set((s) => {
            if (!s.activeProject) return s;
            const prevLog = s.activeProject.changeLog ?? [];
            const exists = prevLog.some((e) => e.id === event.entry.id);
            const nextLogAsc = exists ? prevLog : [...prevLog, event.entry];
            const nextChangeLogDesc = s.changeLog.some((e) => e.id === event.entry.id)
              ? s.changeLog
              : [event.entry, ...s.changeLog];
            return {
              changeLog: nextChangeLogDesc,
              recentChangedClipIds: { ...s.recentChangedClipIds, ...fadePatch },
              activeProject: {
                ...s.activeProject,
                metadata: {
                  ...s.activeProject.metadata,
                  revision: Math.max(s.activeProject.metadata.revision, event.revision),
                },
                changeLog: nextLogAsc,
              },
            };
          });
          if (needsRefresh) {
            void get().refreshActiveProjectSilently(event.projectSlug, event.changedClipIds);
          } else if (get().followChanges && event.changedClipIds.length > 0) {
            const changedClip = project.timeline.clips.find((c) =>
              event.changedClipIds.includes(c.id),
            );
            if (changedClip) {
              get().setPlayheadSec(changedClip.startSec);
            }
          }
          void get().loadLibrary(event.projectSlug);
          break;
        }

        case 'export_progress':
        case 'export_complete':
        case 'export_failed': {
          const job = event.job;
          set((s) => {
            const prevAct = s.projectActivityBySlug[job.projectSlug] ?? {};
            const nextAct: ProjectLiveActivity =
              event.type === 'export_progress'
                ? { ...prevAct, failed: false, renderingPct: job.progressPct }
                : event.type === 'export_failed'
                  ? { ...prevAct, failed: true, renderingPct: null }
                  : { ...prevAct, renderingPct: null };
            const isBackground =
              s.activeProject && job.projectSlug !== s.activeProject.metadata.slug;
            return {
              exportJobs: [
                job,
                ...s.exportJobs.filter((j) => j.jobId !== job.jobId),
              ],
              activeExportJobId: job.jobId,
              projectActivityBySlug: {
                ...s.projectActivityBySlug,
                [job.projectSlug]: nextAct,
              },
              ...(event.type === 'export_failed' && isBackground
                ? {
                    projectAttentionBySlug: {
                      ...s.projectAttentionBySlug,
                      [job.projectSlug]: 'failed' as ProjectAttention,
                    },
                  }
                : {}),
            };
          });
          if (event.type === 'export_complete') {
            const outPath = job.outputs[0]?.relPath ?? `renders/${job.preset}`;
            get().showToast(`Exported to ${outPath}`);
            if (project && job.projectSlug === project.metadata.slug) {
              void get().loadLibrary(job.projectSlug);
            }
          }
          break;
        }
      }
    },

    getStudioStateSnapshot(): DomiosStudioStateSnapshot {
      const state = get();
      const project = state.activeProject;

      const activeJob =
        state.exportJobs.find((j) => j.jobId === state.activeExportJobId) ??
        state.exportJobs.find(
          (j) =>
            j.status === 'queued' ||
            j.status === 'capturing' ||
            j.status === 'encoding' ||
            j.status === 'muxing',
        ) ??
        null;

      return {
        schema: STUDIO_STATE_SCHEMA_VERSION,
        projectSlug: project?.metadata.slug ?? null,
        theme: state.theme,
        playheadSec: roundTime(state.playheadSec),
        durationSec: project
          ? roundTime(
              Math.max(
                project.metadata.durationSec,
                getTimelineDurationSec(project.timeline),
              ),
            )
          : 0,
        playing: state.isPlaying,
        aspectRatio: state.aspectRatio,
        selectedClipIds: state.selectedClipId ? [state.selectedClipId] : [],
        trackCount: project?.timeline.tracks.length ?? 0,
        sceneCount:
          project?.mediaBin.filter((m) => m.kind === 'html_scene').length ?? 0,
        activeExportJobId: activeJob?.jobId ?? null,
        activeExportProgress: activeJob
          ? clamp(activeJob.progressPct / 100, 0, 1)
          : null,
      };
    },
  };
});
