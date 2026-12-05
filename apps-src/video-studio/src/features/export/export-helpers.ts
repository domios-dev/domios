import {
  API_ROUTES,
  CreateExportRequestSchema,
  apiUrl,
  type CreateExportRequest,
} from '../../shared/api-contract';
import {
  ContainerTagsSchema,
  ExportPresetSchema,
  type ContainerTags,
  type ExportJob,
  type ExportJobStatus,
  type ExportOutput,
  type ExportPreset,
  type FrameRate,
  type RenderProgressPayload,
  type StudioTheme,
} from '../../shared/schema';

// ============================================================================
// Live Render Job Merging
// ============================================================================

/**
 * Merges a `render_progress` open-handle payload into an existing ExportJob list.
 */
export function mergeRenderProgressIntoJobs(
  jobs: readonly ExportJob[],
  payload: RenderProgressPayload,
  nowIso = new Date().toISOString(),
): ExportJob[] {
  const progressPct =
    payload.progressPct !== undefined
      ? Math.max(0, Math.min(100, payload.progressPct))
      : payload.progress !== undefined
        ? Math.max(0, Math.min(100, payload.progress * 100))
        : payload.status === 'completed'
          ? 100
          : 0;

  const etaSeconds =
    payload.etaSeconds !== undefined
      ? payload.etaSeconds
      : payload.etaSec !== undefined
        ? payload.etaSec
        : null;

  const existingIndex = jobs.findIndex((j) => j.jobId === payload.jobId);
  const outputs: ExportOutput[] =
    existingIndex >= 0 ? [...jobs[existingIndex].outputs] : [];

  if (payload.outputPath) {
    const filename =
      payload.outputPath.split(/[\\/]/).pop() || payload.outputPath;
    const sizeBytes = payload.outputBytes ?? 0;
    const budget = evaluateSizeBudget(sizeBytes, payload.preset);
    const existingOutIdx = outputs.findIndex(
      (o) => o.relPath === payload.outputPath,
    );
    const nextOut: ExportOutput = {
      kind:
        payload.preset === 'poster_png'
          ? 'poster'
          : payload.preset === 'contact_sheet_png'
            ? 'contact_sheet'
            : payload.preset === 'silent_gif_loop'
              ? 'gif'
              : 'video',
      filename,
      relPath: payload.outputPath,
      url: API_ROUTES.renderArtifact(payload.projectSlug, filename),
      sizeBytes,
      mimeType: filename.endsWith('.png')
        ? 'image/png'
        : filename.endsWith('.gif')
          ? 'image/gif'
          : 'video/mp4',
      under25Mb: budget.requiresCap ? budget.compliant : undefined,
    };
    if (existingOutIdx >= 0) outputs[existingOutIdx] = nextOut;
    else outputs.push(nextOut);
  }

  if (payload.srtPath) {
    const filename = payload.srtPath.split(/[\\/]/).pop() || payload.srtPath;
    if (!outputs.some((o) => o.relPath === payload.srtPath)) {
      outputs.push({
        kind: 'captions_srt',
        filename,
        relPath: payload.srtPath,
        url: API_ROUTES.renderArtifact(payload.projectSlug, filename),
        sizeBytes: 0,
        mimeType: 'application/x-subrip',
      });
    }
  }

  const nextJob: ExportJob =
    existingIndex >= 0
      ? {
          ...jobs[existingIndex],
          preset: payload.preset,
          status: payload.status,
          phase: payload.phase ?? jobs[existingIndex].phase ?? payload.status,
          progressPct,
          etaSeconds:
            payload.status === 'completed' ||
            payload.status === 'failed' ||
            payload.status === 'cancelled'
              ? 0
              : etaSeconds,
          frame: payload.frame ?? jobs[existingIndex].frame,
          totalFrames: payload.totalFrames ?? jobs[existingIndex].totalFrames,
          fps: payload.fps ?? jobs[existingIndex].fps,
          outputs,
          error: payload.error ?? jobs[existingIndex].error,
          updatedAt: nowIso,
          completedAt:
            payload.status === 'completed'
              ? nowIso
              : jobs[existingIndex].completedAt,
        }
      : {
          jobId: payload.jobId,
          projectSlug: payload.projectSlug,
          preset: payload.preset,
          status: payload.status,
          phase: payload.phase ?? payload.status,
          progressPct,
          etaSeconds,
          frame: payload.frame,
          totalFrames: payload.totalFrames,
          fps: payload.fps,
          logs: [],
          outputs,
          error: payload.error,
          createdAt: nowIso,
          updatedAt: nowIso,
          completedAt: payload.status === 'completed' ? nowIso : undefined,
        };

  if (existingIndex >= 0) {
    const copy = [...jobs];
    copy[existingIndex] = nextJob;
    return copy;
  }
  return [nextJob, ...jobs];
}

