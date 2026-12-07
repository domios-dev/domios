import { z } from 'zod';

// ============================================================================
// Constants & Shared Schemas (mirrors src/shared/schema.ts & api-contract.ts)
// ============================================================================

export const PROJECT_SCHEMA_VERSION = 'video-studio.project/1';
export const STUDIO_STATE_SCHEMA_VERSION = 'video-studio.state/1';

export const OPEN_HANDLE_NAMES = [
  'render_progress',
  'scene_register',
  'timeline_sync',
  'region_feedback',
  'generation',
  'open_project',
];

export const ProjectSlugSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'Slug must match ^[a-z0-9][a-z0-9-]{0,63}$');

export const AspectRatioSchema = z.enum(['16:9', '9:16', '4:5', '1:1']);
export const ASPECT_RATIO_DIMENSIONS = {
  '16:9': { width: 1920, height: 1080 },
  '9:16': { width: 1080, height: 1920 },
  '4:5': { width: 1080, height: 1350 },
  '1:1': { width: 1080, height: 1080 },
};

export const StudioThemeSchema = z.enum(['dark', 'light']);
export const FrameRateSchema = z.union([
  z.literal(12),
  z.literal(15),
  z.literal(24),
  z.literal(25),
  z.literal(30),
  z.literal(60),
]);

export const Vec2Schema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
});

export const ActorSchema = z.object({
  kind: z.enum(['agent', 'owner']),
  tab: z.string().optional(),
  name: z.string().optional(),
  task: z.string().optional(),
});

export const EditLeaseSchema = z.object({
  holder: ActorSchema,
  acquiredAt: z.string().min(1),
  expiresAt: z.string().min(1),
});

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

export const SceneJsonSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  name: z.string().min(1).max(120),
  duration: z.number().positive(),
  fps: FrameRateSchema.default(30),
  kind: z.enum(['html-scene', 'webgl-three-scene', 'hybrid-scene']).optional(),
  params: z.record(z.string(), SceneParamDefSchema).default({}),
});

export const MusicLockStateSchema = z.enum(['locked', 'changed', 'unlocked']);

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

export const AppLinkFollowSchema = z.enum(['latest', 'pinned']);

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

export const BeatPointSchema = z.union([
  z.number().nonnegative(),
  z.object({
    frame: z.number().int().nonnegative().optional(),
    timeSec: z.number().nonnegative().optional(),
    strength: z.number().optional(),
    label: z.string().optional(),
  }),
]);

export const BeatGridSchema = z.object({
  bpm: z.number().positive().optional(),
  fps: z.number().positive().default(30),
  offsetSec: z.number().finite().optional(),
  beatsPerBar: z.number().int().positive().optional(),
  beats: z.array(BeatPointSchema).default([]),
});

export const RevealDirectionSchema = z.enum(['se', 'sw']);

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

export const ClipRefRoleSchema = z.string().min(1);

export const CameraPathPointSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite().optional(),
  z: z.number().finite().optional(),
  t: z.number().finite().optional(),
  fov: z.number().finite().optional(),
});

export const CameraPathMetaSchema = z.object({
  frameCount: z.number().int().nonnegative().optional(),
  fps: z.number().positive().optional(),
  fovMin: z.number().finite().optional(),
  fovMax: z.number().finite().optional(),
  points: z.array(CameraPathPointSchema).optional(),
});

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
  keyframeIndex: z.number().int().nonnegative().optional(),
  sourceClayFrame: z.number().int().nonnegative().optional(),
  sourceSequenceFrame: z.number().int().nonnegative().optional(),
  sobelFrameIndex: z.number().int().nonnegative().optional(),
  tIn: z.number().nonnegative().optional(),
  tOut: z.number().nonnegative().optional(),
  timeSec: z.number().nonnegative().optional(),
  rangeOnly: z.boolean().optional(),
  cameraMeta: CameraPathMetaSchema.optional(),
  addedAt: z.string().optional(),
});

export const ShotGateVerdictEntrySchema = z.object({
  gateId: z.string().optional(),
  name: z.string().min(1),
  stage: z.string().optional(),
  verdict: z.string().min(1),
});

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

