import { z } from 'zod';

// ============================================================================
// Common Primitives & Enums
// ============================================================================

export const PROJECT_SCHEMA_VERSION = 'video-studio.project/1' as const;
export const STUDIO_STATE_SCHEMA_VERSION = 'video-studio.state/1' as const;

export const ProjectSlugSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'Slug must match ^[a-z0-9][a-z0-9-]{0,63}$');

export const AspectRatioSchema = z.enum(['16:9', '9:16', '4:5', '1:1']);
export type AspectRatio = z.infer<typeof AspectRatioSchema>;

export const ASPECT_RATIO_DIMENSIONS: Record<AspectRatio, { width: number; height: number }> = {
  '16:9': { width: 1920, height: 1080 },
  '9:16': { width: 1080, height: 1920 },
  '4:5': { width: 1080, height: 1350 },
  '1:1': { width: 1080, height: 1080 },
};

export const StudioThemeSchema = z.enum(['dark', 'light']);
export type StudioTheme = z.infer<typeof StudioThemeSchema>;

export const FrameRateSchema = z.union([
  z.literal(12),
  z.literal(15),
  z.literal(24),
  z.literal(25),
  z.literal(30),
  z.literal(60),
]);
export type FrameRate = z.infer<typeof FrameRateSchema>;

export const Vec2Schema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
});
export type Vec2 = z.infer<typeof Vec2Schema>;

// ============================================================================
// Actor Attribution & Edit Lease
// ============================================================================

export const ActorSchema = z.object({
  kind: z.enum(['agent', 'owner']),
  tab: z.string().optional(),
  name: z.string().optional(),
  task: z.string().optional(),
});
export type Actor = z.output<typeof ActorSchema>;

export const EditLeaseSchema = z.object({
  holder: ActorSchema,
  acquiredAt: z.string().min(1),
  expiresAt: z.string().min(1),
});
export type EditLease = z.output<typeof EditLeaseSchema>;

// ============================================================================
// Scene Folder Contract (scenes/<id>/scene.json)
// ============================================================================

export const SceneParamDefSchema = z.object({
  type: z.enum(['string', 'number', 'boolean', 'color', 'enum']),
  label: z.string().optional(),
  default: z.unknown(),
  min: z.number().optional(),
  max: z.number().optional(),
  step: z.number().optional(),
  options: z.array(z.string()).optional(),
  description: z.string().optional(),
});
export type SceneParamDef = z.output<typeof SceneParamDefSchema>;

export const SceneJsonSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  name: z.string().min(1).max(120),
  duration: z.number().positive(),
  fps: FrameRateSchema.default(30),
  kind: z.enum(['html-scene', 'webgl-three-scene', 'hybrid-scene']).optional(),
  params: z.record(z.string(), SceneParamDefSchema).default({}),
});
export type SceneJson = z.output<typeof SceneJsonSchema>;

// ============================================================================
// Clip Lab First-Class Data Model (Work on COPIES only)
// ============================================================================

export const MusicLockStateSchema = z.enum(['locked', 'changed', 'unlocked']);
export type MusicLockState = z.infer<typeof MusicLockStateSchema>;

export const MusicLockSchema = z.object({
  track: z.string().min(1),
  trackPath: z.string().optional(),
  startS: z.number().nonnegative().default(0),
  dropFrame: z.number().int().nonnegative().default(0),
  fps: z.number().positive().optional(),
  keepNativeAudio: z.boolean().optional(),
  state: MusicLockStateSchema.optional(),
  changedReason: z.string().optional(),
  lockedDurationSec: z.number().nonnegative().optional(),
  clipId: z.string().optional(),
});
export type MusicLock = z.output<typeof MusicLockSchema>;

export const AppLinkFollowSchema = z.enum(['latest', 'pinned']);
export type AppLinkFollow = z.infer<typeof AppLinkFollowSchema>;

export const AppLinkSchema = z.object({
  kind: z.literal('app-link'),
  app: z.string().min(1),
  project: z.string().min(1),
  target: z.string().min(1),
  revision: z.number().int().nonnegative(),
  follow: AppLinkFollowSchema.default('latest'),
  libraryRootId: z.string().optional(),
  title: z.string().optional(),
  latestRevision: z.number().int().nonnegative().optional(),
  newerRevisionAvailable: z.boolean().optional(),
  durationSec: z.number().nonnegative().optional(),
  sampleRate: z.number().positive().optional(),
  loudnessLufs: z.number().optional(),
});
export type AppLink = z.output<typeof AppLinkSchema>;

export const BeatPointSchema = z.union([
  z.number().nonnegative(),
  z.object({
    frame: z.number().int().nonnegative().optional(),
    timeSec: z.number().nonnegative().optional(),
    strength: z.number().optional(),
    label: z.string().optional(),
  }),
]);
export type BeatPoint = z.output<typeof BeatPointSchema>;

export const BeatGridSchema = z.object({
  bpm: z.number().positive().optional(),
  fps: z.number().positive().default(30),
  offsetSec: z.number().finite().optional(),
  beatsPerBar: z.number().int().positive().optional(),
  beats: z.array(BeatPointSchema).default([]),
});
export type BeatGrid = z.output<typeof BeatGridSchema>;

export const RevealDirectionSchema = z.enum(['se', 'sw']);
export type RevealDirection = z.infer<typeof RevealDirectionSchema>;

