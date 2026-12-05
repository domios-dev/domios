import { z } from 'zod';
import {
  ASPECT_RATIO_DIMENSIONS,
  ActorSchema,
  type AspectRatio,
  AspectRatioSchema,
  BeatGridSchema,
  BlendRegionSchema,
  CaptionCueSchema,
  CaptionsStateSchema,
  ChangeLogEntrySchema,
  ClayRevealSchema,
  ClipStatusSchema,
  ClipTakeSchema,
  CommentBboxSchema,
  EditLeaseSchema,
  type FrameRate,
  FrameRateSchema,
  GenerationGpuSchema,
  GenerationMachineSchema,
  GenerationStatusSchema,
  MediaAssetSchema,
  MusicLockSchema,
  MusicLockStateSchema,
  PROJECT_SCHEMA_VERSION,
  ProjectSlugSchema,
  RegionCommentSchema,
  SceneKindSchema,
  SceneParamDefSchema,
  type SourceTransportKind,
  SourceTransportKindSchema,
  SourceTransportSchema,
  type StudioTheme,
  StudioThemeSchema,
  TimelineClipSchema,
  TimelineMarkerSchema,
  TimelineStateSchema,
} from './schema-project';

// ============================================================================
// Export Jobs
// ============================================================================

const RawExportPresetSchema = z.enum([
  'hero_16x9_master',
  'youtube_16x9_4k',
  'hero_16x9_share',
  'short_9x16_cut',
  'instagram_4x5_feed',
  'square_1x1',
  'threads_9x16',
  'silent_gif_loop',
  'poster_png',
  'contact_sheet_png',
  'preview_540p',
  'rough_cut',
]);

export const ExportPresetSchema = z.preprocess((val) => {
  if (val === '16x9-master' || val === 'youtube' || val === 'youtube_16x9_1080p') return 'hero_16x9_master';
  if (val === '16x9-4k' || val === 'youtube-4k' || val === '4k') return 'youtube_16x9_4k';
  if (val === '16x9-share') return 'hero_16x9_share';
  if (val === '9x16-cut' || val === 'reels' || val === 'reels_9x16' || val === 'shorts' || val === 'tiktok') return 'short_9x16_cut';
  if (val === 'threads') return 'threads_9x16';
  if (val === '4x5-feed' || val === 'feed_4x5' || val === 'ig-feed' || val === 'reply_4x5') return 'instagram_4x5_feed';
  if (val === 'square' || val === '1x1') return 'square_1x1';
  if (val === 'preview') return 'preview_540p';
  return val;
}, RawExportPresetSchema);
export type ExportPreset = z.output<typeof ExportPresetSchema>;

export const DestinationSafeZoneSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  aspect: AspectRatioSchema,
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  targetLufs: z.number().finite(),
  truePeakDbtp: z.number().finite(),
  topPx: z.number().nonnegative(),
  bottomPx: z.number().nonnegative(),
  leftPx: z.number().nonnegative(),
  rightPx: z.number().nonnegative(),
  innerRect: z
    .object({
      x: z.number().nonnegative(),
      y: z.number().nonnegative(),
      width: z.number().positive(),
      height: z.number().positive(),
      label: z.string().optional(),
    })
    .optional(),
});
export type DestinationSafeZone = z.output<typeof DestinationSafeZoneSchema>;

