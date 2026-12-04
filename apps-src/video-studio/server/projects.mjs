import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { z } from 'zod';
import { parseSync as parseSubtitleSync, stringifySync as stringifySubtitleSync } from 'subtitle';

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

// ============================================================================
// Generalized Shot Slots / Placeholders (Versioned Schema)
// ============================================================================

export const SHOT_SLOT_SCHEMA_VERSION = 1;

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

export const ShotSlotKeySchema = z.object({
  id: z.string().min(1),
  frameIndex: z.number().int().nonnegative(),
  sourceGuideFrame: z.number().int().nonnegative(),
  path: z.string().min(1),
  label: z.string().optional(),
});

export const ShotSlotGuidePassSchema = z.object({
  kind: z.string().min(1),
  label: z.string().min(1),
  path: z.string().min(1),
  settings: z.record(z.string(), z.unknown()).optional(),
});

export const ShotSlotRefSchema = z.object({
  role: z.string().min(1),
  category: z.string().min(1).default('canon'),
  label: z.string().min(1),
  path: z.string().min(1),
  pinned: z.boolean().optional(),
});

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

export const ShotSlotRecipeSchema = z.object({
  engineId: z.string().optional(),
  recipeId: z.string().optional(),
  seeds: z.array(z.number().int()).default([]),
  params: z.record(z.string(), z.unknown()).optional(),
});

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

export function resolveShotSlotPlayback(clip, mediaBin = []) {
  const slot = clip?.slot;
  if (!slot) {
    const asset = clip?.mediaId ? (mediaBin || []).find((a) => a.id === clip.mediaId) : null;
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

export const TimelineStateSchema = z.object({
  snapEnabled: z.boolean().default(true),
  snapThresholdPx: z.number().positive().default(8),
  snapThresholdSec: z.number().positive().default(0.15),
  rippleEnabled: z.boolean().default(false),
  zoomPxPerSec: z.number().positive().default(80),
  tracks: z.array(TimelineTrackSchema).default([]),
  clips: z.array(TimelineClipSchema).default([]),
  effectRegions: z.array(EffectRegionSchema).default([]),
});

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

export const CommentBboxSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  w: z.number().positive(),
  h: z.number().positive(),
});

export const CommentReplySchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1),
  shortReply: z.string(),
  status: z.enum(['working', 'replied', 'resolved']).optional(),
  author: ActorSchema.optional(),
  at: z.string().min(1),
});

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

export const CaptionWordTimingSchema = z.object({
  word: z.string(),
  startSec: z.number().nonnegative(),
  endSec: z.number().nonnegative(),
});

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

export const CaptionsStateSchema = z.object({
  activeTrackId: z.string().nullable().default(null),
  tracks: z.array(CaptionTrackSchema).default([]),
});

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
}, z.enum([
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
]));

export const RenderCategorySchema = z.enum(['render', 'preview']);

export const ExportJobStatusSchema = z.enum([
  'queued',
  'capturing',
  'encoding',
  'muxing',
  'completed',
  'failed',
  'cancelled',
]);

export const CanvasConfigSchema = z.object({
  width: z.number().int().positive().default(1920),
  height: z.number().int().positive().default(1080),
  aspectRatio: AspectRatioSchema.default('16:9'),
  backgroundColor: z.string().default('#0b0f17'),
});

export const ContainerTagsSchema = z.object({
  title: z.string().default(''),
  creator: z.string().default('Domios Studio'),
  year: z.string().default('2026'),
  copyright: z.string().default(''),
});

export const FrameIndexingSchema = z.object({
  sequenceIndexBase: z.number().int().nonnegative().default(1),
  keyframeIndexBase: z.number().int().nonnegative().default(0),
});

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
    creator: 'Domios Studio',
    year: '2026',
    copyright: '',
  }),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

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

export const CreateProjectRequestSchema = z.object({
  slug: ProjectSlugSchema,
  title: z.string().min(1).max(160),
  description: z.string().max(2000).optional(),
  fps: FrameRateSchema.optional(),
  aspectRatio: AspectRatioSchema.optional(),
  theme: StudioThemeSchema.optional(),
});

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