// ============================================================================
// Time, Duration & ETA Formatting
// ============================================================================

/**
 * Formats an ETA in seconds into a compact human-readable duration:
 * - null / undefined / NaN / negative -> "--"
 * - 0 -> "0s"
 * - (0, 1) -> "< 1s"
 * - [1, 59] -> "14s"
 * - [60, 3599] -> "2m 05s"
 * - >= 3600 -> "1h 04m"
 */
export function formatEta(etaSeconds: number | null | undefined): string {
  if (
    etaSeconds === null ||
    etaSeconds === undefined ||
    !Number.isFinite(etaSeconds) ||
    etaSeconds < 0
  ) {
    return '--';
  }
  if (etaSeconds === 0) return '0s';
  if (etaSeconds < 1) return '< 1s';

  const totalSec = Math.ceil(etaSeconds);
  if (totalSec < 60) {
    return `${totalSec}s`;
  }

  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;

  if (hours > 0) {
    return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  }
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
}

export const formatEtaSeconds = formatEta;

/**
 * Formats an ETA in seconds for the calm right-side mono meta line:
 * e.g. `0:38 left`, `2:05 left`, `1:01:05 left`, or `null` when unavailable/finished.
 */
export function formatEtaLeft(
  etaSeconds: number | null | undefined,
): string | null {
  if (
    etaSeconds === null ||
    etaSeconds === undefined ||
    !Number.isFinite(etaSeconds) ||
    etaSeconds <= 0
  ) {
    return null;
  }
  const totalSec = Math.ceil(etaSeconds);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')} left`;
  }
  return `${minutes}:${String(seconds).padStart(2, '0')} left`;
}

export function formatDurationSec(
  seconds: number | null | undefined,
): string {
  if (
    seconds === null ||
    seconds === undefined ||
    !Number.isFinite(seconds) ||
    seconds < 0
  ) {
    return '--';
  }
  if (seconds < 60) {
    const rounded = Math.round(seconds * 10) / 10;
    return `${rounded % 1 === 0 ? rounded.toFixed(0) : rounded.toFixed(1)}s`;
  }
  const mins = Math.floor(seconds / 60);
  const rem = Math.round(seconds % 60);
  return `${mins}m ${String(rem).padStart(2, '0')}s`;
}

export function formatClockDuration(
  seconds: number | null | undefined,
): string {
  if (
    seconds === null ||
    seconds === undefined ||
    !Number.isFinite(seconds) ||
    seconds < 0
  ) {
    return '0:00';
  }
  const totalSec = Math.round(seconds);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function formatRelativeExportAge(iso?: string | null): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 45) return 'Just now';
  const mins = Math.round(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return `${days}d ago`;
}

// ============================================================================
// Export Presets, < 25 MB Share Budget Checks & Payload Validation
// ============================================================================

/** Hard 25 MB (25 MiB = 26,214,400 bytes) cap for share, 9:16, 4:5, and 1:1 cuts */
export const SHARE_BUDGET_BYTES = 25 * 1024 * 1024;
/** Target 24.0 MiB safety margin before warning near budget */
export const SHARE_TARGET_BYTES = 24 * 1024 * 1024;
/** 10 MB general cap for silent GIF loops (3 MB for Product Hunt thumbnail) */
export const GIF_BUDGET_BYTES = 10 * 1024 * 1024;
export const GIF_PH_THUMB_BYTES = 3 * 1024 * 1024;

export type ExportSelectionId = ExportPreset | 'all_delivery_batch';

