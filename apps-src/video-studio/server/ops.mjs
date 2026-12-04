import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  ASPECT_RATIO_DIMENSIONS,
  ActorSchema,
  AppLinkFollowSchema,
  AppLinkSchema,
  AspectFramingSchema,
  AspectRatioSchema,
  BeatGridSchema,
  BlendAlignSchema,
  BlendModeSchema,
  ChangeLogEntrySchema,
  ClayRevealSchema,
  ClipOverlaySchema,
  ClipRefRoleSchema,
  ClipRefSchema,
  ClipStatusSchema,
  ClipTakeSchema,
  ClipTransitionSchema,
  CommentBboxSchema,
  CompositingEasingSchema,
  CompositingKeyframeSchema,
  CubicBezierTupleSchema,
  EffectRegionKindSchema,
  EffectRegionSchema,
  FrameRateSchema,
  GenerationGpuSchema,
  GenerationMachineSchema,
  GenerationSchema,
  GenerationStatusSchema,
  HttpError,
  KeyframeEasingSchema,
  LayerBlendModeSchema,
  LayerMaskModeSchema,
  LayerMaskSchema,
  LayerMaskShapeSchema,
  LayerScaleSchema,
  LayerTransformSchema,
  MusicLockSchema,
  OverlayManifestSchema,
  OverlayParamDefSchema,
  ProjectStateSchema,
  RegionCommentSchema,
  RevealDirectionSchema,
  SceneJsonSchema,
  ShotCardSchema,
  ShotSlotGuidePassSchema,
  ShotSlotKeySchema,
  ShotSlotRecipeSchema,
  ShotSlotRefSchema,
  ShotSlotSchema,
  ShotSlotStatusSchema,
  ShotSlotTakeSchema,
  SourceTransportSchema,
  StudioThemeSchema,
  TextClipContentSchema,
  TimelineClipBaseSchema,
  TimelineClipSchema,
  Vec2Schema,
  atomicWriteJson,
  generateUlid,
  getDefaultEffectDeclaredParams,
  parseCaptionsText,
  resolveContainedPath,
  resolveShotSlotPlayback,
  validateOverlayManifestAndParams,
  validateOverlayParamValue,
} from './projects.mjs';
import {
  createDefaultLayerTransform,
  expandCompositingPreset,
  isValidCompositingProperty,
  normalizeLayerMask,
  normalizeLayerTransform,
  parseMaskPropertyPath,
  resolveBeatTimeSec,
} from '../src/shared/compositing-core.mjs';
import {
  EngineAdapterManifestSchema,
  StudioConfigSchema,
  redactSecrets,
  validateSecretHygiene,
} from './config.mjs';
import {
  applyAudioRelinkToDraft,
  readAudioLinkContract,
  upsertAppLinkMediaAsset,
} from './audio-link.mjs';

const OWNER_CUT_LOCK_MS = 10_000;
const OWNER_COALESCE_WINDOW_MS = 10_000;

const COALESCABLE_OWNER_OPS = new Set([
  'move_clip',
  'trim_clip',
  'update_clip',
  'set_speed',
  'set_volume',
  'set_duck',
  'set_transition',
  'set_pip',
  'set_scene_params',
  'set_blend_mode',
  'set_opacity_keys',
  'set_framing',
  'set_shot_card',
  'set_active_take',
  'set_audio_follow',
  'set_overlay_param',
  'update_overlay',
  'set_reveal',
  'update_effect_region',
  'set_effect_param',
  'set_blend_region',
  'edit_caption',
  'retime_caption',
  'set_format',
  'set_drop',
  'set_beat_grid',
  'slot_set',
  'slot_status',
  'slot_gate',
  'set_clip_transform',
  'update_clip_mask',
  'set_clip_keyframe',
]);

function getOpCoalesceTargetKey(op) {
  if (!op || typeof op !== 'object' || !COALESCABLE_OWNER_OPS.has(op.op)) return null;
  if (op.ripple) return null;
  switch (op.op) {
    case 'update_effect_region':
      return op.id ? `region:${op.id}` : null;
    case 'set_effect_param':
      return op.effectId ? `region:${op.effectId}` : null;
    case 'set_blend_region':
      return op.id
        ? `region:${op.id}`
        : op.upperClipId && op.lowerClipId
          ? `region:${op.upperClipId}:${op.lowerClipId}`
          : null;
    case 'set_reveal':
      return op.clipId ? `reveal:${op.clipId}` : 'reveal:project';
    case 'set_overlay_param':
    case 'update_overlay':
      return op.clipId ? `overlay:${op.clipId}` : null;
    case 'edit_caption':
    case 'retime_caption':
      return op.cueId ? `caption:${op.trackId || 'active'}:${op.cueId}` : null;
    case 'set_format':
      return 'project:format';
    case 'set_drop':
      return 'project:drop';
    case 'set_beat_grid':
      return 'project:beat_grid';
    case 'slot_set':
    case 'slot_status':
    case 'slot_gate':
      return op.clipId ? `clip:${op.clipId}` : op.shotId ? `slot:${op.shotId}` : null;
    default:
      return op.clipId ? `clip:${op.clipId}` : null;
  }
}

function getBatchCoalesceSignature(opsList) {
  if (!Array.isArray(opsList) || opsList.length !== 1) return null;
  const op = opsList[0];
  const targetKey = getOpCoalesceTargetKey(op);
  if (!targetKey) return null;
  return `${op.op}::${targetKey}`;
}

// ============================================================================
// Zod Schemas for All Typed Studio Ops (mirrors src/shared/ops.ts)
// ============================================================================

export const AddClipOpSchema = z.object({
  op: z.literal('add_clip'),
  clip: TimelineClipBaseSchema.partial().optional(),
  id: z.string().min(1).optional(),
  trackId: z.string().min(1).optional(),
  mediaId: z.string().nullable().optional(),
  name: z.string().min(1).optional(),
  startSec: z.number().nonnegative().optional(),
  durationSec: z.number().positive().optional(),
  inSec: z.number().nonnegative().optional(),
  outSec: z.number().positive().optional(),
  playbackRate: z.number().positive().optional(),
  volume: z.number().min(0).max(2).optional(),
  muted: z.boolean().optional(),
  status: ClipStatusSchema.optional(),
  blendMode: BlendModeSchema.optional(),
  sceneProps: z.record(z.string(), z.unknown()).optional(),
  textContent: TextClipContentSchema.optional(),
  ripple: z.boolean().optional(),
});

export const MoveClipOpSchema = z.object({
  op: z.literal('move_clip'),
  clipId: z.string().min(1),
  startSec: z.number().nonnegative(),
  trackId: z.string().min(1).optional(),
  ripple: z.boolean().optional(),
});

export const TrimClipOpSchema = z.object({
  op: z.literal('trim_clip'),
  clipId: z.string().min(1),
  startSec: z.number().nonnegative().optional(),
  endSec: z.number().positive().optional(),
  durationSec: z.number().positive().optional(),
  inSec: z.number().nonnegative().optional(),
  outSec: z.number().positive().optional(),
  playbackRate: z.number().positive().optional(),
  ripple: z.boolean().optional(),
});

export const UpdateClipOpSchema = z.object({
  op: z.literal('update_clip'),
  clipId: z.string().min(1),
  name: z.string().min(1).optional(),
  startSec: z.number().nonnegative().optional(),
  durationSec: z.number().positive().optional(),
  inSec: z.number().nonnegative().optional(),
  outSec: z.number().positive().optional(),
  playbackRate: z.number().positive().optional(),
  volume: z.number().min(0).max(2).optional(),
  muted: z.boolean().optional(),
  status: ClipStatusSchema.optional(),
});

export const SetSpeedOpSchema = z.object({
  op: z.literal('set_speed'),
  clipId: z.string().min(1),
  playbackRate: z.number().positive(),
});

export const SplitClipOpSchema = z.object({
  op: z.literal('split_clip'),
  clipId: z.string().min(1),
  atSec: z.number().nonnegative(),
  rightClipId: z.string().min(1).optional(),
});

export const RemoveClipOpSchema = z.object({
  op: z.literal('remove_clip'),
  clipId: z.string().min(1),
  ripple: z.boolean().optional(),
});

export const SwapClipsOpSchema = z.object({
  op: z.literal('swap_clips'),
  clipIdA: z.string().min(1),
  clipIdB: z.string().min(1),
});

export const SetTransitionOpSchema = z.object({
  op: z.literal('set_transition'),
  clipId: z.string().min(1),
  edge: z.enum(['in', 'out']).default('in'),
  transition: ClipTransitionSchema.nullable(),
});

export const SetVolumeOpSchema = z.object({
  op: z.literal('set_volume'),
  clipId: z.string().min(1),
  volume: z.number().min(0).max(2),
  muted: z.boolean().optional(),
});

export const SetDuckOpSchema = z.object({
  op: z.literal('set_duck'),
  clipId: z.string().min(1),
  enabled: z.boolean().default(true),
  targetDb: z.number().finite().default(-14),
  amount: z.number().min(0).max(1).optional(),
  triggerTrackId: z.string().optional(),
});

export const LinkAudioOpSchema = z.object({
  op: z.literal('link_audio'),
  clipId: z.string().min(1).optional(),
  trackId: z.string().min(1).optional(),
  app: z.string().min(1),
  project: z.string().min(1),
  target: z.string().min(1).default('mix'),
  follow: AppLinkFollowSchema.default('latest'),
  libraryRootId: z.string().min(1).optional(),
  startSec: z.number().nonnegative().optional(),
  title: z.string().min(1).optional(),
});

export const RelinkAudioOpSchema = z.object({
  op: z.literal('relink_audio'),
  clipId: z.string().min(1).optional(),
});

export const SetAudioFollowOpSchema = z.object({
  op: z.literal('set_audio_follow'),
  clipId: z.string().min(1),
  follow: AppLinkFollowSchema,
});

export const SetPipOpSchema = z.object({
  op: z.literal('set_pip'),
  clipId: z.string().min(1),
  corner: z.enum(['tl', 'tr', 'bl', 'br']).default('br'),
  size: z.union([z.literal(25), z.literal(33)]).default(25),
  insetPx: z.number().nonnegative().default(8),
  radiusPx: z.number().nonnegative().optional(),
});

export const SetSceneParamsOpSchema = z.object({
  op: z.literal('set_scene_params'),
  clipId: z.string().min(1),
  params: z.record(z.string(), z.unknown()),
  merge: z.boolean().default(true),
});

export const ReplaceSceneOpSchema = z.object({
  op: z.literal('replace_scene'),
  clipId: z.string().min(1),
  mediaId: z.string().min(1).optional(),
  sceneId: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
  durationSec: z.number().positive().optional(),
  sceneProps: z.record(z.string(), z.unknown()).optional(),
});

export const AddCaptionsOpSchema = z.object({
  op: z.literal('add_captions'),
  trackId: z.string().min(1).optional(),
  cues: z.array(
    z.object({
      id: z.string().min(1).optional(),
      startSec: z.number().nonnegative(),
      endSec: z.number().positive(),
      text: z.string(),
      speaker: z.string().optional(),
    }),
  ),
  replace: z.boolean().default(false),
});

export const EditCaptionOpSchema = z.object({
  op: z.literal('edit_caption'),
  trackId: z.string().min(1).optional(),
  cueId: z.string().min(1),
  text: z.string().optional(),
  startSec: z.number().nonnegative().optional(),
  endSec: z.number().positive().optional(),
  speaker: z.string().nullable().optional(),
  remove: z.boolean().optional(),
});

export const SetFormatOpSchema = z.object({
  op: z.literal('set_format'),
  aspectRatio: AspectRatioSchema.optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  fps: FrameRateSchema.optional(),
  theme: StudioThemeSchema.optional(),
  durationSec: z.number().positive().optional(),
  title: z.string().min(1).optional(),
  description: z.string().optional(),
});

export const AddMarkerOpSchema = z.object({
  op: z.literal('add_marker'),
  id: z.string().min(1).optional(),
  timeSec: z.number().nonnegative(),
  label: z.string().min(1),
  color: z.string().optional(),
  note: z.string().optional(),
});

export const ResolveNoteOpSchema = z.object({
  op: z.literal('resolve_note'),
  noteId: z.string().min(1).optional(),
  commentId: z.string().min(1).optional(),
  markerId: z.string().min(1).optional(),
  resolutionText: z.string().optional(),
});

export const SetBlendModeOpSchema = z.object({
  op: z.literal('set_blend_mode'),
  clipId: z.string().min(1),
  blendMode: BlendModeSchema,
});

export const OpacityKeyInputSchema = z.object({
  id: z.string().min(1).optional(),
  timeOffsetSec: z.number().nonnegative(),
  value: z.number().min(0).max(1),
  easing: KeyframeEasingSchema.default('linear'),
  bezier: CubicBezierTupleSchema.optional(),
});

export const SetOpacityKeysOpSchema = z.object({
  op: z.literal('set_opacity_keys'),
  clipId: z.string().min(1),
  keys: z.array(OpacityKeyInputSchema),
  replace: z.boolean().default(true),
});

export const SetBlendRegionOpSchema = z.object({
  op: z.literal('set_blend_region'),
  id: z.string().min(1).optional(),
  upperClipId: z.string().min(1),
  lowerClipId: z.string().min(1),
  duration: z.number().positive(),
  curve: KeyframeEasingSchema.default('easeInOut'),
  align: BlendAlignSchema.default('start'),
  generatedKeyIds: z.array(z.string()).optional(),
});

export const RemoveBlendRegionOpSchema = z.object({
  op: z.literal('remove_blend_region'),
  id: z.string().min(1).optional(),
  upperClipId: z.string().min(1).optional(),
  lowerClipId: z.string().min(1).optional(),
});

export const AddEffectRegionOpSchema = z.object({
  op: z.literal('add_effect_region'),
  id: z.string().min(1).optional(),
  kind: EffectRegionKindSchema,
  upperClipId: z.string().min(1),
  lowerClipId: z.string().min(1),
  startSec: z.number().nonnegative().optional(),
  endSec: z.number().nonnegative().optional(),
  label: z.string().min(1).optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  declaredParams: z.array(OverlayParamDefSchema).optional(),
});

export const UpdateEffectRegionOpSchema = z.object({
  op: z.literal('update_effect_region'),
  id: z.string().min(1),
  upperClipId: z.string().min(1).optional(),
  lowerClipId: z.string().min(1).optional(),
  startSec: z.number().nonnegative().optional(),
  endSec: z.number().nonnegative().optional(),
  label: z.string().min(1).optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  declaredParams: z.array(OverlayParamDefSchema).optional(),
});

export const RemoveEffectRegionOpSchema = z.object({
  op: z.literal('remove_effect_region'),
  id: z.string().min(1),
});

export const SetEffectParamOpSchema = z.object({
  op: z.literal('set_effect_param'),
  effectId: z.string().min(1),
  key: z.string().min(1),
  value: z.unknown(),
});

export const AddGenerationOpSchema = z.object({
  op: z.literal('add_generation'),
  id: z.string().min(1).optional(),
  clipId: z.string().min(1).optional(),
  trackId: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
  startSec: z.number().nonnegative().optional(),
  durationSec: z.number().positive().default(5),
  engineId: z.string().optional(),
  generator: z.string().optional(),
  model: z.string().optional(),
  workflow: z.string().optional(),
  recipe: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
  version: z.number().int().nonnegative().optional(),
  newestPassedVersion: z.number().int().nonnegative().optional(),
  gateVerdict: z.string().optional(),
  originalRefHash: z.string().optional(),
  status: GenerationStatusSchema.optional(),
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
  refs: z.array(ClipRefSchema).optional(),
});

export const UpdateGenerationOpSchema = z.object({
  op: z.literal('update_generation'),
  clipId: z.string().min(1).optional(),
  generationId: z.string().min(1).optional(),
  status: GenerationStatusSchema.optional(),
  progress: z.number().min(0).max(100).optional(),
  eta: z.union([z.number().nonnegative(), z.string()]).optional(),
  engineId: z.string().optional(),
  recipe: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
  version: z.number().int().nonnegative().optional(),
  newestPassedVersion: z.number().int().nonnegative().optional(),
  gateVerdict: z.string().optional(),
  originalRefHash: z.string().optional(),
  nodeId: z.string().min(1).optional(),
  nodeName: z.string().min(1).optional(),
  gpuLabel: z.string().min(1).optional(),
  machine: GenerationMachineSchema.optional(),
  gpu: GenerationGpuSchema.optional(),
  sourceTransport: SourceTransportSchema.optional(),
  queuePosition: z.number().int().nonnegative().optional(),
  thumbPath: z.string().optional(),
  prompt: z.string().optional(),
  seed: z.number().int().optional(),
  union: z.union([z.number(), z.string()]).optional(),
  cfg: z.number().optional(),
  recipeJson: z.record(z.string(), z.unknown()).optional(),
  workflowApiPath: z.string().optional(),
  runDir: z.string().optional(),
});

export const CompleteGenerationOpSchema = z.object({
  op: z.literal('complete_generation'),
  clipId: z.string().min(1).optional(),
  generationId: z.string().min(1).optional(),
  takeId: z.string().min(1).optional(),
  mediaId: z.string().min(1).optional(),
  mediaPath: z.string().optional(),
  thumbPath: z.string().optional(),
  durationSec: z.number().positive().optional(),
  originalRefHash: z.string().optional(),
  engineId: z.string().optional(),
  recipe: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
  nodeName: z.string().optional(),
  sourceTransport: SourceTransportSchema.optional(),
  gateVerdict: z.string().optional(),
  version: z.number().int().nonnegative().optional(),
});

export const FailGenerationOpSchema = z.object({
  op: z.literal('fail_generation'),
  clipId: z.string().min(1).optional(),
  generationId: z.string().min(1).optional(),
  reason: z.string().min(1),
});

export const AttachRefOpSchema = z.object({
  op: z.literal('attach_ref'),
  clipId: z.string().min(1),
  ref: ClipRefSchema.extend({
    id: z.string().min(1).optional(),
  }),
});

export const RemoveRefOpSchema = z.object({
  op: z.literal('remove_ref'),
  clipId: z.string().min(1),
  refId: z.string().min(1),
  force: z.boolean().optional(),
});

export const SetMusicLockOpSchema = z.object({
  op: z.literal('set_music_lock'),
  musicLock: MusicLockSchema.nullable().optional(),
  track: z.string().min(1).optional(),
  trackPath: z.string().optional(),
  startS: z.number().nonnegative().optional(),
  dropFrame: z.number().int().nonnegative().optional(),
  fps: z.number().positive().optional(),
  keepNativeAudio: z.boolean().optional(),
});

export const SetDropOpSchema = z.object({
  op: z.literal('set_drop'),
  dropFrame: z.number().int().nonnegative(),
  fps: z.number().positive().optional(),
});

export const SetActiveTakeOpSchema = z.object({
  op: z.literal('set_active_take'),
  clipId: z.string().min(1),
  takeId: z.string().min(1),
});

export const SetFramingOpSchema = z.object({
  op: z.literal('set_framing'),
  clipId: z.string().min(1),
  aspect: AspectRatioSchema,
  framing: AspectFramingSchema.nullable(),
});

export const SetBeatGridOpSchema = z.object({
  op: z.literal('set_beat_grid'),
  beatGrid: BeatGridSchema.nullable().optional(),
  bpm: z.number().positive().optional(),
  fps: z.number().positive().optional(),
  offsetSec: z.number().finite().optional(),
  beatsPerBar: z.number().int().positive().optional(),
  beats: BeatGridSchema.shape.beats.optional(),
});

export const SetRevealOpSchema = z.object({
  op: z.literal('set_reveal'),
  clipId: z.string().min(1).optional(),
  reveal: ClayRevealSchema.nullable().optional(),
  enabled: z.boolean().optional(),
  startFrame: z.number().int().nonnegative().optional(),
  endFrame: z.number().int().nonnegative().optional(),
  lengthFrames: z.number().int().positive().optional(),
  direction: RevealDirectionSchema.optional(),
  angleDeg: z.number().finite().optional(),
  bandWidth: z.number().positive().optional(),
  clayMediaId: z.string().optional(),
});

export const SetShotCardOpSchema = z.object({
  op: z.literal('set_shot_card'),
  clipId: z.string().min(1),
  shotCard: ShotCardSchema.nullable(),
});

export const QueueAddOpSchema = z.object({
  op: z.literal('queue_add'),
  clipId: z.string().min(1).optional(),
  generationId: z.string().min(1).optional(),
  position: z.number().int().nonnegative().optional(),
  version: z.number().int().nonnegative().optional(),
  newestPassedVersion: z.number().int().nonnegative().optional(),
});

export const QueueRemoveOpSchema = z.object({
  op: z.literal('queue_remove'),
  clipId: z.string().min(1).optional(),
  generationId: z.string().min(1).optional(),
});

export const QueueReorderOpSchema = z.object({
  op: z.literal('queue_reorder'),
  order: z.array(z.string().min(1)).optional(),
  clipId: z.string().min(1).optional(),
  generationId: z.string().min(1).optional(),
  position: z.number().int().nonnegative().optional(),
});

export const ImportRunOpSchema = z.object({
  op: z.literal('import_run'),
  runDir: z.string().min(1),
  clipId: z.string().min(1).optional(),
  trackId: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
  startSec: z.number().nonnegative().optional(),
  durationSec: z.number().positive().optional(),
  engineId: z.string().optional(),
  generator: z.string().optional(),
  model: z.string().optional(),
  workflow: z.string().optional(),
  nodeId: z.string().min(1).optional(),
  nodeName: z.string().min(1).optional(),
  gpuLabel: z.string().min(1).optional(),
  machine: GenerationMachineSchema.optional(),
  gpu: GenerationGpuSchema.optional(),
  sourceTransport: SourceTransportSchema.optional(),
  seed: z.number().int().optional(),
  union: z.union([z.number(), z.string()]).optional(),
  cfg: z.number().optional(),
  prompt: z.string().optional(),
  promptPath: z.string().optional(),
  recipeJson: z.record(z.string(), z.unknown()).optional(),
  workflowApiPath: z.string().optional(),
  mediaId: z.string().optional(),
  mediaPath: z.string().optional(),
  thumbPath: z.string().optional(),
  shotCard: ShotCardSchema.optional(),
  refs: z.array(ClipRefSchema).optional(),
});

export const RestoreClipOpSchema = z.object({
  op: z.literal('restore_clip'),
  clip: TimelineClipSchema,
});

export const RemoveMarkerOpSchema = z.object({
  op: z.literal('remove_marker'),
  markerId: z.string().min(1),
});

export const AddOverlayOpSchema = z.object({
  op: z.literal('add_overlay'),
  clipId: z.string().min(1).optional(),
  trackId: z.string().min(1).optional(),
  overlayId: z.string().min(1),
  overlayDir: z.string().min(1),
  manifest: OverlayManifestSchema,
  params: z.record(z.string(), z.unknown()).optional(),
  name: z.string().min(1).optional(),
  startSec: z.number().nonnegative().optional(),
  durationSec: z.number().positive().optional(),
});

export const SetOverlayParamOpSchema = z.object({
  op: z.literal('set_overlay_param'),
  clipId: z.string().min(1),
  key: z.string().min(1),
  value: z.unknown(),
});

export const UpdateOverlayOpSchema = z.object({
  op: z.literal('update_overlay'),
  clipId: z.string().min(1),
  manifest: OverlayManifestSchema.optional(),
  params: z.record(z.string(), z.unknown()).optional(),
});

export const ImportCaptionsOpSchema = z.object({
  op: z.literal('import_captions'),
  trackId: z.string().min(1).optional(),
  language: z.string().min(2).optional(),
  label: z.string().min(1).optional(),
  content: z.string(),
  format: z.enum(['srt', 'vtt']).default('srt'),
  replace: z.boolean().default(true),
});

export const RetimeCaptionOpSchema = z.object({
  op: z.literal('retime_caption'),
  trackId: z.string().min(1).optional(),
  cueId: z.string().min(1),
  startSec: z.number().nonnegative().optional(),
  endSec: z.number().positive().optional(),
  shiftSec: z.number().finite().optional(),
});

export const SlotSetOpSchema = z.object({
  op: z.literal('slot_set'),
  clipId: z.string().min(1).optional(),
  shotId: z.string().min(1).optional(),
  act: z.string().optional(),
  prompt: z.string().optional(),
  dialogue: z.string().optional(),
  voiceStem: z.string().optional(),
  beatSec: z.number().finite().optional(),
  beatBar: z.number().finite().optional(),
  holdFrames: z.number().int().nonnegative().optional(),
  ownerNote: z.string().optional(),
  riskScore: z.number().finite().optional(),
  recipe: ShotSlotRecipeSchema.optional(),
  guidePasses: z.array(ShotSlotGuidePassSchema).optional(),
  keys: z.array(ShotSlotKeySchema).optional(),
  refs: z.array(ShotSlotRefSchema).optional(),
  extraFields: z.record(z.string(), z.unknown()).optional(),
});

export const SlotGateOpSchema = z.object({
  op: z.literal('slot_gate'),
  clipId: z.string().min(1).optional(),
  shotId: z.string().min(1).optional(),
  gate: z.string().min(1),
  verdict: z.string().min(1),
});

export const SlotStatusOpSchema = z.object({
  op: z.literal('slot_status'),
  clipId: z.string().min(1).optional(),
  shotId: z.string().min(1).optional(),
  status: ShotSlotStatusSchema,
});

export const SlotTakeAddOpSchema = z.object({
  op: z.literal('slot_take_add'),
  clipId: z.string().min(1).optional(),
  shotId: z.string().min(1).optional(),
  id: z.string().min(1).optional(),
  label: z.string().optional(),
  path: z.string().min(1),
  engineId: z.string().optional(),
  recipeId: z.string().optional(),
  seed: z.number().int().optional(),
  gateVerdicts: z.record(z.string(), z.string()).optional(),
  note: z.string().optional(),
});

export const SlotTakeSelectOpSchema = z.object({
  op: z.literal('slot_take_select'),
  clipId: z.string().min(1).optional(),
  shotId: z.string().min(1).optional(),
  takeId: z.string().min(1),
});

export const SlotHoldOpSchema = z.object({
  op: z.literal('slot_hold'),
  clipId: z.string().min(1).optional(),
  shotId: z.string().min(1).optional(),
  reason: z.string().min(1),
  ownerNote: z.string().optional(),
});

export const SlotReleaseOpSchema = z.object({
  op: z.literal('slot_release'),
  clipId: z.string().min(1).optional(),
  shotId: z.string().min(1).optional(),
  status: ShotSlotStatusSchema.default('take_qa'),
});

const PartialLayerCropInputSchema = z.object({
  top: z.number().min(0).max(0.95).optional(),
  right: z.number().min(0).max(0.95).optional(),
  bottom: z.number().min(0).max(0.95).optional(),
  left: z.number().min(0).max(0.95).optional(),
});

const PartialLayerTransformInputSchema = z.object({
  position: Vec2Schema.optional(),
  scale: z.union([z.number().positive(), LayerScaleSchema]).optional(),
  rotation: z.number().finite().optional(),
  anchor: Vec2Schema.optional(),
  crop: PartialLayerCropInputSchema.optional(),
  opacity: z.number().min(0).max(1).optional(),
  blendMode: LayerBlendModeSchema.optional(),
});

export const SetClipTransformOpSchema = z.object({
  op: z.literal('set_clip_transform'),
  clipId: z.string().min(1),
  transform: PartialLayerTransformInputSchema,
  replace: z.boolean().default(false),
});

export const AddClipMaskOpSchema = z.object({
  op: z.literal('add_clip_mask'),
  clipId: z.string().min(1),
  mask: LayerMaskSchema.extend({
    id: z.string().min(1).optional(),
  }),
});

export const UpdateClipMaskOpSchema = z.object({
  op: z.literal('update_clip_mask'),
  clipId: z.string().min(1),
  index: z.number().int().nonnegative().optional(),
  maskId: z.string().min(1).optional(),
  patch: LayerMaskSchema.partial(),
});

export const RemoveClipMaskOpSchema = z.object({
  op: z.literal('remove_clip_mask'),
  clipId: z.string().min(1),
  index: z.number().int().nonnegative().optional(),
  maskId: z.string().min(1).optional(),
});

export const SetClipKeyframeOpSchema = z.object({
  op: z.literal('set_clip_keyframe'),
  clipId: z.string().min(1),
  id: z.string().min(1).optional(),
  property: z.string().min(1),
  timeSec: z.number().nonnegative().optional(),
  time: z.union([z.number(), z.string().min(1)]).optional(),
  beatRef: z.string().min(1).optional(),
  value: z.number().finite(),
  easing: CompositingEasingSchema.default('linear'),
  bezier: CubicBezierTupleSchema.optional(),
});

export const RemoveClipKeyframeOpSchema = z.object({
  op: z.literal('remove_clip_keyframe'),
  clipId: z.string().min(1),
  keyframeId: z.string().min(1).optional(),
  property: z.string().min(1).optional(),
  timeSec: z.number().nonnegative().optional(),
});

export const ApplyCompositingPresetOpSchema = z.object({
  op: z.literal('apply_compositing_preset'),
  preset: z.enum(['reveal-diagonal', 'pip', 'split-2up', 'split-3up']),
  clipId: z.string().min(1).optional(),
  clipIds: z.array(z.string().min(1)).optional(),
  options: z.record(z.string(), z.unknown()).optional(),
});