export const DESTINATION_SAFE_ZONES: Record<string, DestinationSafeZone> = {
  hero_16x9_master: {
    id: 'hero_16x9_master',
    label: 'YouTube 16:9 1080p',
    aspect: '16:9',
    width: 1920,
    height: 1080,
    targetLufs: -14,
    truePeakDbtp: -1,
    topPx: 54,
    bottomPx: 108,
    leftPx: 96,
    rightPx: 96,
  },
  youtube_16x9_4k: {
    id: 'youtube_16x9_4k',
    label: 'YouTube 16:9 4K',
    aspect: '16:9',
    width: 3840,
    height: 2160,
    targetLufs: -14,
    truePeakDbtp: -1,
    topPx: 108,
    bottomPx: 216,
    leftPx: 192,
    rightPx: 192,
  },
  short_9x16_cut: {
    id: 'short_9x16_cut',
    label: 'Shorts / Reels / TikTok 9:16',
    aspect: '9:16',
    width: 1080,
    height: 1920,
    targetLufs: -14,
    truePeakDbtp: -1,
    topPx: 285,
    bottomPx: 285,
    leftPx: 54,
    rightPx: 150,
    innerRect: {
      x: 0,
      y: 285,
      width: 1080,
      height: 1350,
      label: 'Centered 4:5 (y=285..1635)',
    },
  },
  instagram_4x5_feed: {
    id: 'instagram_4x5_feed',
    label: 'Instagram 4:5 Feed',
    aspect: '4:5',
    width: 1080,
    height: 1350,
    targetLufs: -16,
    truePeakDbtp: -1,
    topPx: 80,
    bottomPx: 110,
    leftPx: 54,
    rightPx: 54,
  },
  square_1x1: {
    id: 'square_1x1',
    label: 'Square 1:1',
    aspect: '1:1',
    width: 1080,
    height: 1080,
    targetLufs: -14,
    truePeakDbtp: -1,
    topPx: 64,
    bottomPx: 86,
    leftPx: 54,
    rightPx: 54,
  },
  threads_9x16: {
    id: 'threads_9x16',
    label: 'Threads 9:16 (Centered 4:5 Safe Zone)',
    aspect: '9:16',
    width: 1080,
    height: 1920,
    targetLufs: -14,
    truePeakDbtp: -1,
    topPx: 285,
    bottomPx: 285,
    leftPx: 54,
    rightPx: 54,
    innerRect: {
      x: 0,
      y: 285,
      width: 1080,
      height: 1350,
      label: 'Centered 4:5 Safe Zone (y=285..1635)',
    },
  },
};

export const AudioVerificationSchema = z.object({
  ok: z.boolean(),
  hasAudio: z.boolean().default(true),
  nonSilent: z.boolean().default(true),
  driftSec: z.number().nonnegative().optional(),
  targetLufs: z.number().finite().optional(),
  lufs: z.number().finite().nullable(),
  truePeak: z.number().finite().nullable(),
  summary: z.string().min(1),
});
export type AudioVerification = z.output<typeof AudioVerificationSchema>;

export const ExportJobStatusSchema = z.enum([
  'queued',
  'capturing',
  'encoding',
  'muxing',
  'completed',
  'failed',
  'cancelled',
]);
export type ExportJobStatus = z.infer<typeof ExportJobStatusSchema>;

export const RenderCategorySchema = z.enum(['render', 'preview']);
export type RenderCategory = z.infer<typeof RenderCategorySchema>;

export const ExportOutputSchema = z.object({
  kind: z.enum(['video', 'captions_srt', 'poster', 'contact_sheet', 'manifest', 'finish_json', 'gif']),
  filename: z.string().min(1),
  relPath: z.string().min(1),
  absPath: z.string().optional(),
  url: z.string().optional(),
  sizeBytes: z.number().int().nonnegative(),
  mimeType: z.string().min(1),
  under25Mb: z.boolean().optional(),
  renderCategory: RenderCategorySchema.optional(),
});
export type ExportOutput = z.output<typeof ExportOutputSchema>;

export const ExportJobSchema = z.object({
  jobId: z.string().min(1),
  projectSlug: ProjectSlugSchema,
  projectTitle: z.string().optional(),
  projectRevision: z.number().int().nonnegative().optional(),
  preset: ExportPresetSchema,
  renderCategory: RenderCategorySchema.optional(),
  destinationId: z.string().optional(),
  destinationName: z.string().optional(),
  aspect: AspectRatioSchema.optional(),
  durationSec: z.number().nonnegative().optional(),
  status: ExportJobStatusSchema,
  phase: z.string().default('queued'),
  progressPct: z.number().min(0).max(100).default(0),
  etaSeconds: z.number().nonnegative().nullable().default(null),
  frame: z.number().int().nonnegative().optional(),
  totalFrames: z.number().int().positive().optional(),
  fps: z.number().nonnegative().optional(),
  theme: StudioThemeSchema.optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  musicLockState: MusicLockStateSchema.optional(),
  musicLockTrack: z.string().nullable().optional(),
  posterUrl: z.string().optional(),
  absPath: z.string().optional(),
  relPath: z.string().optional(),
  rendersDirAbsPath: z.string().optional(),
  exportedAt: z.string().optional(),
  logs: z.array(z.string()).default([]),
  outputs: z.array(ExportOutputSchema).default([]),
  under25MbCompliant: z.boolean().optional(),
  audioVerified: AudioVerificationSchema.optional(),
  error: z.string().optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  completedAt: z.string().optional(),
});
export type ExportJob = z.output<typeof ExportJobSchema>;

