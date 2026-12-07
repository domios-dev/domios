import { z } from 'zod';
import {
  PROJECT_SCHEMA_VERSION,
  ProjectSlugSchema,
  AspectRatioSchema,
  StudioThemeSchema,
  FrameRateSchema,
  ActorSchema,
  EditLeaseSchema,
  SceneParamDefSchema,
  MusicLockSchema,
  AppLinkSchema,
  BeatGridSchema,
  ClayRevealSchema,
  ClipRefSchema,
  ShotCardSchema,
  GenerationSchema,
  ClipTakeSchema,
  AspectFramingSchema,
  SceneKindSchema,
  MediaAssetSchema,
  TimelineTrackSchema,
  ClipKeyframeSchema,
  BlendModeSchema,
  BlendRegionSchema,
  ClipDuckingSchema,
  ClipTransitionSchema,
  ClipMatteModeSchema,
  LayerMaskSchema,
  CompositingKeyframeSchema,
  ClipTransformSchema,
  TextClipContentSchema,
  ClipOverlaySchema,
  EffectRegionSchema
} from './project-base-schema.mjs';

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
  matteMediaId: z.string().min(1).optional(),
  matteMode: ClipMatteModeSchema.optional(),
  freezeFrameSec: z.number().nonnegative().optional(),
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