export const ClayRevealSchema = z.object({
  enabled: z.boolean().default(true),
  startFrame: z.number().int().nonnegative(),
  endFrame: z.number().int().nonnegative().optional(),
  lengthFrames: z.number().int().positive().optional(),
  direction: RevealDirectionSchema.default('se'),
  angleDeg: z.number().finite().optional(),
  bandWidth: z.number().positive().optional(),
  clayMediaId: z.string().optional(),
});
export type ClayReveal = z.output<typeof ClayRevealSchema>;

export const KNOWN_CLIP_REF_ROLES = [
  'original_reference',
  'start_frame',
  'end_frame',
  'keyframe',
  'style',
  'character',
  'video',
  'depth',
  'normals',
  'camera',
  'mask',
  'audio',
  'other',
] as const;

export const ClipRefRoleSchema = z.string().min(1);
export type ClipRefRole = (typeof KNOWN_CLIP_REF_ROLES)[number] | (string & {});

export const CameraPathPointSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite().optional(),
  z: z.number().finite().optional(),
  t: z.number().finite().optional(),
  fov: z.number().finite().optional(),
});
export type CameraPathPoint = z.output<typeof CameraPathPointSchema>;

export const CameraPathMetaSchema = z.object({
  frameCount: z.number().int().nonnegative().optional(),
  fps: z.number().positive().optional(),
  fovMin: z.number().finite().optional(),
  fovMax: z.number().finite().optional(),
  points: z.array(CameraPathPointSchema).optional(),
});
export type CameraPathMeta = z.output<typeof CameraPathMetaSchema>;

export const ClipRefSchema = z.object({
  id: z.string().min(1),
  role: ClipRefRoleSchema,
  slotId: z.string().optional(),
  label: z.string().optional(),
  path: z.string().min(1),
  mediaId: z.string().optional(),
  thumbPath: z.string().optional(),
  mimeType: z.string().optional(),
  pinned: z.boolean().optional(),
  originalPath: z.string().optional(),
  sha256: z.string().optional(),
  substituted: z.boolean().optional(),
  /** Keyframe index (default 0-based: keyframeIndexBase = 0) */
  keyframeIndex: z.number().int().nonnegative().optional(),
  /** Sequence/clay frame index (default 1-based: sequenceIndexBase = 1) */
  sourceClayFrame: z.number().int().nonnegative().optional(),
  /** Generic sequence frame index alias */
  sourceSequenceFrame: z.number().int().nonnegative().optional(),
  /** Optional Sobel/edge pass frame index checked against frame indexing offset */
  sobelFrameIndex: z.number().int().nonnegative().optional(),
  /** Optional timeline range attachment for range-only refs */
  tIn: z.number().nonnegative().optional(),
  tOut: z.number().nonnegative().optional(),
  timeSec: z.number().nonnegative().optional(),
  rangeOnly: z.boolean().optional(),
  cameraMeta: CameraPathMetaSchema.optional(),
  addedAt: z.string().optional(),
});
export type ClipRef = z.output<typeof ClipRefSchema>;

export const ShotGateVerdictEntrySchema = z.object({
  gateId: z.string().optional(),
  name: z.string().min(1),
  stage: z.string().optional(),
  verdict: z.string().min(1),
});
export type ShotGateVerdictEntry = z.output<typeof ShotGateVerdictEntrySchema>;

export const ShotCardSchema = z.object({
  idea: z.string().optional(),
  summary: z.string().optional(),
  version: z.string().optional(),
  stage: z.string().optional(),
  task: z.string().optional(),
  taskKey: z.string().optional(),
  ownerAgent: z.string().optional(),
  criticVerdict: z.string().optional(),
  verdict: z.string().optional(),
  gateVerdicts: z
    .union([z.record(z.string(), z.string()), z.array(ShotGateVerdictEntrySchema)])
    .optional(),
  notes: z.string().optional(),
});
export type ShotCard = z.output<typeof ShotCardSchema>;

export const GenerationStatusSchema = z.enum([
  'queued',
  'waiting_for_node',
  'running',
  'done',
  'failed',
]);
export type GenerationStatus = z.infer<typeof GenerationStatusSchema>;

export const SourceTransportKindSchema = z.enum(['local', 'http', 'mesh', 'handle']);
export type SourceTransportKind = z.infer<typeof SourceTransportKindSchema>;

export const SourceTransportSchema = z.object({
  kind: SourceTransportKindSchema,
  label: z.string(),
  nodeName: z.string().optional(),
  peer: z.string().optional(),
  agentTab: z.string().optional(),
});
export type SourceTransport = z.output<typeof SourceTransportSchema>;

export function formatSourceTransportLine(src: SourceTransport | null | undefined): string {
  if (!src) return '';
  switch (src.kind) {
    case 'http':
      return `Via HTTP API · ${src.nodeName || src.label}`;
    case 'handle':
      return `Via handle · ${src.agentTab || src.label}`;
    case 'mesh':
      return `Via mesh peer · ${src.peer || src.label}`;
    case 'local':
      return `Via local process · ${src.label}`;
  }
}

export const GenerationMachineSchema = z.string().min(1);
export const GenerationGpuSchema = z.string().min(1);