// ============================================================================
// Portable Project State (projects/<slug>/project.json)
// ============================================================================

export const CanvasConfigSchema = z.object({
  width: z.number().int().positive().default(1920),
  height: z.number().int().positive().default(1080),
  aspectRatio: AspectRatioSchema.default('16:9'),
  backgroundColor: z.string().default('#0b0f17'),
});
export type CanvasConfig = z.output<typeof CanvasConfigSchema>;

export const ContainerTagsSchema = z.object({
  title: z.string().default(''),
  creator: z.string().default(''),
  year: z.string().default(''),
  copyright: z.string().default(''),
});
export type ContainerTags = z.output<typeof ContainerTagsSchema>;

export const FrameIndexingSchema = z.object({
  sequenceIndexBase: z.number().int().nonnegative().default(1),
  keyframeIndexBase: z.number().int().nonnegative().default(0),
});
export type FrameIndexing = z.output<typeof FrameIndexingSchema>;

export const ProjectMetadataSchema = z.object({
  slug: ProjectSlugSchema,
  title: z.string().min(1),
  description: z.string().default(''),
  revision: z.number().int().nonnegative().default(0),
  fps: FrameRateSchema.default(30),
  canvas: CanvasConfigSchema.default({
    width: 1920,
    height: 1080,
    aspectRatio: '16:9',
    backgroundColor: '#0b0f17',
  }),
  durationSec: z.number().nonnegative().default(60),
  theme: StudioThemeSchema.default('dark'),
  frameIndexing: FrameIndexingSchema.optional(),
  containerTags: ContainerTagsSchema.default({
    title: '',
    creator: '',
    year: '',
    copyright: '',
  }),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type ProjectMetadata = z.output<typeof ProjectMetadataSchema>;

// ============================================================================
// Studio Config (studio.config.json) & Model-Agnostic Engine Adapter Manifests
// ============================================================================

export const STUDIO_CONFIG_SCHEMA_VERSION = 'video-studio.config/1' as const;

export const SecretRefSchema = z
  .string()
  .regex(/^Uses secret [A-Za-z0-9_.-]+$/, 'Secret references must follow "Uses secret <NAME>"');

export const StudioProjectConfigSchema = z.object({
  root: z.string().min(1).optional(),
  defaultFps: FrameRateSchema.default(30),
  defaultDestination: z.string().min(1).default('youtube_16x9_1080p'),
  musicLockFileName: z.string().min(1).default('music.lock'),
  sequenceIndexBase: z.number().int().nonnegative().default(1),
  keyframeIndexBase: z.number().int().nonnegative().default(0),
  defaultCreator: z.string().optional(),
  defaultCopyright: z.string().optional(),
});
export type StudioProjectConfig = z.output<typeof StudioProjectConfigSchema>;

export const LibraryConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  root: z.string().min(1),
  readOnly: z.boolean().default(true),
  importMode: z.enum(['copy', 'reference']).default('copy'),
});
export type LibraryConfig = z.output<typeof LibraryConfigSchema>;

export const RenderNodeStatusSchema = z.enum(['online', 'busy', 'offline', 'not_tested']);
export type RenderNodeStatus = z.infer<typeof RenderNodeStatusSchema>;

export const RenderNodeConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  address: z.string().min(1),
  transportKind: SourceTransportKindSchema.default('http'),
  engines: z.array(z.string().min(1)).default([]),
  concurrency: z.number().int().positive().default(1),
  gpuLabel: z.string().min(1).optional(),
  status: RenderNodeStatusSchema.default('not_tested'),
  authSecretRef: SecretRefSchema.optional(),
});
export type RenderNodeConfig = Omit<z.output<typeof RenderNodeConfigSchema>, 'transportKind'> & {
  transportKind?: SourceTransportKind;
};

