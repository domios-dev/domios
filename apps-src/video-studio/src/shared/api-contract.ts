import { z } from 'zod';
import {
  ActorSchema,
  AspectRatioSchema,
  CaptionCueSchema,
  ChangeLogEntrySchema,
  ClipStatusSchema,
  CommentBboxSchema,
  EditLeaseSchema,
  ExportJobSchema,
  ExportPresetSchema,
  FrameRateSchema,
  GenerationSchema,
  LibraryItemSchema,
  LibraryItemUsageSchema,
  MediaAssetSchema,
  ProjectSlugSchema,
  ProjectStateSchema,
  RegionCommentSchema,
  STUDIO_STATE_SCHEMA_VERSION,
  SceneRegistrationSchema,
  StudioThemeSchema,
} from './schema';

// ============================================================================
// Mesh-Safe Relative API URL Builder (ADR Section 3.2)
// ============================================================================

/**
 * Builds a mesh-safe and embed-subroute-safe API URL that resolves identically
 * under Domios local `/apps/<id>/`, Owner Mesh `/mesh-apps/<peer>/<id>/`,
 * standalone `/embed/<view>` routes, and full-app root `/`.
 */
export function apiUrl(path: string): string {
  const cleaned = path.replace(/^\/+/, '').replace(/^api\/+/, '');
  if (typeof window !== 'undefined') {
    const domios = (
      window as Window & {
        domios?: {
          apiUrl?: (rel: string) => string;
          appBasePath?: string;
        };
      }
    ).domios;
    if (typeof domios?.apiUrl === 'function') {
      return domios.apiUrl(cleaned);
    }
    if (typeof domios?.appBasePath === 'string' && domios.appBasePath.trim()) {
      const base = domios.appBasePath.trim().replace(/\/+$/, '');
      return `${base}/api/${cleaned}`;
    }
    const pathname = window.location?.pathname || '';
    const appEmbedMatch = pathname.match(
      /^(\/mesh-apps\/[^/]+\/[^/]+|\/apps\/[^/]+)\/embed(?:\/|$)/,
    );
    if (appEmbedMatch) {
      return `${appEmbedMatch[1]}/api/${cleaned}`;
    }
    if (/^\/embed(?:\/|$)/.test(pathname)) {
      return `/api/${cleaned}`;
    }
  }
  return `./api/${cleaned}`;
}