export const GenerationSchema = z.object({
  id: z.string().min(1),
  status: GenerationStatusSchema.default('queued'),
  engineId: z.string().optional(),
  generator: z.string().optional(),
  model: z.string().optional(),
  workflow: z.string().optional(),
  recipe: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
  version: z.number().int().nonnegative().optional(),
  newestPassedVersion: z.number().int().nonnegative().optional(),
  gateVerdict: z.string().optional(),
  originalRefHash: z.string().optional(),
  progress: z.number().min(0).max(100).default(0),
  nodeId: z.string().min(1).optional(),
  nodeName: z.string().min(1).optional(),
  gpuLabel: z.string().min(1).optional(),
  machine: GenerationMachineSchema.optional(),
  gpu: GenerationGpuSchema.optional(),
  sourceTransport: SourceTransportSchema.optional(),
  queuePosition: z.number().int().nonnegative().optional(),
  eta: z.union([z.number().nonnegative(), z.string()]).optional(),
  recipeJson: z.record(z.string(), z.unknown()).optional(),
  workflowApiPath: z.string().optional(),
  seed: z.number().int().optional(),
  union: z.union([z.number(), z.string()]).optional(),
  cfg: z.number().optional(),
  prompt: z.string().optional(),
  negativePrompt: z.string().optional(),
  promptBlocks: z.record(z.string(), z.string()).optional(),
  promptPath: z.string().optional(),
  taskRef: z.string().optional(),
  runDir: z.string().optional(),
  thumbPath: z.string().optional(),
  outputMediaId: z.string().optional(),
  reason: z.string().optional(),
  refs: z.array(ClipRefSchema).default([]),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
  updatedAt: z.string().optional(),
});
export type Generation = z.output<typeof GenerationSchema>;

export const ClipTakeSchema = z.object({
  id: z.string().min(1),
  label: z.string().optional(),
  mediaId: z.string().nullable().optional(),
  mediaPath: z.string().optional(),
  originalRefHash: z.string().optional(),
  engineId: z.string().optional(),
  recipe: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
  nodeName: z.string().optional(),
  sourceTransport: SourceTransportSchema.optional(),
  gateVerdict: z.string().optional(),
  version: z.number().int().nonnegative().optional(),
  createdAt: z.string().optional(),
});
export type ClipTake = z.output<typeof ClipTakeSchema>;

export const AspectFramingSchema = z.object({
  x: z.number().finite().default(0),
  y: z.number().finite().default(0),
  scale: z.number().positive().default(1),
});
export type AspectFraming = z.output<typeof AspectFramingSchema>;

// ============================================================================
// Media Assets
// ============================================================================

const RawMediaAssetKindSchema = z.enum([
  'video',
  'image',
  'audio',
  'generated',
  'html_scene',
  'reference',
]);

export const MediaAssetKindSchema = z.preprocess((val) => {
  if (val === 'html-webgl-scene') return 'html_scene';
  return val;
}, RawMediaAssetKindSchema);
export type MediaAssetKind = z.output<typeof MediaAssetKindSchema>;

export const SceneKindSchema = z.enum([
  'html-scene',
  'webgl-three-scene',
  'hybrid-scene',
]);
export type SceneKind = z.infer<typeof SceneKindSchema>;

export const GeneratedAssetProvenanceSchema = z.object({
  slot: z.string().min(1),
  tool: z.string().min(1),
  toolVersion: z.string().optional(),
  modelName: z.string().min(1),
  modelLicense: z.string().min(1),
  seed: z.number().int().optional(),
  workflowRelPath: z.string().optional(),
});
export type GeneratedAssetProvenance = z.infer<typeof GeneratedAssetProvenanceSchema>;

export const MediaAssetSchema = z.object({
  id: z.string().min(1),
  kind: MediaAssetKindSchema,
  name: z.string().min(1),
  relPath: z.string().min(1),
  mimeType: z.string().optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  sha256: z.string().optional(),
  durationSec: z.number().positive().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  fps: z.number().positive().optional(),
  hasAudio: z.boolean().optional(),
  codecVideo: z.string().optional(),
  codecAudio: z.string().optional(),
  sampleRate: z.number().int().positive().optional(),
  channels: z.number().int().positive().optional(),
  thumbRelPath: z.string().optional(),
  waveformRelPath: z.string().optional(),
  provenance: GeneratedAssetProvenanceSchema.optional(),
  sourceTransport: SourceTransportSchema.optional(),
  // HTML / WebGL 3D scene fields
  sceneId: z.string().optional(),
  sceneKind: SceneKindSchema.optional(),
  supportsAspectRatios: z.array(AspectRatioSchema).optional(),
  supportsThemes: z.array(StudioThemeSchema).optional(),
  appBuildRef: z.string().optional(),
  defaultProps: z.record(z.string(), z.unknown()).optional(),
  paramSchema: z.record(z.string(), SceneParamDefSchema).optional(),
  addedAt: z.string().min(1),
});
export type MediaAsset = z.output<typeof MediaAssetSchema>;

// ============================================================================
// Timeline Tracks, Clips, Keyframes, Blends & Transitions
// ============================================================================

const RawTimelineTrackKindSchema = z.enum([
  'video',
  'overlay',
  'caption',
  'scene3d',
  'audio',
]);

export const TimelineTrackKindSchema = z.preprocess((val) => {
  if (val === 'text') return 'caption';
  if (val === 'scene') return 'scene3d';
  return val;
}, RawTimelineTrackKindSchema);
export type TimelineTrackKind = z.output<typeof TimelineTrackKindSchema>;