export const LibraryItemUsageSchema = z.object({
  clipId: z.string(),
  clipName: z.string(),
  trackId: z.string(),
  trackName: z.string(),
  startSec: z.number().nonnegative(),
  endSec: z.number().nonnegative(),
});
export type LibraryItemUsage = z.output<typeof LibraryItemUsageSchema>;

export const LibraryItemSchema = z.object({
  id: z.string(),
  kind: z.enum(['image', 'video', 'audio', 'scene', 'generated', 'reference', 'render']),
  name: z.string(),
  relPath: z.string(),
  absPath: z.string().optional(),
  rendersDirAbsPath: z.string().optional(),
  role: z.string().optional(),
  mimeType: z.string().optional(),
  sha256: z.string().optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  durationSec: z.number().nonnegative().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  fps: z.number().positive().optional(),
  aspect: AspectRatioSchema.optional(),
  renderCategory: RenderCategorySchema.optional(),
  destinationId: z.string().optional(),
  destinationName: z.string().optional(),
  preset: z.string().optional(),
  projectSlug: z.string().optional(),
  projectTitle: z.string().optional(),
  projectRevision: z.number().int().nonnegative().optional(),
  exportedAt: z.string().optional(),
  musicLockState: MusicLockStateSchema.optional(),
  sceneId: z.string().optional(),
  thumbUrl: z.string().optional(),
  posterUrl: z.string().optional(),
  sourceTransport: SourceTransportSchema.optional(),
  takes: z.array(ClipTakeSchema).optional(),
  addedAt: z.string(),
  usages: z.array(LibraryItemUsageSchema),
});
export type LibraryItem = z.output<typeof LibraryItemSchema>;

export const LibraryQueryKindSchema = z.enum([
  'all',
  'image',
  'video',
  'audio',
  'scene',
  'generated',
  'reference',
  'render',
  'preview',
]);
export type LibraryQueryKind = z.infer<typeof LibraryQueryKindSchema>;

export const LibraryRenderItemSchema = LibraryItemSchema.extend({
  kind: z.enum(['render', 'preview']),
  renderCategory: RenderCategorySchema,
});
export type LibraryRenderItem = z.output<typeof LibraryRenderItemSchema>;

export const GateConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  stage: z.string().min(1),
  verdictWords: z.array(z.string().min(1)).min(1).default(['Pass', 'Fail']),
  blocks: z.enum(['queue', 'export', 'none']).default('none'),
});
export type GateConfig = z.output<typeof GateConfigSchema>;

export const DestinationTemplateConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  presetKey: ExportPresetSchema.optional(),
  aspect: AspectRatioSchema,
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  fps: FrameRateSchema.default(30),
  targetLufs: z.number().finite().default(-14),
  lufsTarget: z.number().finite().optional(),
  truePeakDbtp: z.number().finite().default(-1),
  scaleFilter: z.enum(['lanczos', 'bicubic', 'bilinear']).default('lanczos'),
  framingMode: z.enum(['cover', 'contain', 'blurred_fill', 'crop']).default('cover'),
  blurredFill: z.boolean().default(false),
  includeGuidePasses: z.boolean().default(false),
  includeReveal: z.boolean().default(false),
  writeFinishJson: z.boolean().default(false),
  softSubtitles: z.boolean().default(false),
  safeAreaTemplate: z.string().optional(),
  safeZone: z
    .object({
      topPx: z.number().nonnegative(),
      bottomPx: z.number().nonnegative(),
      leftPx: z.number().nonnegative(),
      rightPx: z.number().nonnegative(),
      centered4x5: z.boolean().optional(),
    })
    .optional(),
  template: z.boolean().default(false),
  isTemplate: z.boolean().optional(),
});
export type DestinationTemplateConfig = z.output<typeof DestinationTemplateConfigSchema>;