export const GenerationStatusSchema = z.enum([
  'queued',
  'waiting_for_node',
  'running',
  'done',
  'failed',
]);

export const SourceTransportKindSchema = z.enum(['local', 'http', 'mesh', 'handle']);

export const SourceTransportSchema = z.object({
  kind: SourceTransportKindSchema,
  label: z.string(),
  nodeName: z.string().optional(),
  peer: z.string().optional(),
  agentTab: z.string().optional(),
});

export function formatSourceTransportLine(src) {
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
    default:
      return '';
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

export const AspectFramingSchema = z.object({
  x: z.number().finite().default(0),
  y: z.number().finite().default(0),
  scale: z.number().positive().default(1),
});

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

export const SceneKindSchema = z.enum([
  'html-scene',
  'webgl-three-scene',
  'hybrid-scene',
]);

export const GeneratedAssetProvenanceSchema = z.object({
  slot: z.string().min(1),
  tool: z.string().min(1),
  toolVersion: z.string().optional(),
  modelName: z.string().min(1),
  modelLicense: z.string().min(1),
  seed: z.number().int().optional(),
  workflowRelPath: z.string().optional(),
});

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
  sceneId: z.string().optional(),
  sceneKind: SceneKindSchema.optional(),
  supportsAspectRatios: z.array(AspectRatioSchema).optional(),
  supportsThemes: z.array(StudioThemeSchema).optional(),
  appBuildRef: z.string().optional(),
  defaultProps: z.record(z.string(), z.unknown()).optional(),
  paramSchema: z.record(z.string(), SceneParamDefSchema).optional(),
  addedAt: z.string().min(1),
});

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

export const KeyframeEasingSchema = z.enum([
  'linear',
  'easeIn',
  'easeOut',
  'easeInOut',
  'cubicBezier',
]);

export const CubicBezierTupleSchema = z.tuple([
  z.number().min(0).max(1),
  z.number().finite(),
  z.number().min(0).max(1),
  z.number().finite(),
]);

const KeyframeBaseFields = {
  id: z.string().min(1),
  timeOffsetSec: z.number().nonnegative(),
  easing: KeyframeEasingSchema.default('linear'),
  bezier: CubicBezierTupleSchema.optional(),
};

export const ClipKeyframeSchema = z.discriminatedUnion('property', [
  z.object({ ...KeyframeBaseFields, property: z.literal('position'), value: Vec2Schema }),
  z.object({ ...KeyframeBaseFields, property: z.literal('scale'), value: Vec2Schema }),
  z.object({ ...KeyframeBaseFields, property: z.literal('opacity'), value: z.number().min(0).max(1) }),
  z.object({ ...KeyframeBaseFields, property: z.literal('rotation'), value: z.number().finite() }),
  z.object({ ...KeyframeBaseFields, property: z.literal('volume'), value: z.number().min(0).max(2) }),
]);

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

export const BlendAlignSchema = z.enum(['start', 'end', 'center']);

export const BlendRegionSchema = z.object({
  id: z.string().min(1),
  upperClipId: z.string().min(1),
  lowerClipId: z.string().min(1),
  duration: z.number().positive(),
  curve: KeyframeEasingSchema.default('easeInOut'),
  align: BlendAlignSchema.default('start'),
  generatedKeyIds: z.array(z.string()).default([]),
});

export const ClipDuckingSchema = z.object({
  enabled: z.boolean().default(true),
  targetDb: z.number().finite().default(-14),
  amount: z.number().min(0).max(1).optional(),
  triggerTrackId: z.string().optional(),
});

export const ClipTransitionSchema = z.object({
  type: z.enum(['fade', 'crossfade', 'wipe', 'slide']),
  direction: z.enum(['left', 'right', 'up', 'down']).optional(),
  durationSec: z.number().nonnegative(),
  easing: KeyframeEasingSchema.default('easeInOut'),
});

export const ClipCropSchema = z.object({
  top: z.number().min(0).max(1).default(0),
  right: z.number().min(0).max(1).default(0),
  bottom: z.number().min(0).max(1).default(0),
  left: z.number().min(0).max(1).default(0),
});