export const TimelineTrackSchema = z.object({
  id: z.string().min(1),
  kind: TimelineTrackKindSchema,
  name: z.string().min(1),
  order: z.number().int().nonnegative(),
  visible: z.boolean().default(true),
  muted: z.boolean().default(false),
  solo: z.boolean().default(false),
  locked: z.boolean().default(false),
  heightPx: z.number().int().positive().default(64),
});
export type TimelineTrack = z.output<typeof TimelineTrackSchema>;

export const KeyframeEasingSchema = z.enum([
  'linear',
  'easeIn',
  'easeOut',
  'easeInOut',
  'cubicBezier',
]);
export type KeyframeEasing = z.infer<typeof KeyframeEasingSchema>;

export const CubicBezierTupleSchema = z.tuple([
  z.number().min(0).max(1),
  z.number().finite(),
  z.number().min(0).max(1),
  z.number().finite(),
]);
export type CubicBezierTuple = z.infer<typeof CubicBezierTupleSchema>;

export const KeyframePropertySchema = z.enum([
  'position',
  'scale',
  'opacity',
  'rotation',
  'volume',
]);
export type KeyframeProperty = z.infer<typeof KeyframePropertySchema>;

const KeyframeBaseFields = {
  id: z.string().min(1),
  timeOffsetSec: z.number().nonnegative(),
  easing: KeyframeEasingSchema.default('linear'),
  bezier: CubicBezierTupleSchema.optional(),
};

export const PositionKeyframeSchema = z.object({
  ...KeyframeBaseFields,
  property: z.literal('position'),
  value: Vec2Schema,
});

export const ScaleKeyframeSchema = z.object({
  ...KeyframeBaseFields,
  property: z.literal('scale'),
  value: Vec2Schema,
});

export const OpacityKeyframeSchema = z.object({
  ...KeyframeBaseFields,
  property: z.literal('opacity'),
  value: z.number().min(0).max(1),
});

export const RotationKeyframeSchema = z.object({
  ...KeyframeBaseFields,
  property: z.literal('rotation'),
  value: z.number().finite(),
});

export const VolumeKeyframeSchema = z.object({
  ...KeyframeBaseFields,
  property: z.literal('volume'),
  value: z.number().min(0).max(2),
});

export const ClipKeyframeSchema = z.discriminatedUnion('property', [
  PositionKeyframeSchema,
  ScaleKeyframeSchema,
  OpacityKeyframeSchema,
  RotationKeyframeSchema,
  VolumeKeyframeSchema,
]);
export type ClipKeyframe = z.output<typeof ClipKeyframeSchema>;

export const BlendModeSchema = z.enum([
  'normal',
  'screen',
  'multiply',
  'overlay',
  'add',
  'lighten',
  'darken',
  'difference',
]);
export type BlendMode = z.infer<typeof BlendModeSchema>;

export const BlendAlignSchema = z.enum(['start', 'end', 'center']);
export type BlendAlign = z.infer<typeof BlendAlignSchema>;

export const BlendRegionSchema = z.object({
  id: z.string().min(1),
  upperClipId: z.string().min(1),
  lowerClipId: z.string().min(1),
  duration: z.number().positive(),
  curve: KeyframeEasingSchema.default('easeInOut'),
  align: BlendAlignSchema.default('start'),
  generatedKeyIds: z.array(z.string()).default([]),
});
export type BlendRegion = z.output<typeof BlendRegionSchema>;

export const ClipDuckingSchema = z.object({
  enabled: z.boolean().default(true),
  targetDb: z.number().finite().default(-14),
  amount: z.number().min(0).max(1).optional(),
  triggerTrackId: z.string().optional(),
});
export type ClipDucking = z.output<typeof ClipDuckingSchema>;

export const TransitionTypeSchema = z.enum(['fade', 'crossfade', 'wipe', 'slide']);
export type TransitionType = z.infer<typeof TransitionTypeSchema>;

export const TransitionDirectionSchema = z.enum(['left', 'right', 'up', 'down']);
export type TransitionDirection = z.infer<typeof TransitionDirectionSchema>;

export const ClipTransitionSchema = z.object({
  type: TransitionTypeSchema,
  direction: TransitionDirectionSchema.optional(),
  durationSec: z.number().nonnegative(),
  easing: KeyframeEasingSchema.default('easeInOut'),
});
export type ClipTransition = z.output<typeof ClipTransitionSchema>;

export const ClipCropSchema = z.object({
  top: z.number().min(0).max(1).default(0),
  right: z.number().min(0).max(1).default(0),
  bottom: z.number().min(0).max(1).default(0),
  left: z.number().min(0).max(1).default(0),
});
export type ClipCrop = z.output<typeof ClipCropSchema>;

export const LayerBlendModeSchema = z.enum([
  'normal',
  'screen',
  'multiply',
  'overlay',
  'add',
  'difference',
]);
export type LayerBlendMode = z.infer<typeof LayerBlendModeSchema>;

export const LayerScaleSchema = z.object({
  x: z.number().positive(),
  y: z.number().positive(),
});
export type LayerScale = z.output<typeof LayerScaleSchema>;