export const StudioOpSchema = z.discriminatedUnion('op', [
  AddClipOpSchema,
  MoveClipOpSchema,
  TrimClipOpSchema,
  UpdateClipOpSchema,
  SetSpeedOpSchema,
  SplitClipOpSchema,
  RemoveClipOpSchema,
  SwapClipsOpSchema,
  SetTransitionOpSchema,
  SetVolumeOpSchema,
  SetDuckOpSchema,
  LinkAudioOpSchema,
  RelinkAudioOpSchema,
  SetAudioFollowOpSchema,
  SetPipOpSchema,
  SetSceneParamsOpSchema,
  ReplaceSceneOpSchema,
  AddCaptionsOpSchema,
  EditCaptionOpSchema,
  ImportCaptionsOpSchema,
  RetimeCaptionOpSchema,
  SetFormatOpSchema,
  AddMarkerOpSchema,
  ResolveNoteOpSchema,
  AddOverlayOpSchema,
  SetOverlayParamOpSchema,
  UpdateOverlayOpSchema,
  SlotSetOpSchema,
  SlotGateOpSchema,
  SlotStatusOpSchema,
  SlotTakeAddOpSchema,
  SlotTakeSelectOpSchema,
  SlotHoldOpSchema,
  SlotReleaseOpSchema,
  SetClipTransformOpSchema,
  AddClipMaskOpSchema,
  UpdateClipMaskOpSchema,
  RemoveClipMaskOpSchema,
  SetClipKeyframeOpSchema,
  RemoveClipKeyframeOpSchema,
  ApplyCompositingPresetOpSchema,
  SetBlendModeOpSchema,
  SetOpacityKeysOpSchema,
  SetBlendRegionOpSchema,
  RemoveBlendRegionOpSchema,
  AddEffectRegionOpSchema,
  UpdateEffectRegionOpSchema,
  RemoveEffectRegionOpSchema,
  SetEffectParamOpSchema,
  AddGenerationOpSchema,
  UpdateGenerationOpSchema,
  CompleteGenerationOpSchema,
  FailGenerationOpSchema,
  AttachRefOpSchema,
  RemoveRefOpSchema,
  SetMusicLockOpSchema,
  SetDropOpSchema,
  SetActiveTakeOpSchema,
  SetFramingOpSchema,
  SetBeatGridOpSchema,
  SetRevealOpSchema,
  SetShotCardOpSchema,
  QueueAddOpSchema,
  QueueRemoveOpSchema,
  QueueReorderOpSchema,
  ImportRunOpSchema,
  RestoreClipOpSchema,
  RemoveMarkerOpSchema,
]);

export const OpsBatchRequestSchema = z.object({
  expectedRevision: z.number().int().nonnegative().optional(),
  actor: ActorSchema.default({ kind: 'agent' }),
  dryRun: z.boolean().optional(),
  ops: z.array(StudioOpSchema).min(1),
});

// ============================================================================
// Internal Helpers
// ============================================================================

const CUT_TOUCHING_OPS = new Set([
  'move_clip',
  'trim_clip',
  'split_clip',
  'remove_clip',
  'swap_clips',
  'set_transition',
  'set_blend_region',
  'remove_blend_region',
  'add_effect_region',
  'update_effect_region',
  'remove_effect_region',
  'restore_clip',
]);

function roundSec(n) {
  return Math.round(Number(n) * 1_000_000) / 1_000_000;
}

function formatTrackNotFoundError(draft, trackId) {
  const available = (draft.timeline?.tracks || []).map((t) => `${t.id} (${t.kind})`).join(', ');
  return new HttpError(
    400,
    `Track '${trackId}' not found. Available tracks: ${available || 'none'}`,
    'track_not_found',
    { trackId, availableTracks: (draft.timeline?.tracks || []).map((t) => t.id) },
  );
}

function formatZodIssuesSummary(zodError) {
  const issues = zodError?.issues || [];
  if (issues.length === 0) return 'Invalid ops batch payload';
  const parts = issues.slice(0, 4).map((iss) => {
    const p = iss.path && iss.path.length > 0 ? iss.path.join('.') : 'payload';
    let msg = iss.message || 'invalid value';
    if (Array.isArray(iss.options) && iss.options.length > 0 && !msg.includes(String(iss.options[0]))) {
      msg += ` (valid: ${iss.options.join(', ')})`;
    } else if (Array.isArray(iss.values) && iss.values.length > 0 && !msg.includes(String(iss.values[0]))) {
      msg += ` (valid: ${iss.values.join(', ')})`;
    }
    return `${p}: ${msg}`;
  });
  return `Invalid ops batch payload: ${parts.join('; ')}`;
}

async function assertContainedWorkspaceRelPath(rawPath, { workspaceDir, projectDir = null, fieldName = 'path', allowProject = true }) {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    throw new HttpError(403, `${fieldName} must be a non-empty relative path inside the workspace`, 'path_outside_workspace');
  }
  const normalized = rawPath.replace(/\\/g, '/');
  if (
    rawPath.includes('\0') ||
    path.isAbsolute(rawPath) ||
    normalized.startsWith('/') ||
    /^[a-zA-Z]:/.test(normalized)
  ) {
    throw new HttpError(
      403,
      `${fieldName} '${rawPath}' must be a workspace-relative path (absolute paths are forbidden)`,
      'path_outside_workspace',
    );
  }
  const roots = allowProject && projectDir ? [projectDir, workspaceDir] : [workspaceDir];
  let lastErr = null;
  for (const root of roots) {
    try {
      const resolved = await resolveContainedPath(root, rawPath);
      return resolved;
    } catch (err) {
      lastErr = err;
    }
  }
  throw new HttpError(
    403,
    `${fieldName} '${rawPath}' escapes allowed workspace root`,
    'path_outside_workspace',
    lastErr?.code ? { reason: lastErr.code } : undefined,
  );
}

function assertNoSecretsInOpPayload(value, fieldName) {
  if (value === undefined || value === null) return;
  const errors = validateSecretHygiene(value, [fieldName]);
  if (errors.length > 0) {
    throw new HttpError(400, errors[0].message, 'secret_not_allowed', { errors });
  }
}

function assertNotStaleVersion(draft, { targetClip = null, clipId = null, name = null, version, newestPassedVersion: explicitNewest }) {
  const candidateVersion =
    version ??
    targetClip?.generation?.version ??
    parseVersionNumber(targetClip?.shotCard?.version);

  let newestPassedVersion =
    explicitNewest ?? targetClip?.generation?.newestPassedVersion;

  for (const take of targetClip?.takes || []) {
    if (isPassVerdict(take.gateVerdict) && typeof take.version === 'number') {
      newestPassedVersion =
        newestPassedVersion === undefined
          ? take.version
          : Math.max(newestPassedVersion, take.version);
    }
  }

  for (const c of draft.timeline.clips) {
    const verdict =
      c.shotCard?.verdict || c.shotCard?.criticVerdict || c.generation?.gateVerdict;
    if (!isPassVerdict(verdict)) continue;
    const sameShot =
      (targetClip && c.id === targetClip.id) ||
      (clipId && c.id === clipId) ||
      (targetClip?.shotCard?.idea && c.shotCard?.idea && c.shotCard.idea === targetClip.shotCard.idea) ||
      (targetClip?.shotCard?.task && c.shotCard?.task && c.shotCard.task === targetClip.shotCard.task) ||
      (name && c.name === name);
    if (!sameShot) continue;
    const v = c.generation?.version ?? parseVersionNumber(c.shotCard?.version);
    if (v !== undefined) {
      newestPassedVersion =
        newestPassedVersion === undefined ? v : Math.max(newestPassedVersion, v);
    }
  }

  if (
    candidateVersion !== undefined &&
    newestPassedVersion !== undefined &&
    candidateVersion < newestPassedVersion
  ) {
    throw new HttpError(
      409,
      `Refusing to queue stale version v${candidateVersion} because v${newestPassedVersion} already passed.`,
      'stale_version',
      {
        error: 'stale_version',
        clipId: targetClip?.id || clipId || 'unknown',
        version: candidateVersion,
        newestPassedVersion,
      },
    );
  }
}

function pruneOwnerCutTimestamps(draft, nowMs) {
  if (!draft.ownerCutTimestamps || typeof draft.ownerCutTimestamps !== 'object') return;
  const pruned = {};
  for (const [cid, ts] of Object.entries(draft.ownerCutTimestamps)) {
    if (typeof ts === 'number' && nowMs - ts <= OWNER_CUT_LOCK_MS) {
      pruned[cid] = ts;
    }
  }
  draft.ownerCutTimestamps = pruned;
}

function assertPinnedOriginalRefPreserved(existingClip, replacementClip) {
  if (!existingClip) return;
  const existingRefs = [...(existingClip.refs || []), ...(existingClip.generation?.refs || [])];
  const pinnedOrigs = existingRefs.filter((r) => r.role === 'original_reference' && r.pinned !== false);
  if (pinnedOrigs.length === 0) return;
  const nextRefs = [...(replacementClip.refs || []), ...(replacementClip.generation?.refs || [])];
  for (const orig of pinnedOrigs) {
    const match = nextRefs.find(
      (r) =>
        r.role === 'original_reference' &&
        r.pinned !== false &&
        r.path === orig.path &&
        (!orig.sha256 || r.sha256 === orig.sha256) &&
        (!orig.originalPath || (r.originalPath || r.path) === orig.originalPath),
    );
    if (!match) {
      throw new HttpError(
        403,
        'Pinned original_reference cannot be removed, unpinned, or modified via restore_clip',
        'original_reference_pinned',
        {
          error: 'original_reference_pinned',
          clipId: existingClip.id,
          existingPath: orig.path,
        },
      );
    }
  }
}

function findClip(draft, clipId) {
  const idx = draft.timeline.clips.findIndex((c) => c.id === clipId);
  if (idx < 0) {
    throw new HttpError(404, `Clip '${clipId}' not found`, 'clip_not_found');
  }
  return { idx, clip: draft.timeline.clips[idx] };
}

function findSlotClip(draft, { clipId, shotId }) {
  let idx = -1;
  if (clipId) {
    idx = draft.timeline.clips.findIndex((c) => c.id === clipId);
  }
  if (idx < 0 && shotId) {
    idx = draft.timeline.clips.findIndex((c) => c.slot?.shotId === shotId);
  }
  if (idx < 0 && shotId) {
    idx = draft.timeline.clips.findIndex((c) => c.id === shotId);
  }
  if (idx < 0 && clipId) {
    idx = draft.timeline.clips.findIndex((c) => c.slot?.shotId === clipId);
  }
  if (idx < 0) {
    const label = shotId || clipId || 'unknown';
    throw new HttpError(404, `Shot slot '${label}' not found`, 'slot_not_found', { clipId, shotId });
  }
  const clip = draft.timeline.clips[idx];
  if (!clip.slot) {
    throw new HttpError(400, `Clip '${clip.id}' does not contain a shot slot`, 'not_a_shot_slot', {
      clipId: clip.id,
    });
  }
  return { idx, clip };
}

function assertSlotSpeedLock(clip, { playbackRate, nextDuration, nextIn, nextOut, opName = 'op' } = {}) {
  if (!clip?.slot) return;
  const shotId = clip.slot.shotId;
  if (playbackRate !== undefined && Math.abs(Number(playbackRate) - 1.0) > 1e-6) {
    throw new HttpError(
      409,
      `Shot slot '${shotId}' is speed-locked at 1.0x; silent retiming is forbidden (attempted ${playbackRate}x via ${opName}).`,
      'slot_speed_locked',
      {
        error: 'slot_speed_locked',
        shotId,
        clipId: clip.id,
        attemptedSpeed: Number(playbackRate),
        rule: 'speed_locked_1.0',
      },
    );
  }
  if (nextDuration !== undefined && nextIn !== undefined && nextOut !== undefined) {
    const sourceSpan = Number(nextOut) - Number(nextIn);
    if (Math.abs(sourceSpan - Number(nextDuration)) > 0.02) {
      throw new HttpError(
        409,
        `Shot slot '${shotId}' is speed-locked at 1.0x; silent retiming is forbidden (duration ${nextDuration}s != source span ${sourceSpan.toFixed(3)}s).`,
        'slot_speed_locked',
        {
          error: 'slot_speed_locked',
          shotId,
          clipId: clip.id,
          rule: 'speed_locked_1.0',
        },
      );
    }
  }
}

function formatOverlayParamValueForSummary(val) {
  if (val && typeof val === 'object') {
    if ('x' in val && 'y' in val) {
      return `(${val.x}, ${val.y})`;
    }
    return JSON.stringify(val);
  }
  return String(val);
}

function findGenerationClip(draft, { clipId, generationId }) {
  let idx = -1;
  if (clipId) {
    idx = draft.timeline.clips.findIndex((c) => c.id === clipId);
  }
  if (idx < 0 && generationId) {
    idx = draft.timeline.clips.findIndex((c) => c.generation?.id === generationId);
  }
  if (idx < 0) {
    throw new HttpError(
      404,
      `Generation clip '${clipId || generationId || 'unknown'}' not found`,
      'generation_not_found',
    );
  }
  return { idx, clip: draft.timeline.clips[idx] };
}

function resolveTargetClipIdsForCutCheck(draft, op) {
  const ids = new Set();
  if (op.clipId) ids.add(op.clipId);
  if (op.clipIdA) ids.add(op.clipIdA);
  if (op.clipIdB) ids.add(op.clipIdB);
  if (op.upperClipId) ids.add(op.upperClipId);
  if (op.lowerClipId) ids.add(op.lowerClipId);
  if (op.clip?.id) ids.add(op.clip.id);
  if (op.op === 'remove_blend_region' && op.id && Array.isArray(draft.blendRegions)) {
    const region = draft.blendRegions.find((r) => r.id === op.id);
    if (region) {
      if (region.upperClipId) ids.add(region.upperClipId);
      if (region.lowerClipId) ids.add(region.lowerClipId);
    }
  }
  if (
    (op.op === 'remove_effect_region' || op.op === 'update_effect_region') &&
    op.id &&
    Array.isArray(draft.timeline?.effectRegions)
  ) {
    const region = draft.timeline.effectRegions.find((r) => r.id === op.id);
    if (region) {
      if (region.upperClipId) ids.add(region.upperClipId);
      if (region.lowerClipId) ids.add(region.lowerClipId);
    }
  }

  // Also include directly adjacent clips on the same track sharing a cut boundary (within 0.2s)
  for (const id of [...ids]) {
    const clip = draft.timeline.clips.find((c) => c.id === id);
    if (!clip) continue;
    const clipStart = clip.startSec;
    const clipEnd = clip.startSec + clip.durationSec;
    for (const other of draft.timeline.clips) {
      if (other.id === id || other.trackId !== clip.trackId) continue;
      const otherEnd = other.startSec + other.durationSec;
      if (Math.abs(otherEnd - clipStart) <= 0.2 || Math.abs(other.startSec - clipEnd) <= 0.2) {
        ids.add(other.id);
      }
    }
  }
  return [...ids];
}

function assertOwnerCutNotRecentlyEdited(draft, actor, ops, nowMs) {
  if (actor.kind !== 'agent') return;
  const timestamps = draft.ownerCutTimestamps || {};
  for (const op of ops) {
    if (!CUT_TOUCHING_OPS.has(op.op)) continue;
    const touchedIds = resolveTargetClipIdsForCutCheck(draft, op);
    for (const cid of touchedIds) {
      const ts = timestamps[cid];
      if (typeof ts === 'number' && nowMs - ts <= OWNER_CUT_LOCK_MS) {
        throw new HttpError(
          409,
          `cut recently edited by owner (rev ${draft.metadata.revision}), re-read with vs status`,
          'owner_cut_conflict',
          {
            currentRevision: draft.metadata.revision,
            clipId: cid,
            ownerEditedAt: ts,
          },
        );
      }
    }
  }
}