export interface ExportPresetSpec {
  id: ExportSelectionId;
  title: string;
  resolution: string;
  aspectRatio: string;
  codecSummary: string;
  captionsSummary: string;
  budgetLabel: string;
  isPrimary: boolean;
  isBatch: boolean;
  requires25MbCap: boolean;
  supportsMetadataTags: boolean;
  includedPresets?: readonly ExportPreset[];
}

export const PRIMARY_EXPORT_PRESET_SPECS: readonly ExportPresetSpec[] = [
  {
    id: 'hero_16x9_master',
    title: '16:9 Master',
    resolution: '1920×1080',
    aspectRatio: '16:9',
    codecSummary: 'H.264 / AAC · yuv420p · +faststart (CRF 16)',
    captionsSummary: 'Captions as a separate track + .srt',
    budgetLabel: 'Full quality',
    isPrimary: true,
    isBatch: false,
    requires25MbCap: false,
    supportsMetadataTags: true,
  },
  {
    id: 'hero_16x9_share',
    title: '16:9 Share Cut',
    resolution: '1920×1080',
    aspectRatio: '16:9',
    codecSummary: 'H.264 / AAC · yuv420p · +faststart (2-pass)',
    captionsSummary: 'Captions burned in + .srt',
    budgetLabel: 'Up to 25 MB',
    isPrimary: true,
    isBatch: false,
    requires25MbCap: true,
    supportsMetadataTags: false,
  },
  {
    id: 'short_9x16_cut',
    title: '9:16 Vertical Cut',
    resolution: '1080×1920',
    aspectRatio: '9:16',
    codecSummary: 'H.264 / AAC · yuv420p · +faststart (2-pass)',
    captionsSummary: 'Captions burned in (safe zone) + .srt',
    budgetLabel: 'Up to 25 MB',
    isPrimary: true,
    isBatch: false,
    requires25MbCap: true,
    supportsMetadataTags: false,
  },
  {
    id: 'instagram_4x5_feed',
    title: 'Instagram Feed (4:5)',
    resolution: '1080×1350',
    aspectRatio: '4:5',
    codecSummary: 'H.264 / AAC · yuv420p · +faststart (2-pass)',
    captionsSummary: 'Captions burned in + .srt',
    budgetLabel: 'Up to 25 MB',
    isPrimary: true,
    isBatch: false,
    requires25MbCap: true,
    supportsMetadataTags: false,
  },
  {
    id: 'all_delivery_batch',
    title: 'All Delivery Formats (Batch)',
    resolution: '16:9 + 9:16 + Poster',
    aspectRatio: 'Batch',
    codecSummary: 'Master + Share + Vertical + Poster Frame',
    captionsSummary:
      'Captions as a separate track on Master, captions burned in on Share & 9:16',
    budgetLabel: 'Up to 25 MB',
    isPrimary: true,
    isBatch: true,
    requires25MbCap: true,
    supportsMetadataTags: true,
    includedPresets: [
      'hero_16x9_master',
      'hero_16x9_share',
      'short_9x16_cut',
      'poster_png',
    ],
  },
];

export const SECONDARY_EXPORT_PRESET_SPECS: readonly ExportPresetSpec[] = [
  {
    id: 'square_1x1',
    title: 'Square 1:1 Cut',
    resolution: '1080×1080',
    aspectRatio: '1:1',
    codecSummary: 'H.264 / AAC · yuv420p · +faststart',
    captionsSummary: 'Captions burned in + .srt',
    budgetLabel: 'Up to 25 MB',
    isPrimary: false,
    isBatch: false,
    requires25MbCap: true,
    supportsMetadataTags: false,
  },
  {
    id: 'silent_gif_loop',
    title: 'Silent GIF Loop',
    resolution: '≤ 960px · 15 fps',
    aspectRatio: 'Project',
    codecSummary: '2-pass palettegen/paletteuse GIF',
    captionsSummary: 'Silent loop (no audio)',
    budgetLabel: 'Up to 10 MB',
    isPrimary: false,
    isBatch: false,
    requires25MbCap: false,
    supportsMetadataTags: false,
  },
  {
    id: 'poster_png',
    title: 'Poster Frame PNG',
    resolution: 'Canvas Native',
    aspectRatio: 'Project',
    codecSummary: 'Lossless PNG single frame',
    captionsSummary: 'Opening frame image',
    budgetLabel: 'Single frame',
    isPrimary: false,
    isBatch: false,
    requires25MbCap: false,
    supportsMetadataTags: false,
  },
  {
    id: 'contact_sheet_png',
    title: 'Contact Sheet Review PNG',
    resolution: '480×270 Tile Grid',
    aspectRatio: 'Grid',
    codecSummary: 'Timestamped cut-boundary contact sheet',
    captionsSummary: 'QA visual pacing review',
    budgetLabel: 'Review sheet',
    isPrimary: false,
    isBatch: false,
    requires25MbCap: false,
    supportsMetadataTags: false,
  },
];