export const LayerTransformSchema = z.object({
  position: Vec2Schema.default({ x: 0.5, y: 0.5 }),
  scale: LayerScaleSchema.default({ x: 1, y: 1 }),
  rotation: z.number().finite().default(0),
  anchor: Vec2Schema.default({ x: 0.5, y: 0.5 }),
  crop: ClipCropSchema.default({ top: 0, right: 0, bottom: 0, left: 0 }),
  opacity: z.number().min(0).max(1).default(1),
  blendMode: LayerBlendModeSchema.default('normal'),
});
export type LayerTransform = z.output<typeof LayerTransformSchema>;

export const LayerMaskShapeSchema = z.enum([
  'rect',
  'ellipse',
  'polygon',
  'bezier',
  'linear_wipe',
  'radial_wipe',
]);
export type LayerMaskShape = z.infer<typeof LayerMaskShapeSchema>;

export const LayerMaskModeSchema = z.enum(['add', 'subtract', 'intersect']);
export type LayerMaskMode = z.infer<typeof LayerMaskModeSchema>;

export const LayerMaskPointSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  inX: z.number().finite().optional(),
  inY: z.number().finite().optional(),
  outX: z.number().finite().optional(),
  outY: z.number().finite().optional(),
});
export type LayerMaskPoint = z.output<typeof LayerMaskPointSchema>;

export const LayerMaskSchema = z.object({
  id: z.string().min(1),
  shape: LayerMaskShapeSchema,
  x: z.number().finite().optional(),
  y: z.number().finite().optional(),
  width: z.number().nonnegative().optional(),
  height: z.number().nonnegative().optional(),
  rotation: z.number().finite().optional(),
  points: z.array(LayerMaskPointSchema).optional(),
  angle: z.number().finite().optional(),
  progress: z.number().min(0).max(1).optional(),
  centerX: z.number().finite().optional(),
  centerY: z.number().finite().optional(),
  startAngle: z.number().finite().optional(),
  feather: z.number().nonnegative().default(0),
  invert: z.boolean().default(false),
  expansion: z.number().finite().default(0),
  mode: LayerMaskModeSchema.default('add'),
});
export type LayerMask = z.output<typeof LayerMaskSchema>;

export const CompositingEasingSchema = z.enum([
  'linear',
  'ease',
  'in',
  'out',
  'inout',
  'bezier',
]);
export type CompositingEasing = z.infer<typeof CompositingEasingSchema>;

export const CompositingKeyframeSchema = z.object({
  id: z.string().min(1),
  property: z.string().min(1),
  timeSec: z.number().nonnegative(),
  value: z.number().finite(),
  easing: CompositingEasingSchema.default('linear'),
  bezier: CubicBezierTupleSchema.optional(),
  beatRef: z.string().optional(),
});
export type CompositingKeyframe = z.output<typeof CompositingKeyframeSchema>;

export const ClipTransformSchema = z.object({
  x: z.number().finite().default(0),
  y: z.number().finite().default(0),
  scaleX: z.number().finite().default(1),
  scaleY: z.number().finite().default(1),
  scale: z.union([z.number().positive(), LayerScaleSchema]).optional(),
  insetPx: z.number().nonnegative().optional(),
  borderRadius: z.number().nonnegative().optional(),
  rotationDeg: z.number().finite().default(0),
  anchorX: z.number().min(0).max(1).default(0.5),
  anchorY: z.number().min(0).max(1).default(0.5),
  opacity: z.number().min(0).max(1).default(1),
  crop: ClipCropSchema.default({ top: 0, right: 0, bottom: 0, left: 0 }),
  position: Vec2Schema.optional(),
  rotation: z.number().finite().optional(),
  anchor: Vec2Schema.optional(),
  blendMode: LayerBlendModeSchema.optional(),
});
export type ClipTransform = z.output<typeof ClipTransformSchema>;

export const TextClipContentSchema = z.object({
  text: z.string(),
  fontFamily: z.string().default('Inter, system-ui, sans-serif'),
  fontSizePx: z.number().positive().default(42),
  fontWeight: z.number().int().min(100).max(900).default(700),
  colorDark: z.string().default('#f8fafc'),
  colorLight: z.string().default('#0f172a'),
  backgroundDark: z.string().default('rgba(15, 23, 42, 0.78)'),
  backgroundLight: z.string().default('rgba(248, 250, 252, 0.88)'),
  align: z.enum(['left', 'center', 'right']).default('left'),
});
export type TextClipContent = z.output<typeof TextClipContentSchema>;

// ============================================================================
// HTML Overlay Layer Contract (overlay.html + overlay.json)
// ============================================================================

export const OVERLAY_SCHEMA_VERSION = 'video-studio.overlay/1' as const;

export const ALLOWED_OVERLAY_FONTS = [
  'Inter',
  'IBM Plex Sans',
  'JetBrains Mono',
  'Georgia',
  'system-ui',
] as const;
export type AllowedOverlayFont = (typeof ALLOWED_OVERLAY_FONTS)[number];

export const NAMED_OVERLAY_POSITIONS = [
  'bottom-center',
  'bottom-left',
  'bottom-right',
  'top-center',
  'top-left',
  'top-right',
  'center',
] as const;
export type NamedOverlayPosition = (typeof NAMED_OVERLAY_POSITIONS)[number];