async function readOptionalJson(filePath) {
  try {
    const text = await fs.readFile(filePath, 'utf8');
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function readOptionalText(filePath) {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

async function fileExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

const PLAIN_OP_LABELS = Object.freeze({
  add_clip: 'Added clip',
  move_clip: 'Moved clip',
  trim_clip: 'Trimmed clip',
  update_clip: 'Updated clip',
  set_speed: 'Changed clip speed',
  split_clip: 'Split clip',
  remove_clip: 'Removed clip',
  swap_clips: 'Swapped clips',
  set_transition: 'Updated clip transition',
  set_volume: 'Adjusted clip volume',
  set_duck: 'Updated audio ducking',
  link_audio: 'Linked audio',
  relink_audio: 'Relinked audio',
  set_audio_follow: 'Updated audio follow mode',
  set_pip: 'Updated Picture-in-Picture layout',
  set_scene_params: 'Updated scene parameters',
  replace_scene: 'Replaced scene',
  add_captions: 'Added captions',
  edit_caption: 'Edited caption',
  import_captions: 'Imported captions',
  retime_caption: 'Retimed caption',
  set_format: 'Updated project format',
  add_marker: 'Added marker',
  remove_marker: 'Removed marker',
  resolve_note: 'Resolved note',
  add_overlay: 'Added overlay',
  set_overlay_param: 'Updated overlay parameter',
  update_overlay: 'Updated overlay',
  slot_set: 'Updated shot slot',
  slot_gate: 'Updated shot gate verdict',
  slot_status: 'Updated shot slot status',
  slot_take_add: 'Added shot take',
  slot_take_select: 'Selected shot take',
  slot_hold: 'Put shot slot on hold',
  slot_release: 'Released shot slot hold',
  set_clip_transform: 'Updated layer transform',
  add_clip_mask: 'Added layer mask',
  update_clip_mask: 'Updated layer mask',
  remove_clip_mask: 'Removed layer mask',
  set_clip_keyframe: 'Set compositing keyframe',
  remove_clip_keyframe: 'Removed compositing keyframe',
  apply_compositing_preset: 'Applied compositing preset',
  set_blend_mode: 'Updated blend mode',
  set_opacity_keys: 'Updated opacity keyframes',
  set_blend_region: 'Updated blend region',
  remove_blend_region: 'Removed blend region',
  add_effect_region: 'Added effect region',
  update_effect_region: 'Updated effect region',
  remove_effect_region: 'Removed effect region',
  set_effect_param: 'Updated effect parameter',
  add_generation: 'Queued generation',
  update_generation: 'Updated generation',
  complete_generation: 'Completed generation',
  fail_generation: 'Marked generation failed',
  attach_ref: 'Attached reference',
  remove_ref: 'Removed reference',
  set_music_lock: 'Updated music lock',
  set_drop: 'Updated music drop frame',
  set_active_take: 'Selected active take',
  set_framing: 'Updated aspect framing',
  set_beat_grid: 'Updated beat grid',
  set_reveal: 'Updated reveal effect',
  set_shot_card: 'Updated shot card',
  queue_add: 'Added item to render queue',
  queue_remove: 'Removed item from render queue',
  queue_reorder: 'Reordered render queue',
  import_run: 'Imported generation run',
  restore_clip: 'Restored clip',
  media_import: 'Added media to Library',
  slots_import: 'Imported shot slots',
});

export function formatPlainEnglishChangeSummary(entry) {
  const raw = String(entry?.summary || '').trim();
  const hasRawOpDump =
    /:\s*[a-z]+_[a-z_]+(?:\b|$)/.test(raw) ||
    /\(\s*[a-z]+_[a-z_]+/.test(raw) ||
    /^[a-z]+_[a-z_]+$/.test(raw);
  if (raw && !hasRawOpDump) {
    return raw;
  }
  const ops = Array.isArray(entry?.ops) ? entry.ops : [];
  if (ops.length === 0) {
    return raw ? raw.replace(/_/g, ' ') : 'Updated project';
  }
  const phrases = ops.map((o) => {
    const opName = String(o?.op || '');
    const label = PLAIN_OP_LABELS[opName] || opName.replace(/_/g, ' ');
    if (o?.name) return `${label} "${o.name}"`;
    if (o?.clipIdA && o?.clipIdB) return `Swapped ${o.clipIdA} and ${o.clipIdB}`;
    if (o?.clipId) return `${label} (${o.clipId})`;
    if (o?.shotId) return `${label} (${o.shotId})`;
    if (o?.effectId) return `${label} (${o.effectId})`;
    if (o?.filename) return `Added ${o.filename} to Library`;
    return label;
  });
  const unique = [...new Set(phrases)];
  if (unique.length <= 3) return unique.join('; ');
  return `${unique.slice(0, 3).join('; ')} (+${unique.length - 3} more)`;
}

function summarizeOps(ops, actor) {
  const phrases = ops.map((o) => {
    const opName = String(o?.op || '');
    const label = PLAIN_OP_LABELS[opName] || opName.replace(/_/g, ' ');
    if (o?.name) return `${label} "${o.name}"`;
    if (o?.clipIdA && o?.clipIdB) return `Swapped ${o.clipIdA} and ${o.clipIdB}`;
    if (o?.clipId) return `${label} (${o.clipId})`;
    if (o?.shotId) return `${label} (${o.shotId})`;
    if (o?.effectId) return `${label} (${o.effectId})`;
    return label;
  });
  if (phrases.length === 1) return phrases[0];
  if (phrases.length <= 3) return phrases.join('; ');
  return `${phrases.slice(0, 3).join('; ')} (+${phrases.length - 3} more)`;
}

function getTrackLaneLabel(draft, trackId) {
  const tracks = draft.timeline?.tracks || [];
  const target = tracks.find((t) => t.id === trackId);
  if (!target) return trackId || 'V1';
  if (target.kind === 'audio') {
    const audioTracks = tracks.filter((t) => t.kind === 'audio').sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    const idx = audioTracks.findIndex((t) => t.id === trackId);
    return `A${idx >= 0 ? idx + 1 : 1}`;
  }
  // Visual lanes: video tracks first (V1...), then overlay tracks (V2...), then scene3d tracks
  const videoTracks = tracks.filter((t) => t.kind === 'video').sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const overlayTracks = tracks.filter((t) => t.kind === 'overlay').sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const sceneTracks = tracks.filter((t) => t.kind === 'scene3d').sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const ordered = [...videoTracks, ...overlayTracks, ...sceneTracks];
  const idx = ordered.findIndex((t) => t.id === trackId);
  if (idx >= 0) return `V${idx + 1}`;
  return target.name || trackId;
}

function buildDefaultEffectLabel(kind, params = {}) {
  if (kind === 'reveal') {
    const dir = String(params.direction || 'se').toUpperCase();
    return `Diagonal reveal (${dir})`;
  }
  if (kind === 'pip') {
    const corner = String(params.corner || 'br').toUpperCase();
    const size = params.size ?? 25;
    return `Picture-in-Picture (${corner} ${size}%)`;
  }
  const mode = String(params.mode || 'normal');
  return mode === 'normal' ? 'Cross-blend' : `${mode[0].toUpperCase()}${mode.slice(1)} blend`;
}

function applyPipTransformToClip(draft, clip, { corner = 'br', size = 25, insetPx = 8, radiusPx = undefined } = {}) {
  const canvasW = draft.metadata.canvas?.width || 1920;
  const canvasH = draft.metadata.canvas?.height || 1080;
  const numSize = Number(size) || 25;
  const scale = Number((numSize / 100).toFixed(4));
  const inset = Number(insetPx ?? 8);
  const pipW = canvasW * scale;
  const pipH = canvasH * scale;
  const isLeft = corner === 'tl' || corner === 'bl';
  const isTop = corner === 'tl' || corner === 'tr';
  const x = Math.round(isLeft ? inset - (canvasW - pipW) / 2 : (canvasW - pipW) / 2 - inset);
  const y = Math.round(isTop ? inset - (canvasH - pipH) / 2 : (canvasH - pipH) / 2 - inset);

  clip.transform = {
    ...(clip.transform || {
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
    x,
    y,
    scaleX: scale,
    scaleY: scale,
    scale,
    insetPx: inset,
    ...(radiusPx !== undefined ? { borderRadius: Number(radiusPx) } : {}),
  };
}

function applyLayerTransformToClip(draft, clip, nextLayerTransform) {
  const validated = LayerTransformSchema.parse(nextLayerTransform);
  const crop = validated.crop;
  if (crop.left + crop.right >= 0.98) {
    throw new HttpError(
      400,
      `Invalid horizontal crop: left (${crop.left}) + right (${crop.right}) must be < 0.98.`,
      'validation_error',
    );
  }
  if (crop.top + crop.bottom >= 0.98) {
    throw new HttpError(
      400,
      `Invalid vertical crop: top (${crop.top}) + bottom (${crop.bottom}) must be < 0.98.`,
      'validation_error',
    );
  }
  const canvasW = draft.metadata.canvas?.width || 1920;
  const canvasH = draft.metadata.canvas?.height || 1080;
  const legacyX = Math.round((validated.position.x - 0.5) * canvasW);
  const legacyY = Math.round((validated.position.y - 0.5) * canvasH);

  clip.transform = {
    ...(clip.transform || {}),
    x: legacyX,
    y: legacyY,
    scaleX: validated.scale.x,
    scaleY: validated.scale.y,
    rotationDeg: validated.rotation,
    anchorX: Math.max(0, Math.min(1, validated.anchor.x)),
    anchorY: Math.max(0, Math.min(1, validated.anchor.y)),
    opacity: validated.opacity,
    crop: {
      top: validated.crop.top,
      right: validated.crop.right,
      bottom: validated.crop.bottom,
      left: validated.crop.left,
    },
    position: { x: validated.position.x, y: validated.position.y },
    scale: { x: validated.scale.x, y: validated.scale.y },
    rotation: validated.rotation,
    anchor: { x: validated.anchor.x, y: validated.anchor.y },
    blendMode: validated.blendMode,
  };
  clip.blendMode = validated.blendMode;
  return validated;
}

function assertValidCompositingKeyframeValue(property, value) {
  if (property === 'xf.opacity') {
    if (value < 0 || value > 1) {
      throw new HttpError(400, `Keyframe value for '${property}' must be in [0, 1] (got ${value}).`, 'validation_error');
    }
  } else if (property === 'xf.scale' || property === 'xf.scale.x' || property === 'xf.scale.y') {
    if (value <= 0) {
      throw new HttpError(400, `Keyframe value for '${property}' must be > 0 (got ${value}).`, 'validation_error');
    }
  } else if (property.startsWith('xf.crop.')) {
    if (value < 0 || value > 0.95) {
      throw new HttpError(400, `Keyframe value for '${property}' must be in [0, 0.95] (got ${value}).`, 'validation_error');
    }
  } else {
    const maskProp = parseMaskPropertyPath(property);
    if (maskProp) {
      if (maskProp.field === 'progress' && (value < 0 || value > 1)) {
        throw new HttpError(400, `Keyframe value for '${property}' must be in [0, 1] (got ${value}).`, 'validation_error');
      }
      if (maskProp.field === 'feather' && value < 0) {
        throw new HttpError(400, `Keyframe value for '${property}' must be >= 0 (got ${value}).`, 'validation_error');
      }
      if ((maskProp.field === 'width' || maskProp.field === 'height') && value < 0) {
        throw new HttpError(400, `Keyframe value for '${property}' must be >= 0 (got ${value}).`, 'validation_error');
      }
    }
  }
}

function syncLegacyFromEffectRegion(draft, region, actor) {
  const upperClip = draft.timeline.clips.find((c) => c.id === region.upperClipId);
  const lowerClip = draft.timeline.clips.find((c) => c.id === region.lowerClipId);
  const fps = draft.metadata.fps || 30;
  const p = region.params || {};
  const changedClipIds = [];
  const changedFields = [];

  if (!upperClip) return { changedClipIds, changedFields };

  if (region.kind === 'blend') {
    if (typeof p.mode === 'string' && BlendModeSchema.safeParse(p.mode).success) {
      upperClip.blendMode = p.mode;
    }
    const dur = roundSec(
      Math.max(0.05, Math.min(upperClip.durationSec, Number(p.duration ?? (region.endSec - region.startSec)) || 0.5)),
    );
    const curve = typeof p.curve === 'string' && KeyframeEasingSchema.safeParse(p.curve).success ? p.curve : 'easeInOut';
    const align = typeof p.align === 'string' && BlendAlignSchema.safeParse(p.align).success ? p.align : 'start';
    const prevKeyIds = new Set(upperClip.blendRegion?.generatedKeyIds || []);
    const baseKeys = (upperClip.keyframes || []).filter((k) => !prevKeyIds.has(k.id));
    const keyIdA = `kf_${region.id}_a`;
    const keyIdB = `kf_${region.id}_b`;
    let newOpacityKeys = [];
    if (align === 'end') {
      const t0 = roundSec(Math.max(0, upperClip.durationSec - dur));
      const t1 = roundSec(upperClip.durationSec);
      newOpacityKeys = [
        { id: keyIdA, property: 'opacity', timeOffsetSec: t0, value: 1, easing: curve },
        { id: keyIdB, property: 'opacity', timeOffsetSec: t1, value: 0, easing: curve },
      ];
    } else if (align === 'center' && lowerClip) {
      const overlapStart = Math.max(upperClip.startSec, lowerClip.startSec);
      const overlapEnd = Math.min(
        upperClip.startSec + upperClip.durationSec,
        lowerClip.startSec + lowerClip.durationSec,
      );
      const midGlobal = overlapEnd > overlapStart ? (overlapStart + overlapEnd) / 2 : upperClip.startSec + dur / 2;
      const t0 = roundSec(Math.max(0, midGlobal - dur / 2 - upperClip.startSec));
      const t1 = roundSec(Math.min(upperClip.durationSec, t0 + dur));
      newOpacityKeys = [
        { id: keyIdA, property: 'opacity', timeOffsetSec: t0, value: 0, easing: curve },
        { id: keyIdB, property: 'opacity', timeOffsetSec: t1, value: 1, easing: curve },
      ];
    } else {
      newOpacityKeys = [
        { id: keyIdA, property: 'opacity', timeOffsetSec: 0, value: 0, easing: curve },
        { id: keyIdB, property: 'opacity', timeOffsetSec: dur, value: 1, easing: curve },
      ];
    }
    const blendObj = {
      id: region.id,
      upperClipId: region.upperClipId,
      lowerClipId: region.lowerClipId,
      duration: dur,
      curve,
      align,
      generatedKeyIds: [keyIdA, keyIdB],
    };
    upperClip.keyframes = [...baseKeys, ...newOpacityKeys].sort(
      (a, b) => a.property.localeCompare(b.property) || a.timeOffsetSec - b.timeOffsetSec,
    );
    upperClip.blendRegion = blendObj;
    upperClip.updatedBy = actor;
    draft.blendRegions = (draft.blendRegions || []).filter(
      (r) => r.id !== region.id && r.upperClipId !== upperClip.id,
    );
    draft.blendRegions.push(blendObj);
    changedClipIds.push(upperClip.id);
    changedFields.push('timeline.clips', 'blendRegions');
  } else if (region.kind === 'reveal') {
    const startFrame =
      p.startFrame !== undefined
        ? Math.max(0, Math.round(Number(p.startFrame)))
        : Math.max(0, Math.round(region.startSec * fps));
    const lengthFrames =
      p.lengthFrames !== undefined
        ? Math.max(1, Math.round(Number(p.lengthFrames)))
        : Math.max(1, Math.round(Math.max(0.05, Number(p.duration ?? (region.endSec - region.startSec))) * fps));
    const revealObj = ClayRevealSchema.parse({
      enabled: true,
      startFrame,
      endFrame: startFrame + lengthFrames,
      lengthFrames,
      direction: p.direction === 'sw' ? 'sw' : 'se',
      ...(p.angleDeg !== undefined ? { angleDeg: Number(p.angleDeg) } : {}),
      ...(p.bandWidth !== undefined ? { bandWidth: Number(p.bandWidth) } : {}),
      ...(lowerClip?.mediaId ? { clayMediaId: lowerClip.mediaId } : {}),
    });
    upperClip.reveal = revealObj;
    upperClip.updatedBy = actor;
    changedClipIds.push(upperClip.id);
    changedFields.push('timeline.clips');
  } else if (region.kind === 'pip') {
    applyPipTransformToClip(draft, upperClip, {
      corner: typeof p.corner === 'string' ? p.corner : 'br',
      size: Number(p.size ?? 25),
      insetPx: Number(p.insetPx ?? 8),
      radiusPx: p.radiusPx !== undefined ? Number(p.radiusPx) : undefined,
    });
    upperClip.updatedBy = actor;
    changedClipIds.push(upperClip.id);
    changedFields.push('timeline.clips');
  }

  return { changedClipIds, changedFields };
}

function upsertSyncedEffectRegion(draft, regionInput) {
  draft.timeline.effectRegions = draft.timeline.effectRegions || [];
  const parsed = EffectRegionSchema.parse(regionInput);
  const idx = draft.timeline.effectRegions.findIndex((r) => r.id === parsed.id);
  if (idx >= 0) {
    draft.timeline.effectRegions[idx] = parsed;
  } else {
    draft.timeline.effectRegions.push(parsed);
  }
  return parsed;
}

function syncQueuePositions(draft) {
  if (!Array.isArray(draft.generationQueue)) return;
  draft.generationQueue.forEach((id, idx) => {
    const clip = draft.timeline.clips.find((c) => c.id === id || c.generation?.id === id);
    if (clip?.generation) {
      clip.generation.queuePosition = idx;
    }
  });
}

function parseVersionNumber(raw) {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) return raw;
  if (typeof raw === 'string') {
    const m = raw.trim().match(/^v?(\d+)$/i);
    if (m) return Number(m[1]);
  }
  return undefined;
}

function isPassVerdict(verdict) {
  return typeof verdict === 'string' && /^pass\b/i.test(verdict.trim());
}

function normalizeRevealInput(op) {
  if (op.reveal === null) return null;
  const raw = op.reveal
    ? { ...op.reveal }
    : op.startFrame !== undefined
      ? {
          enabled: op.enabled ?? true,
          startFrame: op.startFrame,
          endFrame: op.endFrame,
          lengthFrames: op.lengthFrames,
          direction: op.direction ?? 'se',
          angleDeg: op.angleDeg,
          bandWidth: op.bandWidth,
          clayMediaId: op.clayMediaId,
        }
      : null;
  if (!raw) return null;
  if (raw.lengthFrames !== undefined && raw.endFrame === undefined) {
    raw.endFrame = raw.startFrame + raw.lengthFrames;
  } else if (raw.endFrame !== undefined && raw.lengthFrames === undefined) {
    raw.lengthFrames = Math.max(1, raw.endFrame - raw.startFrame);
  }
  return ClayRevealSchema.parse(raw);
}

function computeDuckingKeyframesForClip(clip, speechIntervals, duckDb = -12) {
  const baseVolume = Math.max(0, Math.min(2, clip.volume ?? 1));
  const duckLinear = Math.max(
    0,
    Math.min(2, Math.round(baseVolume * Math.pow(10, duckDb / 20) * 1000) / 1000),
  );
  const attackSec = 0.2;
  const releaseSec = 0.5;
  const clipStart = Math.max(0, clip.startSec);
  const clipEnd = roundSec(clipStart + clip.durationSec);
  const locals = [];
  for (const iv of speechIntervals) {
    if (iv.endSec <= iv.startSec) continue;
    const s = Math.max(clipStart, iv.startSec);
    const e = Math.min(clipEnd, iv.endSec);
    if (e > s + 1e-6) {
      locals.push({ start: roundSec(s - clipStart), end: roundSec(e - clipStart) });
    }
  }
  if (locals.length === 0) return [];
  locals.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [locals[0]];
  for (let i = 1; i < locals.length; i++) {
    const prev = merged[merged.length - 1];
    if (locals[i].start - prev.end <= attackSec + releaseSec + 1e-6) {
      prev.end = Math.max(prev.end, locals[i].end);
    } else {
      merged.push({ ...locals[i] });
    }
  }
  const kfs = [];
  let seq = 0;
  const pushKf = (t, v) => {
    const clampedT = roundSec(Math.max(0, Math.min(clip.durationSec, t)));
    const prev = kfs[kfs.length - 1];
    if (prev && Math.abs(prev.timeOffsetSec - clampedT) < 1e-4) {
      prev.value = v;
      return;
    }
    kfs.push({
      id: `kf_duck_${++seq}`,
      property: 'volume',
      timeOffsetSec: clampedT,
      value: v,
      easing: 'linear',
    });
  };
  for (const iv of merged) {
    if (iv.start > 1e-6) pushKf(Math.max(0, iv.start - attackSec), baseVolume);
    pushKf(iv.start, duckLinear);
    pushKf(iv.end, duckLinear);
    if (iv.end < clip.durationSec - 1e-6) pushKf(Math.min(clip.durationSec, iv.end + releaseSec), baseVolume);
  }
  return kfs;
}

// ============================================================================
// Apply Single Op onto Draft Project (Returns inverseOps & Diff Hints)
// ============================================================================

async function applySingleOp(
  draft,
  op,
  { actor, nowIso, nowMs, workspaceDir, projectDir, libraries = [], musicLockFileName = 'music.lock', internalUndo = false },
) {
  const inverseOps = [];
  const addedClipIds = [];
  const updatedClipIds = [];
  const removedClipIds = [];
  const changedFields = [];
  let musicLockTouched = false;
  let customSummary = null;

  switch (op.op) {
    case 'add_clip': {
      const base = op.clip ? structuredClone(op.clip) : {};
      assertNoSecretsInOpPayload(op.sceneProps ?? base.sceneProps, 'sceneProps');
      const trackId = op.trackId ?? base.trackId ?? draft.timeline.tracks[0]?.id ?? 'trk_video_1';
      if (!draft.timeline.tracks.some((t) => t.id === trackId)) {
        throw formatTrackNotFoundError(draft, trackId);
      }
      const id = op.id ?? base.id ?? `clip_${crypto.randomBytes(4).toString('hex')}`;
      if (draft.timeline.clips.some((c) => c.id === id)) {
        throw new HttpError(409, `Clip '${id}' already exists`, 'clip_exists');
      }
      const trackClips = draft.timeline.clips.filter((c) => c.trackId === trackId);
      const defaultStart = trackClips.reduce((m, c) => Math.max(m, c.startSec + c.durationSec), 0);
      const startSec = roundSec(op.startSec ?? base.startSec ?? defaultStart);
      const durationSec = roundSec(op.durationSec ?? base.durationSec ?? 4);
      const inSec = roundSec(op.inSec ?? base.inSec ?? 0);
      const outSec = roundSec(op.outSec ?? base.outSec ?? inSec + durationSec);

      const newClip = TimelineClipSchema.parse({
        ...base,
        id,
        trackId,
        mediaId: op.mediaId !== undefined ? op.mediaId : (base.mediaId ?? null),
        name: op.name ?? base.name ?? id,
        startSec,
        durationSec,
        inSec,
        outSec,
        playbackRate: op.playbackRate ?? base.playbackRate ?? 1,
        volume: op.volume ?? base.volume ?? 1,
        muted: op.muted ?? base.muted ?? false,
        status: op.status ?? base.status,
        blendMode: op.blendMode ?? base.blendMode,
        sceneProps: op.sceneProps ?? base.sceneProps,
        textContent: op.textContent ?? base.textContent,
        createdBy: actor,
        updatedBy: actor,
      });

      assertSlotSpeedLock(newClip, { playbackRate: newClip.playbackRate, opName: 'add_clip' });

      if (op.ripple) {
        const downstream = draft.timeline.clips.filter(
          (c) => c.trackId === trackId && c.startSec >= startSec - 1e-4,
        );
        for (const c of downstream) {
          const prevC = structuredClone(c);
          c.startSec = roundSec(c.startSec + durationSec);
          c.updatedBy = actor;
          updatedClipIds.push(c.id);
          inverseOps.push({ op: 'restore_clip', clip: prevC });
        }
      }

      draft.timeline.clips.push(newClip);
      addedClipIds.push(id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'remove_clip', clipId: id });
      customSummary = `Added clip "${newClip.name}" at ${startSec}s${op.ripple ? ' (ripple)' : ''}`;
      break;
    }

    case 'move_clip': {
      const { clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      const prevTrackId = clip.trackId;
      const prevStart = clip.startSec;
      const dur = clip.durationSec;
      const nextTrackId = op.trackId ?? clip.trackId;
      const nextStart = roundSec(op.startSec);
      if (!draft.timeline.tracks.some((t) => t.id === nextTrackId)) {
        throw formatTrackNotFoundError(draft, nextTrackId);
      }

      if (op.ripple) {
        if (nextTrackId === prevTrackId) {
          if (nextStart < prevStart - 1e-4) {
            // Moving earlier on same track: push clips in [nextStart, prevStart) right by +dur
            const toShift = draft.timeline.clips.filter(
              (c) =>
                c.id !== clip.id &&
                c.trackId === nextTrackId &&
                c.startSec >= nextStart - 1e-4 &&
                c.startSec < prevStart - 1e-4,
            );
            for (const c of toShift) {
              const prevC = structuredClone(c);
              c.startSec = roundSec(c.startSec + dur);
              c.updatedBy = actor;
              updatedClipIds.push(c.id);
              inverseOps.push({ op: 'restore_clip', clip: prevC });
            }
          } else if (nextStart > prevStart + 1e-4) {
            // Moving later on same track: push clips at/overlapping destination right without breaking durations
            const toShift = draft.timeline.clips.filter(
              (c) =>
                c.id !== clip.id &&
                c.trackId === nextTrackId &&
                c.startSec + c.durationSec > nextStart + 1e-4 &&
                c.startSec >= nextStart - 1e-4,
            );
            if (toShift.length > 0) {
              const minStart = Math.min(...toShift.map((c) => c.startSec));
              const shiftBy = roundSec(Math.max(dur, nextStart + dur - minStart));
              for (const c of toShift) {
                const prevC = structuredClone(c);
                c.startSec = roundSec(c.startSec + shiftBy);
                c.updatedBy = actor;
                updatedClipIds.push(c.id);
                inverseOps.push({ op: 'restore_clip', clip: prevC });
              }
            }
          }
        } else {
          // Cross-track ripple: close gap on source track, open gap on target track
          const sourceDownstream = draft.timeline.clips.filter(
            (c) => c.id !== clip.id && c.trackId === prevTrackId && c.startSec >= prevStart + dur - 1e-4,
          );
          for (const c of sourceDownstream) {
            const prevC = structuredClone(c);
            c.startSec = roundSec(Math.max(0, c.startSec - dur));
            c.updatedBy = actor;
            updatedClipIds.push(c.id);
            inverseOps.push({ op: 'restore_clip', clip: prevC });
          }
          const targetDownstream = draft.timeline.clips.filter(
            (c) => c.id !== clip.id && c.trackId === nextTrackId && c.startSec >= nextStart - 1e-4,
          );
          for (const c of targetDownstream) {
            const prevC = structuredClone(c);
            c.startSec = roundSec(c.startSec + dur);
            c.updatedBy = actor;
            updatedClipIds.push(c.id);
            inverseOps.push({ op: 'restore_clip', clip: prevC });
          }
        }
      }

      clip.startSec = nextStart;
      clip.trackId = nextTrackId;
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      customSummary = `Moved "${clip.name}" to ${nextStart}s${op.ripple ? ' (ripple)' : ''}`;
      break;
    }

    case 'trim_clip': {
      const { clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      assertSlotSpeedLock(clip, { playbackRate: op.playbackRate, opName: 'trim_clip' });
      const rate = op.playbackRate ?? clip.playbackRate ?? 1;
      let nextStart = clip.startSec;
      let nextDuration = clip.durationSec;
      let nextIn = clip.inSec;
      let nextOut = clip.outSec;

      if (op.startSec !== undefined) {
        const delta = op.startSec - clip.startSec;
        nextStart = roundSec(Math.max(0, op.startSec));
        nextDuration = roundSec(Math.max(0.05, clip.durationSec - delta));
        nextIn = roundSec(Math.max(0, clip.inSec + delta * rate));
      }
      if (op.endSec !== undefined) {
        nextDuration = roundSec(Math.max(0.05, op.endSec - nextStart));
        nextOut = roundSec(nextIn + nextDuration * rate);
      }
      if (op.durationSec !== undefined) {
        nextDuration = roundSec(Math.max(0.05, op.durationSec));
        nextOut = roundSec(nextIn + nextDuration * rate);
      }
      if (op.inSec !== undefined) {
        nextIn = roundSec(Math.max(0, op.inSec));
      }
      if (op.outSec !== undefined) {
        nextOut = roundSec(Math.max(nextIn + 0.05, op.outSec));
        if (op.durationSec === undefined && op.endSec === undefined) {
          nextDuration = roundSec(Math.max(0.05, (nextOut - nextIn) / rate));
        }
      }
      if (nextOut <= nextIn) {
        nextOut = roundSec(nextIn + nextDuration * rate);
      }

      assertSlotSpeedLock(clip, {
        playbackRate: rate,
        nextDuration,
        nextIn,
        nextOut,
        opName: 'trim_clip',
      });

      clip.startSec = nextStart;
      clip.durationSec = nextDuration;
      clip.inSec = nextIn;
      clip.outSec = nextOut;
      if (op.playbackRate !== undefined) clip.playbackRate = op.playbackRate;
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'update_clip': {
      const { clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      assertSlotSpeedLock(clip, { playbackRate: op.playbackRate, opName: 'update_clip' });

      const nextRate = op.playbackRate ?? clip.playbackRate ?? 1;
      const nextStart = op.startSec !== undefined ? roundSec(op.startSec) : clip.startSec;
      const nextIn = op.inSec !== undefined ? roundSec(op.inSec) : clip.inSec;
      const nextDuration = op.durationSec !== undefined ? roundSec(op.durationSec) : clip.durationSec;
      const nextOut =
        op.outSec !== undefined
          ? roundSec(op.outSec)
          : op.durationSec !== undefined || op.inSec !== undefined || op.playbackRate !== undefined
            ? roundSec(nextIn + nextDuration * nextRate)
            : clip.outSec;

      assertSlotSpeedLock(clip, {
        playbackRate: nextRate,
        nextDuration,
        nextIn,
        nextOut,
        opName: 'update_clip',
      });

      if (op.name !== undefined) clip.name = op.name;
      clip.startSec = nextStart;
      clip.durationSec = nextDuration;
      clip.inSec = nextIn;
      clip.outSec = nextOut;
      clip.playbackRate = nextRate;
      if (op.volume !== undefined) clip.volume = op.volume;
      if (op.muted !== undefined) clip.muted = op.muted;
      if (op.status !== undefined) clip.status = op.status;
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'set_speed': {
      const { clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      assertSlotSpeedLock(clip, { playbackRate: op.playbackRate, opName: 'set_speed' });
      clip.playbackRate = op.playbackRate;
      clip.outSec = roundSec(clip.inSec + clip.durationSec * op.playbackRate);
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'split_clip': {
      const { idx, clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      const offset = roundSec(op.atSec - clip.startSec);
      if (offset <= 0.05 || offset >= clip.durationSec - 0.05) {
        throw new HttpError(400, 'Split point atSec must fall strictly inside clip bounds', 'invalid_split');
      }
      const rate = clip.playbackRate || 1;
      const splitSource = roundSec(clip.inSec + offset * rate);
      const rightId = op.rightClipId ?? `${clip.id}_b_${crypto.randomBytes(3).toString('hex')}`;
      if (draft.timeline.clips.some((c) => c.id === rightId)) {
        throw new HttpError(409, `Right split clip '${rightId}' already exists`, 'clip_exists');
      }
      const leftClip = {
        ...structuredClone(clip),
        durationSec: offset,
        outSec: splitSource,
        transitionOut: null,
        updatedBy: actor,
      };
      const rightClip = {
        ...structuredClone(clip),
        id: rightId,
        startSec: roundSec(op.atSec),
        durationSec: roundSec(clip.durationSec - offset),
        inSec: splitSource,
        outSec: clip.outSec,
        transitionIn: null,
        createdBy: actor,
        updatedBy: actor,
      };
      draft.timeline.clips.splice(idx, 1, leftClip, rightClip);
      updatedClipIds.push(clip.id);
      addedClipIds.push(rightId);
      changedFields.push('timeline.clips');
      inverseOps.push(
        { op: 'remove_clip', clipId: rightId },
        { op: 'restore_clip', clip: prevClip },
      );
      break;
    }

    case 'remove_clip': {
      const { idx, clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      draft.timeline.clips.splice(idx, 1);
      if (op.ripple) {
        const downstream = draft.timeline.clips.filter(
          (c) => c.trackId === clip.trackId && c.startSec >= clip.startSec + clip.durationSec - 1e-4,
        );
        for (const c of downstream) {
          const prevC = structuredClone(c);
          c.startSec = roundSec(Math.max(0, c.startSec - clip.durationSec));
          c.updatedBy = actor;
          updatedClipIds.push(c.id);
          inverseOps.push({ op: 'restore_clip', clip: prevC });
        }
      }
      if (Array.isArray(draft.generationQueue)) {
        draft.generationQueue = draft.generationQueue.filter(
          (id) => id !== clip.id && id !== clip.generation?.id,
        );
      }
      // M14: Prune dangling blendRegions referencing the removed clip
      const removedRegions = [];
      if (Array.isArray(draft.blendRegions)) {
        draft.blendRegions = draft.blendRegions.filter((r) => {
          const dangling = r.upperClipId === clip.id || r.lowerClipId === clip.id;
          if (dangling) removedRegions.push(structuredClone(r));
          return !dangling;
        });
        if (removedRegions.length > 0) {
          changedFields.push('blendRegions');
        }
      }
      // Prune dangling unified effectRegions referencing the removed clip
      const removedEffectRegions = [];
      if (Array.isArray(draft.timeline.effectRegions)) {
        draft.timeline.effectRegions = draft.timeline.effectRegions.filter((r) => {
          const dangling = r.upperClipId === clip.id || r.lowerClipId === clip.id;
          if (dangling) removedEffectRegions.push(structuredClone(r));
          return !dangling;
        });
        if (removedEffectRegions.length > 0) {
          changedFields.push('timeline.effectRegions');
        }
      }
      removedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      for (const r of removedRegions) {
        inverseOps.push({
          op: 'set_blend_region',
          id: r.id,
          upperClipId: r.upperClipId,
          lowerClipId: r.lowerClipId,
          duration: r.duration,
          curve: r.curve,
          align: r.align,
          generatedKeyIds: r.generatedKeyIds,
        });
      }
      for (const er of removedEffectRegions) {
        inverseOps.push({
          op: 'add_effect_region',
          id: er.id,
          kind: er.kind,
          upperClipId: er.upperClipId,
          lowerClipId: er.lowerClipId,
          startSec: er.startSec,
          endSec: er.endSec,
          label: er.label,
          params: er.params,
          declaredParams: er.declaredParams,
        });
      }
      customSummary = `Removed clip "${clip.name}"${op.ripple ? ' (ripple)' : ''}`;
      break;
    }

    case 'swap_clips': {
      if (op.clipIdA === op.clipIdB) {
        throw new HttpError(400, 'swap_clips requires two distinct clip IDs', 'validation_error');
      }
      const { clip: clipA } = findClip(draft, op.clipIdA);
      const { clip: clipB } = findClip(draft, op.clipIdB);
      const prevA = structuredClone(clipA);
      const prevB = structuredClone(clipB);

      // Speed lock is automatically preserved because durations, inSec, outSec, playbackRate never change!
      if (clipA.trackId === clipB.trackId) {
        const [first, second] = clipA.startSec <= clipB.startSec ? [clipA, clipB] : [clipB, clipA];
        const firstStart = first.startSec;
        const firstEnd = roundSec(first.startSec + first.durationSec);
        const secondStart = second.startSec;
        const delta = roundSec(second.durationSec - first.durationSec);

        // Shift any intermediate clips on the same track strictly between first and second
        if (Math.abs(delta) > 1e-6) {
          const middleClips = draft.timeline.clips.filter(
            (c) =>
              c.id !== first.id &&
              c.id !== second.id &&
              c.trackId === first.trackId &&
              c.startSec >= firstEnd - 1e-4 &&
              c.startSec < secondStart - 1e-4,
          );
          for (const mid of middleClips) {
            const prevMid = structuredClone(mid);
            mid.startSec = roundSec(Math.max(0, mid.startSec + delta));
            mid.updatedBy = actor;
            updatedClipIds.push(mid.id);
            inverseOps.push({ op: 'restore_clip', clip: prevMid });
          }
        }

        second.startSec = firstStart;
        first.startSec = roundSec(Math.max(0, secondStart + delta));
      } else {
        const tmpTrack = clipA.trackId;
        const tmpStart = clipA.startSec;
        clipA.trackId = clipB.trackId;
        clipA.startSec = clipB.startSec;
        clipB.trackId = tmpTrack;
        clipB.startSec = tmpStart;
      }

      clipA.updatedBy = actor;
      clipB.updatedBy = actor;
      updatedClipIds.push(clipA.id, clipB.id);
      changedFields.push('timeline.clips');
      inverseOps.push(
        { op: 'restore_clip', clip: prevB },
        { op: 'restore_clip', clip: prevA },
      );
      customSummary = `Swapped "${clipA.name}" and "${clipB.name}"`;
      break;
    }

    case 'set_transition': {
      const { clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      if (op.edge === 'out') {
        clip.transitionOut = op.transition;
      } else {
        clip.transitionIn = op.transition;
      }
      clip.updatedBy = actor;
      if (actor.kind === 'owner') {
        draft.ownerCutTimestamps = {
          ...(draft.ownerCutTimestamps || {}),
          [clip.id]: nowMs,
        };
      }
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'set_volume': {
      const { clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      clip.volume = op.volume;
      if (op.muted !== undefined) clip.muted = op.muted;
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'set_duck': {
      const { clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      clip.ducking = {
        enabled: op.enabled,
        targetDb: op.targetDb,
        ...(op.amount !== undefined ? { amount: op.amount } : {}),
        ...(op.triggerTrackId ? { triggerTrackId: op.triggerTrackId } : {}),
      };
      // Generate visible volume ducking keyframes so preview == export
      const nonDuckKfs = (clip.keyframes || []).filter(
        (k) => !(k.property === 'volume' && String(k.id || '').startsWith('kf_duck_')),
      );
      if (op.enabled) {
        const speechIntervals = [];
        if (op.triggerTrackId) {
          for (const c of draft.timeline.clips) {
            if (c.trackId === op.triggerTrackId && c.id !== clip.id && !c.muted) {
              speechIntervals.push({ startSec: c.startSec, endSec: c.startSec + c.durationSec });
            }
          }
        }
        if (speechIntervals.length === 0) {
          const capTrack =
            draft.captions.tracks.find((t) => t.id === draft.captions.activeTrackId) ??
            draft.captions.tracks[0];
          for (const cue of capTrack?.cues || []) {
            speechIntervals.push({ startSec: cue.startSec, endSec: cue.endSec });
          }
        }
        if (speechIntervals.length === 0) {
          // Fall back to other non-muted audio clips (e.g. voiceover) on different tracks
          const audioTrackIds = new Set(
            draft.timeline.tracks.filter((t) => t.kind === 'audio' && !t.muted).map((t) => t.id),
          );
          for (const c of draft.timeline.clips) {
            if (c.id !== clip.id && c.trackId !== clip.trackId && audioTrackIds.has(c.trackId) && !c.muted) {
              speechIntervals.push({ startSec: c.startSec, endSec: c.startSec + c.durationSec });
            }
          }
        }
        const duckKfs = computeDuckingKeyframesForClip(clip, speechIntervals, op.targetDb ?? -12);
        clip.keyframes = [...nonDuckKfs, ...duckKfs].sort(
          (a, b) => a.property.localeCompare(b.property) || a.timeOffsetSec - b.timeOffsetSec,
        );
      } else {
        clip.keyframes = nonDuckKfs;
      }
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'link_audio': {
      const contract = await readAudioLinkContract({
        app: op.app,
        project: op.project,
        target: op.target ?? 'mix',
        libraryRootId: op.libraryRootId,
        libraries,
        workspaceDir,
      });

      const displayTitle = op.title || contract.latest.title || op.project;
      const asset = upsertAppLinkMediaAsset(draft, {
        relPath: contract.relPath,
        sha256: contract.sha256,
        sizeBytes: contract.sizeBytes,
        title: displayTitle,
        durationSec: contract.latest.durationSec,
        sampleRate: contract.latest.sampleRate,
        nowIso,
        nowMs,
      });

      const appLink = AppLinkSchema.parse({
        kind: 'app-link',
        app: contract.app,
        project: contract.project,
        target: contract.target,
        revision: contract.revision,
        follow: op.follow ?? 'latest',
        ...(contract.libraryRootId ? { libraryRootId: contract.libraryRootId } : {}),
        ...(op.title || contract.latest.title ? { title: displayTitle } : {}),
        latestRevision: contract.revision,
        newerRevisionAvailable: false,
        durationSec: contract.latest.durationSec,
        sampleRate: contract.latest.sampleRate,
        ...(contract.latest.loudnessLufs !== undefined ? { loudnessLufs: contract.latest.loudnessLufs } : {}),
      });

      const existingIdx = op.clipId
        ? draft.timeline.clips.findIndex((c) => c.id === op.clipId)
        : -1;

      if (existingIdx >= 0) {
        const clip = draft.timeline.clips[existingIdx];
        const prevClip = structuredClone(clip);
        clip.mediaId = asset.id;
        clip.name = displayTitle;
        if (op.startSec !== undefined) {
          clip.startSec = roundSec(op.startSec);
        }
        if (contract.latest.durationSec > 0) {
          clip.sourceDurationSec = roundSec(contract.latest.durationSec);
        }
        clip.appLink = appLink;
        clip.updatedBy = actor;
        updatedClipIds.push(clip.id);
        changedFields.push('timeline.clips', 'mediaBin');
        inverseOps.push({ op: 'restore_clip', clip: prevClip });
      } else {
        let trackId = op.trackId;
        if (trackId) {
          if (!draft.timeline.tracks.some((t) => t.id === trackId)) {
            throw formatTrackNotFoundError(draft, trackId);
          }
        } else {
          const audioTrack = draft.timeline.tracks.find((t) => t.kind === 'audio');
          if (audioTrack) {
            trackId = audioTrack.id;
          } else {
            trackId = 'trk_audio_1';
            draft.timeline.tracks.push({
              id: trackId,
              kind: 'audio',
              name: 'Audio',
              order: draft.timeline.tracks.length,
              visible: true,
              muted: false,
              solo: false,
              locked: false,
              heightPx: 64,
            });
            changedFields.push('timeline.tracks');
          }
        }

        const clipId = op.clipId || `clip_${generateUlid(nowMs)}`;
        const startSec = roundSec(op.startSec ?? 0);
        const durationSec = roundSec(contract.latest.durationSec > 0 ? contract.latest.durationSec : 1);
        const clip = TimelineClipSchema.parse({
          id: clipId,
          trackId,
          mediaId: asset.id,
          name: displayTitle,
          startSec,
          durationSec,
          inSec: 0,
          outSec: durationSec,
          sourceDurationSec: durationSec,
          playbackRate: 1,
          volume: 1,
          muted: false,
          appLink,
          createdBy: actor,
          updatedBy: actor,
        });
        draft.timeline.clips.push(clip);
        if (startSec + durationSec > draft.metadata.durationSec) {
          draft.metadata.durationSec = roundSec(startSec + durationSec);
          changedFields.push('metadata.durationSec');
        }
        addedClipIds.push(clip.id);
        changedFields.push('timeline.clips', 'mediaBin');
        inverseOps.push({ op: 'remove_clip', clipId: clip.id });
      }

      const targetLabel =
        contract.target === 'mix'
          ? 'Mix'
          : contract.target.startsWith('stem:')
            ? `${contract.target.slice(5)} stem`
            : contract.target;
      customSummary = `Linked ${displayTitle} audio (${targetLabel}, rev ${contract.revision})`;
      break;
    }

    case 'relink_audio': {
      const relinkRes = await applyAudioRelinkToDraft(draft, {
        clipId: op.clipId,
        libraries,
        workspaceDir,
        actor,
        nowIso,
        nowMs,
        bestEffort: false,
      });
      relinkRes.changedClipIds.forEach((id) => updatedClipIds.push(id));
      relinkRes.changedFields.forEach((f) => changedFields.push(f));
      if (relinkRes.musicLockTouched) musicLockTouched = true;
      inverseOps.push(...relinkRes.inverseOps);
      if (relinkRes.customSummaries.length > 0) {
        customSummary = relinkRes.customSummaries.join('; ');
      } else if (relinkRes.flagged.length > 0) {
        const titles = relinkRes.flagged.map((f) => `'${f.title}' (rev ${f.latestRevision} available)`).join(', ');
        customSummary = `Checked pinned audio ${titles}`;
      } else {
        customSummary = 'Linked audio already up to date';
      }
      break;
    }

    case 'set_audio_follow': {
      const { clip } = findClip(draft, op.clipId);
      if (!clip.appLink) {
        throw new HttpError(400, `Clip '${op.clipId}' is not an app-linked audio clip`, 'clip_not_app_linked');
      }
      const prevClip = structuredClone(clip);
      clip.appLink = AppLinkSchema.parse({
        ...clip.appLink,
        follow: op.follow,
      });
      clip.updatedBy = actor;
      const title = clip.appLink.title || clip.name;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      customSummary =
        op.follow === 'pinned'
          ? `Pinned ${title} audio at rev ${clip.appLink.revision}`
          : `Set ${title} audio to follow latest`;
      break;
    }

    case 'set_pip': {
      const { clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      applyPipTransformToClip(draft, clip, {
        corner: op.corner,
        size: op.size,
        insetPx: op.insetPx ?? 8,
        radiusPx: op.radiusPx,
      });
      clip.updatedBy = actor;

      // Sync unified effectRegions for PiP
      const overlappingLower =
        draft.timeline.clips.find(
          (c) =>
            c.id !== clip.id &&
            c.trackId !== clip.trackId &&
            c.startSec < clip.startSec + clip.durationSec &&
            c.startSec + c.durationSec > clip.startSec,
        ) || draft.timeline.clips.find((c) => c.id !== clip.id) || clip;
      const effId = `eff_pip_${clip.id}`;
      const existingEff = (draft.timeline.effectRegions || []).find((r) => r.id === effId);
      upsertSyncedEffectRegion(draft, {
        id: effId,
        kind: 'pip',
        upperClipId: clip.id,
        lowerClipId: overlappingLower.id,
        startSec: roundSec(clip.startSec),
        endSec: roundSec(clip.startSec + clip.durationSec),
        label: buildDefaultEffectLabel('pip', { corner: op.corner, size: op.size }),
        params: {
          corner: op.corner,
          size: op.size,
          insetPx: op.insetPx ?? 8,
          ...(op.radiusPx !== undefined ? { radiusPx: op.radiusPx } : {}),
        },
        declaredParams: getDefaultEffectDeclaredParams('pip'),
      });

      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips', 'timeline.effectRegions');
      if (existingEff) {
        inverseOps.push({
          op: 'update_effect_region',
          id: existingEff.id,
          upperClipId: existingEff.upperClipId,
          lowerClipId: existingEff.lowerClipId,
          startSec: existingEff.startSec,
          endSec: existingEff.endSec,
          label: existingEff.label,
          params: existingEff.params,
          declaredParams: existingEff.declaredParams,
        });
      } else {
        inverseOps.push({ op: 'remove_effect_region', id: effId });
      }
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      customSummary = `Set Picture-in-Picture (${op.corner.toUpperCase()} ${op.size}%) on "${clip.name}"`;
      break;
    }

    case 'set_scene_params': {
      const { clip } = findClip(draft, op.clipId);
      assertNoSecretsInOpPayload(op.params, 'params');
      const prevClip = structuredClone(clip);
      clip.sceneProps = op.merge
        ? { ...(clip.sceneProps || {}), ...op.params }
        : { ...op.params };
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'replace_scene': {
      const { clip } = findClip(draft, op.clipId);
      assertNoSecretsInOpPayload(op.sceneProps, 'sceneProps');
      const prevClip = structuredClone(clip);
      let targetAsset = null;
      if (op.mediaId) {
        targetAsset = draft.mediaBin.find((a) => a.id === op.mediaId);
      } else if (op.sceneId) {
        targetAsset = draft.mediaBin.find(
          (a) => a.kind === 'html_scene' && (a.sceneId === op.sceneId || a.id === `scene_${op.sceneId}`),
        );
      }
      if (!targetAsset && (op.mediaId || op.sceneId)) {
        throw new HttpError(
          404,
          `Scene asset '${op.mediaId || op.sceneId}' not found in mediaBin`,
          'scene_not_found',
        );
      }
      if (targetAsset) {
        clip.mediaId = targetAsset.id;
        clip.name = op.name ?? targetAsset.name;
        if (op.durationSec ?? targetAsset.durationSec) {
          const dur = roundSec(op.durationSec ?? targetAsset.durationSec);
          clip.durationSec = dur;
          clip.outSec = roundSec(clip.inSec + dur * (clip.playbackRate || 1));
        }
      } else if (op.name) {
        clip.name = op.name;
      }
      if (op.sceneProps !== undefined) {
        clip.sceneProps = op.sceneProps;
      }
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'add_captions': {
      const targetTrackId = op.trackId ?? draft.captions.activeTrackId ?? draft.captions.tracks[0]?.id ?? 'cap_en';
      let track = draft.captions.tracks.find((t) => t.id === targetTrackId);
      if (!track) {
        track = { id: targetTrackId, language: 'en', label: 'English', cues: [] };
        draft.captions.tracks.push(track);
        draft.captions.activeTrackId = targetTrackId;
      }
      const prevCues = structuredClone(track.cues);
      const newCues = op.cues.map((c, idx) => ({
        id: c.id ?? `cue_${Date.now().toString(36)}_${idx}`,
        startSec: roundSec(c.startSec),
        endSec: roundSec(c.endSec),
        text: c.text,
        ...(c.speaker ? { speaker: c.speaker } : {}),
      }));
      if (op.replace) {
        track.cues = newCues;
      } else {
        const byId = new Map(track.cues.map((c) => [c.id, c]));
        for (const cue of newCues) byId.set(cue.id, cue);
        track.cues = [...byId.values()].sort((a, b) => a.startSec - b.startSec);
      }
      changedFields.push('captions');
      inverseOps.push({ op: 'add_captions', trackId: targetTrackId, cues: prevCues, replace: true });
      break;
    }

    case 'edit_caption': {
      const targetTrackId = op.trackId ?? draft.captions.activeTrackId ?? draft.captions.tracks[0]?.id;
      const track = draft.captions.tracks.find((t) => t.id === targetTrackId) ?? draft.captions.tracks[0];
      if (!track) {
        throw new HttpError(404, 'Caption track not found', 'caption_track_not_found');
      }
      const cueIdx = track.cues.findIndex((c) => c.id === op.cueId);
      if (cueIdx < 0) {
        throw new HttpError(404, `Caption cue '${op.cueId}' not found`, 'caption_not_found');
      }
      const prevCues = structuredClone(track.cues);
      if (op.remove) {
        track.cues.splice(cueIdx, 1);
      } else {
        const cue = { ...track.cues[cueIdx] };
        if (op.text !== undefined) cue.text = op.text;
        if (op.startSec !== undefined) cue.startSec = roundSec(op.startSec);
        if (op.endSec !== undefined) cue.endSec = roundSec(op.endSec);
        if (op.speaker === null) delete cue.speaker;
        else if (op.speaker !== undefined) cue.speaker = op.speaker;
        track.cues[cueIdx] = cue;
        track.cues.sort((a, b) => a.startSec - b.startSec);
      }
      changedFields.push('captions');
      inverseOps.push({ op: 'add_captions', trackId: track.id, cues: prevCues, replace: true });
      break;
    }

    case 'set_format': {
      const prevFormat = {
        op: 'set_format',
        aspectRatio: draft.metadata.canvas.aspectRatio,
        width: draft.metadata.canvas.width,
        height: draft.metadata.canvas.height,
        fps: draft.metadata.fps,
        theme: draft.metadata.theme,
        durationSec: draft.metadata.durationSec,
        title: draft.metadata.title,
        description: draft.metadata.description,
      };
      if (op.aspectRatio) {
        const dims = ASPECT_RATIO_DIMENSIONS[op.aspectRatio];
        draft.metadata.canvas.aspectRatio = op.aspectRatio;
        draft.metadata.canvas.width = op.width ?? dims.width;
        draft.metadata.canvas.height = op.height ?? dims.height;
      } else {
        if (op.width) draft.metadata.canvas.width = op.width;
        if (op.height) draft.metadata.canvas.height = op.height;
      }
      if (op.fps) draft.metadata.fps = op.fps;
      if (op.theme) draft.metadata.theme = op.theme;
      if (op.durationSec) draft.metadata.durationSec = roundSec(op.durationSec);
      if (op.title) draft.metadata.title = op.title;
      if (op.description !== undefined) draft.metadata.description = op.description;
      changedFields.push('metadata');
      inverseOps.push(prevFormat);
      break;
    }

    case 'add_marker': {
      const markerId = op.id ?? `mrk_${crypto.randomBytes(4).toString('hex')}`;
      draft.markers = draft.markers || [];
      draft.markers.push({
        id: markerId,
        timeSec: roundSec(op.timeSec),
        label: op.label,
        ...(op.color ? { color: op.color } : {}),
        ...(op.note ? { note: op.note } : {}),
        resolved: false,
        actor,
        createdAt: nowIso,
      });
      changedFields.push('markers');
      inverseOps.push({ op: 'remove_marker', markerId });
      break;
    }

    case 'remove_marker': {
      draft.markers = draft.markers || [];
      const idx = draft.markers.findIndex((m) => m.id === op.markerId);
      if (idx >= 0) {
        const prev = draft.markers.splice(idx, 1)[0];
        changedFields.push('markers');
        inverseOps.push({
          op: 'add_marker',
          id: prev.id,
          timeSec: prev.timeSec,
          label: prev.label,
          color: prev.color,
          note: prev.note,
        });
      }
      break;
    }

    case 'resolve_note': {
      const targetId = op.commentId || op.noteId || op.markerId;
      if (!targetId) {
        throw new HttpError(400, 'resolve_note requires noteId, commentId, or markerId', 'validation_error');
      }
      let resolvedAny = false;
      if (Array.isArray(draft.comments)) {
        const comment = draft.comments.find((c) => c.id === targetId);
        if (comment) {
          comment.status = 'resolved';
          comment.resolvedRevision = draft.metadata.revision + 1;
          comment.resolvedAt = nowIso;
          comment.updatedAt = nowIso;
          if (op.resolutionText) {
            comment.replies = comment.replies || [];
            comment.replies.push({
              id: generateUlid(),
              text: op.resolutionText,
              shortReply: op.resolutionText.slice(0, 140),
              status: 'resolved',
              author: actor,
              at: nowIso,
            });
          }
          changedFields.push('comments');
          resolvedAny = true;
        }
      }
      if (Array.isArray(draft.markers)) {
        const marker = draft.markers.find((m) => m.id === targetId);
        if (marker) {
          marker.resolved = true;
          marker.resolvedAt = nowIso;
          if (op.resolutionText) marker.resolutionText = op.resolutionText;
          changedFields.push('markers');
          resolvedAny = true;
        }
      }
      if (!resolvedAny) {
        throw new HttpError(404, `Note/comment/marker '${targetId}' not found`, 'note_not_found');
      }
      break;
    }

    case 'set_blend_mode': {
      const { clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      clip.blendMode = op.blendMode;
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'set_opacity_keys': {
      const { clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      const nonOpacity = op.replace
        ? clip.keyframes.filter((k) => k.property !== 'opacity')
        : [...clip.keyframes];
      const added = op.keys.map((k, idx) => ({
        id: k.id ?? `kf_op_${crypto.randomBytes(3).toString('hex')}_${idx}`,
        property: 'opacity',
        timeOffsetSec: roundSec(Math.max(0, Math.min(clip.durationSec, k.timeOffsetSec))),
        value: Math.max(0, Math.min(1, k.value)),
        easing: k.easing ?? 'linear',
        ...(k.bezier ? { bezier: k.bezier } : {}),
      }));
      clip.keyframes = [...nonOpacity, ...added].sort(
        (a, b) => a.property.localeCompare(b.property) || a.timeOffsetSec - b.timeOffsetSec,
      );
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'set_blend_region': {
      const { clip: upperClip } = findClip(draft, op.upperClipId);
      const { clip: lowerClip } = findClip(draft, op.lowerClipId);
      const prevUpper = structuredClone(upperClip);
      const prevRegions = structuredClone(draft.blendRegions || []);

      const regionId = op.id ?? `blend_${upperClip.id}_${lowerClip.id}`;
      const dur = roundSec(Math.min(op.duration, upperClip.durationSec));
      const curve = op.curve ?? 'easeInOut';
      const align = op.align ?? 'start';

      // Remove any previously generated keys for this blend region on upperClip
      const prevKeyIds = new Set(upperClip.blendRegion?.generatedKeyIds || []);
      const baseKeys = upperClip.keyframes.filter((k) => !prevKeyIds.has(k.id));

      const keyIdA = op.generatedKeyIds?.[0] ?? `kf_${regionId}_a`;
      const keyIdB = op.generatedKeyIds?.[1] ?? `kf_${regionId}_b`;
      let newOpacityKeys = [];

      if (align === 'end') {
        const t0 = roundSec(Math.max(0, upperClip.durationSec - dur));
        const t1 = roundSec(upperClip.durationSec);
        newOpacityKeys = [
          { id: keyIdA, property: 'opacity', timeOffsetSec: t0, value: 1, easing: curve },
          { id: keyIdB, property: 'opacity', timeOffsetSec: t1, value: 0, easing: curve },
        ];
      } else if (align === 'center') {
        const overlapStart = Math.max(upperClip.startSec, lowerClip.startSec);
        const overlapEnd = Math.min(
          upperClip.startSec + upperClip.durationSec,
          lowerClip.startSec + lowerClip.durationSec,
        );
        const midGlobal = overlapEnd > overlapStart ? (overlapStart + overlapEnd) / 2 : upperClip.startSec + dur / 2;
        const t0 = roundSec(Math.max(0, midGlobal - dur / 2 - upperClip.startSec));
        const t1 = roundSec(Math.min(upperClip.durationSec, t0 + dur));
        newOpacityKeys = [
          { id: keyIdA, property: 'opacity', timeOffsetSec: t0, value: 0, easing: curve },
          { id: keyIdB, property: 'opacity', timeOffsetSec: t1, value: 1, easing: curve },
        ];
      } else {
        // align === 'start'
        newOpacityKeys = [
          { id: keyIdA, property: 'opacity', timeOffsetSec: 0, value: 0, easing: curve },
          { id: keyIdB, property: 'opacity', timeOffsetSec: dur, value: 1, easing: curve },
        ];
      }

      const generatedKeyIds = newOpacityKeys.map((k) => k.id);
      const regionObj = {
        id: regionId,
        upperClipId: upperClip.id,
        lowerClipId: lowerClip.id,
        duration: dur,
        curve,
        align,
        generatedKeyIds,
      };

      upperClip.keyframes = [...baseKeys, ...newOpacityKeys].sort(
        (a, b) => a.property.localeCompare(b.property) || a.timeOffsetSec - b.timeOffsetSec,
      );
      upperClip.blendRegion = regionObj;
      upperClip.updatedBy = actor;

      draft.blendRegions = (draft.blendRegions || []).filter(
        (r) => r.id !== regionId && r.upperClipId !== upperClip.id,
      );
      draft.blendRegions.push(regionObj);

      // Sync unified effectRegions for blend
      const blendStartSec = roundSec(upperClip.startSec + (newOpacityKeys[0]?.timeOffsetSec ?? 0));
      const blendEndSec = roundSec(upperClip.startSec + (newOpacityKeys[1]?.timeOffsetSec ?? dur));
      upsertSyncedEffectRegion(draft, {
        id: regionId,
        kind: 'blend',
        upperClipId: upperClip.id,
        lowerClipId: lowerClip.id,
        startSec: blendStartSec,
        endSec: Math.max(blendStartSec, blendEndSec),
        label: buildDefaultEffectLabel('blend', { mode: upperClip.blendMode || 'normal' }),
        params: {
          mode: upperClip.blendMode || 'normal',
          duration: dur,
          curve,
          align,
        },
        declaredParams: getDefaultEffectDeclaredParams('blend'),
      });

      updatedClipIds.push(upperClip.id);
      changedFields.push('timeline.clips', 'blendRegions', 'timeline.effectRegions');
      inverseOps.push(
        { op: 'remove_blend_region', id: regionId, upperClipId: upperClip.id },
        { op: 'restore_clip', clip: prevUpper },
      );
      if (prevRegions.length > 0) {
        // restore_clip handles upperClip; keep undo deterministic
      }
      break;
    }

    case 'remove_blend_region': {
      const regions = draft.blendRegions || [];
      const idx = regions.findIndex(
        (r) =>
          (op.id && r.id === op.id) ||
          (op.upperClipId && r.upperClipId === op.upperClipId && (!op.lowerClipId || r.lowerClipId === op.lowerClipId)),
      );
      let targetClip = null;
      let removedRegion = null;
      if (idx >= 0) {
        removedRegion = regions.splice(idx, 1)[0];
        draft.blendRegions = regions;
        targetClip = draft.timeline.clips.find((c) => c.id === removedRegion.upperClipId);
      } else if (op.upperClipId) {
        targetClip = draft.timeline.clips.find((c) => c.id === op.upperClipId);
        removedRegion = targetClip?.blendRegion ?? null;
      }
      if (Array.isArray(draft.timeline.effectRegions)) {
        draft.timeline.effectRegions = draft.timeline.effectRegions.filter(
          (r) =>
            !(
              r.kind === 'blend' &&
              ((op.id && r.id === op.id) ||
                (removedRegion && r.id === removedRegion.id) ||
                (op.upperClipId && r.upperClipId === op.upperClipId))
            ),
        );
      }
      if (targetClip) {
        const prevClip = structuredClone(targetClip);
        const keyIds = new Set(removedRegion?.generatedKeyIds || targetClip.blendRegion?.generatedKeyIds || []);
        targetClip.keyframes = targetClip.keyframes.filter((k) => !keyIds.has(k.id));
        targetClip.blendRegion = null;
        targetClip.updatedBy = actor;
        updatedClipIds.push(targetClip.id);
        inverseOps.push({ op: 'restore_clip', clip: prevClip });
        if (removedRegion) {
          inverseOps.push({
            op: 'set_blend_region',
            id: removedRegion.id,
            upperClipId: removedRegion.upperClipId,
            lowerClipId: removedRegion.lowerClipId,
            duration: removedRegion.duration,
            curve: removedRegion.curve,
            align: removedRegion.align,
            generatedKeyIds: removedRegion.generatedKeyIds,
          });
        }
      }
      changedFields.push('blendRegions', 'timeline.clips', 'timeline.effectRegions');
      break;
    }

    case 'add_effect_region': {
      assertNoSecretsInOpPayload(op.params, 'params');
      const { clip: upperClip } = findClip(draft, op.upperClipId);
      const { clip: lowerClip } = findClip(draft, op.lowerClipId);
      const prevUpper = structuredClone(upperClip);
      const fps = draft.metadata.fps || 30;
      const aspect = draft.metadata.canvas?.aspectRatio || '16:9';

      draft.timeline.effectRegions = draft.timeline.effectRegions || [];
      const regionId = op.id ?? `eff_${op.kind}_${crypto.randomBytes(4).toString('hex')}`;
      if (draft.timeline.effectRegions.some((r) => r.id === regionId)) {
        throw new HttpError(409, `Effect region '${regionId}' already exists`, 'effect_region_exists');
      }

      const declaredParams =
        Array.isArray(op.declaredParams) && op.declaredParams.length > 0
          ? op.declaredParams
          : getDefaultEffectDeclaredParams(op.kind);

      const resolvedParams = {};
      for (const def of declaredParams) {
        if (op.params && Object.prototype.hasOwnProperty.call(op.params, def.key)) {
          const check = validateOverlayParamValue(def, op.params[def.key], { aspect });
          if (!check.ok) {
            throw new HttpError(400, check.error, 'effect_param_invalid', {
              effectId: regionId,
              key: def.key,
              value: op.params[def.key],
            });
          }
          resolvedParams[def.key] = check.value;
        } else if (def.default !== undefined) {
          resolvedParams[def.key] = def.default;
        }
      }
      // Preserve any extra caller-provided params not in declaredParams
      for (const [k, v] of Object.entries(op.params || {})) {
        if (!Object.prototype.hasOwnProperty.call(resolvedParams, k)) {
          resolvedParams[k] = v;
        }
      }

      const overlapStart = Math.max(upperClip.startSec, lowerClip.startSec);
      const overlapEnd = Math.min(
        upperClip.startSec + upperClip.durationSec,
        lowerClip.startSec + lowerClip.durationSec,
      );
      let startSec = op.startSec;
      let endSec = op.endSec;

      if (op.kind === 'reveal') {
        if (startSec === undefined) {
          if (op.params?.startFrame !== undefined) {
            startSec = roundSec(Number(op.params.startFrame) / fps);
          } else {
            startSec = roundSec(overlapEnd > overlapStart ? overlapStart : upperClip.startSec);
          }
        }
        if (endSec === undefined) {
          const durSec =
            op.params?.duration !== undefined
              ? Number(op.params.duration)
              : op.params?.lengthFrames !== undefined
                ? Number(op.params.lengthFrames) / fps
                : Number(resolvedParams.duration ?? 1.2);
          endSec = roundSec(startSec + Math.max(0.05, durSec));
        }
        resolvedParams.duration = roundSec(Math.max(0.05, endSec - startSec));
        if (op.params?.startFrame === undefined) {
          resolvedParams.startFrame = Math.max(0, Math.round(startSec * fps));
        }
        if (op.params?.lengthFrames === undefined) {
          resolvedParams.lengthFrames = Math.max(1, Math.round((endSec - startSec) * fps));
        }
      } else if (op.kind === 'blend') {
        if (startSec === undefined) {
          startSec = roundSec(overlapEnd > overlapStart ? overlapStart : upperClip.startSec);
        }
        if (endSec === undefined) {
          const durSec = Math.max(0.05, Number(op.params?.duration ?? resolvedParams.duration ?? 0.5));
          endSec = roundSec(startSec + durSec);
        }
        resolvedParams.duration = roundSec(Math.max(0.05, endSec - startSec));
      } else {
        if (startSec === undefined) {
          startSec = roundSec(overlapEnd > overlapStart ? overlapStart : upperClip.startSec);
        }
        if (endSec === undefined) {
          endSec = roundSec(
            overlapEnd > overlapStart ? overlapEnd : upperClip.startSec + upperClip.durationSec,
          );
        }
      }

      if (endSec < startSec) {
        throw new HttpError(400, 'Effect region endSec must be >= startSec', 'validation_error');
      }

      const label = op.label ?? buildDefaultEffectLabel(op.kind, resolvedParams);
      const region = EffectRegionSchema.parse({
        id: regionId,
        kind: op.kind,
        upperClipId: upperClip.id,
        lowerClipId: lowerClip.id,
        startSec: roundSec(startSec),
        endSec: roundSec(endSec),
        label,
        params: resolvedParams,
        declaredParams,
      });

      draft.timeline.effectRegions.push(region);
      const syncRes = syncLegacyFromEffectRegion(draft, region, actor);
      syncRes.changedClipIds.forEach((cid) => updatedClipIds.push(cid));
      changedFields.push('timeline.effectRegions', ...syncRes.changedFields);

      inverseOps.push(
        { op: 'remove_effect_region', id: region.id },
        { op: 'restore_clip', clip: prevUpper },
      );

      const durLabel = `${Number((region.endSec - region.startSec).toFixed(2))}s`;
      const upperLane = getTrackLaneLabel(draft, upperClip.trackId);
      const lowerLane = getTrackLaneLabel(draft, lowerClip.trackId);
      if (region.kind === 'reveal') {
        customSummary = `Added Diagonal reveal (${durLabel}) between ${upperLane} and ${lowerLane}`;
      } else if (region.kind === 'pip') {
        customSummary = `Added Picture-in-Picture (${String(resolvedParams.corner || 'br').toUpperCase()}, ${resolvedParams.size ?? 25}%) between ${upperLane} and ${lowerLane}`;
      } else {
        customSummary = `Added ${label} (${durLabel}) between ${upperLane} and ${lowerLane}`;
      }
      break;
    }

    case 'update_effect_region': {
      assertNoSecretsInOpPayload(op.params, 'params');
      draft.timeline.effectRegions = draft.timeline.effectRegions || [];
      const idx = draft.timeline.effectRegions.findIndex((r) => r.id === op.id);
      if (idx < 0) {
        throw new HttpError(404, `Effect region '${op.id}' not found`, 'effect_region_not_found');
      }
      const prevRegion = structuredClone(draft.timeline.effectRegions[idx]);
      const nextUpperId = op.upperClipId ?? prevRegion.upperClipId;
      const nextLowerId = op.lowerClipId ?? prevRegion.lowerClipId;
      const { clip: upperClip } = findClip(draft, nextUpperId);
      findClip(draft, nextLowerId);
      const prevUpper = structuredClone(upperClip);
      const aspect = draft.metadata.canvas?.aspectRatio || '16:9';

      const nextDeclared =
        op.declaredParams ?? prevRegion.declaredParams ?? getDefaultEffectDeclaredParams(prevRegion.kind);
      const mergedParams = { ...(prevRegion.params || {}), ...(op.params || {}) };
      for (const def of nextDeclared) {
        if (Object.prototype.hasOwnProperty.call(mergedParams, def.key)) {
          const check = validateOverlayParamValue(def, mergedParams[def.key], { aspect });
          if (!check.ok) {
            throw new HttpError(400, check.error, 'effect_param_invalid', {
              effectId: prevRegion.id,
              key: def.key,
              value: mergedParams[def.key],
            });
          }
          mergedParams[def.key] = check.value;
        }
      }

      const nextStart = op.startSec !== undefined ? roundSec(op.startSec) : prevRegion.startSec;
      const nextEnd = op.endSec !== undefined ? roundSec(op.endSec) : prevRegion.endSec;
      if (nextEnd < nextStart) {
        throw new HttpError(400, 'Effect region endSec must be >= startSec', 'validation_error');
      }

      const updatedRegion = EffectRegionSchema.parse({
        ...prevRegion,
        upperClipId: nextUpperId,
        lowerClipId: nextLowerId,
        startSec: nextStart,
        endSec: nextEnd,
        label: op.label ?? prevRegion.label,
        params: mergedParams,
        declaredParams: nextDeclared,
      });

      draft.timeline.effectRegions[idx] = updatedRegion;
      const syncRes = syncLegacyFromEffectRegion(draft, updatedRegion, actor);
      syncRes.changedClipIds.forEach((cid) => updatedClipIds.push(cid));
      changedFields.push('timeline.effectRegions', ...syncRes.changedFields);
      inverseOps.push(
        {
          op: 'update_effect_region',
          id: prevRegion.id,
          upperClipId: prevRegion.upperClipId,
          lowerClipId: prevRegion.lowerClipId,
          startSec: prevRegion.startSec,
          endSec: prevRegion.endSec,
          label: prevRegion.label,
          params: prevRegion.params,
          declaredParams: prevRegion.declaredParams,
        },
        { op: 'restore_clip', clip: prevUpper },
      );
      customSummary = `Updated ${updatedRegion.label}`;
      break;
    }

    case 'remove_effect_region': {
      draft.timeline.effectRegions = draft.timeline.effectRegions || [];
      const idx = draft.timeline.effectRegions.findIndex((r) => r.id === op.id);
      if (idx < 0) {
        throw new HttpError(404, `Effect region '${op.id}' not found`, 'effect_region_not_found');
      }
      const removed = structuredClone(draft.timeline.effectRegions.splice(idx, 1)[0]);
      const upperClip = draft.timeline.clips.find((c) => c.id === removed.upperClipId);
      let prevUpper = null;
      if (upperClip) {
        prevUpper = structuredClone(upperClip);
        if (removed.kind === 'blend') {
          const keyIds = new Set(upperClip.blendRegion?.generatedKeyIds || []);
          upperClip.keyframes = (upperClip.keyframes || []).filter((k) => !keyIds.has(k.id));
          upperClip.blendRegion = null;
          draft.blendRegions = (draft.blendRegions || []).filter((r) => r.id !== removed.id);
          changedFields.push('blendRegions');
        } else if (removed.kind === 'reveal') {
          upperClip.reveal = null;
        }
        upperClip.updatedBy = actor;
        updatedClipIds.push(upperClip.id);
        changedFields.push('timeline.clips');
      }
      changedFields.push('timeline.effectRegions');
      inverseOps.push({
        op: 'add_effect_region',
        id: removed.id,
        kind: removed.kind,
        upperClipId: removed.upperClipId,
        lowerClipId: removed.lowerClipId,
        startSec: removed.startSec,
        endSec: removed.endSec,
        label: removed.label,
        params: removed.params,
        declaredParams: removed.declaredParams,
      });
      if (prevUpper) {
        inverseOps.push({ op: 'restore_clip', clip: prevUpper });
      }
      customSummary = `Removed ${removed.label}`;
      break;
    }

    case 'set_effect_param': {
      assertNoSecretsInOpPayload(op.value, 'value');
      draft.timeline.effectRegions = draft.timeline.effectRegions || [];
      const idx = draft.timeline.effectRegions.findIndex((r) => r.id === op.effectId);
      if (idx < 0) {
        throw new HttpError(404, `Effect region '${op.effectId}' not found`, 'effect_region_not_found');
      }
      const region = draft.timeline.effectRegions[idx];
      const prevRegion = structuredClone(region);
      const declared =
        Array.isArray(region.declaredParams) && region.declaredParams.length > 0
          ? region.declaredParams
          : getDefaultEffectDeclaredParams(region.kind);
      const paramDef = declared.find((d) => d.key === op.key);
      if (!paramDef) {
        const available = declared.map((d) => d.key).join(', ');
        throw new HttpError(
          400,
          `Effect param '${op.key}' is not declared on '${region.id}'. Available params: ${available || 'none'}.`,
          'effect_param_invalid',
          { effectId: region.id, key: op.key },
        );
      }
      const aspect = draft.metadata.canvas?.aspectRatio || '16:9';
      const check = validateOverlayParamValue(paramDef, op.value, { aspect });
      if (!check.ok) {
        throw new HttpError(400, check.error, 'effect_param_invalid', {
          effectId: region.id,
          key: op.key,
          value: op.value,
        });
      }

      const upperClip = draft.timeline.clips.find((c) => c.id === region.upperClipId);
      const prevUpper = upperClip ? structuredClone(upperClip) : null;
      const fps = draft.metadata.fps || 30;

      const nextParams = { ...(region.params || {}), [op.key]: check.value };
      let nextStart = region.startSec;
      let nextEnd = region.endSec;
      if (op.key === 'duration') {
        nextEnd = roundSec(nextStart + Math.max(0.05, Number(check.value)));
        if (region.kind === 'reveal') {
          nextParams.lengthFrames = Math.max(1, Math.round(Number(check.value) * fps));
        }
      } else if (op.key === 'lengthFrames' && region.kind === 'reveal') {
        const dSec = Math.max(0.05, Number(check.value) / fps);
        nextParams.duration = roundSec(dSec);
        nextEnd = roundSec(nextStart + dSec);
      } else if (op.key === 'startFrame' && region.kind === 'reveal') {
        const durSec = Math.max(0.05, region.endSec - region.startSec);
        nextStart = roundSec(Number(check.value) / fps);
        nextEnd = roundSec(nextStart + durSec);
      }

      const nextRegion = EffectRegionSchema.parse({
        ...region,
        startSec: nextStart,
        endSec: nextEnd,
        params: nextParams,
        declaredParams: declared,
      });

      draft.timeline.effectRegions[idx] = nextRegion;
      const syncRes = syncLegacyFromEffectRegion(draft, nextRegion, actor);
      syncRes.changedClipIds.forEach((cid) => updatedClipIds.push(cid));
      changedFields.push('timeline.effectRegions', ...syncRes.changedFields);

      inverseOps.push({
        op: 'update_effect_region',
        id: prevRegion.id,
        upperClipId: prevRegion.upperClipId,
        lowerClipId: prevRegion.lowerClipId,
        startSec: prevRegion.startSec,
        endSec: prevRegion.endSec,
        label: prevRegion.label,
        params: prevRegion.params,
        declaredParams: prevRegion.declaredParams,
      });
      if (prevUpper) {
        inverseOps.push({ op: 'restore_clip', clip: prevUpper });
      }
      customSummary = `Set ${paramDef.label} to ${formatOverlayParamValueForSummary(check.value)} on ${region.label}`;
      break;
    }

    case 'add_generation': {
      assertNoSecretsInOpPayload(op.recipeJson, 'recipeJson');
      assertNoSecretsInOpPayload(op.recipe, 'recipe');
      if (op.runDir) {
        await assertContainedWorkspaceRelPath(op.runDir, { workspaceDir, projectDir, fieldName: 'runDir', allowProject: false });
      }
      if (op.thumbPath) {
        await assertContainedWorkspaceRelPath(op.thumbPath, { workspaceDir, projectDir, fieldName: 'thumbPath' });
      }
      if (op.workflowApiPath) {
        await assertContainedWorkspaceRelPath(op.workflowApiPath, { workspaceDir, projectDir, fieldName: 'workflowApiPath' });
      }
      if (op.promptPath) {
        await assertContainedWorkspaceRelPath(op.promptPath, { workspaceDir, projectDir, fieldName: 'promptPath' });
      }
      const trackId =
        op.trackId ??
        draft.timeline.tracks.find((t) => t.kind === 'video')?.id ??
        draft.timeline.tracks[0]?.id ??
        'trk_video_1';
      if (!draft.timeline.tracks.some((t) => t.id === trackId)) {
        throw formatTrackNotFoundError(draft, trackId);
      }
      const genId = op.id ?? `gen_${crypto.randomBytes(4).toString('hex')}`;
      const clipId = op.clipId ?? `clip_${genId}`;
      if (draft.timeline.clips.some((c) => c.id === clipId)) {
        throw new HttpError(409, `Clip '${clipId}' already exists`, 'clip_exists');
      }
      // M1: Enforce stale-version guard identically to queue_add
      assertNotStaleVersion(draft, {
        clipId,
        name: op.name ?? op.model,
        version: op.version,
        newestPassedVersion: op.newestPassedVersion,
      });
      const trackClips = draft.timeline.clips.filter((c) => c.trackId === trackId);
      const startSec = roundSec(
        op.startSec ?? trackClips.reduce((m, c) => Math.max(m, c.startSec + c.durationSec), 0),
      );
      const durationSec = roundSec(op.durationSec ?? 5);
      const normalizedRefs = (op.refs || []).map((r) => ({
        ...r,
        id: r.id || `ref_${crypto.randomBytes(3).toString('hex')}`,
        pinned: r.role === 'original_reference' ? true : r.pinned,
        originalPath: r.role === 'original_reference' ? (r.originalPath || r.path) : r.originalPath,
        addedAt: r.addedAt || nowIso,
      }));

      const generation = GenerationSchema.parse({
        id: genId,
        status: op.status ?? 'queued',
        engineId: op.engineId,
        generator: op.generator,
        model: op.model,
        workflow: op.workflow,
        recipe: op.recipe,
        version: op.version,
        newestPassedVersion: op.newestPassedVersion,
        gateVerdict: op.gateVerdict,
        originalRefHash: op.originalRefHash,
        progress: 0,
        nodeId: op.nodeId,
        nodeName: op.nodeName ?? op.machine,
        gpuLabel: op.gpuLabel ?? op.gpu,
        machine: op.machine ?? op.nodeName,
        gpu: op.gpu ?? op.gpuLabel,
        sourceTransport: op.sourceTransport,
        queuePosition: op.queuePosition,
        eta: op.eta,
        recipeJson: op.recipeJson,
        workflowApiPath: op.workflowApiPath,
        seed: op.seed,
        union: op.union,
        cfg: op.cfg,
        prompt: op.prompt,
        negativePrompt: op.negativePrompt,
        promptBlocks: op.promptBlocks,
        promptPath: op.promptPath,
        taskRef: op.taskRef,
        runDir: op.runDir,
        thumbPath: op.thumbPath,
        refs: normalizedRefs,
        startedAt: nowIso,
        updatedAt: nowIso,
      });

      const clip = TimelineClipSchema.parse({
        id: clipId,
        trackId,
        mediaId: null,
        name: op.name ?? op.model ?? `Generation ${genId}`,
        startSec,
        durationSec,
        inSec: 0,
        outSec: durationSec,
        playbackRate: 1,
        volume: 1,
        muted: false,
        status: 'in_progress',
        generation,
        refs: normalizedRefs,
        takes: [],
        createdBy: actor,
        updatedBy: actor,
      });

      draft.timeline.clips.push(clip);
      draft.generationQueue = draft.generationQueue || [];
      if (!draft.generationQueue.includes(clipId)) {
        if (op.queuePosition !== undefined && op.queuePosition < draft.generationQueue.length) {
          draft.generationQueue.splice(op.queuePosition, 0, clipId);
        } else {
          draft.generationQueue.push(clipId);
        }
      }
      syncQueuePositions(draft);

      addedClipIds.push(clipId);
      changedFields.push('timeline.clips', 'generationQueue');
      inverseOps.push({ op: 'remove_clip', clipId });
      break;
    }

    case 'update_generation': {
      assertNoSecretsInOpPayload(op.recipeJson, 'recipeJson');
      assertNoSecretsInOpPayload(op.recipe, 'recipe');
      if (op.runDir) {
        await assertContainedWorkspaceRelPath(op.runDir, { workspaceDir, projectDir, fieldName: 'runDir', allowProject: false });
      }
      if (op.thumbPath) {
        await assertContainedWorkspaceRelPath(op.thumbPath, { workspaceDir, projectDir, fieldName: 'thumbPath' });
      }
      if (op.workflowApiPath) {
        await assertContainedWorkspaceRelPath(op.workflowApiPath, { workspaceDir, projectDir, fieldName: 'workflowApiPath' });
      }
      const { clip } = findGenerationClip(draft, op);
      const prevClip = structuredClone(clip);
      if (!clip.generation) {
        clip.generation = GenerationSchema.parse({
          id: op.generationId ?? `gen_${clip.id}`,
          status: op.status ?? 'running',
          progress: 0,
          refs: clip.refs || [],
          updatedAt: nowIso,
        });
      }
      const g = clip.generation;
      if (op.status !== undefined) g.status = op.status;
      else if (op.progress !== undefined && op.progress > 0 && (g.status === 'queued' || g.status === 'waiting_for_node')) {
        g.status = 'running';
      }
      if (op.progress !== undefined) g.progress = op.progress;
      if (op.eta !== undefined) g.eta = op.eta;
      if (op.engineId !== undefined) g.engineId = op.engineId;
      if (op.recipe !== undefined) g.recipe = op.recipe;
      if (op.version !== undefined) g.version = op.version;
      if (op.newestPassedVersion !== undefined) g.newestPassedVersion = op.newestPassedVersion;
      if (op.gateVerdict !== undefined) g.gateVerdict = op.gateVerdict;
      if (op.originalRefHash !== undefined) g.originalRefHash = op.originalRefHash;
      if (op.nodeId !== undefined) g.nodeId = op.nodeId;
      if (op.nodeName !== undefined) {
        g.nodeName = op.nodeName;
        if (!op.machine) g.machine = op.nodeName;
      }
      if (op.gpuLabel !== undefined) {
        g.gpuLabel = op.gpuLabel;
        if (!op.gpu) g.gpu = op.gpuLabel;
      }
      if (op.machine !== undefined) {
        g.machine = op.machine;
        if (!op.nodeName) g.nodeName = op.machine;
      }
      if (op.gpu !== undefined) {
        g.gpu = op.gpu;
        if (!op.gpuLabel) g.gpuLabel = op.gpu;
      }
      if (op.sourceTransport !== undefined) g.sourceTransport = op.sourceTransport;
      if (op.queuePosition !== undefined) g.queuePosition = op.queuePosition;
      if (op.thumbPath !== undefined) g.thumbPath = op.thumbPath;
      if (op.prompt !== undefined) g.prompt = op.prompt;
      if (op.seed !== undefined) g.seed = op.seed;
      if (op.union !== undefined) g.union = op.union;
      if (op.cfg !== undefined) g.cfg = op.cfg;
      if (op.recipeJson !== undefined) g.recipeJson = op.recipeJson;
      if (op.workflowApiPath !== undefined) g.workflowApiPath = op.workflowApiPath;
      if (op.runDir !== undefined) g.runDir = op.runDir;
      g.updatedAt = nowIso;
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'complete_generation': {
      assertNoSecretsInOpPayload(op.recipe, 'recipe');
      if (op.mediaPath) {
        await assertContainedWorkspaceRelPath(op.mediaPath, { workspaceDir, projectDir, fieldName: 'mediaPath' });
      }
      if (op.thumbPath) {
        await assertContainedWorkspaceRelPath(op.thumbPath, { workspaceDir, projectDir, fieldName: 'thumbPath' });
      }
      const { clip } = findGenerationClip(draft, op);
      const prevClip = structuredClone(clip);
      if (!clip.generation) {
        clip.generation = GenerationSchema.parse({
          id: op.generationId ?? `gen_${clip.id}`,
          status: 'done',
          progress: 100,
          refs: clip.refs || [],
          updatedAt: nowIso,
        });
      }
      const effectiveSourceTransport = op.sourceTransport ?? clip.generation.sourceTransport;
      if (effectiveSourceTransport) {
        clip.generation.sourceTransport = effectiveSourceTransport;
      }
      let resolvedMediaId = op.mediaId ?? clip.mediaId;
      if (op.mediaPath) {
        const normalizedRel = op.mediaPath.replace(/\\/g, '/');
        if (resolvedMediaId && !op.mediaId) {
          // Re-running gen done on a clip with a new mediaPath: update existing mediaBin entry cleanly
          const existingAsset = draft.mediaBin.find((a) => a.id === resolvedMediaId);
          if (existingAsset) {
            existingAsset.relPath = normalizedRel;
            if (op.durationSec) existingAsset.durationSec = op.durationSec;
            if (op.thumbPath) existingAsset.thumbRelPath = op.thumbPath.replace(/\\/g, '/');
            if (effectiveSourceTransport) existingAsset.sourceTransport = effectiveSourceTransport;
            changedFields.push('mediaBin');
          } else {
            resolvedMediaId = null;
          }
        }
        if (!resolvedMediaId) {
          const assetId = `gen_media_${crypto.randomBytes(4).toString('hex')}`;
          draft.mediaBin.push({
            id: assetId,
            kind: 'generated',
            name: clip.name,
            relPath: normalizedRel,
            durationSec: op.durationSec ?? clip.durationSec,
            ...(op.thumbPath ? { thumbRelPath: op.thumbPath.replace(/\\/g, '/') } : {}),
            ...(effectiveSourceTransport ? { sourceTransport: effectiveSourceTransport } : {}),
            addedAt: nowIso,
          });
          resolvedMediaId = assetId;
          changedFields.push('mediaBin');
        }
      } else if (resolvedMediaId && effectiveSourceTransport) {
        const existingAsset = draft.mediaBin.find((a) => a.id === resolvedMediaId);
        if (existingAsset && !existingAsset.sourceTransport) {
          existingAsset.sourceTransport = effectiveSourceTransport;
          changedFields.push('mediaBin');
        }
      }
      if (resolvedMediaId) {
        clip.mediaId = resolvedMediaId;
        clip.generation.outputMediaId = resolvedMediaId;
      }
      if (op.thumbPath) clip.generation.thumbPath = op.thumbPath;
      if (op.durationSec) {
        clip.durationSec = roundSec(op.durationSec);
        clip.outSec = roundSec(clip.inSec + clip.durationSec * (clip.playbackRate || 1));
      }
      clip.generation.status = 'done';
      clip.generation.progress = 100;
      clip.generation.eta = 0;
      clip.generation.completedAt = nowIso;
      clip.generation.updatedAt = nowIso;
      if (op.gateVerdict !== undefined) clip.generation.gateVerdict = op.gateVerdict;
      if (op.originalRefHash !== undefined) clip.generation.originalRefHash = op.originalRefHash;

      // Record take in clip.takes stack and set activeTakeId
      const pinnedOrig = [...(clip.refs || []), ...(clip.generation.refs || [])].find(
        (r) => r.role === 'original_reference',
      );
      const takeId = op.takeId ?? `take_${crypto.randomBytes(4).toString('hex')}`;
      const take = ClipTakeSchema.parse({
        id: takeId,
        label: `Take ${(clip.takes?.length || 0) + 1}`,
        mediaId: resolvedMediaId ?? null,
        mediaPath: op.mediaPath,
        originalRefHash: op.originalRefHash ?? clip.generation.originalRefHash ?? pinnedOrig?.sha256,
        engineId: op.engineId ?? clip.generation.engineId ?? clip.generation.generator,
        recipe: op.recipe ?? clip.generation.recipe ?? clip.generation.recipeJson,
        nodeName: op.nodeName ?? clip.generation.nodeName ?? clip.generation.machine,
        ...(effectiveSourceTransport ? { sourceTransport: effectiveSourceTransport } : {}),
        gateVerdict: op.gateVerdict ?? clip.generation.gateVerdict ?? clip.shotCard?.verdict ?? clip.shotCard?.criticVerdict,
        version: op.version ?? clip.generation.version ?? parseVersionNumber(clip.shotCard?.version),
        createdAt: nowIso,
      });
      clip.takes = [...(clip.takes || []).filter((t) => t.id !== take.id), take];
      clip.activeTakeId = take.id;

      clip.status = 'in_review';
      clip.updatedBy = actor;
      if (Array.isArray(draft.generationQueue)) {
        draft.generationQueue = draft.generationQueue.filter(
          (id) => id !== clip.id && id !== clip.generation.id,
        );
        syncQueuePositions(draft);
      }
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips', 'generationQueue');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'fail_generation': {
      const { clip } = findGenerationClip(draft, op);
      const prevClip = structuredClone(clip);
      if (!clip.generation) {
        clip.generation = GenerationSchema.parse({
          id: op.generationId ?? `gen_${clip.id}`,
          status: 'failed',
          progress: 0,
          refs: clip.refs || [],
          updatedAt: nowIso,
        });
      }
      clip.generation.status = 'failed';
      clip.generation.reason = redactSecrets(op.reason);
      clip.generation.updatedAt = nowIso;
      clip.updatedBy = actor;
      if (Array.isArray(draft.generationQueue)) {
        draft.generationQueue = draft.generationQueue.filter(
          (id) => id !== clip.id && id !== clip.generation.id,
        );
        syncQueuePositions(draft);
      }
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips', 'generationQueue');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'attach_ref': {
      const { clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      const existingRefs = [...(clip.refs || clip.generation?.refs || [])];

      // Enforce immutable pinned original_reference rule -> HTTP 403 { error: 'original_reference_pinned' }
      if (op.ref.role === 'original_reference') {
        const existingOrig = existingRefs.find(
          (r) => r.role === 'original_reference' && r.pinned !== false,
        );
        if (
          existingOrig &&
          (existingOrig.path !== op.ref.path ||
            (existingOrig.sha256 && op.ref.sha256 && existingOrig.sha256 !== op.ref.sha256))
        ) {
          throw new HttpError(
            403,
            `Pinned original_reference cannot be replaced (${existingOrig.path} != ${op.ref.path})`,
            'original_reference_pinned',
            {
              error: 'original_reference_pinned',
              clipId: clip.id,
              existingPath: existingOrig.path,
              attemptedPath: op.ref.path,
            },
          );
        }
      }

      const refId = op.ref.id ?? `ref_${crypto.randomBytes(4).toString('hex')}`;
      const newRef = ClipRefSchema.parse({
        ...op.ref,
        id: refId,
        pinned: op.ref.role === 'original_reference' ? true : op.ref.pinned,
        originalPath:
          op.ref.role === 'original_reference'
            ? (op.ref.originalPath || op.ref.path)
            : op.ref.originalPath,
        addedAt: nowIso,
      });

      const nextRefs = [...existingRefs.filter((r) => r.id !== refId), newRef];
      clip.refs = nextRefs;
      if (clip.generation) {
        clip.generation.refs = structuredClone(nextRefs);
        clip.generation.updatedAt = nowIso;
      }
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'remove_ref': {
      const { clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      const existingRefs = [...(clip.refs || clip.generation?.refs || [])];
      const target = existingRefs.find((r) => r.id === op.refId);
      if (!target) {
        throw new HttpError(404, `Reference '${op.refId}' not found on clip '${clip.id}'`, 'ref_not_found');
      }
      if (target.role === 'original_reference' && target.pinned !== false) {
        throw new HttpError(
          403,
          'Pinned original_reference cannot be removed',
          'original_reference_pinned',
          {
            error: 'original_reference_pinned',
            clipId: clip.id,
            refId: target.id,
          },
        );
      }
      const nextRefs = existingRefs.filter((r) => r.id !== op.refId);
      clip.refs = nextRefs;
      if (clip.generation) {
        clip.generation.refs = structuredClone(nextRefs);
        clip.generation.updatedAt = nowIso;
      }
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'set_music_lock': {
      const prevLock = draft.musicLock ? structuredClone(draft.musicLock) : null;
      if (op.musicLock === null) {
        draft.musicLock = null;
      } else if (op.musicLock) {
        draft.musicLock = MusicLockSchema.parse({
          ...op.musicLock,
          state: op.musicLock.state ?? 'locked',
        });
      } else if (op.track) {
        draft.musicLock = MusicLockSchema.parse({
          track: op.track,
          trackPath: op.trackPath,
          startS: op.startS ?? 0,
          dropFrame: op.dropFrame ?? 0,
          fps: op.fps ?? draft.metadata.fps,
          keepNativeAudio: op.keepNativeAudio,
          state: 'locked',
        });
      } else {
        throw new HttpError(400, 'set_music_lock requires musicLock or track', 'validation_error');
      }
      // M2: Defer music.lock disk write/unlink until after entire ops batch succeeds
      musicLockTouched = true;
      changedFields.push('musicLock');
      inverseOps.push({ op: 'set_music_lock', musicLock: prevLock });
      break;
    }

    case 'set_drop': {
      const prevLock = draft.musicLock ? structuredClone(draft.musicLock) : null;
      const fps = op.fps ?? draft.musicLock?.fps ?? draft.metadata.fps ?? 30;
      const prevDropFrame = draft.musicLock?.dropFrame ?? 0;
      const deltaSec = roundSec((op.dropFrame - prevDropFrame) / fps);

      if (draft.musicLock) {
        draft.musicLock = MusicLockSchema.parse({
          ...draft.musicLock,
          dropFrame: op.dropFrame,
          fps,
        });
      } else {
        draft.musicLock = MusicLockSchema.parse({
          track: 'locked-music',
          startS: 0,
          dropFrame: op.dropFrame,
          fps,
        });
      }

      // Shift locked music audio clip(s) on audio tracks
      const tracksById = new Map(draft.timeline.tracks.map((t) => [t.id, t]));
      const mediaById = new Map(draft.mediaBin.map((a) => [a.id, a]));
      const expectedTrack = String(draft.musicLock.track || '').toLowerCase();
      const expectedBase = path
        .basename(draft.musicLock.trackPath || draft.musicLock.track)
        .toLowerCase();

      for (const clip of draft.timeline.clips) {
        const tr = tracksById.get(clip.trackId);
        if (!tr || tr.kind !== 'audio') continue;
        const asset = clip.mediaId ? mediaById.get(clip.mediaId) : null;
        const names = [
          asset?.relPath ? path.basename(asset.relPath).toLowerCase() : '',
          asset?.name ? asset.name.toLowerCase() : '',
          clip.name.toLowerCase(),
        ].filter(Boolean);
        const matchesLock =
          expectedTrack === 'locked-music' ||
          names.some((n) => n === expectedBase || n.includes(expectedTrack));
        if (!matchesLock) continue;

        const prevClip = structuredClone(clip);
        const proposedStart = roundSec(clip.startSec + deltaSec);
        if (proposedStart >= 0) {
          clip.startSec = proposedStart;
        } else {
          // Shift left past 0 by advancing inSec while keeping startSec = 0
          const rate = clip.playbackRate || 1;
          const trimDelta = Math.abs(proposedStart);
          clip.startSec = 0;
          clip.inSec = roundSec(clip.inSec + trimDelta * rate);
          clip.outSec = roundSec(clip.inSec + clip.durationSec * rate);
        }
        clip.updatedBy = actor;
        updatedClipIds.push(clip.id);
        inverseOps.push({ op: 'restore_clip', clip: prevClip });
      }

      // M2: Defer music.lock disk write/unlink until after entire ops batch succeeds
      musicLockTouched = true;

      changedFields.push('musicLock', 'timeline.clips');
      inverseOps.push({ op: 'set_music_lock', musicLock: prevLock });
      break;
    }

    case 'set_active_take': {
      const { clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      const takes = clip.takes || [];
      const take = takes.find((t) => t.id === op.takeId);
      if (!take) {
        throw new HttpError(
          404,
          `Take '${op.takeId}' not found on clip '${clip.id}'`,
          'take_not_found',
        );
      }
      clip.activeTakeId = take.id;
      if (take.mediaId !== undefined && take.mediaId !== null) {
        clip.mediaId = take.mediaId;
      }
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      const takeIndex = takes.findIndex((t) => t.id === take.id);
      const takeLabel = take.label?.trim() || `Take ${takeIndex >= 0 ? takeIndex + 1 : 1}`;
      customSummary = `Made ${takeLabel} active on ${clip.name}`;
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'set_framing': {
      const { clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      const nextFraming = { ...(clip.framing || {}) };
      if (op.framing === null) {
        delete nextFraming[op.aspect];
      } else {
        nextFraming[op.aspect] = AspectFramingSchema.parse(op.framing);
      }
      clip.framing = nextFraming;
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'set_beat_grid': {
      const prevGrid = draft.beatGrid ? structuredClone(draft.beatGrid) : null;
      if (op.beatGrid === null) {
        draft.beatGrid = null;
      } else if (op.beatGrid) {
        draft.beatGrid = BeatGridSchema.parse(op.beatGrid);
      } else {
        draft.beatGrid = BeatGridSchema.parse({
          bpm: op.bpm,
          fps: op.fps ?? draft.metadata.fps,
          ...(op.offsetSec !== undefined ? { offsetSec: op.offsetSec } : {}),
          ...(op.beatsPerBar !== undefined ? { beatsPerBar: op.beatsPerBar } : {}),
          beats: op.beats ?? [],
        });
      }
      changedFields.push('beatGrid');
      inverseOps.push({ op: 'set_beat_grid', beatGrid: prevGrid });
      break;
    }

    case 'set_reveal': {
      const normalizedReveal = normalizeRevealInput(op);
      const fps = draft.metadata.fps || 30;
      const syncRevealEffect = (upperClipId, lowerClipId, effId) => {
        if (!normalizedReveal) {
          draft.timeline.effectRegions = (draft.timeline.effectRegions || []).filter((r) => r.id !== effId);
        } else if (upperClipId && lowerClipId) {
          const startSec = roundSec(normalizedReveal.startFrame / fps);
          const lengthFrames =
            normalizedReveal.lengthFrames ??
            Math.max(1, (normalizedReveal.endFrame ?? normalizedReveal.startFrame + 24) - normalizedReveal.startFrame);
          const durSec = roundSec(lengthFrames / fps);
          upsertSyncedEffectRegion(draft, {
            id: effId,
            kind: 'reveal',
            upperClipId,
            lowerClipId,
            startSec,
            endSec: roundSec(startSec + durSec),
            label: buildDefaultEffectLabel('reveal', { direction: normalizedReveal.direction || 'se' }),
            params: {
              direction: normalizedReveal.direction || 'se',
              startFrame: normalizedReveal.startFrame,
              lengthFrames,
              duration: durSec,
              ...(normalizedReveal.bandWidth !== undefined ? { bandWidth: normalizedReveal.bandWidth } : {}),
              ...(normalizedReveal.angleDeg !== undefined ? { angleDeg: normalizedReveal.angleDeg } : {}),
            },
            declaredParams: getDefaultEffectDeclaredParams('reveal'),
          });
        }
      };

      if (op.clipId) {
        const { clip } = findClip(draft, op.clipId);
        const prevClip = structuredClone(clip);
        clip.reveal = normalizedReveal;
        clip.updatedBy = actor;
        const lowerClip = draft.timeline.clips.find((c) => c.id !== clip.id) || clip;
        syncRevealEffect(clip.id, lowerClip.id, `eff_reveal_${clip.id}`);
        updatedClipIds.push(clip.id);
        changedFields.push('timeline.clips', 'timeline.effectRegions');
        inverseOps.push({ op: 'restore_clip', clip: prevClip });
      } else {
        const prevReveal = draft.reveal ? structuredClone(draft.reveal) : null;
        draft.reveal = normalizedReveal;
        const visClips = draft.timeline.clips.filter((c) => {
          const tr = draft.timeline.tracks.find((t) => t.id === c.trackId);
          return tr && tr.kind !== 'audio';
        });
        if (visClips.length >= 1) {
          const upper = visClips[visClips.length - 1];
          const lower = visClips[0];
          syncRevealEffect(upper.id, lower.id, 'eff_reveal_project');
          changedFields.push('timeline.effectRegions');
        }
        changedFields.push('reveal');
        inverseOps.push({ op: 'set_reveal', reveal: prevReveal });
      }
      break;
    }

    case 'set_shot_card': {
      const { clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      clip.shotCard = op.shotCard;
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'queue_add': {
      const prevOrder = [...(draft.generationQueue || [])];
      const targetId = op.clipId || op.generationId;
      if (!targetId) {
        throw new HttpError(400, 'queue_add requires clipId or generationId', 'validation_error');
      }

      const targetClip = draft.timeline.clips.find(
        (c) => c.id === targetId || c.generation?.id === targetId,
      );
      // M1: Shared stale-version guard & normalize queue entries to clip.id
      assertNotStaleVersion(draft, {
        targetClip,
        clipId: targetClip?.id || targetId,
        version: op.version,
        newestPassedVersion: op.newestPassedVersion,
      });

      const canonicalId = targetClip ? targetClip.id : targetId;
      const next = prevOrder
        .map((id) => {
          const found = draft.timeline.clips.find((c) => c.id === id || c.generation?.id === id);
          return found ? found.id : id;
        })
        .filter((id) => id !== canonicalId && id !== targetId);
      if (op.position !== undefined && op.position <= next.length) {
        next.splice(op.position, 0, canonicalId);
      } else {
        next.push(canonicalId);
      }
      draft.generationQueue = next;
      syncQueuePositions(draft);
      changedFields.push('generationQueue');
      inverseOps.push({ op: 'queue_reorder', order: prevOrder });
      break;
    }

    case 'queue_remove': {
      const prevOrder = [...(draft.generationQueue || [])];
      const targetId = op.clipId || op.generationId;
      if (!targetId) {
        throw new HttpError(400, 'queue_remove requires clipId or generationId', 'validation_error');
      }
      const targetClip = draft.timeline.clips.find(
        (c) => c.id === targetId || c.generation?.id === targetId,
      );
      const canonicalId = targetClip ? targetClip.id : targetId;
      draft.generationQueue = prevOrder.filter(
        (id) => id !== targetId && id !== canonicalId && id !== targetClip?.generation?.id,
      );
      syncQueuePositions(draft);
      changedFields.push('generationQueue');
      inverseOps.push({ op: 'queue_reorder', order: prevOrder });
      break;
    }

    case 'queue_reorder': {
      const prevOrder = [...(draft.generationQueue || [])];
      const normalizeId = (id) => {
        const found = draft.timeline.clips.find((c) => c.id === id || c.generation?.id === id);
        return found ? found.id : id;
      };
      if (op.order) {
        draft.generationQueue = [...new Set(op.order.map(normalizeId))];
      } else if ((op.clipId || op.generationId) && op.position !== undefined) {
        const targetId = normalizeId(op.clipId || op.generationId);
        const filtered = prevOrder.map(normalizeId).filter((id) => id !== targetId);
        const pos = Math.max(0, Math.min(filtered.length, op.position));
        filtered.splice(pos, 0, targetId);
        draft.generationQueue = filtered;
      } else {
        throw new HttpError(400, 'queue_reorder requires order[] or clipId+position', 'validation_error');
      }
      syncQueuePositions(draft);
      changedFields.push('generationQueue');
      inverseOps.push({ op: 'queue_reorder', order: prevOrder });
      break;
    }

    case 'import_run': {
      // C1: Strictly contain runDir (and optional mediaPath/thumbPath/promptPath/workflowApiPath) inside workspaceDir
      assertNoSecretsInOpPayload(op.recipeJson, 'recipeJson');
      const resolvedRunDir = await assertContainedWorkspaceRelPath(op.runDir, {
        workspaceDir,
        projectDir,
        fieldName: 'runDir',
        allowProject: false,
      });
      if (op.mediaPath) {
        await assertContainedWorkspaceRelPath(op.mediaPath, { workspaceDir, projectDir, fieldName: 'mediaPath' });
      }
      if (op.thumbPath) {
        await assertContainedWorkspaceRelPath(op.thumbPath, { workspaceDir, projectDir, fieldName: 'thumbPath' });
      }
      if (op.promptPath) {
        await assertContainedWorkspaceRelPath(op.promptPath, { workspaceDir, projectDir, fieldName: 'promptPath' });
      }
      if (op.workflowApiPath) {
        await assertContainedWorkspaceRelPath(op.workflowApiPath, { workspaceDir, projectDir, fieldName: 'workflowApiPath' });
      }

      const recipeDisk = await readOptionalJson(path.join(resolvedRunDir, 'recipe.json'));
      const resultDisk = await readOptionalJson(path.join(resolvedRunDir, 'result.json'));
      const qaDisk = await readOptionalJson(path.join(resolvedRunDir, 'qa.json'));
      const promptDisk = await readOptionalText(path.join(resolvedRunDir, 'prompt.txt'));
      const workflowCandidate = path.join(resolvedRunDir, 'workflow-api.json');
      const nativeCandidate = path.join(resolvedRunDir, 'native.mp4');

      const hasWorkflowApi = await fileExists(workflowCandidate);
      const hasNativeMp4 = await fileExists(nativeCandidate);

      const recipeJson = op.recipeJson ?? recipeDisk ?? undefined;
      assertNoSecretsInOpPayload(recipeJson, 'recipeJson');
      const prompt = op.prompt ?? (promptDisk ? promptDisk.trim() : recipeJson?.prompt) ?? undefined;
      const promptPath = op.promptPath ?? (promptDisk !== null ? path.relative(workspaceDir, path.join(resolvedRunDir, 'prompt.txt')).replace(/\\/g, '/') : undefined);
      const workflowApiPath = op.workflowApiPath ?? (hasWorkflowApi ? path.relative(workspaceDir, workflowCandidate).replace(/\\/g, '/') : undefined);

      const trackId =
        op.trackId ??
        draft.timeline.tracks.find((t) => t.kind === 'video')?.id ??
        draft.timeline.tracks[0]?.id ??
        'trk_video_1';
      if (!draft.timeline.tracks.some((t) => t.id === trackId)) {
        throw formatTrackNotFoundError(draft, trackId);
      }

      const runBase = path.basename(resolvedRunDir).replace(/[^a-zA-Z0-9_-]/g, '_');
      const clipId = op.clipId ?? `clip_run_${runBase}_${crypto.randomBytes(2).toString('hex')}`;
      const trackClips = draft.timeline.clips.filter((c) => c.trackId === trackId);
      const startSec = roundSec(
        op.startSec ?? trackClips.reduce((m, c) => Math.max(m, c.startSec + c.durationSec), 0),
      );
      const durationSec = roundSec(
        op.durationSec ?? Number(resultDisk?.durationSec || recipeJson?.durationSec || 5),
      );

      const runSourceTransport = op.sourceTransport ?? {
        kind: 'local',
        label: op.nodeName ?? recipeJson?.nodeName ?? 'local-run-import',
        ...(op.nodeName ?? recipeJson?.nodeName ? { nodeName: op.nodeName ?? recipeJson?.nodeName } : {}),
      };

      let mediaId = op.mediaId ?? null;
      const mediaPath = op.mediaPath ?? (hasNativeMp4 ? nativeCandidate : undefined);
      if (!mediaId && mediaPath) {
        const assetId = `gen_run_${crypto.randomBytes(4).toString('hex')}`;
        const rel = path.isAbsolute(mediaPath) ? path.relative(workspaceDir, mediaPath) : mediaPath;
        const relPath = rel.replace(/\\/g, '/');
        draft.mediaBin.push({
          id: assetId,
          kind: 'generated',
          name: op.name ?? path.basename(resolvedRunDir),
          relPath,
          durationSec,
          sourceTransport: runSourceTransport,
          addedAt: nowIso,
        });
        mediaId = assetId;
        changedFields.push('mediaBin');
      }

      const status =
        resultDisk?.status === 'failed'
          ? 'failed'
          : mediaId || resultDisk?.status === 'done' || resultDisk?.ok === true
            ? 'done'
            : 'queued';

      const generation = GenerationSchema.parse({
        id: `gen_${runBase}`,
        status,
        engineId: op.engineId ?? recipeJson?.engineId,
        generator: op.generator ?? recipeJson?.generator,
        model: op.model ?? recipeJson?.model,
        workflow: op.workflow ?? recipeJson?.workflow,
        progress: status === 'done' ? 100 : 0,
        nodeId: op.nodeId ?? recipeJson?.nodeId ?? resultDisk?.nodeId,
        nodeName: op.nodeName ?? op.machine ?? recipeJson?.nodeName ?? recipeJson?.machine ?? resultDisk?.nodeName ?? resultDisk?.machine,
        gpuLabel: op.gpuLabel ?? op.gpu ?? recipeJson?.gpuLabel ?? recipeJson?.gpu ?? resultDisk?.gpuLabel ?? resultDisk?.gpu,
        machine: op.machine ?? op.nodeName ?? recipeJson?.machine ?? resultDisk?.machine,
        gpu: op.gpu ?? op.gpuLabel ?? recipeJson?.gpu ?? resultDisk?.gpu,
        sourceTransport: runSourceTransport,
        seed: op.seed ?? (typeof recipeJson?.seed === 'number' ? recipeJson.seed : undefined),
        union: op.union ?? recipeJson?.union,
        cfg: op.cfg ?? (typeof recipeJson?.cfg === 'number' ? recipeJson.cfg : undefined),
        prompt,
        promptPath,
        recipeJson,
        workflowApiPath,
        runDir: op.runDir,
        thumbPath: op.thumbPath,
        outputMediaId: mediaId ?? undefined,
        refs: op.refs || [],
        completedAt: status === 'done' ? nowIso : undefined,
        updatedAt: nowIso,
      });

      const shotCard = op.shotCard ?? (qaDisk
        ? {
            criticVerdict: qaDisk.verdict || qaDisk.criticVerdict || (qaDisk.pass ? 'PASS' : undefined),
            notes: qaDisk.notes || qaDisk.summary,
            stage: qaDisk.stage,
            version: recipeJson?.version,
          }
        : undefined);

      const newClip = TimelineClipSchema.parse({
        id: clipId,
        trackId,
        mediaId,
        name: op.name ?? path.basename(resolvedRunDir),
        startSec,
        durationSec,
        inSec: 0,
        outSec: durationSec,
        playbackRate: 1,
        volume: 1,
        muted: false,
        status: status === 'done' ? 'in_review' : 'in_progress',
        generation,
        refs: op.refs || [],
        shotCard,
        createdBy: actor,
        updatedBy: actor,
      });

      draft.timeline.clips.push(newClip);
      addedClipIds.push(clipId);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'remove_clip', clipId });
      break;
    }

    case 'restore_clip': {
      assertNoSecretsInOpPayload(op.clip?.sceneProps, 'sceneProps');
      assertNoSecretsInOpPayload(op.clip?.generation?.recipeJson, 'recipeJson');
      if (!draft.timeline.tracks.some((t) => t.id === op.clip.trackId)) {
        throw formatTrackNotFoundError(draft, op.clip.trackId);
      }
      if (!internalUndo) {
        assertSlotSpeedLock(op.clip, { playbackRate: op.clip.playbackRate, opName: 'restore_clip' });
      }
      const idx = draft.timeline.clips.findIndex((c) => c.id === op.clip.id);
      if (idx >= 0) {
        const prev = structuredClone(draft.timeline.clips[idx]);
        // C3: Enforce pinned original_reference immutability on public restore_clip
        if (!internalUndo) {
          assertPinnedOriginalRefPreserved(prev, op.clip);
        }
        draft.timeline.clips[idx] = TimelineClipSchema.parse(op.clip);
        updatedClipIds.push(op.clip.id);
        inverseOps.push({ op: 'restore_clip', clip: prev });
      } else {
        draft.timeline.clips.push(TimelineClipSchema.parse(op.clip));
        addedClipIds.push(op.clip.id);
        inverseOps.push({ op: 'remove_clip', clipId: op.clip.id });
      }
      changedFields.push('timeline.clips');
      break;
    }

    case 'import_captions': {
      const targetTrackId = op.trackId ?? draft.captions.activeTrackId ?? draft.captions.tracks[0]?.id ?? 'cap_en';
      let track = draft.captions.tracks.find((t) => t.id === targetTrackId);
      if (!track) {
        track = {
          id: targetTrackId,
          language: op.language ?? 'en',
          label: op.label ?? 'English',
          cues: [],
        };
        draft.captions.tracks.push(track);
      } else {
        if (op.language) track.language = op.language;
        if (op.label) track.label = op.label;
      }
      draft.captions.activeTrackId = targetTrackId;
      const prevCues = structuredClone(track.cues);
      const parsedCues = parseCaptionsText(op.content, op.format || 'srt');
      if (op.replace !== false) {
        track.cues = parsedCues;
      } else {
        const byId = new Map(track.cues.map((c) => [c.id, c]));
        for (const cue of parsedCues) byId.set(cue.id, cue);
        track.cues = [...byId.values()].sort((a, b) => a.startSec - b.startSec);
      }
      changedFields.push('captions');
      inverseOps.push({ op: 'add_captions', trackId: targetTrackId, cues: prevCues, replace: true });
      break;
    }

    case 'retime_caption': {
      const targetTrackId = op.trackId ?? draft.captions.activeTrackId ?? draft.captions.tracks[0]?.id;
      let track = draft.captions.tracks.find((t) => t.id === targetTrackId) ?? draft.captions.tracks[0];
      let cueIdx = track ? track.cues.findIndex((c) => c.id === op.cueId) : -1;
      if (cueIdx < 0) {
        for (const tr of draft.captions.tracks) {
          const i = tr.cues.findIndex((c) => c.id === op.cueId);
          if (i >= 0) {
            track = tr;
            cueIdx = i;
            break;
          }
        }
      }
      if (!track || cueIdx < 0) {
        throw new HttpError(404, `Caption cue '${op.cueId}' not found`, 'caption_not_found');
      }
      const prevCues = structuredClone(track.cues);
      const cue = { ...track.cues[cueIdx] };
      if (op.shiftSec !== undefined) {
        const nextStart = roundSec(Math.max(0, cue.startSec + op.shiftSec));
        const dur = Math.max(0.05, cue.endSec - cue.startSec);
        cue.startSec = nextStart;
        cue.endSec = roundSec(nextStart + dur);
        if (Array.isArray(cue.words)) {
          cue.words = cue.words.map((w) => ({
            ...w,
            startSec: roundSec(Math.max(0, w.startSec + op.shiftSec)),
            endSec: roundSec(Math.max(0.01, w.endSec + op.shiftSec)),
          }));
        }
      } else {
        if (op.startSec !== undefined) cue.startSec = roundSec(op.startSec);
        if (op.endSec !== undefined) cue.endSec = roundSec(op.endSec);
      }
      if (cue.endSec <= cue.startSec) {
        throw new HttpError(
          400,
          `Caption cue '${op.cueId}' endSec (${cue.endSec}) must be strictly greater than startSec (${cue.startSec}).`,
          'validation_error',
        );
      }
      track.cues[cueIdx] = cue;
      track.cues.sort((a, b) => a.startSec - b.startSec);
      changedFields.push('captions');
      inverseOps.push({ op: 'add_captions', trackId: track.id, cues: prevCues, replace: true });
      break;
    }

    case 'add_overlay': {
      assertNoSecretsInOpPayload(op.params, 'params');
      await assertContainedWorkspaceRelPath(op.overlayDir, {
        workspaceDir,
        projectDir,
        fieldName: 'overlayDir',
      });
      const aspect = draft.metadata.canvas?.aspectRatio || '16:9';
      const valRes = validateOverlayManifestAndParams(op.manifest, op.params || {}, { aspect });
      if (!valRes.valid) {
        throw new HttpError(
          400,
          valRes.errors.join('; '),
          'overlay_param_invalid',
          { errors: valRes.errors },
        );
      }
      const trackId =
        op.trackId ??
        draft.timeline.tracks.find((t) => t.kind === 'overlay')?.id ??
        draft.timeline.tracks[0]?.id ??
        'trk_overlay_1';
      if (!draft.timeline.tracks.some((t) => t.id === trackId)) {
        throw formatTrackNotFoundError(draft, trackId);
      }
      const clipId = op.clipId ?? `clip_ov_${crypto.randomBytes(4).toString('hex')}`;
      if (draft.timeline.clips.some((c) => c.id === clipId)) {
        throw new HttpError(409, `Clip '${clipId}' already exists`, 'clip_exists');
      }
      const startSec = roundSec(op.startSec ?? 0);
      const durationSec = roundSec(op.durationSec ?? Math.max(2, Math.min(draft.metadata.durationSec || 5, 10)));
      const clipName = op.name ?? valRes.manifest.name ?? op.overlayId;
      const overlayPayload = ClipOverlaySchema.parse({
        overlayId: op.overlayId,
        overlayDir: op.overlayDir.replace(/\\/g, '/'),
        manifest: valRes.manifest,
        params: valRes.resolvedParams,
      });

      const newClip = TimelineClipSchema.parse({
        id: clipId,
        trackId,
        mediaId: null,
        name: clipName,
        startSec,
        durationSec,
        inSec: 0,
        outSec: durationSec,
        playbackRate: 1,
        volume: 1,
        muted: false,
        overlay: overlayPayload,
        createdBy: actor,
        updatedBy: actor,
      });

      draft.timeline.clips.push(newClip);
      addedClipIds.push(clipId);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'remove_clip', clipId });
      break;
    }

    case 'set_overlay_param': {
      assertNoSecretsInOpPayload(op.value, 'value');
      const { clip } = findClip(draft, op.clipId);
      if (!clip.overlay) {
        throw new HttpError(400, `Clip '${clip.id}' is not an HTML overlay clip.`, 'not_an_overlay_clip');
      }
      const paramDef = (clip.overlay.manifest?.params || []).find((p) => p.key === op.key);
      if (!paramDef) {
        const available = (clip.overlay.manifest?.params || []).map((p) => p.key).join(', ');
        throw new HttpError(
          400,
          `Overlay param '${op.key}' is not declared in '${clip.overlay.overlayId}'. Available params: ${available || 'none'}.`,
          'overlay_param_invalid',
          { clipId: clip.id, key: op.key },
        );
      }
      const aspect = draft.metadata.canvas?.aspectRatio || '16:9';
      const check = validateOverlayParamValue(paramDef, op.value, { aspect });
      if (!check.ok) {
        throw new HttpError(400, check.error, 'overlay_param_invalid', {
          clipId: clip.id,
          key: op.key,
          value: op.value,
        });
      }
      const prevClip = structuredClone(clip);
      clip.overlay = {
        ...clip.overlay,
        params: {
          ...(clip.overlay.params || {}),
          [op.key]: check.value,
        },
      };
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      customSummary = `Set ${paramDef.label} to ${formatOverlayParamValueForSummary(check.value)} on ${clip.name}`;
      break;
    }

    case 'update_overlay': {
      assertNoSecretsInOpPayload(op.params, 'params');
      const { clip } = findClip(draft, op.clipId);
      if (!clip.overlay) {
        throw new HttpError(400, `Clip '${clip.id}' is not an HTML overlay clip.`, 'not_an_overlay_clip');
      }
      const prevClip = structuredClone(clip);
      const nextManifest = op.manifest ?? clip.overlay.manifest;
      const mergedParams = {
        ...(clip.overlay.params || {}),
        ...(op.params || {}),
      };
      const aspect = draft.metadata.canvas?.aspectRatio || '16:9';
      const valRes = validateOverlayManifestAndParams(nextManifest, mergedParams, { aspect });
      if (!valRes.valid) {
        throw new HttpError(400, valRes.errors.join('; '), 'overlay_param_invalid', {
          errors: valRes.errors,
        });
      }
      clip.overlay = ClipOverlaySchema.parse({
        ...clip.overlay,
        manifest: valRes.manifest,
        params: valRes.resolvedParams,
      });
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'slot_set': {
      assertNoSecretsInOpPayload(op.extraFields, 'extraFields');
      assertNoSecretsInOpPayload(op.recipe, 'recipe');
      const { clip } = findSlotClip(draft, op);
      const prevClip = structuredClone(clip);
      if (op.voiceStem) {
        await assertContainedWorkspaceRelPath(op.voiceStem, { workspaceDir, projectDir, fieldName: 'voiceStem' });
      }
      if (Array.isArray(op.guidePasses)) {
        for (const gp of op.guidePasses) {
          await assertContainedWorkspaceRelPath(gp.path, { workspaceDir, projectDir, fieldName: 'guidePass.path' });
        }
      }
      if (Array.isArray(op.keys)) {
        for (const k of op.keys) {
          await assertContainedWorkspaceRelPath(k.path, { workspaceDir, projectDir, fieldName: 'key.path' });
        }
      }
      if (Array.isArray(op.refs)) {
        for (const r of op.refs) {
          await assertContainedWorkspaceRelPath(r.path, { workspaceDir, projectDir, fieldName: 'ref.path' });
        }
      }

      const nextSlot = {
        ...clip.slot,
        ...(op.act !== undefined ? { act: op.act } : {}),
        ...(op.prompt !== undefined ? { prompt: op.prompt } : {}),
        ...(op.dialogue !== undefined ? { dialogue: op.dialogue } : {}),
        ...(op.voiceStem !== undefined ? { voiceStem: op.voiceStem } : {}),
        ...(op.beatSec !== undefined ? { beatSec: op.beatSec } : {}),
        ...(op.beatBar !== undefined ? { beatBar: op.beatBar } : {}),
        ...(op.holdFrames !== undefined ? { holdFrames: op.holdFrames } : {}),
        ...(op.ownerNote !== undefined ? { ownerNote: op.ownerNote } : {}),
        ...(op.riskScore !== undefined ? { riskScore: op.riskScore } : {}),
        ...(op.recipe !== undefined ? { recipe: op.recipe } : {}),
        ...(op.guidePasses !== undefined ? { guidePasses: op.guidePasses } : {}),
        ...(op.keys !== undefined ? { keys: op.keys } : {}),
        ...(op.refs !== undefined ? { refs: op.refs } : {}),
        ...(op.extraFields !== undefined
          ? { extraFields: { ...(clip.slot.extraFields || {}), ...op.extraFields } }
          : {}),
      };

      clip.slot = ShotSlotSchema.parse(nextSlot);
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'slot_gate': {
      const { clip } = findSlotClip(draft, op);
      const prevClip = structuredClone(clip);
      clip.slot.gateVerdicts = {
        ...(clip.slot.gateVerdicts || {}),
        [op.gate]: op.verdict,
      };
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'slot_status': {
      const { clip } = findSlotClip(draft, op);
      const prevClip = structuredClone(clip);
      clip.slot.status = op.status;
      if (op.status === 'hold') {
        clip.slot.selectedTakeId = null;
      }
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'slot_take_add': {
      await assertContainedWorkspaceRelPath(op.path, { workspaceDir, projectDir, fieldName: 'path' });
      const { clip } = findSlotClip(draft, op);
      const prevClip = structuredClone(clip);
      const takes = [...(clip.slot.takes || [])];
      let takeId = op.id;
      if (takeId) {
        if (takes.some((t) => t.id === takeId)) {
          throw new HttpError(
            409,
            `Shot slot '${clip.slot.shotId}' already has take '${takeId}'; slot takes are append-only.`,
            'slot_take_exists',
            { shotId: clip.slot.shotId, clipId: clip.id, takeId, rule: 'append_only_takes' },
          );
        }
      } else {
        let seq = takes.length + 1;
        takeId = `t${seq}`;
        while (takes.some((t) => t.id === takeId)) {
          seq += 1;
          takeId = `t${seq}`;
        }
      }
      const newTake = ShotSlotTakeSchema.parse({
        id: takeId,
        label: op.label ?? takeId,
        path: op.path.replace(/\\/g, '/'),
        engineId: op.engineId,
        recipeId: op.recipeId,
        seed: op.seed,
        createdAt: nowIso,
        gateVerdicts: op.gateVerdicts,
        note: op.note,
      });
      clip.slot.takes = [...takes, newTake];
      if (clip.slot.status === 'planned' || clip.slot.status === 'ready' || clip.slot.status === 'rendering') {
        clip.slot.status = 'take_qa';
      }
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'slot_take_select': {
      const { clip } = findSlotClip(draft, op);
      if (clip.slot.status === 'hold') {
        throw new HttpError(
          409,
          `Shot slot '${clip.slot.shotId}' is on HOLD (${clip.slot.holdReason || 'held'}); release HOLD before selecting take '${op.takeId}'.`,
          'slot_on_hold',
          {
            error: 'slot_on_hold',
            shotId: clip.slot.shotId,
            clipId: clip.id,
            reason: clip.slot.holdReason || 'held',
            rule: 'hold_blocks_selection',
          },
        );
      }
      const take = (clip.slot.takes || []).find((t) => t.id === op.takeId);
      if (!take) {
        throw new HttpError(
          404,
          `Take '${op.takeId}' not found on shot slot '${clip.slot.shotId}'.`,
          'take_not_found',
          { shotId: clip.slot.shotId, clipId: clip.id, takeId: op.takeId },
        );
      }
      const prevClip = structuredClone(clip);
      clip.slot.selectedTakeId = take.id;
      if (clip.slot.status !== 'provisional') {
        clip.slot.status = 'selected';
      }
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      const takeIdx = (clip.slot.takes || []).findIndex((t) => t.id === take.id);
      const takeLabel = take.label?.trim() || `Take ${takeIdx >= 0 ? takeIdx + 1 : 1}`;
      customSummary = `Made ${takeLabel} active on ${clip.name}`;
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      break;
    }

    case 'slot_hold': {
      const { clip } = findSlotClip(draft, op);
      const prevClip = structuredClone(clip);
      clip.slot.status = 'hold';
      clip.slot.selectedTakeId = null;
      clip.slot.holdReason = op.reason;
      clip.slot.ownerNote = op.ownerNote ?? op.reason;
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      customSummary = `Put shot ${clip.slot.shotId} on HOLD: ${op.reason}`;
      break;
    }

    case 'slot_release': {
      const { clip } = findSlotClip(draft, op);
      if (op.status === 'hold') {
        throw new HttpError(400, `Cannot release HOLD on shot '${clip.slot.shotId}' into status 'hold'.`, 'validation_error');
      }
      const prevClip = structuredClone(clip);
      clip.slot.status = op.status ?? 'take_qa';
      delete clip.slot.holdReason;
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      customSummary = `Released HOLD on shot ${clip.slot.shotId} (status: ${clip.slot.status})`;
      break;
    }

    case 'set_clip_transform': {
      const { clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      const canvasW = draft.metadata.canvas?.width || 1920;
      const canvasH = draft.metadata.canvas?.height || 1080;
      const base = op.replace
        ? createDefaultLayerTransform()
        : normalizeLayerTransform(clip.transform, clip, { canvasWidth: canvasW, canvasHeight: canvasH });
      const patch = op.transform || {};
      const nextScale =
        typeof patch.scale === 'number'
          ? { x: patch.scale, y: patch.scale }
          : patch.scale
            ? { x: patch.scale.x, y: patch.scale.y }
            : base.scale;
      const merged = {
        position: patch.position ? { x: patch.position.x, y: patch.position.y } : base.position,
        scale: nextScale,
        rotation: patch.rotation !== undefined ? patch.rotation : base.rotation,
        anchor: patch.anchor ? { x: patch.anchor.x, y: patch.anchor.y } : base.anchor,
        crop: patch.crop
          ? {
              top: patch.crop.top !== undefined ? patch.crop.top : base.crop.top,
              right: patch.crop.right !== undefined ? patch.crop.right : base.crop.right,
              bottom: patch.crop.bottom !== undefined ? patch.crop.bottom : base.crop.bottom,
              left: patch.crop.left !== undefined ? patch.crop.left : base.crop.left,
            }
          : base.crop,
        opacity: patch.opacity !== undefined ? patch.opacity : base.opacity,
        blendMode: patch.blendMode !== undefined ? patch.blendMode : base.blendMode,
      };
      const applied = applyLayerTransformToClip(draft, clip, merged);
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      customSummary = `Updated layer transform on "${clip.name}" (pos=${applied.position.x.toFixed(2)},${applied.position.y.toFixed(2)} scale=${applied.scale.x.toFixed(2)}x${applied.scale.y.toFixed(2)} rot=${applied.rotation}deg opacity=${applied.opacity} blend=${applied.blendMode})`;
      break;
    }

    case 'add_clip_mask': {
      const { clip } = findClip(draft, op.clipId);
      const prevClip = structuredClone(clip);
      const existingMasks = [...(clip.masks || [])];
      const maskId =
        op.mask.id || `mask_${existingMasks.length}_${crypto.randomBytes(3).toString('hex')}`;
      if (existingMasks.some((m) => m.id === maskId)) {
        throw new HttpError(409, `Mask '${maskId}' already exists on clip '${clip.id}'.`, 'mask_exists');
      }
      const normalized = normalizeLayerMask({ ...op.mask, id: maskId }, existingMasks.length);
      if ((normalized.shape === 'polygon' || normalized.shape === 'bezier') && (!normalized.points || normalized.points.length < 3)) {
        throw new HttpError(400, `Mask shape '${normalized.shape}' requires at least 3 points.`, 'validation_error');
      }
      const validated = LayerMaskSchema.parse(normalized);
      clip.masks = [...existingMasks, validated];
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      customSummary = `Added ${validated.shape} mask '${validated.id}' (${validated.mode}) to "${clip.name}"`;
      break;
    }

    case 'update_clip_mask': {
      const { clip } = findClip(draft, op.clipId);
      const existingMasks = [...(clip.masks || [])];
      let targetIdx = -1;
      if (op.maskId !== undefined) {
        targetIdx = existingMasks.findIndex((m) => m.id === op.maskId);
      } else if (op.index !== undefined) {
        targetIdx = op.index;
      }
      if (targetIdx < 0 || targetIdx >= existingMasks.length) {
        throw new HttpError(
          404,
          `Mask '${op.maskId ?? op.index ?? 'unknown'}' not found on clip '${clip.id}'.`,
          'mask_not_found',
        );
      }
      const prevClip = structuredClone(clip);
      const mergedRaw = {
        ...existingMasks[targetIdx],
        ...op.patch,
        id: op.patch.id ?? existingMasks[targetIdx].id,
      };
      const normalized = normalizeLayerMask(mergedRaw, targetIdx);
      const validated = LayerMaskSchema.parse(normalized);
      existingMasks[targetIdx] = validated;
      clip.masks = existingMasks;
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      customSummary = `Updated mask #${targetIdx} ('${validated.id}') on "${clip.name}"`;
      break;
    }

    case 'remove_clip_mask': {
      const { clip } = findClip(draft, op.clipId);
      const existingMasks = [...(clip.masks || [])];
      let targetIdx = -1;
      if (op.maskId !== undefined) {
        targetIdx = existingMasks.findIndex((m) => m.id === op.maskId);
      } else if (op.index !== undefined) {
        targetIdx = op.index;
      }
      if (targetIdx < 0 || targetIdx >= existingMasks.length) {
        throw new HttpError(
          404,
          `Mask '${op.maskId ?? op.index ?? 'unknown'}' not found on clip '${clip.id}'.`,
          'mask_not_found',
        );
      }
      const prevClip = structuredClone(clip);
      const [removed] = existingMasks.splice(targetIdx, 1);
      clip.masks = existingMasks;

      // Remove keyframes for the removed mask index and shift higher mask.<k>.* indices down by 1
      if (Array.isArray(clip.compositingKeyframes) && clip.compositingKeyframes.length > 0) {
        const nextKfs = [];
        for (const kf of clip.compositingKeyframes) {
          const parsedProp = parseMaskPropertyPath(kf.property);
          if (!parsedProp) {
            nextKfs.push(kf);
          } else if (parsedProp.index < targetIdx) {
            nextKfs.push(kf);
          } else if (parsedProp.index > targetIdx) {
            nextKfs.push({
              ...kf,
              property: `mask.${parsedProp.index - 1}.${parsedProp.field}`,
            });
          }
        }
        clip.compositingKeyframes = nextKfs;
      }

      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      customSummary = `Removed mask '${removed.id}' (#${targetIdx}) from "${clip.name}"`;
      break;
    }

    case 'set_clip_keyframe': {
      const { clip } = findClip(draft, op.clipId);
      if (!isValidCompositingProperty(op.property)) {
        throw new HttpError(
          400,
          `Property '${op.property}' is not a valid animatable compositing property.`,
          'validation_error',
        );
      }
      assertValidCompositingKeyframeValue(op.property, op.value);
      if (op.easing === 'bezier' && (!Array.isArray(op.bezier) || op.bezier.length !== 4)) {
        throw new HttpError(
          400,
          "Easing 'bezier' requires a 4-number cubic bezier tuple [x1, y1, x2, y2].",
          'validation_error',
        );
      }

      let resolvedTimeSec;
      let resolvedBeatRef = op.beatRef;
      if (op.time !== undefined) {
        try {
          resolvedTimeSec = resolveBeatTimeSec(op.time, draft.beatGrid, clip.startSec, draft.metadata.fps || 30);
        } catch (err) {
          throw new HttpError(400, err.message, 'validation_error');
        }
        if (typeof op.time === 'string' && op.time.trim().startsWith('@') && !resolvedBeatRef) {
          resolvedBeatRef = op.time.trim();
        }
      } else if (op.timeSec !== undefined) {
        resolvedTimeSec = roundSec(Math.max(0, op.timeSec));
      } else if (op.beatRef !== undefined) {
        try {
          resolvedTimeSec = resolveBeatTimeSec(op.beatRef, draft.beatGrid, clip.startSec, draft.metadata.fps || 30);
        } catch (err) {
          throw new HttpError(400, err.message, 'validation_error');
        }
      } else {
        throw new HttpError(400, 'set_clip_keyframe requires timeSec, time, or beatRef.', 'validation_error');
      }

      const prevClip = structuredClone(clip);
      const existing = [...(clip.compositingKeyframes || [])];
      const matchIdx = existing.findIndex(
        (k) =>
          (op.id && k.id === op.id) ||
          (k.property === op.property && Math.abs(k.timeSec - resolvedTimeSec) < 1e-4),
      );
      const kfId =
        op.id ||
        (matchIdx >= 0 ? existing[matchIdx].id : `ckf_${crypto.randomBytes(4).toString('hex')}`);
      const nextKf = CompositingKeyframeSchema.parse({
        id: kfId,
        property: op.property,
        timeSec: roundSec(resolvedTimeSec),
        value: op.value,
        easing: op.easing ?? 'linear',
        ...(op.bezier ? { bezier: op.bezier } : {}),
        ...(resolvedBeatRef ? { beatRef: resolvedBeatRef } : {}),
      });
      if (matchIdx >= 0) {
        existing[matchIdx] = nextKf;
      } else {
        existing.push(nextKf);
      }
      existing.sort((a, b) => a.property.localeCompare(b.property) || a.timeSec - b.timeSec);
      clip.compositingKeyframes = existing;
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      customSummary = `Set keyframe ${nextKf.property}=${nextKf.value} at ${nextKf.timeSec.toFixed(3)}s (${nextKf.easing}) on "${clip.name}"`;
      break;
    }

    case 'remove_clip_keyframe': {
      const { clip } = findClip(draft, op.clipId);
      const existing = [...(clip.compositingKeyframes || [])];
      let targetIdx = -1;
      if (op.keyframeId) {
        targetIdx = existing.findIndex((k) => k.id === op.keyframeId);
      } else if (op.property !== undefined && op.timeSec !== undefined) {
        targetIdx = existing.findIndex(
          (k) => k.property === op.property && Math.abs(k.timeSec - op.timeSec) < 1e-4,
        );
      } else if (op.property !== undefined) {
        // Remove all keyframes for this property if no timeSec given
        const remaining = existing.filter((k) => k.property !== op.property);
        if (remaining.length === existing.length) {
          throw new HttpError(404, `No keyframes found for '${op.property}' on clip '${clip.id}'.`, 'keyframe_not_found');
        }
        const prevClip = structuredClone(clip);
        clip.compositingKeyframes = remaining;
        clip.updatedBy = actor;
        updatedClipIds.push(clip.id);
        changedFields.push('timeline.clips');
        inverseOps.push({ op: 'restore_clip', clip: prevClip });
        customSummary = `Removed ${existing.length - remaining.length} keyframe(s) for ${op.property} on "${clip.name}"`;
        break;
      }
      if (targetIdx < 0) {
        throw new HttpError(
          404,
          `Keyframe '${op.keyframeId || `${op.property}@${op.timeSec}`}' not found on clip '${clip.id}'.`,
          'keyframe_not_found',
        );
      }
      const prevClip = structuredClone(clip);
      const [removed] = existing.splice(targetIdx, 1);
      clip.compositingKeyframes = existing;
      clip.updatedBy = actor;
      updatedClipIds.push(clip.id);
      changedFields.push('timeline.clips');
      inverseOps.push({ op: 'restore_clip', clip: prevClip });
      customSummary = `Removed keyframe ${removed.property}@${removed.timeSec.toFixed(3)}s from "${clip.name}"`;
      break;
    }

    case 'apply_compositing_preset': {
      const targetIds = Array.isArray(op.clipIds) && op.clipIds.length > 0
        ? op.clipIds
        : op.clipId
          ? [op.clipId]
          : [];
      const requiredCount = op.preset === 'split-3up' ? 3 : op.preset === 'split-2up' ? 2 : 1;
      if (targetIds.length < requiredCount) {
        throw new HttpError(
          400,
          `Preset '${op.preset}' requires ${requiredCount} clip ID(s) (received ${targetIds.length}).`,
          'validation_error',
        );
      }

      const targetClips = targetIds.slice(0, requiredCount === 1 ? targetIds.length : requiredCount).map((id) => findClip(draft, id).clip);
      const firstClip = targetClips[0];
      let expanded;
      try {
        expanded = expandCompositingPreset(op.preset, {
          ...(op.options || {}),
          beatGrid: draft.beatGrid,
          fps: draft.metadata.fps || 30,
          clipStartSec: firstClip.startSec,
          clipDurationSec: firstClip.durationSec,
        });
      } catch (err) {
        throw new HttpError(400, err.message, 'validation_error');
      }

      // Snapshot every target clip BEFORE mutation for exact atomic Undo
      const prevSnapshots = targetClips.map((c) => structuredClone(c));

      for (let i = 0; i < targetClips.length; i++) {
        const clip = targetClips[i];
        const spec = expanded.clips[Math.min(i, expanded.clips.length - 1)];
        if (spec.transform) {
          applyLayerTransformToClip(draft, clip, spec.transform);
        }
        if (Array.isArray(spec.masks) && spec.masks.length > 0) {
          const baseIdx = 0;
          clip.masks = spec.masks.map((m, mIdx) =>
            LayerMaskSchema.parse(
              normalizeLayerMask(
                { ...m, id: `${m.id}_${clip.id}_${mIdx}` },
                baseIdx + mIdx,
              ),
            ),
          );
        }
        if (Array.isArray(spec.compositingKeyframes) && spec.compositingKeyframes.length > 0) {
          const nonReplaced = (clip.compositingKeyframes || []).filter(
            (existingKf) => !spec.compositingKeyframes.some((nk) => nk.property === existingKf.property),
          );
          const addedKfs = spec.compositingKeyframes.map((nk, kIdx) =>
            CompositingKeyframeSchema.parse({
              ...nk,
              id: `${nk.id}_${clip.id}_${kIdx}`,
            }),
          );
          clip.compositingKeyframes = [...nonReplaced, ...addedKfs].sort(
            (a, b) => a.property.localeCompare(b.property) || a.timeSec - b.timeSec,
          );
        }
        clip.updatedBy = actor;
        updatedClipIds.push(clip.id);
      }

      changedFields.push('timeline.clips');
      // Push restore_clip for every modified clip
      for (const prevClip of prevSnapshots) {
        inverseOps.push({ op: 'restore_clip', clip: prevClip });
      }
      customSummary = `Applied preset '${op.preset}' to ${targetClips.map((c) => `"${c.name}"`).join(', ')}`;
      break;
    }
  }

  return { inverseOps, addedClipIds, updatedClipIds, removedClipIds, changedFields, musicLockTouched, customSummary };
}

// ============================================================================
// Public Ops Execution & Undo API
// ============================================================================

async function syncMusicLockFile(projectDir, musicLockFileName, musicLock, nowIso) {
  if (!projectDir) return;
  const lockAbs = await resolveContainedPath(projectDir, musicLockFileName);
  if (musicLock) {
    await atomicWriteJson(lockAbs, { ...musicLock, updatedAt: nowIso });
  } else {
    await fs.rm(lockAbs, { force: true }).catch(() => {});
  }
}

export async function applyOpsBatch({ projectStore, sseHub, configStore = null, slug, rawBody }) {
  const parsed = OpsBatchRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    throw new HttpError(
      400,
      formatZodIssuesSummary(parsed.error),
      'validation_error',
      parsed.error.flatten(),
    );
  }
  const { expectedRevision, actor, dryRun = false, ops } = parsed.data;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const projectDir = await projectStore.getProjectDir(slug);
  let musicLockFileName = 'music.lock';
  let libraries = [];
  if (configStore) {
    try {
      const cfg = await configStore.getConfig();
      if (cfg?.project?.musicLockFileName) musicLockFileName = cfg.project.musicLockFileName;
      if (Array.isArray(cfg?.libraries)) libraries = cfg.libraries;
    } catch {
      // fallback to default music.lock and empty libraries
    }
  }

  // Global dry-run simulation: zero writes (project.json, music.lock), zero revision bump, zero SSE
  if (dryRun) {
    const current = await projectStore.getProject(slug);
    const draft = structuredClone(current);
    const refusals = [];
    const appliedOps = [];
    const addedClipIds = new Set();
    const updatedClipIds = new Set();
    const removedClipIds = new Set();
    const changedFields = new Set();

    if (expectedRevision !== undefined && current.metadata.revision !== expectedRevision) {
      refusals.push({
        code: 'revision_conflict',
        status: 409,
        message: `project changed (rev ${current.metadata.revision}), re-read with vs status`,
        details: {
          currentRevision: current.metadata.revision,
          expectedRevision,
        },
      });
    }

    pruneOwnerCutTimestamps(draft, nowMs);
    try {
      assertOwnerCutNotRecentlyEdited(draft, actor, ops, nowMs);
    } catch (err) {
      refusals.push({
        code: err?.code || 'owner_cut_conflict',
        status: err?.status || 409,
        message: err?.message || 'cut recently edited by owner',
        details: err?.details,
      });
    }

    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      try {
        const res = await applySingleOp(draft, op, {
          actor,
          nowIso,
          nowMs,
          workspaceDir: projectStore.workspaceDir,
          projectDir,
          libraries,
          musicLockFileName,
        });
        appliedOps.push(op);
        res.addedClipIds.forEach((id) => addedClipIds.add(id));
        res.updatedClipIds.forEach((id) => updatedClipIds.add(id));
        res.removedClipIds.forEach((id) => removedClipIds.add(id));
        res.changedFields.forEach((f) => changedFields.add(f));
      } catch (err) {
        refusals.push({
          opIndex: i,
          op: op.op,
          code: err?.code || 'op_refused',
          status: err?.status || 400,
          message: err?.message || String(err),
          details: err?.details,
        });
      }
    }

    if (refusals.length === 0) {
      const schemaCheck = ProjectStateSchema.safeParse(draft);
      if (!schemaCheck.success) {
        refusals.push({
          code: 'invalid_project_schema',
          status: 400,
          message: 'Simulated project state failed schema validation',
          details: schemaCheck.error.flatten(),
        });
      }
    }

    const ok = refusals.length === 0;
    return {
      ok,
      dryRun: true,
      revision: current.metadata.revision,
      wouldRevision: ok ? current.metadata.revision + 1 : current.metadata.revision,
      appliedOps,
      diff: {
        addedClipIds: [...addedClipIds],
        updatedClipIds: [...updatedClipIds],
        removedClipIds: [...removedClipIds],
        changedFields: [...changedFields],
      },
      refusals,
      project: ok ? draft : undefined,
    };
  }

  let entry = null;
  let diff = null;
  let previousRevision = 0;
  let batchMusicLockTouched = false;

  const { project } = await projectStore.mutateProject(slug, async (draft, current) => {
    previousRevision = current.metadata.revision;
    if (expectedRevision !== undefined && current.metadata.revision !== expectedRevision) {
      throw new HttpError(
        409,
        `project changed (rev ${current.metadata.revision}), re-read with vs status`,
        'revision_conflict',
        {
          error: 'revision_conflict',
          currentRevision: current.metadata.revision,
          expectedRevision,
        },
      );
    }

    // H1: Prune expired owner cut timestamps on every write
    pruneOwnerCutTimestamps(draft, nowMs);

    // 10-second Owner Cut Conflict Rule (including restore_clip)
    assertOwnerCutNotRecentlyEdited(draft, actor, ops, nowMs);

    const addedClipIds = new Set();
    const updatedClipIds = new Set();
    const removedClipIds = new Set();
    const changedFields = new Set();
    const allInverseOps = [];
    const ownerCutIdsToRecord = new Set();
    const customSummaries = [];

    for (const op of ops) {
      const preCutIds =
        actor.kind === 'owner' && CUT_TOUCHING_OPS.has(op.op)
          ? resolveTargetClipIdsForCutCheck(draft, op)
          : [];

      const res = await applySingleOp(draft, op, {
        actor,
        nowIso,
        nowMs,
        workspaceDir: projectStore.workspaceDir,
        projectDir,
        libraries,
        musicLockFileName,
      });
      res.addedClipIds.forEach((id) => addedClipIds.add(id));
      res.updatedClipIds.forEach((id) => updatedClipIds.add(id));
      res.removedClipIds.forEach((id) => removedClipIds.add(id));
      res.changedFields.forEach((f) => changedFields.add(f));
      if (res.musicLockTouched) batchMusicLockTouched = true;
      if (res.customSummary) customSummaries.push(res.customSummary);
      // Inverse ops must replay in reverse order
      allInverseOps.unshift(...res.inverseOps);

      // H1: Record 10s owner-cut lock across ALL CUT_TOUCHING_OPS
      if (actor.kind === 'owner' && CUT_TOUCHING_OPS.has(op.op)) {
        for (const cid of preCutIds) ownerCutIdsToRecord.add(cid);
        for (const cid of res.addedClipIds) ownerCutIdsToRecord.add(cid);
        for (const cid of res.updatedClipIds) ownerCutIdsToRecord.add(cid);
        for (const cid of res.removedClipIds) ownerCutIdsToRecord.add(cid);
      }
    }

    if (actor.kind === 'owner' && ownerCutIdsToRecord.size > 0) {
      draft.ownerCutTimestamps = { ...(draft.ownerCutTimestamps || {}) };
      for (const cid of ownerCutIdsToRecord) {
        draft.ownerCutTimestamps[cid] = nowMs;
      }
    }

    const changedClipIds = [...new Set([...addedClipIds, ...updatedClipIds, ...removedClipIds])];
    diff = {
      addedClipIds: [...addedClipIds],
      updatedClipIds: [...updatedClipIds],
      removedClipIds: [...removedClipIds],
      changedFields: [...changedFields],
    };

    const summaryText =
      customSummaries.length === ops.length && customSummaries.length > 0
        ? customSummaries.join('; ')
        : summarizeOps(ops, actor);

    const prevLog = draft.changeLog || [];
    const lastEntry = prevLog.length > 0 ? prevLog[prevLog.length - 1] : null;
    const currentSig = actor.kind === 'owner' ? getBatchCoalesceSignature(ops) : null;
    const lastSig =
      lastEntry && !lastEntry.undoneAt && lastEntry.actor?.kind === 'owner'
        ? getBatchCoalesceSignature(lastEntry.ops)
        : null;
    const lastAtMs = lastEntry ? Date.parse(lastEntry.at) : Number.NaN;
    const canCoalesce =
      Boolean(currentSig && lastSig && currentSig === lastSig) &&
      Number.isFinite(lastAtMs) &&
      nowMs - lastAtMs >= 0 &&
      nowMs - lastAtMs <= OWNER_COALESCE_WINDOW_MS;

    if (canCoalesce && lastEntry) {
      const mergedClipIds = [...new Set([...(lastEntry.changedClipIds || []), ...changedClipIds])];
      entry = ChangeLogEntrySchema.parse({
        id: lastEntry.id,
        revision: current.metadata.revision + 1,
        at: nowIso,
        actor,
        ops,
        inverseOps: lastEntry.inverseOps,
        changedClipIds: mergedClipIds,
        summary: summaryText,
      });
      draft.changeLog = [...prevLog.slice(0, -1), entry].slice(-200);
    } else {
      entry = ChangeLogEntrySchema.parse({
        id: `chg_${generateUlid(nowMs)}`,
        revision: current.metadata.revision + 1,
        at: nowIso,
        actor,
        ops,
        inverseOps: allInverseOps,
        changedClipIds,
        summary: summaryText,
      });
      draft.changeLog = [...prevLog, entry].slice(-200);
    }
  });

  // M2: Persist/unlink music.lock ONLY after all ops in the batch committed cleanly
  if (batchMusicLockTouched) {
    await syncMusicLockFile(projectDir, musicLockFileName, project.musicLock ?? null, nowIso);
  }

  sseHub.broadcast({
    type: 'ops_applied',
    projectSlug: slug,
    revision: project.metadata.revision,
    actor,
    changedClipIds: entry.changedClipIds,
    entry,
  });

  return {
    ok: true,
    revision: project.metadata.revision,
    previousRevision,
    diff,
    appliedOps: ops,
    entry,
    project,
  };
}

export async function undoOpsEntry({ projectStore, sseHub, configStore = null, slug, entryId, actor = { kind: 'agent' } }) {
  const project = await projectStore.getProject(slug);
  const log = project.changeLog || [];
  const target = log.find((e) => e.id === entryId);
  if (!target) {
    throw new HttpError(404, `Change log entry '${entryId}' not found`, 'changelog_entry_not_found');
  }
  // H2: Server-side actor-matched undo guard (owners undo only owner entries; agents undo only agent entries)
  if (target.actor?.kind && target.actor.kind !== actor.kind) {
    throw new HttpError(
      403,
      `Actor '${actor.kind}' cannot undo a change authored by '${target.actor.kind}'`,
      'undo_forbidden',
      { entryId, entryActorKind: target.actor.kind, requestActorKind: actor.kind },
    );
  }
  if (target.undoneAt) {
    throw new HttpError(409, `Change log entry '${entryId}' was already undone`, 'already_undone');
  }
  if (!Array.isArray(target.inverseOps) || target.inverseOps.length === 0) {
    throw new HttpError(400, `Change log entry '${entryId}' has no inverse operations`, 'not_undoable');
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const projectDir = await projectStore.getProjectDir(slug);
  let musicLockFileName = 'music.lock';
  let libraries = [];
  if (configStore) {
    try {
      const cfg = await configStore.getConfig();
      if (cfg?.project?.musicLockFileName) musicLockFileName = cfg.project.musicLockFileName;
      if (Array.isArray(cfg?.libraries)) libraries = cfg.libraries;
    } catch {
      // fallback to default music.lock and empty libraries
    }
  }
  let undoEntry = null;
  let previousRevision = project.metadata.revision;
  let diff = null;
  let undoMusicLockTouched = false;

  const { project: saved } = await projectStore.mutateProject(slug, async (draft, current) => {
    previousRevision = current.metadata.revision;
    const orig = (draft.changeLog || []).find((e) => e.id === entryId);
    if (!orig) {
      throw new HttpError(404, `Change log entry '${entryId}' not found`, 'changelog_entry_not_found');
    }
    if (orig.actor?.kind && orig.actor.kind !== actor.kind) {
      throw new HttpError(
        403,
        `Actor '${actor.kind}' cannot undo a change authored by '${orig.actor.kind}'`,
        'undo_forbidden',
        { entryId, entryActorKind: orig.actor.kind, requestActorKind: actor.kind },
      );
    }
    if (orig.undoneAt) {
      throw new HttpError(409, `Change log entry '${entryId}' was already undone`, 'already_undone');
    }

    pruneOwnerCutTimestamps(draft, nowMs);

    const addedClipIds = new Set();
    const updatedClipIds = new Set();
    const removedClipIds = new Set();
    const changedFields = new Set();
    const redoOps = [];

    for (const rawInvOp of orig.inverseOps) {
      const invOp = StudioOpSchema.parse(rawInvOp);
      const res = await applySingleOp(draft, invOp, {
        actor,
        nowIso,
        nowMs,
        workspaceDir: projectStore.workspaceDir,
        projectDir,
        musicLockFileName,
        internalUndo: true,
      });
      res.addedClipIds.forEach((id) => addedClipIds.add(id));
      res.updatedClipIds.forEach((id) => updatedClipIds.add(id));
      res.removedClipIds.forEach((id) => removedClipIds.add(id));
      res.changedFields.forEach((f) => changedFields.add(f));
      if (res.musicLockTouched) undoMusicLockTouched = true;
      redoOps.unshift(...res.inverseOps);
    }

    orig.undoneAt = nowIso;
    const changedClipIds = [...new Set([...addedClipIds, ...updatedClipIds, ...removedClipIds])];
    diff = {
      addedClipIds: [...addedClipIds],
      updatedClipIds: [...updatedClipIds],
      removedClipIds: [...removedClipIds],
      changedFields: [...changedFields],
    };

    undoEntry = ChangeLogEntrySchema.parse({
      id: `chg_${generateUlid(nowMs)}`,
      revision: current.metadata.revision + 1,
      at: nowIso,
      actor,
      ops: orig.inverseOps,
      inverseOps: redoOps,
      changedClipIds,
      summary: `undo ${entryId} (${orig.summary})`,
    });

    draft.changeLog = [...(draft.changeLog || []), undoEntry].slice(-200);
  });

  if (undoMusicLockTouched) {
    await syncMusicLockFile(projectDir, musicLockFileName, saved.musicLock ?? null, nowIso);
  }

  sseHub.broadcast({
    type: 'ops_applied',
    projectSlug: slug,
    revision: saved.metadata.revision,
    actor,
    changedClipIds: undoEntry.changedClipIds,
    entry: undoEntry,
  });

  return {
    ok: true,
    undoneEntryId: entryId,
    revision: saved.metadata.revision,
    previousRevision,
    diff,
    entry: undoEntry,
    project: saved,
  };
}

// ============================================================================
// Project Self-Check Lint Engine (GET /api/projects/:slug/lint)
// ============================================================================

export async function lintProject(projectStore, slug, options = {}) {
  const project = await projectStore.getProject(slug);
  const projectDir = await projectStore.getProjectDir(slug);
  const studioConfig = options.studioConfig ?? null;
  const targetPreset = options.preset ?? null;
  const issues = [];

  const tracksById = new Map(project.timeline.tracks.map((t) => [t.id, t]));
  const mediaById = new Map(project.mediaBin.map((a) => [a.id, a]));
  const durationSec = project.metadata.durationSec || 0;
  const aspect = project.metadata.canvas.aspectRatio || '16:9';

  const sequenceIndexBase =
    project.metadata.frameIndexing?.sequenceIndexBase ??
    studioConfig?.project?.sequenceIndexBase ??
    1;
  const keyframeIndexBase =
    project.metadata.frameIndexing?.keyframeIndexBase ??
    studioConfig?.project?.keyframeIndexBase ??
    0;
  const expectedIndexOffset = sequenceIndexBase - keyframeIndexBase;

  // 1. Check track overlaps & gaps
  for (const track of project.timeline.tracks) {
    const clips = project.timeline.clips
      .filter((c) => c.trackId === track.id)
      .sort((a, b) => a.startSec - b.startSec || a.id.localeCompare(b.id));

    for (let i = 0; i < clips.length; i++) {
      const clip = clips[i];
      const clipEnd = clip.startSec + clip.durationSec;

      if (durationSec > 0 && clipEnd > durationSec + 0.05) {
        issues.push({
          code: 'clip_past_end',
          severity: 'warning',
          message: `Clip '${clip.name}' (${clip.id}) ends at ${clipEnd.toFixed(2)}s past project duration ${durationSec.toFixed(2)}s`,
          clipId: clip.id,
          trackId: track.id,
          timeSec: clipEnd,
        });
      }

      if (i > 0) {
        const prev = clips[i - 1];
        const prevEnd = prev.startSec + prev.durationSec;
        if (clip.startSec < prevEnd - 0.02) {
          issues.push({
            code: 'clip_overlap',
            severity: 'error',
            message: `Clips '${prev.id}' and '${clip.id}' overlap on track '${track.name}' at ${clip.startSec.toFixed(2)}s`,
            clipId: clip.id,
            trackId: track.id,
            timeSec: clip.startSec,
          });
        } else if (
          (track.kind === 'video' || track.kind === 'scene3d') &&
          clip.startSec > prevEnd + 0.05
        ) {
          issues.push({
            code: 'timeline_gap',
            severity: 'warning',
            message: `Gap of ${(clip.startSec - prevEnd).toFixed(2)}s between '${prev.id}' and '${clip.id}' on track '${track.name}'`,
            clipId: clip.id,
            trackId: track.id,
            timeSec: prevEnd,
          });
        }
      }
    }
  }

  // 2. Check missing media, pending generations, loudness & Clip Lab ref invariants
  for (const clip of project.timeline.clips) {
    const track = tracksById.get(clip.trackId);
    if (clip.mediaId) {
      const asset = mediaById.get(clip.mediaId);
      if (!asset) {
        issues.push({
          code: 'missing_media_ref',
          severity: 'error',
          message: `Clip '${clip.id}' references missing media asset '${clip.mediaId}'`,
          clipId: clip.id,
        });
      } else if (!String(asset.relPath || '').startsWith('builtin:')) {
        const rel = asset.relPath;
        const candidatePaths = path.isAbsolute(rel)
          ? [rel]
          : [path.resolve(projectDir, rel), path.resolve(projectStore.workspaceDir, rel)];
        let exists = false;
        for (const p of candidatePaths) {
          if (await fileExists(p)) {
            exists = true;
            break;
          }
        }
        if (!exists) {
          issues.push({
            code: 'missing_media_file',
            severity: 'error',
            message: `Media file '${asset.relPath}' for clip '${clip.id}' is missing on disk`,
            clipId: clip.id,
          });
        }
      }
    }

    // Pending, waiting_for_node, or failed generation boxes
    if (clip.generation) {
      if (clip.generation.status === 'waiting_for_node') {
        issues.push({
          code: 'waiting_for_node',
          severity: 'warning',
          message: `Clip '${clip.id}' is waiting for render node '${clip.generation.nodeName || clip.generation.machine || 'unassigned'}'`,
          clipId: clip.id,
        });
      } else if (clip.generation.status === 'queued' || clip.generation.status === 'running') {
        issues.push({
          code: 'pending_generation',
          severity: 'warning',
          message: `Clip '${clip.id}' has pending generation (${clip.generation.status}, ${clip.generation.progress}%)`,
          clipId: clip.id,
        });
      } else if (clip.generation.status === 'failed') {
        issues.push({
          code: 'failed_generation',
          severity: 'error',
          message: `Clip '${clip.id}' generation failed: ${clip.generation.reason || 'unknown error'}`,
          clipId: clip.id,
        });
      }
    }

    // Loudness / audio gain sanity
    if (track?.kind === 'audio' && !clip.muted && clip.volume > 1.5) {
      issues.push({
        code: 'loudness_clipping_risk',
        severity: 'warning',
        message: `Audio clip '${clip.id}' volume (${clip.volume}) exceeds 1.5 and may clip`,
        clipId: clip.id,
        trackId: track.id,
      });
    }

    // Reference Invariants: configurable frame-index offset (keyframe/sequence/Sobel) & pinned original_reference
    const allRefs = [...(clip.refs || []), ...(clip.generation?.refs || [])];
    const seenRefIds = new Set();
    let pinnedOriginalRef = null;
    for (const ref of allRefs) {
      if (seenRefIds.has(ref.id)) continue;
      seenRefIds.add(ref.id);
      if (ref.role === 'keyframe' && ref.keyframeIndex !== undefined) {
        const expectedSeqFrame = ref.keyframeIndex + expectedIndexOffset;
        const seqFrame = ref.sourceClayFrame ?? ref.sourceSequenceFrame;
        // Derive disk-matched zero-padding widths from ref.path (e.g. kf-f096.png -> 3, seq/0097.png -> 4)
        const refBaseName = path.basename(ref.path || '', path.extname(ref.path || ''));
        const digitMatch = refBaseName.match(/f?(\d+)$/i);
        const kfPad = digitMatch ? Math.max(3, digitMatch[1].length) : 3;
        const seqPad = Math.max(4, kfPad + 1);
        const kfNum = String(ref.keyframeIndex).padStart(kfPad, '0');
        const seqNum = String(expectedSeqFrame).padStart(seqPad, '0');
        const kfLabel = /^kf-f\d+$/i.test(refBaseName)
          ? refBaseName
          : `kf-f${kfNum}`;
        if (seqFrame !== undefined && seqFrame !== expectedSeqFrame) {
          issues.push({
            code: 'keyframe_clay_off_by_one',
            severity: 'error',
            message: `Keyframe ${kfLabel} doesn't match its source frame (f${kfNum} = seq/${seqNum}.png).`,
            clipId: clip.id,
            details: {
              refId: ref.id,
              keyframeIndex: ref.keyframeIndex,
              sourceClayFrame: seqFrame,
              expectedClayFrame: expectedSeqFrame,
              sequenceIndexBase,
              keyframeIndexBase,
              expectedIndexOffset,
            },
          });
        }
        if (ref.sobelFrameIndex !== undefined && ref.sobelFrameIndex !== expectedSeqFrame) {
          issues.push({
            code: 'sobel_frame_off_by_one',
            severity: 'error',
            message: `Keyframe ${kfLabel} doesn't match its source frame (f${kfNum} = seq/${seqNum}.png).`,
            clipId: clip.id,
            details: {
              refId: ref.id,
              keyframeIndex: ref.keyframeIndex,
              sobelFrameIndex: ref.sobelFrameIndex,
              expectedSobelFrame: expectedSeqFrame,
              sequenceIndexBase,
              keyframeIndexBase,
            },
          });
        }
      }
      if (ref.role === 'original_reference') {
        if (!pinnedOriginalRef) pinnedOriginalRef = ref;
        if (
          ref.substituted === true ||
          ref.pinned === false ||
          (ref.originalPath && ref.originalPath !== ref.path)
        ) {
          issues.push({
            code: 'original_reference_substituted',
            severity: 'error',
            message: `Clip '${clip.id}' pinned original_reference '${ref.id}' was substituted or unpinned`,
            clipId: clip.id,
            details: {
              refId: ref.id,
              originalPath: ref.originalPath,
              currentPath: ref.path,
            },
          });
        }
      }
    }

    // Pinned original_reference hash mismatch on takes or generation (blocks export)
    if (pinnedOriginalRef?.sha256) {
      let emittedHashMismatch = false;
      for (const take of clip.takes || []) {
        if (take.originalRefHash && take.originalRefHash !== pinnedOriginalRef.sha256) {
          emittedHashMismatch = true;
          issues.push({
            code: 'original_reference_hash_mismatch',
            severity: 'error',
            message: 'Exports are blocked until the original reference is restored.',
            clipId: clip.id,
            details: {
              takeId: take.id,
              expectedHash: pinnedOriginalRef.sha256,
              actualHash: take.originalRefHash,
              isActiveTake: clip.activeTakeId === take.id,
            },
          });
        }
      }
      if (
        !emittedHashMismatch &&
        clip.generation?.originalRefHash &&
        clip.generation.originalRefHash !== pinnedOriginalRef.sha256
      ) {
        issues.push({
          code: 'original_reference_hash_mismatch',
          severity: 'error',
          message: 'Exports are blocked until the original reference is restored.',
          clipId: clip.id,
          details: {
            expectedHash: pinnedOriginalRef.sha256,
            actualHash: clip.generation.originalRefHash,
          },
        });
      }
    }

    // Text overlay safe-area check across destination safe zones (including Threads 9:16 centered 4:5)
    if (!clip.mediaId && clip.textContent) {
      const canvasW = project.metadata.canvas?.width || (aspect === '9:16' ? 1080 : aspect === '4:5' ? 1080 : aspect === '1:1' ? 1080 : 1920);
      const canvasH = project.metadata.canvas?.height || (aspect === '9:16' ? 1920 : aspect === '4:5' ? 1350 : aspect === '1:1' ? 1080 : 1080);
      const safeTop = aspect === '9:16' ? 285 : aspect === '4:5' ? 80 : aspect === '1:1' ? 64 : 54;
      const safeBottom = aspect === '9:16' ? 285 : aspect === '4:5' ? 110 : aspect === '1:1' ? 86 : 108;
      const safeRight = aspect === '9:16' && targetPreset !== 'threads_9x16' ? 150 : 54;
      const safeLeft = aspect === '16:9' ? 96 : 54;
      const centerX = canvasW / 2 + (clip.transform?.x || 0);
      const centerY = canvasH / 2 + (clip.transform?.y || 0);
      if (
        centerY < safeTop ||
        centerY > canvasH - safeBottom ||
        centerX < safeLeft ||
        centerX > canvasW - safeRight
      ) {
        issues.push({
          code: 'overlay_outside_safe_area',
          severity: 'warning',
          message: `Text overlay '${clip.name}' (${clip.id}) at (${Math.round(centerX)}, ${Math.round(centerY)}) falls outside ${targetPreset || aspect} safe area`,
          clipId: clip.id,
          timeSec: clip.startSec,
          details: { centerX, centerY, safeTop, safeBottom, safeLeft, safeRight, aspect, targetPreset },
        });
      }
    }
  }

  // 3. Captions safe area & bounds check (YouTube 16:9, Shorts/Reels/TikTok 9:16, Instagram 4:5, Square 1:1, Threads 9:16 centered 4:5)
  const activeCaptionTrack =
    project.captions.tracks.find((t) => t.id === project.captions.activeTrackId) ??
    project.captions.tracks[0];
  if (activeCaptionTrack) {
    const style = activeCaptionTrack.burnInStyle || {};
    const isThreads = targetPreset === 'threads_9x16';
    const marginV =
      aspect === '9:16'
        ? (style.marginV9x16 ?? 220)
        : aspect === '4:5'
          ? (style.marginV4x5 ?? 110)
          : (style.marginV16x9 ?? 44);
    const minSafeMarginV =
      isThreads
        ? 285
        : aspect === '9:16'
          ? 180
          : aspect === '4:5'
            ? 80
            : aspect === '1:1'
              ? 64
              : 32;
    if (marginV < minSafeMarginV && activeCaptionTrack.cues.length > 0) {
      issues.push({
        code: 'caption_outside_safe_area',
        severity: 'warning',
        message: `Caption marginV (${marginV}px) is below ${isThreads ? 'Threads 9:16 centered 4:5' : aspect} destination safe area minimum (${minSafeMarginV}px)`,
        details: { marginV, minSafeMarginV, aspect, targetPreset },
      });
    }
    const maxLineChars = aspect === '9:16' ? 36 : aspect === '4:5' || aspect === '1:1' ? 42 : 52;
    for (const cue of activeCaptionTrack.cues) {
      if (durationSec > 0 && cue.endSec > durationSec + 0.05) {
        issues.push({
          code: 'caption_past_end',
          severity: 'warning',
          message: `Caption cue '${cue.id}' ends at ${cue.endSec.toFixed(2)}s past project duration ${durationSec.toFixed(2)}s`,
          timeSec: cue.endSec,
        });
      }
      const lines = cue.text.split(/\r?\n/);
      if (lines.length > 2 || lines.some((l) => l.length > maxLineChars)) {
        issues.push({
          code: 'caption_outside_safe_area',
          severity: 'warning',
          message: `Caption cue '${cue.id}' may overflow ${aspect} safe area (${cue.text.length} chars)`,
          timeSec: cue.startSec,
        });
      }
    }
  }

  // 4. Music Lock audio mismatch & length-change check
  if (project.musicLock) {
    if (project.musicLock.state === 'changed') {
      issues.push({
        code: 'music_lock_changed',
        severity: 'error',
        message:
          project.musicLock.changedReason ||
          `Music lock '${project.musicLock.track}' is marked Changed; re-lock intentionally before export`,
        ...(project.musicLock.clipId ? { clipId: project.musicLock.clipId } : {}),
        details: {
          state: project.musicLock.state,
          track: project.musicLock.track,
          lockedDurationSec: project.musicLock.lockedDurationSec,
        },
      });
    }
    const expectedBase = path.basename(project.musicLock.trackPath || project.musicLock.track).toLowerCase();
    const audioClips = project.timeline.clips.filter((c) => {
      const tr = tracksById.get(c.trackId);
      return tr?.kind === 'audio' && !c.muted && c.volume > 0;
    });
    for (const clip of audioClips) {
      const asset = clip.mediaId ? mediaById.get(clip.mediaId) : null;
      const candidateNames = [
        asset?.relPath ? path.basename(asset.relPath).toLowerCase() : '',
        asset?.name ? asset.name.toLowerCase() : '',
        clip.name.toLowerCase(),
      ].filter(Boolean);
      const matches = candidateNames.some(
        (n) => n === expectedBase || n.includes(project.musicLock.track.toLowerCase()),
      );
      if (!matches) {
        issues.push({
          code: 'music_lock_mismatch',
          severity: 'error',
          message: `Audio clip '${clip.name}' (${clip.id}) does not match music.lock track '${project.musicLock.track}'`,
          clipId: clip.id,
          details: {
            expectedTrack: project.musicLock.track,
            actualAsset: asset?.relPath || clip.name,
          },
        });
      }
    }
  }

  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const warningCount = issues.filter((i) => i.severity === 'warning').length;

  return {
    ok: errorCount === 0,
    projectSlug: slug,
    revision: project.metadata.revision,
    errorCount,
    warningCount,
    issues,
  };
}

// ============================================================================
// Machine-Readable JSON Schema Bundle (GET /api/schema)
// ============================================================================

function safeZodToJsonSchema(schema, fallback) {
  try {
    if (typeof z.toJSONSchema === 'function') {
      return z.toJSONSchema(schema, { unrepresentable: 'any' });
    }
  } catch {
    // Fall back to curated JSON Schema when preprocess/refine is present
  }
  return fallback;
}

export function buildSchemaBundle() {
  return {
    schemaVersion: 'video-studio.schema-bundle/1',
    generatedAt: new Date().toISOString(),
    project: safeZodToJsonSchema(ProjectStateSchema, {
      type: 'object',
      required: ['schemaVersion', 'metadata', 'mediaBin', 'timeline', 'captions'],
      properties: {
        schemaVersion: { const: 'video-studio.project/1' },
        metadata: { type: 'object' },
        mediaBin: { type: 'array' },
        timeline: { type: 'object' },
        captions: { type: 'object' },
        musicLock: { type: ['object', 'null'] },
        beatGrid: { type: ['object', 'null'] },
        reveal: { type: ['object', 'null'] },
        changeLog: { type: 'array' },
        comments: { type: 'array' },
      },
    }),
    ops: safeZodToJsonSchema(OpsBatchRequestSchema, {
      type: 'object',
      required: ['ops'],
      properties: {
        expectedRevision: { type: 'integer', minimum: 0 },
        actor: {
          type: 'object',
          required: ['kind'],
          properties: {
            kind: { enum: ['agent', 'owner'] },
            tab: { type: 'string' },
            name: { type: 'string' },
            task: { type: 'string' },
          },
        },
        ops: { type: 'array', minItems: 1 },
      },
    }),
    sceneJson: safeZodToJsonSchema(SceneJsonSchema, {
      type: 'object',
      required: ['id', 'name', 'duration', 'fps', 'params'],
    }),
    regionFeedback: safeZodToJsonSchema(RegionCommentSchema, {
      type: 'object',
      required: ['id', 'timeSec', 'text', 'status'],
    }),
    generation: safeZodToJsonSchema(GenerationSchema, {
      type: 'object',
      required: ['id', 'status', 'progress'],
    }),
    studioConfig: safeZodToJsonSchema(StudioConfigSchema, {
      type: 'object',
      required: ['schemaVersion', 'project', 'libraries', 'renderNodes', 'gates', 'destinations', 'deliveryTargets', 'importAdapters'],
    }),
    engineAdapterManifest: safeZodToJsonSchema(EngineAdapterManifestSchema, {
      type: 'object',
      required: ['id', 'name', 'version', 'inputs', 'parameters', 'outputs', 'capabilities', 'transport', 'recipes'],
    }),
    exportCamera: {
      type: 'object',
      required: ['tIn', 'tOut', 'fps'],
      properties: {
        tIn: { type: 'number', minimum: 0 },
        tOut: { type: 'number', exclusiveMinimum: 0 },
        fps: { type: 'number', exclusiveMinimum: 0, default: 24 },
        depth: { type: 'boolean', default: false },
        normals: { type: 'boolean', default: false },
        width: { type: 'integer', minimum: 1 },
        height: { type: 'integer', minimum: 1 },
      },
    },
    supportedOps: [
      'add_clip',
      'move_clip',
      'trim_clip',
      'update_clip',
      'set_speed',
      'split_clip',
      'remove_clip',
      'swap_clips',
      'set_transition',
      'set_volume',
      'set_duck',
      'link_audio',
      'relink_audio',
      'set_audio_follow',
      'set_pip',
      'set_scene_params',
      'replace_scene',
      'add_captions',
      'edit_caption',
      'import_captions',
      'retime_caption',
      'set_format',
      'add_marker',
      'resolve_note',
      'add_overlay',
      'set_overlay_param',
      'update_overlay',
      'slot_set',
      'slot_gate',
      'slot_status',
      'slot_take_add',
      'slot_take_select',
      'slot_hold',
      'slot_release',
      'set_clip_transform',
      'add_clip_mask',
      'update_clip_mask',
      'remove_clip_mask',
      'set_clip_keyframe',
      'remove_clip_keyframe',
      'apply_compositing_preset',
      'set_blend_mode',
      'set_opacity_keys',
      'set_blend_region',
      'remove_blend_region',
      'add_effect_region',
      'update_effect_region',
      'remove_effect_region',
      'set_effect_param',
      'add_generation',
      'update_generation',
      'complete_generation',
      'fail_generation',
      'attach_ref',
      'remove_ref',
      'set_music_lock',
      'set_drop',
      'set_active_take',
      'set_framing',
      'set_beat_grid',
      'set_reveal',
      'set_shot_card',
      'queue_add',
      'queue_remove',
      'queue_reorder',
      'import_run',
    ],
  };
}

// ============================================================================
// Generalized Shot Slots: EDL Import / Diff & Queue Ordering
// ============================================================================

function normalizeEdlShotEntry(raw, idx, fps, runningStartSec) {
  if (!raw || typeof raw !== 'object') {
    throw new HttpError(400, `EDL shot entry at index ${idx} must be an object.`, 'validation_error');
  }
  const shotId = String(raw.shot ?? raw.shotId ?? '').trim();
  if (!shotId) {
    throw new HttpError(400, `EDL shot entry at index ${idx} requires a non-empty 'shot' identifier.`, 'validation_error');
  }

  // Enforce strict 1.0x speed lock on EDL import
  if (raw.speed !== undefined && raw.speed !== null) {
    const speedNum = Number(raw.speed);
    if (!Number.isFinite(speedNum) || Math.abs(speedNum - 1.0) > 1e-6) {
      throw new HttpError(
        409,
        `Shot slot '${shotId}' has speed ${raw.speed}x; shot slots are speed-locked at 1.0x and silent retiming is forbidden.`,
        'slot_speed_locked',
        {
          error: 'slot_speed_locked',
          shotId,
          cutIndex: raw.cut ?? raw.cutIndex ?? idx,
          attemptedSpeed: raw.speed,
          rule: 'speed_locked_1.0',
        },
      );
    }
  }

  const cutIndex =
    raw.cut !== undefined && raw.cut !== null
      ? Number(raw.cut)
      : raw.cutIndex !== undefined && raw.cutIndex !== null
        ? Number(raw.cutIndex)
        : idx;

  const srcInFrame = Math.max(0, Math.round(Number(raw.src_in ?? raw.srcInFrame ?? 0)));
  const rawFrames = raw.frames ?? raw.grid_frames ?? raw.gridFrames;
  const srcOutFrame =
    raw.src_out !== undefined && raw.src_out !== null
      ? Math.max(srcInFrame, Math.round(Number(raw.src_out)))
      : raw.srcOutFrame !== undefined && raw.srcOutFrame !== null
        ? Math.max(srcInFrame, Math.round(Number(raw.srcOutFrame)))
        : srcInFrame + Math.max(1, Math.round(Number(rawFrames ?? 24)));

  const gridFrames = Math.max(
    1,
    Math.round(Number(rawFrames ?? Math.max(1, srcOutFrame - srcInFrame))),
  );

  const editInFrame =
    raw.edit_in !== undefined && raw.edit_in !== null ? Math.max(0, Number(raw.edit_in)) : undefined;
  const editOutFrame =
    raw.edit_out !== undefined && raw.edit_out !== null ? Math.max(0, Number(raw.edit_out)) : undefined;

  const editFrameSpan =
    editInFrame !== undefined && editOutFrame !== undefined && editOutFrame > editInFrame
      ? editOutFrame - editInFrame
      : gridFrames;

  const startSec = editInFrame !== undefined ? roundSec(editInFrame / fps) : roundSec(runningStartSec);
  const durationSec = roundSec(Math.max(1 / fps, editFrameSpan / fps));

  const guidePasses = Array.isArray(raw.guide_passes ?? raw.guidePasses)
    ? (raw.guide_passes ?? raw.guidePasses).map((g, gIdx) =>
        typeof g === 'string'
          ? { kind: 'guide', label: `Guide ${gIdx + 1}`, path: g }
          : ShotSlotGuidePassSchema.parse({
              kind: g.kind || 'guide',
              label: g.label || g.kind || `Guide ${gIdx + 1}`,
              path: g.path,
              ...(g.settings ? { settings: g.settings } : {}),
            }),
      )
    : undefined;

  const keys = Array.isArray(raw.keys)
    ? raw.keys.map((k, kIdx) =>
        ShotSlotKeySchema.parse({
          id: k.id || `kf-f${String(k.frameIndex ?? kIdx).padStart(3, '0')}`,
          frameIndex: Number(k.frameIndex ?? k.frame_index ?? kIdx),
          sourceGuideFrame: Number(k.sourceGuideFrame ?? k.source_guide_frame ?? Number(k.frameIndex ?? kIdx) + 1),
          path: k.path,
          ...(k.label ? { label: k.label } : {}),
        }),
      )
    : undefined;

  const refs = Array.isArray(raw.refs)
    ? raw.refs.map((r, rIdx) =>
        ShotSlotRefSchema.parse({
          role: r.role || 'reference',
          category: r.category || 'canon',
          label: r.label || `${r.role || 'ref'} ${rIdx + 1}`,
          path: r.path,
          ...(r.pinned !== undefined ? { pinned: Boolean(r.pinned) } : {}),
        }),
      )
    : undefined;

  const extraFields = {
    ...(raw.extra && typeof raw.extra === 'object' ? raw.extra : {}),
    ...(raw.extraFields && typeof raw.extraFields === 'object' ? raw.extraFields : {}),
    ...(raw.rule !== undefined ? { rule: raw.rule } : {}),
  };

  return {
    shotId,
    cutIndex,
    act: raw.act !== undefined ? String(raw.act) : undefined,
    srcInFrame,
    srcOutFrame,
    gridFrames,
    startSec,
    durationSec,
    guidePasses,
    keys,
    refs,
    prompt: raw.prompt !== undefined ? String(raw.prompt) : undefined,
    dialogue: raw.dialogue !== undefined ? String(raw.dialogue) : undefined,
    voiceStem: raw.voice_stem ?? raw.voiceStem,
    beatSec: raw.beat_sec ?? raw.beatSec,
    beatBar: raw.beat_bar ?? raw.beatBar,
    holdFrames: raw.hold_frames ?? raw.holdFrames,
    riskScore: raw.risk ?? raw.riskScore,
    gateVerdicts:
      raw.gates && typeof raw.gates === 'object'
        ? raw.gates
        : raw.gateVerdicts && typeof raw.gateVerdicts === 'object'
          ? raw.gateVerdicts
          : undefined,
    status: raw.status !== undefined ? ShotSlotStatusSchema.parse(raw.status) : undefined,
    ownerNote: raw.owner_note ?? raw.ownerNote,
    extraFields: Object.keys(extraFields).length > 0 ? extraFields : undefined,
  };
}

function stableDiffEqual(a, b) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

export async function importShotSlotsEdl({
  projectStore,
  sseHub,
  slug,
  shots,
  dryRun = false,
  trackId = undefined,
  fps: explicitFps = undefined,
  actor = { kind: 'agent' },
}) {
  if (!Array.isArray(shots) || shots.length === 0) {
    throw new HttpError(400, 'slots/import requires a non-empty shots array.', 'validation_error');
  }

  const current = await projectStore.getProject(slug);
  const fps = Number(explicitFps || current.metadata.fps || 24);

  // Validate ALL shots first (including speed-lock 1.0x) before mutating anything
  let runningStart = 0;
  const normalizedShots = [];
  for (let i = 0; i < shots.length; i++) {
    const norm = normalizeEdlShotEntry(shots[i], i, fps, runningStart);
    runningStart = roundSec(norm.startSec + norm.durationSec);
    normalizedShots.push(norm);
  }

  const targetTrackId =
    trackId ??
    current.timeline.tracks.find((t) => t.kind === 'video')?.id ??
    current.timeline.tracks[0]?.id ??
    'trk_video_1';
  if (!current.timeline.tracks.some((t) => t.id === targetTrackId)) {
    throw formatTrackNotFoundError(current, targetTrackId);
  }

  const computePlan = (projectDraft) => {
    const created = [];
    const updated = [];
    const unchanged = [];
    const diff = [];
    const matchedIds = new Set();

    for (const s of normalizedShots) {
      const existing = projectDraft.timeline.clips.find(
        (c) =>
          c.slot &&
          c.slot.shotId === s.shotId &&
          Number(c.slot.cutIndex ?? 0) === Number(s.cutIndex) &&
          !matchedIds.has(c.id),
      );

      if (existing) {
        matchedIds.add(existing.id);
        const changes = [];
        const prevSlot = existing.slot;
        const nextSlot = ShotSlotSchema.parse({
          ...prevSlot,
          shotId: s.shotId,
          act: s.act !== undefined ? s.act : prevSlot.act,
          cutIndex: s.cutIndex,
          srcInFrame: s.srcInFrame,
          srcOutFrame: s.srcOutFrame,
          gridFrames: s.gridFrames,
          speedLocked: true,
          guidePasses: s.guidePasses !== undefined ? s.guidePasses : prevSlot.guidePasses,
          keys: s.keys !== undefined ? s.keys : prevSlot.keys,
          refs: s.refs !== undefined ? s.refs : prevSlot.refs,
          prompt: s.prompt !== undefined ? s.prompt : prevSlot.prompt,
          dialogue: s.dialogue !== undefined ? s.dialogue : prevSlot.dialogue,
          voiceStem: s.voiceStem !== undefined ? s.voiceStem : prevSlot.voiceStem,
          beatSec: s.beatSec !== undefined ? s.beatSec : prevSlot.beatSec,
          beatBar: s.beatBar !== undefined ? s.beatBar : prevSlot.beatBar,
          holdFrames: s.holdFrames !== undefined ? s.holdFrames : prevSlot.holdFrames,
          riskScore: s.riskScore !== undefined ? s.riskScore : prevSlot.riskScore,
          gateVerdicts:
            s.gateVerdicts !== undefined
              ? { ...(prevSlot.gateVerdicts || {}), ...s.gateVerdicts }
              : prevSlot.gateVerdicts,
          status: s.status !== undefined ? s.status : prevSlot.status,
          ownerNote: s.ownerNote !== undefined ? s.ownerNote : prevSlot.ownerNote,
          extraFields:
            s.extraFields !== undefined
              ? { ...(prevSlot.extraFields || {}), ...s.extraFields }
              : prevSlot.extraFields,
        });

        if (Math.abs(existing.startSec - s.startSec) > 1e-4) changes.push('startSec');
        if (Math.abs(existing.durationSec - s.durationSec) > 1e-4) changes.push('durationSec');
        for (const field of [
          'act',
          'srcInFrame',
          'srcOutFrame',
          'gridFrames',
          'guidePasses',
          'keys',
          'refs',
          'prompt',
          'dialogue',
          'voiceStem',
          'beatSec',
          'beatBar',
          'holdFrames',
          'riskScore',
          'gateVerdicts',
          'status',
          'ownerNote',
          'extraFields',
        ]) {
          if (!stableDiffEqual(prevSlot[field], nextSlot[field])) {
            changes.push(`slot.${field}`);
          }
        }

        if (changes.length === 0) {
          unchanged.push({ clipId: existing.id, shotId: s.shotId, cutIndex: s.cutIndex });
          diff.push({ action: 'unchanged', clipId: existing.id, shotId: s.shotId, cutIndex: s.cutIndex });
        } else {
          existing.startSec = s.startSec;
          existing.durationSec = s.durationSec;
          existing.inSec = 0;
          existing.outSec = s.durationSec;
          existing.playbackRate = 1;
          existing.slot = nextSlot;
          existing.updatedBy = actor;
          updated.push({ clipId: existing.id, shotId: s.shotId, cutIndex: s.cutIndex, changes });
          diff.push({ action: 'update', clipId: existing.id, shotId: s.shotId, cutIndex: s.cutIndex, changes });
        }
      } else {
        const safeShot = s.shotId.replace(/[^a-zA-Z0-9_-]/g, '_');
        let clipId = `slot_${safeShot}_c${s.cutIndex}`;
        if (projectDraft.timeline.clips.some((c) => c.id === clipId)) {
          clipId = `slot_${safeShot}_c${s.cutIndex}_${crypto.randomBytes(2).toString('hex')}`;
        }
        const slotObj = ShotSlotSchema.parse({
          schemaVersion: 1,
          shotId: s.shotId,
          act: s.act,
          cutIndex: s.cutIndex,
          srcInFrame: s.srcInFrame,
          srcOutFrame: s.srcOutFrame,
          gridFrames: s.gridFrames,
          speedLocked: true,
          guidePasses: s.guidePasses ?? [],
          keys: s.keys ?? [],
          refs: s.refs ?? [],
          prompt: s.prompt ?? '',
          dialogue: s.dialogue,
          voiceStem: s.voiceStem,
          beatSec: s.beatSec,
          beatBar: s.beatBar,
          holdFrames: s.holdFrames ?? 0,
          gateVerdicts: s.gateVerdicts ?? {},
          status: s.status ?? 'planned',
          ownerNote: s.ownerNote,
          riskScore: s.riskScore,
          takes: [],
          selectedTakeId: null,
          extraFields: s.extraFields,
        });
        const newClip = TimelineClipSchema.parse({
          id: clipId,
          trackId: targetTrackId,
          mediaId: null,
          name: `${s.shotId}${s.cutIndex !== undefined ? ` (cut ${s.cutIndex})` : ''}`,
          startSec: s.startSec,
          durationSec: s.durationSec,
          inSec: 0,
          outSec: s.durationSec,
          playbackRate: 1,
          volume: 1,
          muted: false,
          slot: slotObj,
          createdBy: actor,
          updatedBy: actor,
        });
        projectDraft.timeline.clips.push(newClip);
        matchedIds.add(clipId);
        created.push({ clipId, shotId: s.shotId, cutIndex: s.cutIndex });
        diff.push({ action: 'create', clipId, shotId: s.shotId, cutIndex: s.cutIndex });
      }
    }

    return { created, updated, unchanged, diff };
  };

  if (dryRun) {
    const previewDraft = structuredClone(current);
    const plan = computePlan(previewDraft);
    return {
      ok: true,
      dryRun: true,
      created: plan.created.length,
      updated: plan.updated.length,
      unchanged: plan.unchanged.length,
      createdSlots: plan.created,
      updatedSlots: plan.updated,
      unchangedSlots: plan.unchanged,
      diff: plan.diff,
      revision: current.metadata.revision,
    };
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  let plan = null;
  let entry = null;

  const { project } = await projectStore.mutateProject(slug, (draft, cur) => {
    plan = computePlan(draft);
    const changedClipIds = [
      ...plan.created.map((c) => c.clipId),
      ...plan.updated.map((u) => u.clipId),
    ];
    entry = ChangeLogEntrySchema.parse({
      id: `chg_${generateUlid(nowMs)}`,
      revision: cur.metadata.revision + 1,
      at: nowIso,
      actor,
      ops: [{ op: 'slots_import', count: normalizedShots.length }],
      inverseOps: [],
      changedClipIds,
      summary: `Imported EDL shots: ${plan.created.length} created, ${plan.updated.length} updated, ${plan.unchanged.length} unchanged`,
    });
    draft.changeLog = [...(draft.changeLog || []), entry].slice(-200);
  });

  sseHub?.broadcast({
    type: 'ops_applied',
    projectSlug: slug,
    revision: project.metadata.revision,
    actor,
    changedClipIds: entry.changedClipIds,
    entry,
  });

  return {
    ok: true,
    dryRun: false,
    created: plan.created.length,
    updated: plan.updated.length,
    unchanged: plan.unchanged.length,
    createdSlots: plan.created,
    updatedSlots: plan.updated,
    unchangedSlots: plan.unchanged,
    diff: plan.diff,
    revision: project.metadata.revision,
  };
}

const PASS_VERDICT_RE = /^(pass|ok|approved|ready|green|yes|true)\b/i;
const FAIL_VERDICT_RE = /^(fail|reject|block|hold|red|no|false)\b/i;

export function computeShotSlotsQueue(project, studioConfig = null, { includeAll = false } = {}) {
  const configuredGates = [
    ...((studioConfig?.slotGates || []).map((g) => g.id || g.name).filter(Boolean)),
  ];
  const excludedStatuses = new Set(['selected', 'hold', 'rejected']);

  const items = [];
  for (const clip of project.timeline?.clips || []) {
    if (!clip.slot) continue;
    const slot = clip.slot;
    if (!includeAll && excludedStatuses.has(slot.status)) continue;

    const verdicts = slot.gateVerdicts || {};
    const verdictEntries = Object.entries(verdicts);
    let passedGateCount = 0;
    let failedGateCount = 0;

    if (configuredGates.length > 0) {
      for (const gateKey of configuredGates) {
        const v = verdicts[gateKey];
        if (typeof v === 'string') {
          if (FAIL_VERDICT_RE.test(v.trim())) failedGateCount += 1;
          else if (PASS_VERDICT_RE.test(v.trim())) passedGateCount += 1;
        }
      }
      // Also count any extra gate verdicts attached on the slot
      for (const [k, v] of verdictEntries) {
        if (configuredGates.includes(k)) continue;
        if (typeof v === 'string') {
          if (FAIL_VERDICT_RE.test(v.trim())) failedGateCount += 1;
          else if (PASS_VERDICT_RE.test(v.trim())) passedGateCount += 1;
        }
      }
    } else {
      for (const [, v] of verdictEntries) {
        if (typeof v === 'string') {
          if (FAIL_VERDICT_RE.test(v.trim())) failedGateCount += 1;
          else if (PASS_VERDICT_RE.test(v.trim())) passedGateCount += 1;
        }
      }
    }

    const totalConfigured = configuredGates.length > 0 ? configuredGates.length : verdictEntries.length;
    const statusReady = slot.status === 'ready' || slot.status === 'keys_ok';
    const gatesReady =
      failedGateCount === 0 &&
      (totalConfigured > 0
        ? passedGateCount >= totalConfigured
        : statusReady || (slot.keys?.length || 0) > 0);

    const riskScore = Number.isFinite(Number(slot.riskScore)) ? Number(slot.riskScore) : 0;

    items.push({
      clipId: clip.id,
      shotId: slot.shotId,
      act: slot.act ?? null,
      cutIndex: slot.cutIndex ?? null,
      status: slot.status,
      gatesReady,
      passedGateCount,
      failedGateCount,
      gateVerdicts: verdicts,
      riskScore,
      gridFrames: slot.gridFrames,
      startSec: clip.startSec,
      durationSec: clip.durationSec,
      takesCount: (slot.takes || []).length,
      selectedTakeId: slot.selectedTakeId ?? null,
      playback: resolveShotSlotPlayback(clip, project.mediaBin),
    });
  }

  // Order by gate readiness first, then fewest failed gates, then most passed gates, then highest riskScore first!
  items.sort((a, b) => {
    if (a.gatesReady !== b.gatesReady) return a.gatesReady ? -1 : 1;
    if (a.failedGateCount !== b.failedGateCount) return a.failedGateCount - b.failedGateCount;
    if (a.passedGateCount !== b.passedGateCount) return b.passedGateCount - a.passedGateCount;
    if (a.riskScore !== b.riskScore) return b.riskScore - a.riskScore;
    const shotCmp = String(a.shotId).localeCompare(String(b.shotId));
    if (shotCmp !== 0) return shotCmp;
    return Number(a.cutIndex ?? 0) - Number(b.cutIndex ?? 0);
  });

  return items;
}