export const LayerBlendModeSchema = z.enum([
  'normal',
  'screen',
  'multiply',
  'overlay',
  'add',
  'difference',
]);

// How a clip's external matte (matteMediaId) becomes its alpha: luminance or the matte's own alpha, optionally inverted.
export const ClipMatteModeSchema = z.enum(['luma', 'luma_invert', 'alpha', 'alpha_invert']);

export const LayerScaleSchema = z.object({
  x: z.number().positive(),
  y: z.number().positive(),
});

export const LayerTransformSchema = z.object({
  position: Vec2Schema.default({ x: 0.5, y: 0.5 }),
  scale: LayerScaleSchema.default({ x: 1, y: 1 }),
  rotation: z.number().finite().default(0),
  anchor: Vec2Schema.default({ x: 0.5, y: 0.5 }),
  crop: ClipCropSchema.default({ top: 0, right: 0, bottom: 0, left: 0 }),
  opacity: z.number().min(0).max(1).default(1),
  blendMode: LayerBlendModeSchema.default('normal'),
});

export const LayerMaskShapeSchema = z.enum([
  'rect',
  'ellipse',
  'polygon',
  'bezier',
  'linear_wipe',
  'radial_wipe',
]);

export const LayerMaskModeSchema = z.enum(['add', 'subtract', 'intersect']);

export const LayerMaskPointSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  inX: z.number().finite().optional(),
  inY: z.number().finite().optional(),
  outX: z.number().finite().optional(),
  outY: z.number().finite().optional(),
});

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

export const CompositingEasingSchema = z.enum([
  'linear',
  'ease',
  'in',
  'out',
  'inout',
  'bezier',
]);

export const CompositingKeyframeSchema = z.object({
  id: z.string().min(1),
  property: z.string().min(1),
  timeSec: z.number().nonnegative(),
  value: z.number().finite(),
  easing: CompositingEasingSchema.default('linear'),
  bezier: CubicBezierTupleSchema.optional(),
  beatRef: z.string().optional(),
});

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

// ============================================================================
// HTML Overlay Layer Contract (overlay.html + overlay.json)
// ============================================================================

export const OVERLAY_SCHEMA_VERSION = 'video-studio.overlay/1';

export const ALLOWED_OVERLAY_FONTS = [
  'Inter',
  'IBM Plex Sans',
  'JetBrains Mono',
  'Georgia',
  'system-ui',
];

export const NAMED_OVERLAY_POSITIONS = [
  'bottom-center',
  'bottom-left',
  'bottom-right',
  'top-center',
  'top-left',
  'top-right',
  'center',
];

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

export const OverlayParamOptionSchema = z.object({
  value: z.string(),
  label: z.string(),
});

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

export const OverlayKindSchema = z.enum(['caption', 'title', 'lower_third', 'callout']);

export const OverlayManifestSchema = z.object({
  schema: z.literal(OVERLAY_SCHEMA_VERSION),
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  name: z.string().min(1).max(120),
  kind: OverlayKindSchema,
  entry: z.literal('overlay.html').default('overlay.html'),
  params: z.array(OverlayParamDefSchema).default([]),
});

export const ClipOverlaySchema = z.object({
  overlayId: z.string().min(1),
  overlayDir: z.string().min(1),
  manifest: OverlayManifestSchema,
  params: z.record(z.string(), z.unknown()).default({}),
});

export const EffectRegionKindSchema = z.enum(['blend', 'reveal', 'pip']);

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