export const API_ROUTES = {
  health: () => apiUrl('health'),
  schema: () => apiUrl('schema'),
  config: () => apiUrl('config'),
  configTestNode: (nodeId: string) => apiUrl(`config/nodes/${encodeURIComponent(nodeId)}/test`),
  engines: () => apiUrl('engines'),
  engine: (engineId: string) => apiUrl(`engines/${encodeURIComponent(engineId)}`),
  enginesValidate: () => apiUrl('engines/validate'),
  engineRecipes: (engineId: string) => apiUrl(`engines/${encodeURIComponent(engineId)}/recipes`),
  events: (opts?: { scope?: 'summary' }) =>
    apiUrl(opts?.scope ? `events?scope=${encodeURIComponent(opts.scope)}` : 'events'),
  projects: () => apiUrl('projects'),
  project: (slug: string) => apiUrl(`projects/${encodeURIComponent(slug)}`),
  projectDuplicate: (slug: string) => apiUrl(`projects/${encodeURIComponent(slug)}/duplicate`),
  projectRename: (slug: string) => apiUrl(`projects/${encodeURIComponent(slug)}/rename`),
  projectMetadata: (slug: string) => apiUrl(`projects/${encodeURIComponent(slug)}/metadata`),
  projectLease: (slug: string) => apiUrl(`projects/${encodeURIComponent(slug)}/lease`),
  projectOps: (slug: string) => apiUrl(`projects/${encodeURIComponent(slug)}/ops`),
  projectOpsUndo: (slug: string, entryId: string) =>
    apiUrl(`projects/${encodeURIComponent(slug)}/ops/${encodeURIComponent(entryId)}/undo`),
  projectLog: (slug: string) => apiUrl(`projects/${encodeURIComponent(slug)}/log`),
  projectDiff: (slug: string, since = 0) =>
    apiUrl(`projects/${encodeURIComponent(slug)}/diff?since=${encodeURIComponent(String(since))}`),
  projectContactSheet: (slug: string) =>
    apiUrl(`projects/${encodeURIComponent(slug)}/contact-sheet`),
  projectFilmstrip: (slug: string) =>
    apiUrl(`projects/${encodeURIComponent(slug)}/filmstrip`),
  projectSnapshot: (slug: string) =>
    apiUrl(`projects/${encodeURIComponent(slug)}/snapshot`),
  renders: (opts?: { project?: string; destination?: string }) => {
    const qs = new URLSearchParams();
    if (opts?.project) qs.set('project', opts.project);
    if (opts?.destination) qs.set('destination', opts.destination);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return apiUrl(`renders${suffix}`);
  },
  projectLibrary: (slug: string, opts?: { kind?: string; q?: string; project?: string; destination?: string }) => {
    const qs = new URLSearchParams();
    if (opts?.kind) qs.set('kind', opts.kind);
    if (opts?.q) qs.set('q', opts.q);
    if (opts?.project) qs.set('project', opts.project);
    if (opts?.destination) qs.set('destination', opts.destination);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return apiUrl(`projects/${encodeURIComponent(slug)}/library${suffix}`);
  },
  projectComments: (slug: string, status?: 'open' | 'resolved' | 'all') =>
    apiUrl(`projects/${encodeURIComponent(slug)}/comments${status ? `?status=${encodeURIComponent(status)}` : ''}`),
  projectCommentReply: (slug: string, commentId: string) =>
    apiUrl(`projects/${encodeURIComponent(slug)}/comments/${encodeURIComponent(commentId)}/reply`),
  projectCommentResolve: (slug: string, commentId: string) =>
    apiUrl(`projects/${encodeURIComponent(slug)}/comments/${encodeURIComponent(commentId)}/resolve`),
  projectCommentReopen: (slug: string, commentId: string) =>
    apiUrl(`projects/${encodeURIComponent(slug)}/comments/${encodeURIComponent(commentId)}/reopen`),
  projectCommentStill: (slug: string, commentId: string, kind: 'frame' | 'crop' = 'frame') =>
    apiUrl(`projects/${encodeURIComponent(slug)}/comments/${encodeURIComponent(commentId)}/still?kind=${kind}`),
  clipGeneration: (slug: string, clipId: string) =>
    apiUrl(`projects/${encodeURIComponent(slug)}/clips/${encodeURIComponent(clipId)}/generation`),
  sceneExportCamera: (slug: string, sceneId: string) =>
    apiUrl(`projects/${encodeURIComponent(slug)}/scenes/${encodeURIComponent(sceneId)}/export-camera`),
  projectLint: (slug: string) => apiUrl(`projects/${encodeURIComponent(slug)}/lint`),
  projectFrame: (slug: string, opts: { t?: number; aspect?: string } = {}) => {
    const qs = new URLSearchParams();
    if (opts.t !== undefined) qs.set('t', String(opts.t));
    if (opts.aspect) qs.set('aspect', opts.aspect);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return apiUrl(`projects/${encodeURIComponent(slug)}/frame${suffix}`);
  },
  projectRenderPreview: (slug: string) =>
    apiUrl(`projects/${encodeURIComponent(slug)}/render/preview`),
  projectManifest: (slug: string) => apiUrl(`projects/${encodeURIComponent(slug)}/manifest`),
  mediaUpload: (slug: string) => apiUrl(`projects/${encodeURIComponent(slug)}/media/upload`),
  mediaImport: (slug: string) => apiUrl(`projects/${encodeURIComponent(slug)}/media/import`),
  mediaImportInbox: (slug: string) => apiUrl(`projects/${encodeURIComponent(slug)}/media/import-inbox`),
  mediaProbe: (slug: string, mediaId: string) =>
    apiUrl(`projects/${encodeURIComponent(slug)}/media/${encodeURIComponent(mediaId)}/probe`),
  mediaStream: (slug: string, mediaId: string) =>
    apiUrl(`projects/${encodeURIComponent(slug)}/media/${encodeURIComponent(mediaId)}/stream`),
  mediaThumb: (slug: string, mediaId: string, opts?: { sprite?: boolean }) =>
    apiUrl(
      `projects/${encodeURIComponent(slug)}/media/${encodeURIComponent(mediaId)}/thumb${
        opts?.sprite ? '?sprite=1' : ''
      }`,
    ),
  mediaWaveform: (slug: string, mediaId: string) =>
    apiUrl(`projects/${encodeURIComponent(slug)}/media/${encodeURIComponent(mediaId)}/waveform`),
  scenes: (slug: string) => apiUrl(`projects/${encodeURIComponent(slug)}/scenes`),
  scenesRegister: (slug: string) =>
    apiUrl(`projects/${encodeURIComponent(slug)}/scenes/register`),
  sceneAsset: (slug: string, sceneId: string, assetPath: string) =>
    apiUrl(
      `projects/${encodeURIComponent(slug)}/scenes/${encodeURIComponent(sceneId)}/${assetPath.replace(/^\/+/, '')}`,
    ),
  captionsSrt: (slug: string, trackId: string) =>
    apiUrl(`projects/${encodeURIComponent(slug)}/captions/${encodeURIComponent(trackId)}.srt`),
  captionsImport: (slug: string) =>
    apiUrl(`projects/${encodeURIComponent(slug)}/captions/import`),
  overlayStarters: () => apiUrl('overlays/starters'),
  overlayCreate: (slug: string) =>
    apiUrl(`projects/${encodeURIComponent(slug)}/overlays/create`),
  overlayValidate: (slug: string) =>
    apiUrl(`projects/${encodeURIComponent(slug)}/overlays/validate`),
  overlayAsset: (slug: string, overlayId: string, assetPath: string) =>
    apiUrl(
      `projects/${encodeURIComponent(slug)}/overlays/${encodeURIComponent(overlayId)}/${assetPath.replace(/^\/+/, '')}`,
    ),
  slotsImport: (slug: string) =>
    apiUrl(`projects/${encodeURIComponent(slug)}/slots/import`),
  slotsQueue: (slug: string) =>
    apiUrl(`projects/${encodeURIComponent(slug)}/slots/queue`),
  roughCutExport: (slug: string) =>
    apiUrl(`projects/${encodeURIComponent(slug)}/rough-cut/export`),
  clipStatus: (slug: string, clipId: string) =>
    apiUrl(`projects/${encodeURIComponent(slug)}/clips/${encodeURIComponent(clipId)}/status`),
  projectExports: (slug: string) => apiUrl(`projects/${encodeURIComponent(slug)}/exports`),
  projectExportsBatch: (slug: string) => apiUrl(`projects/${encodeURIComponent(slug)}/exports/batch`),
  exports: () => apiUrl('exports'),
  exportJob: (jobId: string) => apiUrl(`exports/${encodeURIComponent(jobId)}`),
  exportLogs: (jobId: string) => apiUrl(`exports/${encodeURIComponent(jobId)}/logs`),
  exportCancel: (jobId: string) => apiUrl(`exports/${encodeURIComponent(jobId)}/cancel`),
  renderArtifact: (slug: string, filename: string) =>
    apiUrl(`projects/${encodeURIComponent(slug)}/renders/${encodeURIComponent(filename)}`),
} as const;