export const OverlayParamTypeSchema = z.enum([
  'text',
  'color',
  'number',
  'enum',
  'bool',
  'font',
  'position',
  'duration',
]);
export type OverlayParamType = z.infer<typeof OverlayParamTypeSchema>;

export const OverlayParamOptionSchema = z.object({
  value: z.string(),
  label: z.string(),
});
export type OverlayParamOption = z.output<typeof OverlayParamOptionSchema>;

export const OverlayParamDefSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  type: OverlayParamTypeSchema,
  default: z.unknown(),
  min: z.number().finite().optional(),
  max: z.number().finite().optional(),
  step: z.number().positive().optional(),
  unit: z.string().optional(),
  options: z.array(OverlayParamOptionSchema).optional(),
  allowedFonts: z.array(z.string().min(1)).optional(),
  group: z.string().optional(),
  description: z.string().optional(),
});
export type OverlayParamDef = z.output<typeof OverlayParamDefSchema>;

export const OverlayKindSchema = z.enum(['caption', 'title', 'lower_third', 'callout']);
export type OverlayKind = z.infer<typeof OverlayKindSchema>;

export const OverlayManifestSchema = z.object({
  schema: z.literal(OVERLAY_SCHEMA_VERSION),
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  name: z.string().min(1).max(120),
  kind: OverlayKindSchema,
  entry: z.literal('overlay.html').default('overlay.html'),
  params: z.array(OverlayParamDefSchema).default([]),
});
export type OverlayManifest = z.output<typeof OverlayManifestSchema>;

export const ClipOverlaySchema = z.object({
  overlayId: z.string().min(1),
  overlayDir: z.string().min(1),
  manifest: OverlayManifestSchema,
  params: z.record(z.string(), z.unknown()).default({}),
});
export type ClipOverlay = z.output<typeof ClipOverlaySchema>;

// ============================================================================
// Unified Between-Lanes Effect Regions (blend | reveal | pip)
// ============================================================================

export const EffectRegionKindSchema = z.enum(['blend', 'reveal', 'pip']);
export type EffectRegionKind = z.infer<typeof EffectRegionKindSchema>;

export const EffectRegionSchema = z.object({
  id: z.string().min(1),
  kind: EffectRegionKindSchema,
  upperClipId: z.string().min(1),
  lowerClipId: z.string().min(1),
  startSec: z.number().nonnegative(),
  endSec: z.number().nonnegative(),
  label: z.string().min(1),
  params: z.record(z.string(), z.unknown()).default({}),
  declaredParams: z.array(OverlayParamDefSchema).optional(),
});
export type EffectRegion = z.output<typeof EffectRegionSchema>;

// ============================================================================
// Generalized Shot Slots / Placeholders (Versioned Schema)
// ============================================================================

export const SHOT_SLOT_SCHEMA_VERSION = 1 as const;

export const ShotSlotStatusSchema = z.enum([
  'planned',
  'guide_ok',
  'keys_ok',
  'ready',
  'rendering',
  'take_qa',
  'selected',
  'provisional',
  'hold',
  'rejected',
]);
export type ShotSlotStatus = z.infer<typeof ShotSlotStatusSchema>;

export const ShotSlotKeySchema = z.object({
  id: z.string().min(1),
  frameIndex: z.number().int().nonnegative(),
  sourceGuideFrame: z.number().int().nonnegative(),
  path: z.string().min(1),
  label: z.string().optional(),
});
export type ShotSlotKey = z.output<typeof ShotSlotKeySchema>;

export const ShotSlotGuidePassSchema = z.object({
  kind: z.string().min(1),
  label: z.string().min(1),
  path: z.string().min(1),
  settings: z.record(z.string(), z.unknown()).optional(),
});
export type ShotSlotGuidePass = z.output<typeof ShotSlotGuidePassSchema>;

export const ShotSlotRefSchema = z.object({
  role: z.string().min(1),
  category: z.string().min(1).default('canon'),
  label: z.string().min(1),
  path: z.string().min(1),
  pinned: z.boolean().optional(),
});
export type ShotSlotRef = z.output<typeof ShotSlotRefSchema>;

export const ShotSlotTakeSchema = z.object({
  id: z.string().min(1),
  label: z.string().optional(),
  path: z.string().min(1),
  engineId: z.string().optional(),
  recipeId: z.string().optional(),
  seed: z.number().int().optional(),
  createdAt: z.string().min(1),
  gateVerdicts: z.record(z.string(), z.string()).optional(),
  note: z.string().optional(),
});
export type ShotSlotTake = z.output<typeof ShotSlotTakeSchema>;

export const ShotSlotRecipeSchema = z.object({
  engineId: z.string().optional(),
  recipeId: z.string().optional(),
  seeds: z.array(z.number().int()).default([]),
  params: z.record(z.string(), z.unknown()).optional(),
});
export type ShotSlotRecipe = z.output<typeof ShotSlotRecipeSchema>;