export const ALL_EXPORT_PRESET_SPECS: readonly ExportPresetSpec[] = [
  ...PRIMARY_EXPORT_PRESET_SPECS,
  ...SECONDARY_EXPORT_PRESET_SPECS,
];

export const EXPORT_PRESET_CATALOG = ALL_EXPORT_PRESET_SPECS;

export function normalizePresetKey(raw: string): ExportPreset | null {
  const parsed = ExportPresetSchema.safeParse(raw.trim());
  return parsed.success ? parsed.data : null;
}

export function resolveExportPresetMeta(
  preset: ExportSelectionId | string,
): ExportPresetSpec | null {
  const direct = ALL_EXPORT_PRESET_SPECS.find((s) => s.id === preset);
  if (direct) return direct;
  const normalized = normalizePresetKey(preset);
  if (!normalized) return null;
  return ALL_EXPORT_PRESET_SPECS.find((s) => s.id === normalized) ?? null;
}

export function getExportPresetLabel(preset: ExportPreset): string {
  if (preset === 'rough_cut') return 'Rough cut';
  if (preset === 'preview_540p') return '540p Preview';
  const found = ALL_EXPORT_PRESET_SPECS.find((s) => s.id === preset);
  return found ? `${found.title} (${found.resolution})` : preset;
}

export function getExportPresetShortTitle(preset: ExportPreset): string {
  if (preset === 'rough_cut') return 'Rough cut';
  if (preset === 'preview_540p') return '540p Preview';
  if (preset === 'youtube_16x9_4k') return 'YouTube 16:9 4K';
  if (preset === 'threads_9x16') return 'Threads 9:16';
  const found = ALL_EXPORT_PRESET_SPECS.find((s) => s.id === preset);
  return found ? found.title : preset;
}

export function isPresetUnder25MbBudget(preset: ExportPreset): boolean {
  return (
    preset === 'hero_16x9_share' ||
    preset === 'short_9x16_cut' ||
    preset === 'instagram_4x5_feed' ||
    preset === 'square_1x1'
  );
}

export function isOverShareBudget(
  sizeBytes: number,
  preset: ExportPreset,
  outputKind: ExportOutput['kind'] = 'video',
): boolean {
  return evaluateSizeBudget(sizeBytes, preset, outputKind).exceedsBudget;
}