// ============================================================================
// Health & Error Contracts
// ============================================================================

export const ApiErrorResponseSchema = z.object({
  ok: z.literal(false),
  error: z.string(),
  code: z.string().optional(),
  details: z.unknown().optional(),
});
export type ApiErrorResponse = z.output<typeof ApiErrorResponseSchema>;

export const ToolAvailabilitySchema = z.object({
  available: z.boolean(),
  version: z.string().nullable().default(null),
});

export const BrowserAvailabilitySchema = z.object({
  available: z.boolean(),
  channel: z.string().nullable().default(null),
  executablePath: z.string().nullable().default(null),
});

export const HealthResponseSchema = z.object({
  ok: z.literal(true),
  appId: z.string().nullable().default(null),
  nodeVersion: z.string(),
  ffmpeg: ToolAvailabilitySchema,
  ffprobe: ToolAvailabilitySchema,
  browser: BrowserAvailabilitySchema,
  activeExportJobs: z.number().int().nonnegative(),
});
export type HealthResponse = z.output<typeof HealthResponseSchema>;

// ============================================================================
// Project CRUD, Library, Comments, Lint, Camera & Manifest Contracts
// ============================================================================

export const ProjectSummarySchema = z.object({
  slug: ProjectSlugSchema,
  title: z.string(),
  updatedAt: z.string(),
  durationSec: z.number().nonnegative(),
  aspectRatio: AspectRatioSchema,
  revision: z.number().int().nonnegative(),
  dir: z.string().optional(),
});
export type ProjectSummary = z.output<typeof ProjectSummarySchema>;