export function getDefaultEffectDeclaredParams(kind) {
  switch (kind) {
    case 'blend':
      return [
        {
          key: 'mode',
          label: 'Blend Mode',
          type: 'enum',
          default: 'normal',
          options: [
            { value: 'normal', label: 'Normal' },
            { value: 'screen', label: 'Screen' },
            { value: 'multiply', label: 'Multiply' },
            { value: 'overlay', label: 'Overlay' },
            { value: 'add', label: 'Add' },
            { value: 'lighten', label: 'Lighten' },
            { value: 'darken', label: 'Darken' },
            { value: 'difference', label: 'Difference' },
          ],
          group: 'Blend',
        },
        {
          key: 'duration',
          label: 'Duration',
          type: 'duration',
          default: 0.5,
          min: 0.05,
          max: 30,
          step: 0.05,
          unit: 's',
          group: 'Timing',
        },
        {
          key: 'curve',
          label: 'Easing Curve',
          type: 'enum',
          default: 'easeInOut',
          options: [
            { value: 'linear', label: 'Linear' },
            { value: 'easeIn', label: 'Ease In' },
            { value: 'easeOut', label: 'Ease Out' },
            { value: 'easeInOut', label: 'Ease In Out' },
          ],
          group: 'Timing',
        },
        {
          key: 'align',
          label: 'Alignment',
          type: 'enum',
          default: 'start',
          options: [
            { value: 'start', label: 'Start' },
            { value: 'center', label: 'Center' },
            { value: 'end', label: 'End' },
          ],
          group: 'Timing',
        },
        {
          key: 'opacity',
          label: 'Opacity',
          type: 'number',
          default: 1,
          min: 0,
          max: 1,
          step: 0.05,
          group: 'Blend',
        },
      ];
    case 'reveal':
      return [
        {
          key: 'direction',
          label: 'Direction',
          type: 'enum',
          default: 'se',
          options: [
            { value: 'se', label: 'Diagonal SE' },
            { value: 'sw', label: 'Diagonal SW' },
          ],
          group: 'Reveal',
        },
        {
          key: 'duration',
          label: 'Duration',
          type: 'duration',
          default: 1.2,
          min: 0.05,
          max: 30,
          step: 0.05,
          unit: 's',
          group: 'Timing',
        },
        {
          key: 'startFrame',
          label: 'Start Frame',
          type: 'number',
          default: 0,
          min: 0,
          step: 1,
          unit: 'f',
          group: 'Timing',
        },
        {
          key: 'lengthFrames',
          label: 'Length Frames',
          type: 'number',
          default: 36,
          min: 1,
          step: 1,
          unit: 'f',
          group: 'Timing',
        },
        {
          key: 'bandWidth',
          label: 'Feather Width',
          type: 'number',
          default: 0.08,
          min: 0.01,
          max: 0.4,
          step: 0.01,
          group: 'Reveal',
        },
        {
          key: 'angleDeg',
          label: 'Angle',
          type: 'number',
          default: 25,
          min: -180,
          max: 180,
          step: 1,
          unit: 'deg',
          group: 'Reveal',
        },
      ];
    case 'pip':
      return [
        {
          key: 'corner',
          label: 'Corner',
          type: 'enum',
          default: 'br',
          options: [
            { value: 'tl', label: 'Top Left' },
            { value: 'tr', label: 'Top Right' },
            { value: 'bl', label: 'Bottom Left' },
            { value: 'br', label: 'Bottom Right' },
          ],
          group: 'Layout',
        },
        {
          key: 'size',
          label: 'Size',
          type: 'number',
          default: 25,
          min: 10,
          max: 80,
          step: 1,
          unit: '%',
          group: 'Layout',
        },
        {
          key: 'insetPx',
          label: 'Inset',
          type: 'number',
          default: 8,
          min: 0,
          max: 240,
          step: 2,
          unit: 'px',
          group: 'Layout',
        },
        {
          key: 'radiusPx',
          label: 'Corner Radius',
          type: 'number',
          default: 12,
          min: 0,
          max: 120,
          step: 2,
          unit: 'px',
          group: 'Style',
        },
        {
          key: 'borderColor',
          label: 'Border Color',
          type: 'color',
          default: '#ffffff',
          group: 'Style',
        },
      ];
    default:
      return [];
  }
}

export const OVERLAY_FORMAT_SAFE_AREAS = Object.freeze({
  '16:9': { baseW: 1920, baseH: 1080, top: 54, right: 96, bottom: 108, left: 96 },
  '9:16': { baseW: 1080, baseH: 1920, top: 285, right: 150, bottom: 285, left: 54 },
  '4:5': { baseW: 1080, baseH: 1350, top: 80, right: 54, bottom: 110, left: 54 },
  '1:1': { baseW: 1080, baseH: 1080, top: 64, right: 54, bottom: 86, left: 54 },
  Threads: { baseW: 1080, baseH: 1920, top: 285, right: 54, bottom: 285, left: 54 },
  threads_9x16: { baseW: 1080, baseH: 1920, top: 285, right: 54, bottom: 285, left: 54 },
});