export const DeliveryTargetConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  plugin: z.string().min(1),
  verifyAudio: z.boolean().default(true),
  verifyLoudness: z.boolean().default(true),
  authSecretRef: SecretRefSchema.optional(),
});
export type DeliveryTargetConfig = z.output<typeof DeliveryTargetConfigSchema>;

export const ImportAdapterConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  kind: z.enum(['sequence', 'run-folder']),
  patterns: z.array(z.string().min(1)).default([]),
  passNames: z.array(z.string().min(1)).default([]),
  numberingBase: z.number().int().nonnegative().default(1),
  cameraFile: z.string().optional(),
  beatGridFile: z.string().optional(),
});
export type ImportAdapterConfig = z.output<typeof ImportAdapterConfigSchema>;

export const SlotExtraFieldConfigSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  type: z.enum(['text', 'number', 'bool', 'enum']).default('text'),
  options: z.array(z.string().min(1)).optional(),
  default: z.unknown().optional(),
  description: z.string().optional(),
});
export type SlotExtraFieldConfig = z.output<typeof SlotExtraFieldConfigSchema>;

export const StudioConfigSchema = z.object({
  schemaVersion: z.literal(STUDIO_CONFIG_SCHEMA_VERSION).default(STUDIO_CONFIG_SCHEMA_VERSION),
  project: StudioProjectConfigSchema.default({
    defaultFps: 30,
    defaultDestination: 'youtube_16x9_1080p',
    musicLockFileName: 'music.lock',
    sequenceIndexBase: 1,
    keyframeIndexBase: 0,
  }),
  libraries: z.array(LibraryConfigSchema).default([]),
  renderNodes: z.array(RenderNodeConfigSchema).default([]),
  gates: z.array(GateConfigSchema).default([]),
  slotGates: z.array(GateConfigSchema).default([]),
  slotExtraFields: z.array(SlotExtraFieldConfigSchema).default([]),
  destinations: z.array(DestinationTemplateConfigSchema).default([]),
  deliveryTargets: z.array(DeliveryTargetConfigSchema).default([]),
  importAdapters: z.array(ImportAdapterConfigSchema).default([]),
});
export type StudioConfig = z.output<typeof StudioConfigSchema>;

export const EngineInputSlotKindSchema = z.enum([
  'reference_image',
  'structure_video',
  'keyframes',
  'prompt_block',
  'audio',
]);
export type EngineInputSlotKind = z.infer<typeof EngineInputSlotKindSchema>;

export const EngineInputSlotSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).optional(),
  kind: EngineInputSlotKindSchema,
  role: z.string().min(1),
  cardinality: z.enum(['single', 'multiple']).default('single'),
  required: z.boolean().default(false),
  accept: z.array(z.string().min(1)).optional(),
  description: z.string().optional(),
});
export type EngineInputSlot = z.output<typeof EngineInputSlotSchema>;

export const EngineParameterSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1).optional(),
  type: z.enum(['number', 'integer', 'string', 'boolean', 'enum']),
  default: z.unknown(),
  min: z.number().finite().optional(),
  max: z.number().finite().optional(),
  step: z.number().positive().optional(),
  unit: z.string().optional(),
  options: z.array(z.string().min(1)).optional(),
  description: z.string().optional(),
});
export type EngineParameter = z.output<typeof EngineParameterSchema>;

export const EngineOutputsSchema = z.object({
  kind: z.enum(['video', 'image', 'audio', 'sequence']),
  mimeTypes: z.array(z.string().min(1)).optional(),
  filenamePattern: z.string().optional(),
});
export type EngineOutputs = z.output<typeof EngineOutputsSchema>;

export const EngineCapabilitiesSchema = z.object({
  progress: z.boolean().default(false),
  eta: z.boolean().default(false),
  thumbnail: z.boolean().default(false),
  liveThumbnail: z.boolean().optional(),
  cancel: z.boolean().default(false),
});
export type EngineCapabilities = z.output<typeof EngineCapabilitiesSchema>;