export const ListProjectsResponseSchema = z.object({
  projects: z.array(ProjectSummarySchema),
});
export type ListProjectsResponse = z.output<typeof ListProjectsResponseSchema>;

export const CreateProjectRequestSchema = z.object({
  slug: ProjectSlugSchema,
  title: z.string().min(1).max(160),
  description: z.string().max(2000).optional(),
  fps: FrameRateSchema.optional(),
  aspectRatio: AspectRatioSchema.optional(),
  theme: StudioThemeSchema.optional(),
});
export type CreateProjectRequest = z.output<typeof CreateProjectRequestSchema>;

export const SaveProjectRequestSchema = z.object({
  project: ProjectStateSchema,
  expectedRevision: z.number().int().nonnegative().optional(),
});
export type SaveProjectRequest = z.output<typeof SaveProjectRequestSchema>;

export const SaveProjectResponseSchema = z.object({
  ok: z.literal(true),
  revision: z.number().int().nonnegative(),
  updatedAt: z.string(),
  project: ProjectStateSchema,
});
export type SaveProjectResponse = z.output<typeof SaveProjectResponseSchema>;

export { LibraryItemSchema, LibraryItemUsageSchema };
export type LibraryItemUsage = z.output<typeof LibraryItemUsageSchema>;
export type LibraryItem = z.output<typeof LibraryItemSchema>;

export const CreateCommentRequestSchema = z.object({
  id: z.string().min(1).optional(),
  timeSec: z.number().nonnegative().default(0),
  aspectRatio: AspectRatioSchema.optional(),
  bbox: CommentBboxSchema.optional(),
  clipId: z.string().optional(),
  text: z.string().min(1),
  author: ActorSchema.optional(),
  frameBase64: z.string().optional(),
  cropBase64: z.string().optional(),
});
export type CreateCommentRequest = z.output<typeof CreateCommentRequestSchema>;

export const ReplyCommentRequestSchema = z.object({
  text: z.string().min(1),
  status: z.enum(['working', 'replied']).default('replied'),
  author: ActorSchema.optional(),
});
export type ReplyCommentRequest = z.output<typeof ReplyCommentRequestSchema>;

export const ResolveCommentRequestSchema = z.object({
  text: z.string().optional(),
  revision: z.number().int().nonnegative().optional(),
  author: ActorSchema.optional(),
});
export type ResolveCommentRequest = z.output<typeof ResolveCommentRequestSchema>;

export const ExportCameraRequestSchema = z.object({
  tIn: z.number().nonnegative().default(0),
  tOut: z.number().positive(),
  fps: z.number().positive().default(24),
  depth: z.boolean().default(false),
  normals: z.boolean().default(false),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
});
export type ExportCameraRequest = z.output<typeof ExportCameraRequestSchema>;