export const ShotSlotSchema = z.object({
  schemaVersion: z.literal(SHOT_SLOT_SCHEMA_VERSION).default(SHOT_SLOT_SCHEMA_VERSION),
  shotId: z.string().min(1),
  act: z.string().optional(),
  cutIndex: z.number().int().nonnegative().optional(),
  srcInFrame: z.number().int().nonnegative(),
  srcOutFrame: z.number().int().nonnegative(),
  gridFrames: z.number().int().positive(),
  speedLocked: z.literal(true).default(true),
  guidePasses: z.array(ShotSlotGuidePassSchema).default([]),
  keys: z.array(ShotSlotKeySchema).default([]),
  refs: z.array(ShotSlotRefSchema).default([]),
  prompt: z.string().default(''),
  recipe: ShotSlotRecipeSchema.optional(),
  dialogue: z.string().optional(),
  voiceStem: z.string().optional(),
  beatSec: z.number().finite().optional(),
  beatBar: z.number().finite().optional(),
  holdFrames: z.number().int().nonnegative().default(0),
  gateVerdicts: z.record(z.string(), z.string()).default({}),
  status: ShotSlotStatusSchema.default('planned'),
  ownerNote: z.string().optional(),
  holdReason: z.string().optional(),
  riskScore: z.number().finite().optional(),
  takes: z.array(ShotSlotTakeSchema).default([]),
  selectedTakeId: z.string().nullable().default(null),
  extraFields: z.record(z.string(), z.unknown()).optional(),
});
export type ShotSlot = z.output<typeof ShotSlotSchema>;

export interface ShotSlotPlaybackResolution {
  mode: 'take' | 'guide' | 'slate';
  path?: string;
  label: string;
  isGrey: boolean;
}

export function resolveShotSlotPlayback(
  clip: { name?: string; mediaId?: string | null; slot?: ShotSlot | null } | null | undefined,
  mediaBin: Array<{ id: string; name?: string; relPath?: string }> = [],
): ShotSlotPlaybackResolution {
  const slot = clip?.slot;
  if (!slot) {
    const asset = clip?.mediaId ? mediaBin.find((a) => a.id === clip.mediaId) : undefined;
    if (asset?.relPath) {
      return {
        mode: 'take',
        path: asset.relPath,
        label: clip?.name || asset.name || asset.id,
        isGrey: false,
      };
    }
    return {
      mode: 'slate',
      label: clip?.name || 'Empty Clip',
      isGrey: false,
    };
  }

  if (slot.status !== 'hold' && slot.selectedTakeId) {
    const take = (slot.takes || []).find((t) => t.id === slot.selectedTakeId);
    if (take?.path) {
      return {
        mode: 'take',
        path: take.path,
        label: take.label || `${slot.shotId} · ${take.id}`,
        isGrey: false,
      };
    }
  }

  const guide = (slot.guidePasses || []).find((g) => Boolean(g?.path));
  if (guide) {
    const holdSuffix = slot.status === 'hold' ? ` [HOLD: ${slot.holdReason || 'held'}]` : '';
    return {
      mode: 'guide',
      path: guide.path,
      label: `${slot.shotId} · ${guide.label || guide.kind}${holdSuffix}`,
      isGrey: true,
    };
  }

  const holdSuffix = slot.status === 'hold' ? ` · HOLD: ${slot.holdReason || 'held'}` : '';
  return {
    mode: 'slate',
    label: `${slot.shotId} (${slot.status})${holdSuffix}`,
    isGrey: false,
  };
}

export const ClipStatusSchema = z.enum(['in_progress', 'in_review', 'done']);
export type ClipStatus = z.infer<typeof ClipStatusSchema>;

export const TimelineClipBaseSchema = z.object({
  id: z.string().min(1),
  trackId: z.string().min(1),
  mediaId: z.string().nullable().default(null),
  name: z.string().min(1),
  startSec: z.number().nonnegative(),
  durationSec: z.number().positive(),
  inSec: z.number().nonnegative(),
  outSec: z.number().positive(),
  sourceDurationSec: z.number().positive().optional(),
  playbackRate: z.number().positive().default(1),
  volume: z.number().min(0).max(2).default(1),
  muted: z.boolean().default(false),
  status: ClipStatusSchema.optional(),
  blendMode: BlendModeSchema.optional(),
  blendRegion: BlendRegionSchema.nullable().optional(),
  ducking: ClipDuckingSchema.nullable().optional(),
  transform: ClipTransformSchema.default({
    x: 0,
    y: 0,
    scaleX: 1,
    scaleY: 1,
    rotationDeg: 0,
    anchorX: 0.5,
    anchorY: 0.5,
    opacity: 1,
    crop: { top: 0, right: 0, bottom: 0, left: 0 },
  }),
  keyframes: z.array(ClipKeyframeSchema).default([]),
  masks: z.array(LayerMaskSchema).optional(),
  compositingKeyframes: z.array(CompositingKeyframeSchema).optional(),
  transitionIn: ClipTransitionSchema.nullable().optional(),
  transitionOut: ClipTransitionSchema.nullable().optional(),
  sceneProps: z.record(z.string(), z.unknown()).optional(),
  textContent: TextClipContentSchema.optional(),
  overlay: ClipOverlaySchema.nullable().optional(),
  slot: ShotSlotSchema.nullable().optional(),
  appLink: AppLinkSchema.nullable().optional(),
  generation: GenerationSchema.nullable().optional(),
  refs: z.array(ClipRefSchema).optional(),
  takes: z.array(ClipTakeSchema).optional(),
  activeTakeId: z.string().optional(),
  framing: z.record(z.string(), AspectFramingSchema).optional(),
  reveal: ClayRevealSchema.nullable().optional(),
  shotCard: ShotCardSchema.nullable().optional(),
  createdBy: ActorSchema.optional(),
  updatedBy: ActorSchema.optional(),
});