export const EngineTransportSchema = z.object({
  kind: z.enum(['comfyui-workflow', 'http-job-queue', 'custom']),
  workflowTemplatePath: z.string().optional(),
  submitPath: z.string().optional(),
  statusPath: z.string().optional(),
  cancelPath: z.string().optional(),
  resultPath: z.string().optional(),
  pollIntervalMs: z.number().int().positive().default(1500),
  authSecretRef: SecretRefSchema.optional(),
  fieldMappings: z.record(z.string(), z.unknown()).optional(),
});
export type EngineTransport = z.output<typeof EngineTransportSchema>;

export const EngineRecipeSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  params: z.record(z.string(), z.unknown()).default({}),
  inputDefaults: z.record(z.string(), z.unknown()).optional(),
});
export type EngineRecipe = z.output<typeof EngineRecipeSchema>;

export const EngineAdapterManifestSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, 'Engine id must match ^[a-z0-9][a-z0-9_-]{0,63}$'),
  name: z.string().min(1).max(120),
  version: z.string().min(1),
  description: z.string().optional(),
  inputs: z.array(EngineInputSlotSchema).min(1),
  parameters: z.array(EngineParameterSchema).default([]),
  outputs: EngineOutputsSchema,
  capabilities: EngineCapabilitiesSchema.default({
    progress: false,
    eta: false,
    thumbnail: false,
    cancel: false,
  }),
  transport: EngineTransportSchema,
  recipes: z.array(EngineRecipeSchema).default([]),
});
export type EngineAdapterManifest = z.output<typeof EngineAdapterManifestSchema>;

export const ProjectStateSchema = z
  .object({
    schemaVersion: z.literal(PROJECT_SCHEMA_VERSION).default(PROJECT_SCHEMA_VERSION),
    metadata: ProjectMetadataSchema,
    mediaBin: z.array(MediaAssetSchema).default([]),
    timeline: TimelineStateSchema,
    captions: CaptionsStateSchema.default({ activeTrackId: null, tracks: [] }),
    markers: z.array(TimelineMarkerSchema).optional(),
    comments: z.array(RegionCommentSchema).optional(),
    changeLog: z.array(ChangeLogEntrySchema).optional(),
    blendRegions: z.array(BlendRegionSchema).optional(),
    musicLock: MusicLockSchema.nullable().optional(),
    beatGrid: BeatGridSchema.nullable().optional(),
    reveal: ClayRevealSchema.nullable().optional(),
    generationQueue: z.array(z.string()).optional(),
    lease: EditLeaseSchema.nullable().optional(),
    ownerCutTimestamps: z.record(z.string(), z.number()).optional(),
  })
  .strip();
export type ProjectState = z.output<typeof ProjectStateSchema>;

// ============================================================================
// Domios Open-Handle Payloads (domios.app/1)
// ============================================================================

export const OPEN_HANDLE_NAMES = [
  'render_progress',
  'scene_register',
  'timeline_sync',
  'region_feedback',
  'generation',
  'open_project',
] as const;
export type OpenHandleName = (typeof OPEN_HANDLE_NAMES)[number];

export const RenderProgressPayloadSchema = z.object({
  projectSlug: ProjectSlugSchema,
  jobId: z.string().min(1),
  preset: ExportPresetSchema,
  status: ExportJobStatusSchema,
  phase: z.string().optional(),
  frame: z.number().int().nonnegative().optional(),
  totalFrames: z.number().int().positive().optional(),
  progress: z.number().min(0).max(1).optional(),
  progressPct: z.number().min(0).max(100).optional(),
  fps: z.number().nonnegative().optional(),
  etaSec: z.number().nonnegative().optional(),
  etaSeconds: z.number().nonnegative().optional(),
  outputPath: z.string().optional(),
  outputBytes: z.number().int().nonnegative().optional(),
  srtPath: z.string().optional(),
  error: z.string().optional(),
});
export type RenderProgressPayload = z.output<typeof RenderProgressPayloadSchema>;

export const SceneRegistrationSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  name: z.string().min(1).max(120),
  kind: SceneKindSchema,
  entry: z.string().min(1),
  durationSec: z.number().positive(),
  fps: FrameRateSchema.default(30),
  supportsAspectRatios: z.array(AspectRatioSchema).default(['16:9']),
  supportsThemes: z.array(StudioThemeSchema).default(['dark', 'light']),
  appBuildRef: z.string().optional(),
  defaultProps: z.record(z.string(), z.unknown()).optional(),
  paramSchema: z.record(z.string(), SceneParamDefSchema).optional(),
  posterPath: z.string().optional(),
});
export type SceneRegistration = z.output<typeof SceneRegistrationSchema>;