export const LintIssueSchema = z.object({
  code: z.string(),
  severity: z.enum(['error', 'warning', 'info']),
  message: z.string(),
  clipId: z.string().optional(),
  trackId: z.string().optional(),
  timeSec: z.number().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type LintIssue = z.output<typeof LintIssueSchema>;

export const LintReportSchema = z.object({
  ok: z.boolean(),
  projectSlug: ProjectSlugSchema,
  revision: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  warningCount: z.number().int().nonnegative(),
  issues: z.array(LintIssueSchema),
});
export type LintReport = z.output<typeof LintReportSchema>;

export const DeliveryManifestSceneRowSchema = z.object({
  clipId: z.string(),
  sceneId: z.string().nullable(),
  name: z.string(),
  startSec: z.number().nonnegative(),
  durationSec: z.number().positive(),
  appBuildRef: z.string().optional(),
  visibleCopy: z.array(z.string()).default([]),
});

export const DeliveryManifestGeneratedRowSchema = z.object({
  mediaId: z.string(),
  name: z.string(),
  relPath: z.string(),
  slot: z.string(),
  modelName: z.string(),
  modelLicense: z.string(),
  workflowRelPath: z.string().optional(),
  seed: z.number().int().optional(),
});

export const DeliveryManifestResponseSchema = z.object({
  projectSlug: ProjectSlugSchema,
  title: z.string(),
  generatedAt: z.string(),
  scenes: z.array(DeliveryManifestSceneRowSchema),
  captions: z.array(CaptionCueSchema),
  generatedAssets: z.array(DeliveryManifestGeneratedRowSchema),
});
export type DeliveryManifestResponse = z.output<typeof DeliveryManifestResponseSchema>;

// ============================================================================
// Media, Scenes, Captions & Clip Status API Contracts
// ============================================================================

export const MediaImportRequestSchema = z.object({
  sourcePath: z.string().min(1),
  name: z.string().min(1).optional(),
  kind: z.enum(['video', 'image', 'audio', 'generated']).optional(),
});
export type MediaImportRequest = z.output<typeof MediaImportRequestSchema>;

export const MediaUploadResponseSchema = z.object({
  ok: z.literal(true),
  asset: MediaAssetSchema,
});
export type MediaUploadResponse = z.output<typeof MediaUploadResponseSchema>;

export const MediaProbeResponseSchema = z.object({
  mediaId: z.string(),
  durationSec: z.number().nonnegative().nullable(),
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  fps: z.number().positive().nullable(),
  hasAudio: z.boolean(),
  codecVideo: z.string().nullable(),
  codecAudio: z.string().nullable(),
  sampleRate: z.number().int().positive().nullable(),
  channels: z.number().int().positive().nullable(),
  bitRate: z.number().int().nonnegative().nullable(),
});
export type MediaProbeResponse = z.output<typeof MediaProbeResponseSchema>;

export const WaveformPeaksResponseSchema = z.object({
  mediaId: z.string(),
  peaksPerSec: z.number().positive(),
  durationSec: z.number().nonnegative(),
  peaks: z.array(z.number().min(0).max(1)),
});
export type WaveformPeaksResponse = z.output<typeof WaveformPeaksResponseSchema>;

export const RegisterSceneRequestSchema = z.object({
  scene: SceneRegistrationSchema,
  autoInsertTrackId: z.string().optional(),
});
export type RegisterSceneRequest = z.output<typeof RegisterSceneRequestSchema>;

export const ImportCaptionsRequestSchema = z.object({
  trackId: z.string().min(1).default('cap_en'),
  language: z.string().min(2).default('en'),
  label: z.string().min(1).default('English'),
  content: z.string(),
  format: z.enum(['srt', 'vtt']).default('srt'),
});
export type ImportCaptionsRequest = z.output<typeof ImportCaptionsRequestSchema>;

export const ImportCaptionsResponseSchema = z.object({
  ok: z.literal(true),
  trackId: z.string(),
  cueCount: z.number().int().nonnegative(),
  cues: z.array(CaptionCueSchema),
});
export type ImportCaptionsResponse = z.output<typeof ImportCaptionsResponseSchema>;

export const ClipStatusPatchSchema = z.object({
  status: ClipStatusSchema.nullable(),
});
export type ClipStatusPatch = z.output<typeof ClipStatusPatchSchema>;

export const ClipStatusResponseSchema = z.object({
  ok: z.literal(true),
  projectSlug: ProjectSlugSchema,
  clipId: z.string().min(1),
  status: ClipStatusSchema.nullable(),
  revision: z.number().int().nonnegative(),
});
export type ClipStatusResponse = z.output<typeof ClipStatusResponseSchema>;

// ============================================================================
// Export API Contracts
// ============================================================================

export const CreateExportRequestSchema = z.object({
  preset: ExportPresetSchema,
  startSec: z.number().nonnegative().optional(),
  endSec: z.number().positive().optional(),
  fps: FrameRateSchema.optional(),
  theme: StudioThemeSchema.optional(),
  includeContactSheet: z.boolean().default(false),
  includePoster: z.boolean().default(false),
  posterTimeSec: z.number().nonnegative().optional(),
  concurrency: z.number().int().min(1).max(4).default(2),
});
export type CreateExportRequest = z.output<typeof CreateExportRequestSchema>;

export const CreateExportResponseSchema = z.object({
  ok: z.literal(true),
  jobId: z.string().min(1),
  status: z.literal('queued'),
  job: ExportJobSchema,
});
export type CreateExportResponse = z.output<typeof CreateExportResponseSchema>;

export const ListExportsResponseSchema = z.object({
  jobs: z.array(ExportJobSchema),
});
export type ListExportsResponse = z.output<typeof ListExportsResponseSchema>;

export const ExportLogsResponseSchema = z.object({
  jobId: z.string(),
  logs: z.array(z.string()),
});
export type ExportLogsResponse = z.output<typeof ExportLogsResponseSchema>;

// ============================================================================
// Server-Sent Events (/api/events) & Domios Bridge State Contracts
// ============================================================================

export const StudioSseEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('project_saved'),
    projectSlug: ProjectSlugSchema,
    revision: z.number().int().nonnegative(),
    updatedAt: z.string(),
  }),
  z.object({
    type: z.literal('ops_applied'),
    projectSlug: ProjectSlugSchema,
    revision: z.number().int().nonnegative(),
    actor: ActorSchema,
    changedClipIds: z.array(z.string()),
    entry: ChangeLogEntrySchema,
  }),
  z.object({
    type: z.literal('project_summary'),
    projects: z.array(ProjectSummarySchema),
  }),
  z.object({
    type: z.literal('comment_updated'),
    projectSlug: ProjectSlugSchema,
    comment: RegionCommentSchema,
  }),
  z.object({
    type: z.literal('generation_updated'),
    projectSlug: ProjectSlugSchema,
    clipId: z.string(),
    generation: GenerationSchema,
  }),
  z.object({
    type: z.literal('lease_updated'),
    projectSlug: ProjectSlugSchema,
    lease: EditLeaseSchema.nullable(),
  }),
  z.object({
    type: z.literal('media_ready'),
    projectSlug: ProjectSlugSchema,
    asset: MediaAssetSchema,
  }),
  z.object({
    type: z.literal('media_imported'),
    projectSlug: ProjectSlugSchema,
    asset: MediaAssetSchema,
    actor: ActorSchema.optional(),
    duplicate: z.boolean().optional(),
    entry: ChangeLogEntrySchema.optional(),
  }),
  z.object({
    type: z.literal('scene_registered'),
    projectSlug: ProjectSlugSchema,
    asset: MediaAssetSchema,
  }),
  z.object({
    type: z.literal('timeline_synced'),
    projectSlug: ProjectSlugSchema,
    revision: z.number().int().nonnegative(),
    op: z.string(),
    timeSec: z.number().nonnegative().optional(),
    clipId: z.string().optional(),
    status: ClipStatusSchema.nullable().optional(),
  }),
  z.object({
    type: z.literal('export_progress'),
    job: ExportJobSchema,
  }),
  z.object({
    type: z.literal('export_complete'),
    job: ExportJobSchema,
  }),
  z.object({
    type: z.literal('export_failed'),
    job: ExportJobSchema,
  }),
]);
export type StudioSseEvent = z.output<typeof StudioSseEventSchema>;