export function getSafeAreaForFormat(aspect = '16:9', width = 1920, height = 1080, preset = null) {
  const key =
    preset === 'threads_9x16' || aspect === 'Threads' || aspect === 'threads_9x16'
      ? 'Threads'
      : OVERLAY_FORMAT_SAFE_AREAS[aspect]
        ? aspect
        : '16:9';
  const ref = OVERLAY_FORMAT_SAFE_AREAS[key];
  const sx = width / ref.baseW;
  const sy = height / ref.baseH;
  return {
    top: Math.round(ref.top * sy),
    right: Math.round(ref.right * sx),
    bottom: Math.round(ref.bottom * sy),
    left: Math.round(ref.left * sx),
  };
}

export function getSafeAreaNormalizedBounds(aspect = '16:9', preset = null) {
  const key =
    preset === 'threads_9x16' || aspect === 'Threads' || aspect === 'threads_9x16'
      ? 'Threads'
      : OVERLAY_FORMAT_SAFE_AREAS[aspect]
        ? aspect
        : '16:9';
  const ref = OVERLAY_FORMAT_SAFE_AREAS[key];
  return {
    minX: Number((ref.left / ref.baseW).toFixed(4)),
    maxX: Number(((ref.baseW - ref.right) / ref.baseW).toFixed(4)),
    minY: Number((ref.top / ref.baseH).toFixed(4)),
    maxY: Number(((ref.baseH - ref.bottom) / ref.baseH).toFixed(4)),
  };
}