export const SceneRegisterPayloadSchema = z.object({
  projectSlug: ProjectSlugSchema,
  scene: SceneRegistrationSchema,
  autoInsertTrackId: z.string().optional(),
});
export type SceneRegisterPayload = z.output<typeof SceneRegisterPayloadSchema>;

export const TimelineSyncPayloadSchema = z
  .object({
    projectSlug: ProjectSlugSchema,
    op: z.enum([
      'seek',
      'add_clip',
      'update_clip',
      'remove_clip',
      'split_clip',
      'set_clip_status',
      'upsert_captions',
      'replace_cut_list',
    ]),
    timeSec: z.number().nonnegative().optional(),
    clip: TimelineClipSchema.optional(),
    clipId: z.string().optional(),
    status: ClipStatusSchema.nullable().optional(),
    splitAtSec: z.number().nonnegative().optional(),
    captions: z.array(CaptionCueSchema).optional(),
    clips: z.array(TimelineClipSchema).optional(),
    baseRevision: z.number().int().nonnegative().optional(),
  })
  .superRefine((val, ctx) => {
    if (val.op === 'set_clip_status') {
      if (!val.clipId || val.clipId.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "timeline_sync 'set_clip_status' requires 'clipId'",
          path: ['clipId'],
        });
      }
      if (val.status === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "timeline_sync 'set_clip_status' requires 'status' (in_progress | in_review | done | null)",
          path: ['status'],
        });
      }
    }
  });
export type TimelineSyncPayload = z.output<typeof TimelineSyncPayloadSchema>;

export const RegionFeedbackPayloadSchema = z.object({
  projectSlug: ProjectSlugSchema.optional(),
  action: z.enum(['create', 'reply', 'resolve', 'reopen']).default('create'),
  commentId: z.string().optional(),
  id: z.string().optional(),
  timeSec: z.number().nonnegative().optional(),
  aspectRatio: AspectRatioSchema.optional(),
  bbox: CommentBboxSchema.optional(),
  clipId: z.string().optional(),
  text: z.string().optional(),
  status: z.enum(['open', 'working', 'replied', 'resolved']).optional(),
  revision: z.number().int().nonnegative().optional(),
  author: ActorSchema.optional(),
});
export type RegionFeedbackPayload = z.output<typeof RegionFeedbackPayloadSchema>;

export const GenerationHandlePayloadSchema = z.object({
  projectSlug: ProjectSlugSchema.optional(),
  action: z
    .enum(['add', 'update', 'progress', 'liveThumbnail', 'complete', 'completed', 'fail', 'failed'])
    .default('update'),
  type: z.enum(['add', 'update', 'progress', 'liveThumbnail', 'complete', 'completed', 'fail', 'failed']).optional(),
  clipId: z.string().optional(),
  generationId: z.string().optional(),
  name: z.string().optional(),
  trackId: z.string().optional(),
  startSec: z.number().nonnegative().optional(),
  durationSec: z.number().positive().optional(),
  engineId: z.string().optional(),
  generator: z.string().optional(),
  model: z.string().optional(),
  workflow: z.string().optional(),
  status: GenerationStatusSchema.optional(),
  nodeId: z.string().min(1).optional(),
  nodeName: z.string().min(1).optional(),
  gpuLabel: z.string().min(1).optional(),
  machine: GenerationMachineSchema.optional(),
  gpu: GenerationGpuSchema.optional(),
  queuePosition: z.number().int().nonnegative().optional(),
  progress: z.number().min(0).max(100).optional(),
  eta: z.union([z.number().nonnegative(), z.string()]).optional(),
  thumbPath: z.string().optional(),
  liveThumbnail: z.string().optional(),
  mediaId: z.string().optional(),
  mediaPath: z.string().optional(),
  agentTab: z.string().optional(),
  label: z.string().optional(),
  sourceTransport: SourceTransportSchema.optional(),
  reason: z.string().optional(),
});
export type GenerationHandlePayload = z.output<typeof GenerationHandlePayloadSchema>;