export const DomiosStudioStateSnapshotSchema = z.object({
  schema: z.literal(STUDIO_STATE_SCHEMA_VERSION).default(STUDIO_STATE_SCHEMA_VERSION),
  projectSlug: z.string().nullable(),
  theme: StudioThemeSchema,
  playheadSec: z.number().nonnegative(),
  durationSec: z.number().nonnegative(),
  playing: z.boolean(),
  aspectRatio: AspectRatioSchema,
  selectedClipIds: z.array(z.string()),
  trackCount: z.number().int().nonnegative(),
  sceneCount: z.number().int().nonnegative(),
  activeExportJobId: z.string().nullable(),
  activeExportProgress: z.number().min(0).max(1).nullable(),
});
export type DomiosStudioStateSnapshot = z.output<typeof DomiosStudioStateSnapshotSchema>;

export const DomiosControlCommandSchema = z.discriminatedUnion('cmd', [
  z.object({ cmd: z.literal('open_project'), slug: ProjectSlugSchema }),
  z.object({ cmd: z.literal('seek'), timeSec: z.number().nonnegative() }),
  z.object({ cmd: z.literal('start_export'), preset: ExportPresetSchema }),
  z.object({ cmd: z.literal('set_theme'), theme: StudioThemeSchema }),
]);
export type DomiosControlCommand = z.output<typeof DomiosControlCommandSchema>;