const VALID_CSS_COLOR_RE =
  /^(#[0-9a-fA-F]{3}|#[0-9a-fA-F]{4}|#[0-9a-fA-F]{6}|#[0-9a-fA-F]{8}|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)|transparent)$/i;

export function validateOverlayParamValue(paramDef, value, { aspect = '16:9', preset = null } = {}) {
  const key = paramDef.key;
  switch (paramDef.type) {
    case 'text': {
      if (typeof value !== 'string') {
        return { ok: false, error: `Overlay param '${key}' must be a string.` };
      }
      if (/https?:\/\//i.test(value)) {
        return { ok: false, error: `Overlay param '${key}' cannot reference external URLs.` };
      }
      return { ok: true, value };
    }
    case 'color': {
      if (typeof value !== 'string' || !VALID_CSS_COLOR_RE.test(value.trim())) {
        return {
          ok: false,
          error: `Overlay param '${key}' must be a valid hex or rgb/rgba color (got '${String(value)}').`,
        };
      }
      return { ok: true, value: value.trim() };
    }
    case 'number':
    case 'duration': {
      const num = typeof value === 'number' ? value : Number(value);
      if (typeof value === 'boolean' || value === null || value === '' || !Number.isFinite(num)) {
        return { ok: false, error: `Overlay param '${key}' must be a finite number.` };
      }
      if (paramDef.type === 'duration' && num < 0) {
        return { ok: false, error: `Overlay duration param '${key}' must be >= 0.` };
      }
      if (paramDef.min !== undefined && num < paramDef.min) {
        return {
          ok: false,
          error: `Overlay param '${key}' value ${num} is below minimum ${paramDef.min}.`,
        };
      }
      if (paramDef.max !== undefined && num > paramDef.max) {
        return {
          ok: false,
          error: `Overlay param '${key}' value ${num} exceeds maximum ${paramDef.max}.`,
        };
      }
      return { ok: true, value: num };
    }
    case 'bool': {
      if (typeof value !== 'boolean') {
        return { ok: false, error: `Overlay param '${key}' must be a boolean.` };
      }
      return { ok: true, value };
    }
    case 'enum': {
      const allowed = (paramDef.options || []).map((o) => o.value);
      if (typeof value !== 'string' || (allowed.length > 0 && !allowed.includes(value))) {
        return {
          ok: false,
          error: `Overlay param '${key}' value '${String(value)}' is not in allowed options [${allowed.join(', ')}].`,
        };
      }
      return { ok: true, value };
    }
    case 'font': {
      if (typeof value !== 'string' || !value.trim()) {
        return { ok: false, error: `Overlay font param '${key}' must be a non-empty font name.` };
      }
      const trimmed = value.trim();
      if (/https?:\/\/|url\(|@import|fonts\.googleapis/i.test(trimmed)) {
        return {
          ok: false,
          error: `Overlay font '${trimmed}' is disallowed: external font URLs are forbidden.`,
        };
      }
      const allowedList =
        Array.isArray(paramDef.allowedFonts) && paramDef.allowedFonts.length > 0
          ? paramDef.allowedFonts.filter((f) => ALLOWED_OVERLAY_FONTS.includes(f))
          : ALLOWED_OVERLAY_FONTS;
      if (!allowedList.includes(trimmed)) {
        return {
          ok: false,
          error: `Overlay font '${trimmed}' is not in allowed fonts [${allowedList.join(', ')}].`,
        };
      }
      return { ok: true, value: trimmed };
    }
    case 'position': {
      if (typeof value === 'string') {
        if (!NAMED_OVERLAY_POSITIONS.includes(value)) {
          return {
            ok: false,
            error: `Overlay position '${value}' is invalid; use one of [${NAMED_OVERLAY_POSITIONS.join(', ')}] or normalized { x, y } inside safe area.`,
          };
        }
        return { ok: true, value };
      }
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const x = Number(value.x);
        const y = Number(value.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
          return {
            ok: false,
            error: `Overlay position '${key}' object must contain finite numeric x and y.`,
          };
        }
        const bounds = getSafeAreaNormalizedBounds(aspect, preset);
        if (x < bounds.minX || x > bounds.maxX || y < bounds.minY || y > bounds.maxY) {
          return {
            ok: false,
            error: `Overlay position (${x}, ${y}) for '${key}' violates ${preset || aspect} safe area bounds (x in [${bounds.minX}, ${bounds.maxX}], y in [${bounds.minY}, ${bounds.maxY}]).`,
          };
        }
        return { ok: true, value: { x, y } };
      }
      return {
        ok: false,
        error: `Overlay position '${key}' must be a safe-area preset string or normalized { x, y } object.`,
      };
    }
    default:
      return { ok: false, error: `Unsupported overlay param type '${paramDef.type}'.` };
  }
}

export function validateOverlayManifestAndParams(
  rawManifest,
  params = {},
  { aspect = '16:9', preset = null } = {},
) {
  const errors = [];
  const parsed = OverlayManifestSchema.safeParse(rawManifest);
  if (!parsed.success) {
    for (const iss of parsed.error.issues) {
      errors.push(`${iss.path.join('.') || 'manifest'}: ${iss.message}`);
    }
    return { valid: false, errors, manifest: null, resolvedParams: {} };
  }
  const manifest = parsed.data;
  const seenKeys = new Set();
  const resolvedParams = {};

  for (const def of manifest.params) {
    if (seenKeys.has(def.key)) {
      errors.push(`Duplicate overlay param key '${def.key}'.`);
      continue;
    }
    seenKeys.add(def.key);
    if (def.type === 'font' && Array.isArray(def.allowedFonts)) {
      const badFonts = def.allowedFonts.filter((f) => !ALLOWED_OVERLAY_FONTS.includes(f));
      if (badFonts.length > 0) {
        errors.push(
          `Overlay param '${def.key}' declares disallowed fonts [${badFonts.join(', ')}]; allowed: [${ALLOWED_OVERLAY_FONTS.join(', ')}].`,
        );
      }
    }
    const val = params && Object.prototype.hasOwnProperty.call(params, def.key) ? params[def.key] : def.default;
    const check = validateOverlayParamValue(def, val, { aspect, preset });
    if (!check.ok) {
      errors.push(check.error);
    } else {
      resolvedParams[def.key] = check.value;
    }
  }

  for (const k of Object.keys(params || {})) {
    if (!seenKeys.has(k)) {
      errors.push(`Unknown overlay param key '${k}' (not declared in overlay.json).`);
    }
  }

  return { valid: errors.length === 0, errors, manifest, resolvedParams };
}