export function formatBytesMb(bytes: number): string {
  const safe = Math.max(0, Number.isFinite(bytes) ? bytes : 0);
  if (safe < 1024) return `${safe} B`;
  if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KB`;
  return `${(safe / (1024 * 1024)).toFixed(2)} MB`;
}

export const formatBytes = formatBytesMb;

export interface SizeBudgetCheck {
  preset: ExportPreset;
  sizeBytes: number;
  sizeMb: number;
  formattedSize: string;
  capBytes: number | null;
  capMb: number | null;
  requiresCap: boolean;
  compliant: boolean;
  exceedsBudget: boolean;
  nearBudget: boolean;
  overageBytes: number;
  badgeLabel: string;
}

/**
 * Evaluates whether a rendered artifact meets delivery size budgets:
 * - hero_16x9_share, short_9x16_cut, instagram_4x5_feed, square_1x1: strictly < 25 MB (25 * 1024 * 1024 bytes)
 * - silent_gif_loop: strictly < 10 MB (with Product Hunt < 3 MB indicator)
 * - master / poster / contact sheet: uncapped
 */
export function evaluateSizeBudget(
  sizeBytes: number,
  preset: ExportPreset,
  outputKind: ExportOutput['kind'] = 'video',
): SizeBudgetCheck {
  const safeBytes = Math.max(
    0,
    Number.isFinite(sizeBytes) ? Math.round(sizeBytes) : 0,
  );
  const sizeMb = Number((safeBytes / (1024 * 1024)).toFixed(2));
  const formattedSize = formatBytesMb(safeBytes);

  // Sidecar .srt, manifests, posters are never flagged against the 25 MB video budget
  if (outputKind !== 'video' && outputKind !== 'gif') {
    return {
      preset,
      sizeBytes: safeBytes,
      sizeMb,
      formattedSize,
      capBytes: null,
      capMb: null,
      requiresCap: false,
      compliant: true,
      exceedsBudget: false,
      nearBudget: false,
      overageBytes: 0,
      badgeLabel:
        outputKind === 'captions_srt' ? 'Subtitles' : 'Verified Artifact',
    };
  }

  if (isPresetUnder25MbBudget(preset)) {
    const compliant = safeBytes < SHARE_BUDGET_BYTES;
    const exceedsBudget = !compliant;
    const nearBudget = compliant && safeBytes >= SHARE_TARGET_BYTES;
    const overageBytes = exceedsBudget ? safeBytes - SHARE_BUDGET_BYTES : 0;
    const overageMb = (overageBytes / (1024 * 1024)).toFixed(2);
    return {
      preset,
      sizeBytes: safeBytes,
      sizeMb,
      formattedSize,
      capBytes: SHARE_BUDGET_BYTES,
      capMb: 25,
      requiresCap: true,
      compliant,
      exceedsBudget,
      nearBudget,
      overageBytes,
      badgeLabel: exceedsBudget
        ? `Exceeds 25 MB (+${overageMb} MB)`
        : nearBudget
          ? 'Under 25 MB (Near Cap)'
          : 'Under 25 MB',
    };
  }

  if (preset === 'silent_gif_loop') {
    const compliant = safeBytes < GIF_BUDGET_BYTES;
    const exceedsBudget = !compliant;
    const overageBytes = exceedsBudget ? safeBytes - GIF_BUDGET_BYTES : 0;
    return {
      preset,
      sizeBytes: safeBytes,
      sizeMb,
      formattedSize,
      capBytes: GIF_BUDGET_BYTES,
      capMb: 10,
      requiresCap: true,
      compliant,
      exceedsBudget,
      nearBudget: compliant && safeBytes >= GIF_PH_THUMB_BYTES,
      overageBytes,
      badgeLabel: exceedsBudget
        ? 'Exceeds 10 MB GIF Cap'
        : safeBytes < GIF_PH_THUMB_BYTES
          ? '< 3 MB PH Ready'
          : '< 10 MB GIF OK',
    };
  }

  return {
    preset,
    sizeBytes: safeBytes,
    sizeMb,
    formattedSize,
    capBytes: null,
    capMb: null,
    requiresCap: false,
    compliant: true,
    exceedsBudget: false,
    nearBudget: false,
    overageBytes: 0,
    badgeLabel: preset === 'hero_16x9_master' ? 'Master Quality' : 'Verified',
  };
}

export interface EncodingStageInfo {
  stepIndex: number; // 0: queued, 1: capturing, 2: encoding, 3: muxing, 4: completed, -1: failed/cancelled
  label: string;
  detail: string;
  isActive: boolean;
  isTerminal: boolean;
  tone: 'neutral' | 'active' | 'success' | 'danger';
}

export function getEncodingStageInfo(
  status: ExportJobStatus,
  phase?: string,
): EncodingStageInfo {
  const cleanPhase = (phase || '').trim();
  switch (status) {
    case 'queued':
      return {
        stepIndex: 0,
        label: 'Waiting',
        detail:
          cleanPhase && cleanPhase !== 'queued'
            ? cleanPhase
            : 'Waiting for an available render worker',
        isActive: true,
        isTerminal: false,
        tone: 'neutral',
      };
    case 'capturing':
      return {
        stepIndex: 1,
        label: 'Capturing frames',
        detail:
          cleanPhase && cleanPhase !== 'capturing'
            ? cleanPhase
            : 'Deterministic scene frame capture',
        isActive: true,
        isTerminal: false,
        tone: 'active',
      };
    case 'encoding':
      return {
        stepIndex: 2,
        label: 'Encoding',
        detail:
          cleanPhase && cleanPhase !== 'encoding'
            ? cleanPhase
            : 'FFmpeg H.264 video encode (yuv420p) and captions',
        isActive: true,
        isTerminal: false,
        tone: 'active',
      };
    case 'muxing':
      return {
        stepIndex: 3,
        label: 'Packaging',
        detail:
          cleanPhase && cleanPhase !== 'muxing'
            ? cleanPhase
            : 'FFmpeg audio mux, subtitles and faststart packaging',
        isActive: true,
        isTerminal: false,
        tone: 'active',
      };
    case 'completed':
      return {
        stepIndex: 4,
        label: 'Done',
        detail:
          cleanPhase && cleanPhase !== 'completed'
            ? cleanPhase
            : 'Outputs verified and ready for review',
        isActive: false,
        isTerminal: true,
        tone: 'success',
      };
    case 'failed':
      return {
        stepIndex: -1,
        label: 'Failed',
        detail:
          cleanPhase && cleanPhase !== 'failed'
            ? cleanPhase
            : 'Export stopped due to an error',
        isActive: false,
        isTerminal: true,
        tone: 'danger',
      };
    case 'cancelled':
      return {
        stepIndex: -1,
        label: 'Cancelled',
        detail: 'Stopped by user',
        isActive: false,
        isTerminal: true,
        tone: 'neutral',
      };
  }
}

export function isExportJobActive(status: ExportJobStatus): boolean {
  return (
    status === 'queued' ||
    status === 'capturing' ||
    status === 'encoding' ||
    status === 'muxing'
  );
}

// ============================================================================
// Export Request & Metadata Validation + Relative Endpoint Builder
// ============================================================================

export interface ExportFormInput {
  selection: ExportSelectionId;
  startSec?: number;
  endSec?: number;
  fps: FrameRate;
  theme: StudioTheme;
  concurrency: number;
  includePoster: boolean;
  includeContactSheet: boolean;
  posterTimeSec?: number;
  containerTags?: ContainerTags;
}

export interface ExportValidationResult {
  valid: boolean;
  errors: string[];
  requests: CreateExportRequest[];
  containerTags?: ContainerTags;
}

/**
 * Builds the strictly relative export endpoint URL (`./api/projects/:slug/exports`).
 * Never emits root-absolute `/api/...` or hardcoded loopback origins.
 */
export function buildRelativeExportEndpoint(slug: string): string {
  return apiUrl(`projects/${encodeURIComponent(slug)}/exports`);
}

/**
 * Formats a negative number with a true typographic minus sign (\u2212) e.g. −14.0.
 */
export function formatTypographicSigned(value: number, decimals = 1): string {
  const fixed = Math.abs(value).toFixed(decimals);
  return value < 0 ? `\u2212${fixed}` : fixed;
}

const LEGACY_BRAND_TITLE_RE = /^domios-demo$/i;
const LEGACY_BRAND_CREATOR_RE = /^domios(\s+studio)?$/i;
const LEGACY_BRAND_COPYRIGHT_RE = /^copyright\s+\d{4}\s+domios$/i;

export interface StudioConfigMetadataDefaults {
  defaultCreator?: string;
  defaultCopyright?: string;
  creator?: string;
  copyright?: string;
}

/**
 * Resolves neutral, brand-free defaults for Master MP4 container metadata.
 * - Title defaults to project.metadata.title (or "" if none, never brand slugs)
 * - Creator & Copyright default to studioConfig values if configured, otherwise ""
 * - Legacy hardcoded brand strings from older project files are stripped
 */
export function resolveDefaultMasterContainerTags(opts: {
  projectTitle?: string;
  defaultContainerTags?: Partial<ContainerTags>;
  studioConfigDefaults?: StudioConfigMetadataDefaults | null;
  currentYear?: string;
}): ContainerTags {
  const yearFallback = opts.currentYear ?? String(new Date().getFullYear());
  const rawTagTitle = (opts.defaultContainerTags?.title ?? '').trim();
  const rawProjectTitle = (opts.projectTitle ?? '').trim();
  const title =
    (rawTagTitle && !LEGACY_BRAND_TITLE_RE.test(rawTagTitle) ? rawTagTitle : '') ||
    (rawProjectTitle && !LEGACY_BRAND_TITLE_RE.test(rawProjectTitle) ? rawProjectTitle : '');

  const rawTagCreator = (opts.defaultContainerTags?.creator ?? '').trim();
  const cfgCreator = (
    opts.studioConfigDefaults?.defaultCreator ??
    opts.studioConfigDefaults?.creator ??
    ''
  ).trim();
  const creator =
    (rawTagCreator && !LEGACY_BRAND_CREATOR_RE.test(rawTagCreator) ? rawTagCreator : '') ||
    cfgCreator;

  const rawTagCopyright = (opts.defaultContainerTags?.copyright ?? '').trim();
  const cfgCopyright = (
    opts.studioConfigDefaults?.defaultCopyright ??
    opts.studioConfigDefaults?.copyright ??
    ''
  ).trim();
  const copyright =
    (rawTagCopyright && !LEGACY_BRAND_COPYRIGHT_RE.test(rawTagCopyright)
      ? rawTagCopyright
      : '') || cfgCopyright;

  const rawYear = (opts.defaultContainerTags?.year ?? '').trim();
  const year = rawYear || yearFallback;

  return { title, creator, year, copyright };
}

/**
 * Validates container metadata tags for the 16:9 Master preset.
 */
export function validateMasterContainerTags(tags: Partial<ContainerTags>): {
  valid: boolean;
  errors: string[];
  parsed?: ContainerTags;
} {
  const errors: string[] = [];
  const res = ContainerTagsSchema.safeParse(tags);
  if (!res.success) {
    return {
      valid: false,
      errors: res.error.issues.map(
        (i) => `${i.path.join('.') || 'metadata'}: ${i.message}`,
      ),
    };
  }
  const normalized: ContainerTags = {
    title: res.data.title.trim(),
    creator: res.data.creator.trim(),
    year: res.data.year.trim(),
    copyright: res.data.copyright.trim(),
  };
  if (normalized.year && !/^\d{4}$/.test(normalized.year)) {
    errors.push(
      'Master container metadata year must be a 4-digit year (e.g. 2026).',
    );
  }
  return {
    valid: errors.length === 0,
    errors,
    parsed: normalized,
  };
}

/**
 * Builds the 4-job batch request sequence for "All Delivery Formats (Batch)":
 * 16:9 Master (with poster), 16:9 Share (<25 MB), 9:16 Vertical (<25 MB), and Poster Frame PNG.
 */
export function buildBatchExportRequests(
  base: Omit<CreateExportRequest, 'preset'>,
): CreateExportRequest[] {
  const batchPresets: readonly ExportPreset[] = [
    'hero_16x9_master',
    'hero_16x9_share',
    'short_9x16_cut',
    'poster_png',
  ];

  return batchPresets.map((preset) =>
    CreateExportRequestSchema.parse({
      ...base,
      preset,
      includePoster: preset === 'hero_16x9_master' ? true : false,
      includeContactSheet:
        preset === 'hero_16x9_master' ? base.includeContactSheet : false,
    }),
  );
}

/**
 * Validates an ExportDialog form state into one or more schema-checked CreateExportRequest payloads.
 */
export function validateExportPayload(
  input: ExportFormInput,
): ExportValidationResult {
  const errors: string[] = [];

  if (input.startSec !== undefined && input.startSec < 0) {
    errors.push('Start time must be >= 0 seconds.');
  }
  if (input.endSec !== undefined && input.endSec <= 0) {
    errors.push('End time must be > 0 seconds.');
  }
  if (
    input.startSec !== undefined &&
    input.endSec !== undefined &&
    input.endSec <= input.startSec
  ) {
    errors.push('End time must be strictly greater than start time.');
  }
  if (
    !Number.isInteger(input.concurrency) ||
    input.concurrency < 1 ||
    input.concurrency > 4
  ) {
    errors.push('Concurrency must be an integer between 1 and 4.');
  }
  if (input.posterTimeSec !== undefined && input.posterTimeSec < 0) {
    errors.push('Poster frame timestamp must be >= 0 seconds.');
  }

  let validatedTags: ContainerTags | undefined;
  if (
    input.selection === 'hero_16x9_master' ||
    input.selection === 'all_delivery_batch'
  ) {
    if (input.containerTags) {
      const tagRes = validateMasterContainerTags(input.containerTags);
      if (!tagRes.valid) {
        errors.push(...tagRes.errors);
      } else {
        validatedTags = tagRes.parsed;
      }
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors, requests: [] };
  }

  const common = {
    startSec: input.startSec,
    endSec: input.endSec,
    fps: input.fps,
    theme: input.theme,
    includePoster: input.includePoster,
    includeContactSheet: input.includeContactSheet,
    posterTimeSec: input.posterTimeSec,
    concurrency: input.concurrency,
  };

  if (input.selection === 'all_delivery_batch') {
    const requests = buildBatchExportRequests(common);
    return {
      valid: true,
      errors: [],
      requests,
      containerTags: validatedTags,
    };
  }

  const parsed = CreateExportRequestSchema.safeParse({
    ...common,
    preset: input.selection,
  });

  if (!parsed.success) {
    return {
      valid: false,
      errors: parsed.error.issues.map(
        (i) => `${i.path.join('.') || 'payload'}: ${i.message}`,
      ),
      requests: [],
    };
  }

  return {
    valid: true,
    errors: [],
    requests: [parsed.data],
    containerTags: validatedTags,
  };
}

// ============================================================================
// Calm Error Mapping & Active Selection Check
// ============================================================================

export interface ExportErrorSource {
  error?: string | null;
  logs?: readonly string[];
}

const DISK_FULL_PATTERN = /\bENOSPC\b|no space left/i;
const MISSING_FFMPEG_PATTERN =
  /ffmpeg.*(not found|enoent|missing)|(spawn|enoent).*ffmpeg|cannot find ffmpeg/i;

/**
 * Maps raw export error strings and FFmpeg/worker log tails to a single calm,
 * human-readable sentence without exposing internal stack traces or codes.
 * Raw errors and FFmpeg logs stay inside the collapsed `Details` disclosure.
 */
export function formatExportErrorSentence(
  jobOrError: ExportErrorSource | string | null | undefined,
): string {
  if (!jobOrError) {
    return "Couldn't finish this export.";
  }

  const combined =
    typeof jobOrError === 'string'
      ? jobOrError
      : [jobOrError.error ?? '', ...(jobOrError.logs ?? [])]
          .filter(Boolean)
          .join('\n');

  if (!combined.trim()) {
    return "Couldn't finish this export.";
  }

  if (DISK_FULL_PATTERN.test(combined)) {
    return "Couldn't finish this export because the disk is full.";
  }

  if (MISSING_FFMPEG_PATTERN.test(combined)) {
    return "Couldn't start the export because the video encoder is missing.";
  }

  return "Couldn't finish this export.";
}

/**
 * Returns true when the currently selected export preset (or any preset inside
 * `all_delivery_batch`) already has an actively rendering job (`queued`,
 * `capturing`, `encoding`, or `muxing`).
 */
export function isExportSelectionActive(
  selection: ExportSelectionId,
  jobs: readonly ExportJob[],
): boolean {
  if (selection === 'all_delivery_batch') {
    const batchSpec = PRIMARY_EXPORT_PRESET_SPECS.find(
      (spec) => spec.id === 'all_delivery_batch',
    );
    const included = batchSpec?.includedPresets ?? [
      'hero_16x9_master',
      'hero_16x9_share',
      'short_9x16_cut',
      'poster_png',
    ];
    return jobs.some(
      (job) => isExportJobActive(job.status) && included.includes(job.preset),
    );
  }

  return jobs.some(
    (job) => job.preset === selection && isExportJobActive(job.status),
  );
}