export const ImportCaptionsRequestSchema = z.object({
  trackId: z.string().min(1).default('cap_en'),
  language: z.string().min(2).default('en'),
  label: z.string().min(1).default('English'),
  content: z.string(),
  format: z.enum(['srt', 'vtt']).default('srt'),
});

// ============================================================================
// ULID Generator (Zero-Dependency, Lexicographically Sortable)
// ============================================================================

const ULID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function generateUlid(nowMs = Date.now()) {
  let t = Math.max(0, Math.floor(nowMs));
  let timeChars = '';
  for (let i = 0; i < 10; i++) {
    timeChars = ULID_ALPHABET[t % 32] + timeChars;
    t = Math.floor(t / 32);
  }
  const bytes = crypto.randomBytes(10);
  let randChars = '';
  let bits = 0;
  let value = 0;
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      randChars += ULID_ALPHABET[(value >>> bits) & 31];
    }
  }
  return (timeChars + randChars).slice(0, 26);
}

// ============================================================================
// Security & Path Containment
// ============================================================================

export class HttpError extends Error {
  constructor(status, message, code = 'error', details = undefined) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const IS_WINDOWS = process.platform === 'win32';

function normalizeForPrefixCompare(p) {
  const resolved = path.resolve(p);
  return IS_WINDOWS ? resolved.toLowerCase() : resolved;
}

export function isPathInside(baseDir, candidatePath) {
  const normBase = normalizeForPrefixCompare(baseDir);
  const normTarget = normalizeForPrefixCompare(candidatePath);
  if (normTarget === normBase) return true;
  const sep = normBase.endsWith(path.sep) ? '' : path.sep;
  return normTarget.startsWith(normBase + sep);
}

/**
 * Validates that a relative path segment list does not contain traversal,
 * absolute paths, Windows drive letters, null bytes, or symlink escapes.
 */
export async function resolveContainedPath(baseDir, ...segments) {
  const resolvedBase = path.resolve(baseDir);
  const cleanSegments = [];

  for (const rawSeg of segments) {
    if (typeof rawSeg !== 'string' || rawSeg.length === 0) {
      throw new HttpError(400, 'Invalid empty path segment', 'invalid_path');
    }
    if (rawSeg.includes('\0')) {
      throw new HttpError(400, 'Null byte in path is forbidden', 'path_traversal');
    }
    const normalized = rawSeg.replace(/\\/g, '/');
    if (
      normalized.startsWith('/') ||
      path.isAbsolute(rawSeg) ||
      /^[a-zA-Z]:/.test(normalized)
    ) {
      throw new HttpError(403, 'Absolute paths are forbidden', 'path_traversal');
    }
    const parts = normalized.split('/');
    for (const part of parts) {
      if (part === '..') {
        throw new HttpError(403, 'Path traversal ("..") is forbidden', 'path_traversal');
      }
      if (part === '' || part === '.') continue;
      cleanSegments.push(part);
    }
  }

  const candidate = path.resolve(resolvedBase, ...cleanSegments);
  if (!isPathInside(resolvedBase, candidate)) {
    throw new HttpError(403, 'Path escapes allowed root directory', 'path_traversal');
  }

  let realBase = null;
  try {
    realBase = await fs.realpath(resolvedBase);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }

  if (realBase !== null) {
    let probe = candidate;
    while (isPathInside(resolvedBase, probe)) {
      try {
        const realProbe = await fs.realpath(probe);
        if (!isPathInside(realBase, realProbe)) {
          throw new HttpError(403, 'Symlink escapes allowed workspace root', 'symlink_escape');
        }
        break;
      } catch (err) {
        if (err instanceof HttpError) throw err;
        if (err && err.code === 'ENOENT') {
          if (normalizeForPrefixCompare(probe) === normalizeForPrefixCompare(resolvedBase)) {
            break;
          }
          const parent = path.dirname(probe);
          if (parent === probe) break;
          probe = parent;
          continue;
        }
        throw err;
      }
    }
  }

  return candidate;
}

export function assertValidSlug(slug) {
  if (typeof slug !== 'string' || slug.includes('..') || slug.includes('/') || slug.includes('\\') || slug.includes('\0')) {
    throw new HttpError(400, 'Invalid project slug', 'invalid_slug');
  }
  const parsed = ProjectSlugSchema.safeParse(slug);
  if (!parsed.success) {
    throw new HttpError(400, 'Invalid project slug format', 'invalid_slug', parsed.error.flatten());
  }
  return parsed.data;
}

export function sanitizeFilename(name, fallback = 'asset.bin') {
  const base = path.basename(String(name || fallback)).replace(/[\x00-\x1f<>:"/\\|?*]+/g, '_');
  const trimmed = base.replace(/^\.+/, '').trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') {
    return fallback;
  }
  return trimmed.slice(0, 180);
}

// ============================================================================
// Atomic File IO & Per-Slug Serialization
// ============================================================================

const slugLocks = new Map();

export async function withSlugLock(slug, fn) {
  const prev = slugLocks.get(slug) ?? Promise.resolve();
  let release;
  const next = new Promise((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => next);
  slugLocks.set(slug, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (slugLocks.get(slug) === chained) {
      slugLocks.delete(slug);
    }
  }
}

export async function atomicWriteFile(filePath, data) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpName = `${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  const handle = await fs.open(tmpPath, 'w');
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    if (IS_WINDOWS && (err?.code === 'EPERM' || err?.code === 'EBUSY')) {
      await new Promise((r) => setTimeout(r, 25));
      await fs.rename(tmpPath, filePath);
    } else {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
  }
}

export async function atomicWriteJson(filePath, obj) {
  const text = JSON.stringify(obj, null, 2) + '\n';
  await atomicWriteFile(filePath, text);
}

// ============================================================================
// Project Defaults & Store
// ============================================================================

export function createEmptyProjectState(params) {
  const now = params.nowIso ?? new Date().toISOString();
  const aspectRatio = params.aspectRatio ?? '16:9';
  const dimensions = ASPECT_RATIO_DIMENSIONS[aspectRatio] ?? { width: 1920, height: 1080 };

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
        creator: 'Domios Studio',
        year: now.slice(0, 4),
        copyright: `Copyright ${now.slice(0, 4)} Domios`,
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
        { id: 'trk_video_1', kind: 'video', name: 'Main Video', order: 0, visible: true, muted: false, solo: false, locked: false, heightPx: 68 },
        { id: 'trk_scene3d_1', kind: 'scene3d', name: '3D / HTML Scenes', order: 1, visible: true, muted: false, solo: false, locked: false, heightPx: 68 },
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

export const PROJECT_SUBDIRS = [
  'media',
  'media/feedback',
  'sources',
  'sources/generated',
  'sources/camera',
  'scenes',
  'overlays',
  'captions',
  'thumbs',
  'waveforms',
  'renders',
];

export class ProjectStore {
  constructor({ workspaceDir, projectsDir }) {
    this.workspaceDir = path.resolve(workspaceDir);
    this.projectsDir = path.resolve(projectsDir ?? path.join(this.workspaceDir, 'projects'));
  }

  async ensureRoot() {
    await fs.mkdir(this.projectsDir, { recursive: true });
  }

  async getProjectDir(slug) {
    const validSlug = assertValidSlug(slug);
    await this.ensureRoot();
    return resolveContainedPath(this.projectsDir, validSlug);
  }

  async getProjectJsonPath(slug) {
    const dir = await this.getProjectDir(slug);
    return resolveContainedPath(dir, 'project.json');
  }

  async ensureProjectDirs(slug) {
    const dir = await this.getProjectDir(slug);
    await fs.mkdir(dir, { recursive: true });
    for (const sub of PROJECT_SUBDIRS) {
      await fs.mkdir(path.join(dir, sub), { recursive: true });
    }
    return dir;
  }

  async listProjects() {
    await this.ensureRoot();
    const entries = await fs.readdir(this.projectsDir, { withFileTypes: true });
    const summaries = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const slugCheck = ProjectSlugSchema.safeParse(entry.name);
      if (!slugCheck.success) continue;
      try {
        const project = await this.getProject(entry.name);
        summaries.push({
          slug: project.metadata.slug,
          title: project.metadata.title,
          updatedAt: project.metadata.updatedAt,
          durationSec: project.metadata.durationSec,
          aspectRatio: project.metadata.canvas.aspectRatio,
          revision: project.metadata.revision,
        });
      } catch {
        // Ignore directories without valid project.json
      }
    }

    const isStressSlug = (slug) => slug === 'stress-5min' || String(slug || '').startsWith('stress-');
    summaries.sort((a, b) => {
      const aStress = isStressSlug(a.slug);
      const bStress = isStressSlug(b.slug);
      if (aStress !== bStress) return aStress ? 1 : -1;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
    return summaries;
  }

  async getProject(slug) {
    const jsonPath = await this.getProjectJsonPath(slug);
    let rawText;
    try {
      rawText = await fs.readFile(jsonPath, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') {
        throw new HttpError(404, `Project '${slug}' not found`, 'project_not_found');
      }
      throw err;
    }
    let parsedJson;
    try {
      parsedJson = JSON.parse(rawText);
    } catch (err) {
      throw new HttpError(500, `Corrupt project.json for '${slug}'`, 'corrupt_project', err.message);
    }
    const validated = ProjectStateSchema.safeParse(parsedJson);
    if (!validated.success) {
      throw new HttpError(500, `Invalid project.json schema for '${slug}'`, 'invalid_project_schema', validated.error.flatten());
    }
    return validated.data;
  }

  async createProject(rawInput) {
    const parsed = CreateProjectRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new HttpError(400, 'Invalid create project payload', 'validation_error', parsed.error.flatten());
    }
    const { slug } = parsed.data;
    return withSlugLock(slug, async () => {
      const jsonPath = await this.getProjectJsonPath(slug);
      try {
        await fs.access(jsonPath);
        throw new HttpError(409, `Project '${slug}' already exists`, 'project_exists');
      } catch (err) {
        if (err instanceof HttpError) throw err;
        if (err?.code !== 'ENOENT') throw err;
      }

      await this.ensureProjectDirs(slug);
      const project = createEmptyProjectState(parsed.data);
      await atomicWriteJson(jsonPath, project);
      return project;
    });
  }

  async duplicateProject(sourceSlug, { newSlug, title }) {
    const srcSlug = assertValidSlug(sourceSlug);
    const dstSlug = assertValidSlug(newSlug);
    if (srcSlug === dstSlug) {
      throw new HttpError(400, 'Destination slug must differ from source slug', 'validation_error');
    }
    const srcDir = await this.getProjectDir(srcSlug);
    const dstDir = await this.getProjectDir(dstSlug);
    const [firstLock, secondLock] = [srcSlug, dstSlug].sort();

    return withSlugLock(firstLock, () =>
      withSlugLock(secondLock, async () => {
        const srcProject = await this.getProject(srcSlug);
        try {
          await fs.access(dstDir);
          throw new HttpError(409, `Project '${dstSlug}' already exists`, 'project_exists');
        } catch (err) {
          if (err instanceof HttpError) throw err;
          if (err?.code !== 'ENOENT') throw err;
        }

        await fs.cp(srcDir, dstDir, {
          recursive: true,
          filter: (srcPath) => {
            const rel = path.relative(srcDir, srcPath).replace(/\\/g, '/');
            if (!rel) return true;
            if (rel === 'renders' || rel.startsWith('renders/')) return false;
            if (rel === 'exports' || rel.startsWith('exports/')) return false;
            const base = path.basename(rel).toLowerCase();
            if (
              base === 'jobs.json' ||
              base === 'export-jobs.json' ||
              base === 'exports.json' ||
              base === 'export-history.json'
            ) {
              return false;
            }
            return true;
          },
        });
        await this.ensureProjectDirs(dstSlug);
        const nowIso = new Date().toISOString();
        const cloned = structuredClone(srcProject);
        cloned.metadata.slug = dstSlug;
        cloned.metadata.title = title || `${srcProject.metadata.title} (Copy)`;
        cloned.metadata.revision = 1;
        cloned.metadata.createdAt = nowIso;
        cloned.metadata.updatedAt = nowIso;
        cloned.changeLog = [];
        cloned.comments = [];
        cloned.lease = null;
        const jsonPath = await this.getProjectJsonPath(dstSlug);
        await atomicWriteJson(jsonPath, ProjectStateSchema.parse(cloned));
        return this.getProject(dstSlug);
      }),
    );
  }

  async renameProject(sourceSlug, { title, newSlug }) {
    const srcSlug = assertValidSlug(sourceSlug);
    if (newSlug && newSlug !== srcSlug) {
      const dstSlug = assertValidSlug(newSlug);
      const srcDir = await this.getProjectDir(srcSlug);
      const dstDir = await this.getProjectDir(dstSlug);
      const [firstLock, secondLock] = [srcSlug, dstSlug].sort();
      return withSlugLock(firstLock, () =>
        withSlugLock(secondLock, async () => {
          const current = await this.getProject(srcSlug);
          try {
            await fs.access(dstDir);
            throw new HttpError(409, `Project '${dstSlug}' already exists`, 'project_exists');
          } catch (err) {
            if (err instanceof HttpError) throw err;
            if (err?.code !== 'ENOENT') throw err;
          }
          await fs.rename(srcDir, dstDir);
          const nowIso = new Date().toISOString();
          current.metadata.slug = dstSlug;
          if (title) current.metadata.title = title;
          current.metadata.revision += 1;
          current.metadata.updatedAt = nowIso;
          const jsonPath = await this.getProjectJsonPath(dstSlug);
          const validated = ProjectStateSchema.parse(current);
          await atomicWriteJson(jsonPath, validated);
          return validated;
        }),
      );
    }

    const { project } = await this.mutateProject(srcSlug, (draft) => {
      if (title && typeof title === 'string' && title.trim()) {
        draft.metadata.title = title.trim();
      }
    });
    return project;
  }

  async saveProject(slug, rawProject, { expectedRevision } = {}) {
    const validSlug = assertValidSlug(slug);
    const parsed = ProjectStateSchema.safeParse(rawProject);
    if (!parsed.success) {
      throw new HttpError(400, 'Invalid project payload', 'validation_error', parsed.error.flatten());
    }
    if (parsed.data.metadata.slug !== validSlug) {
      throw new HttpError(400, `Project metadata.slug '${parsed.data.metadata.slug}' does not match route slug '${validSlug}'`, 'slug_mismatch');
    }

    return withSlugLock(validSlug, async () => {
      const jsonPath = await this.getProjectJsonPath(validSlug);
      let current = null;
      try {
        const text = await fs.readFile(jsonPath, 'utf8');
        current = ProjectStateSchema.parse(JSON.parse(text));
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          if (err instanceof HttpError) throw err;
        }
      }

      if (expectedRevision !== undefined && current && current.metadata.revision !== expectedRevision) {
        throw new HttpError(
          409,
          `Revision conflict: expected ${expectedRevision}, current is ${current.metadata.revision}`,
          'revision_conflict',
          { expectedRevision, currentRevision: current.metadata.revision },
        );
      }

      await this.ensureProjectDirs(validSlug);
      const nextRevision = current ? current.metadata.revision + 1 : parsed.data.metadata.revision + 1;
      const nowIso = new Date().toISOString();
      const nextProject = {
        ...parsed.data,
        metadata: {
          ...parsed.data.metadata,
          slug: validSlug,
          revision: nextRevision,
          createdAt: current?.metadata.createdAt ?? parsed.data.metadata.createdAt,
          updatedAt: nowIso,
        },
      };

      await atomicWriteJson(jsonPath, nextProject);
      return nextProject;
    });
  }

  async mutateProject(slug, mutator) {
    const validSlug = assertValidSlug(slug);
    return withSlugLock(validSlug, async () => {
      const current = await this.getProject(validSlug);
      const draft = structuredClone(current);
      const result = await mutator(draft, current);
      const validated = ProjectStateSchema.parse(draft);
      const nowIso = new Date().toISOString();
      validated.metadata.revision = current.metadata.revision + 1;
      validated.metadata.updatedAt = nowIso;
      const jsonPath = await this.getProjectJsonPath(validSlug);
      await atomicWriteJson(jsonPath, validated);
      return { project: validated, previousProject: current, result };
    });
  }

  async deleteProject(slug) {
    const validSlug = assertValidSlug(slug);
    return withSlugLock(validSlug, async () => {
      const dir = await this.getProjectDir(validSlug);
      try {
        await fs.access(dir);
      } catch (err) {
        if (err?.code === 'ENOENT') {
          throw new HttpError(404, `Project '${validSlug}' not found`, 'project_not_found');
        }
        throw err;
      }
      await fs.rm(dir, { recursive: true, force: true });
      return { ok: true, slug: validSlug };
    });
  }

  buildDeliveryManifest(project) {
    const mediaById = new Map(project.mediaBin.map((asset) => [asset.id, asset]));
    const sortedClips = [...project.timeline.clips].sort((a, b) => a.startSec - b.startSec);

    const scenes = sortedClips
      .filter((clip) => {
        const asset = clip.mediaId ? mediaById.get(clip.mediaId) : null;
        return (asset && asset.kind === 'html_scene') || Boolean(clip.textContent);
      })
      .map((clip) => {
        const asset = clip.mediaId ? mediaById.get(clip.mediaId) : null;
        const visibleCopy = [];
        if (clip.textContent?.text) {
          visibleCopy.push(clip.textContent.text);
        }
        if (clip.sceneProps && typeof clip.sceneProps.headline === 'string') {
          visibleCopy.push(clip.sceneProps.headline);
        } else if (asset?.defaultProps && typeof asset.defaultProps.headline === 'string') {
          visibleCopy.push(asset.defaultProps.headline);
        }
        return {
          clipId: clip.id,
          sceneId: asset?.sceneId ?? null,
          name: clip.name,
          startSec: clip.startSec,
          durationSec: clip.durationSec,
          appBuildRef: asset?.appBuildRef,
          visibleCopy,
        };
      });

    const activeTrack =
      project.captions.tracks.find((t) => t.id === project.captions.activeTrackId) ??
      project.captions.tracks[0];
    const captions = activeTrack ? [...activeTrack.cues].sort((a, b) => a.startSec - b.startSec) : [];

    const generatedAssets = project.mediaBin
      .filter((asset) => asset.kind === 'generated' && asset.provenance)
      .map((asset) => ({
        mediaId: asset.id,
        name: asset.name,
        relPath: asset.relPath,
        slot: asset.provenance.slot,
        modelName: asset.provenance.modelName,
        modelLicense: asset.provenance.modelLicense,
        workflowRelPath: asset.provenance.workflowRelPath,
        seed: asset.provenance.seed,
      }));

    return {
      projectSlug: project.metadata.slug,
      title: project.metadata.title,
      generatedAt: new Date().toISOString(),
      scenes,
      captions,
      generatedAssets,
    };
  }
}

// ============================================================================
// Captions SRT/VTT Serialization & Parsing
// ============================================================================

export function cuesToSrt(cues) {
  const sorted = [...(cues || [])].sort((a, b) => a.startSec - b.startSec);
  if (sorted.length === 0) return '';
  const nodes = sorted.map((cue) => ({
    type: 'cue',
    data: {
      start: Math.max(0, Math.round(cue.startSec * 1000)),
      end: Math.max(1, Math.round(cue.endSec * 1000)),
      text: cue.speaker ? `${cue.speaker}: ${cue.text}` : cue.text,
    },
  }));
  return stringifySubtitleSync(nodes, { format: 'SRT' });
}

export function parseCaptionsText(content, format = 'srt') {
  const trimmed = String(content ?? '').trim();
  if (!trimmed) return [];
  const normalized =
    format === 'vtt' && !trimmed.startsWith('WEBVTT')
      ? `WEBVTT\n\n${trimmed}`
      : trimmed;
  const nodes = parseSubtitleSync(normalized);
  const cues = [];
  let idx = 1;
  for (const node of nodes) {
    if (node.type !== 'cue' || !node.data) continue;
    const startSec = Math.max(0, Number(node.data.start) / 1000);
    const endSec = Math.max(startSec + 0.05, Number(node.data.end) / 1000);
    const text = String(node.data.text ?? '').trim();
    if (!text) continue;
    cues.push({
      id: `cue_${idx++}`,
      startSec,
      endSec,
      text,
    });
  }
  return cues;
}