export const TimelineClipSchema = TimelineClipBaseSchema.refine((clip) => clip.outSec > clip.inSec, {
  message: 'Clip outSec must be strictly greater than inSec',
  path: ['outSec'],
});
export type TimelineClip = z.output<typeof TimelineClipSchema>;

export const TimelineStateSchema = z.object({
  snapEnabled: z.boolean().default(true),
  snapThresholdPx: z.number().positive().default(8),
  snapThresholdSec: z.number().positive().default(0.15),
  rippleEnabled: z.boolean().default(false),
  zoomPxPerSec: z.number().positive().default(80),
  tracks: z.array(TimelineTrackSchema).default([]),
  clips: z.array(TimelineClipSchema).default([]),
  effectRegions: z.array(EffectRegionSchema).optional(),
});
export type TimelineState = z.output<typeof TimelineStateSchema>;

// ============================================================================
// Markers, Region Feedback Comments & ChangeLog
// ============================================================================

export const TimelineMarkerSchema = z.object({
  id: z.string().min(1),
  timeSec: z.number().nonnegative(),
  label: z.string().min(1),
  color: z.string().optional(),
  note: z.string().optional(),
  resolved: z.boolean().optional(),
  resolvedAt: z.string().optional(),
  resolutionText: z.string().optional(),
  actor: ActorSchema.optional(),
  createdAt: z.string().min(1),
});
export type TimelineMarker = z.output<typeof TimelineMarkerSchema>;

export const CommentBboxSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  w: z.number().positive(),
  h: z.number().positive(),
});
export type CommentBbox = z.output<typeof CommentBboxSchema>;

export const CommentReplySchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1),
  shortReply: z.string(),
  status: z.enum(['working', 'replied', 'resolved']).optional(),
  author: ActorSchema.optional(),
  at: z.string().min(1),
});
export type CommentReply = z.output<typeof CommentReplySchema>;

export const RegionCommentSchema = z.object({
  id: z.string().min(1),
  timeSec: z.number().nonnegative(),
  endSec: z.number().nonnegative().optional(),
  aspectRatio: AspectRatioSchema.optional(),
  bbox: CommentBboxSchema.optional(),
  clipId: z.string().optional(),
  trackId: z.string().optional(),
  text: z.string().min(1),
  author: ActorSchema.optional(),
  status: z.enum(['open', 'working', 'replied', 'resolved']).default('open'),
  framePath: z.string().optional(),
  cropPath: z.string().optional(),
  replies: z.array(CommentReplySchema).default([]),
  resolvedRevision: z.number().int().nonnegative().optional(),
  resolvedAt: z.string().optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type RegionComment = z.output<typeof RegionCommentSchema>;

export const ChangeLogEntrySchema = z.object({
  id: z.string().min(1),
  revision: z.number().int().nonnegative(),
  at: z.string().min(1),
  actor: ActorSchema,
  ops: z.array(z.record(z.string(), z.unknown())),
  inverseOps: z.array(z.record(z.string(), z.unknown())),
  changedClipIds: z.array(z.string()).default([]),
  summary: z.string(),
  undoneAt: z.string().optional(),
});
export type ChangeLogEntry = z.output<typeof ChangeLogEntrySchema>;

// ============================================================================
// Captions
// ============================================================================

export const CaptionWordTimingSchema = z.object({
  word: z.string(),
  startSec: z.number().nonnegative(),
  endSec: z.number().nonnegative(),
});
export type CaptionWordTiming = z.output<typeof CaptionWordTimingSchema>;

export const CaptionCueSchema = z
  .object({
    id: z.string().min(1),
    startSec: z.number().nonnegative(),
    endSec: z.number().positive(),
    text: z.string(),
    speaker: z.string().optional(),
    words: z.array(CaptionWordTimingSchema).optional(),
  })
  .refine((cue) => cue.endSec > cue.startSec, {
    message: 'CaptionCue endSec must be strictly greater than startSec',
    path: ['endSec'],
  });
export type CaptionCue = z.output<typeof CaptionCueSchema>;

export const CaptionBurnInStyleSchema = z.object({
  fontName: z.string().default('Arial'),
  fontSize: z.number().positive().default(22),
  primaryColor: z.string().default('&H00FFFFFF'),
  outlineColor: z.string().default('&H0010141C'),
  backColor: z.string().default('&H80000000'),
  outline: z.number().nonnegative().default(2),
  shadow: z.number().nonnegative().default(1),
  marginV16x9: z.number().nonnegative().default(44),
  marginV9x16: z.number().nonnegative().default(220),
  marginV4x5: z.number().nonnegative().default(110),
});
export type CaptionBurnInStyle = z.output<typeof CaptionBurnInStyleSchema>;

export const CaptionTrackSchema = z.object({
  id: z.string().min(1),
  language: z.string().min(2).default('en'),
  label: z.string().min(1).default('English'),
  burnInStyle: CaptionBurnInStyleSchema.default({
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
  }),
  cues: z.array(CaptionCueSchema).default([]),
});
export type CaptionTrack = z.output<typeof CaptionTrackSchema>;

export const CaptionsStateSchema = z.object({
  activeTrackId: z.string().nullable().default(null),
  tracks: z.array(CaptionTrackSchema).default([]),
});
export type CaptionsState = z.output<typeof CaptionsStateSchema>;