export const OpenProjectPayloadSchema = z.object({
  project: ProjectSlugSchema.optional(),
  projectSlug: ProjectSlugSchema.optional(),
  slug: ProjectSlugSchema.optional(),
  clipId: z.string().min(1).optional(),
  shotId: z.string().min(1).optional(),
  timeSec: z.number().nonnegative().optional(),
});
export type OpenProjectPayload = z.output<typeof OpenProjectPayloadSchema>;

export const OpenHandlePayloadSchema = z.discriminatedUnion('handle', [
  z.object({ handle: z.literal('render_progress'), payload: RenderProgressPayloadSchema }),
  z.object({ handle: z.literal('scene_register'), payload: SceneRegisterPayloadSchema }),
  z.object({ handle: z.literal('timeline_sync'), payload: TimelineSyncPayloadSchema }),
  z.object({ handle: z.literal('region_feedback'), payload: RegionFeedbackPayloadSchema }),
  z.object({ handle: z.literal('generation'), payload: GenerationHandlePayloadSchema }),
  z.object({ handle: z.literal('open_project'), payload: OpenProjectPayloadSchema }),
]);
export type OpenHandlePayload = z.output<typeof OpenHandlePayloadSchema>;

export function validateOpenHandlePayload(
  handle: OpenHandleName,
  rawPayload: unknown,
): OpenHandlePayload {
  return OpenHandlePayloadSchema.parse({ handle, payload: rawPayload });
}

export function safeParseProjectState(raw: unknown) {
  return ProjectStateSchema.safeParse(raw);
}

export function createEmptyProjectState(params: {
  slug: string;
  title: string;
  description?: string;
  fps?: FrameRate;
  aspectRatio?: AspectRatio;
  theme?: StudioTheme;
  nowIso?: string;
}): ProjectState {
  const now = params.nowIso ?? new Date().toISOString();
  const aspectRatio = params.aspectRatio ?? '16:9';
  const dimensions = ASPECT_RATIO_DIMENSIONS[aspectRatio];

  return ProjectStateSchema.parse({
    schemaVersion: PROJECT_SCHEMA_VERSION,
    metadata: {
      slug: params.slug,
      title: params.title,
      description: params.description ?? '',
      revision: 0,
      fps: params.fps ?? 30,
      canvas: {
        width: dimensions.width,
        height: dimensions.height,
        aspectRatio,
        backgroundColor: '#0b0f17',
      },
      durationSec: 60,
      theme: params.theme ?? 'dark',
      containerTags: {
        title: params.title,
        creator: '',
        year: now.slice(0, 4),
        copyright: '',
      },
      createdAt: now,
      updatedAt: now,
    },
    mediaBin: [],
    timeline: {
      snapEnabled: true,
      snapThresholdPx: 8,
      snapThresholdSec: 0.15,
      rippleEnabled: false,
      zoomPxPerSec: 80,
      tracks: [
        { id: 'trk_scene3d_1', kind: 'scene3d', name: '3D / HTML Scenes', order: 0, visible: true, muted: false, solo: false, locked: false, heightPx: 68 },
        { id: 'trk_video_1', kind: 'video', name: 'Main Video', order: 1, visible: true, muted: false, solo: false, locked: false, heightPx: 68 },
        { id: 'trk_overlay_1', kind: 'overlay', name: 'Overlays & Titles', order: 2, visible: true, muted: false, solo: false, locked: false, heightPx: 56 },
        { id: 'trk_caption_1', kind: 'caption', name: 'Captions', order: 3, visible: true, muted: false, solo: false, locked: false, heightPx: 48 },
        { id: 'trk_audio_1', kind: 'audio', name: 'Music & Voiceover', order: 4, visible: true, muted: false, solo: false, locked: false, heightPx: 64 },
      ],
      clips: [],
      effectRegions: [],
    },
    captions: {
      activeTrackId: 'cap_en',
      tracks: [
        {
          id: 'cap_en',
          language: 'en',
          label: 'English',
          cues: [],
        },
      ],
    },
  });
}
