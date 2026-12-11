import { z } from 'zod';
import {
  ActorSchema,
  AppLinkFollowSchema,
  AspectFramingSchema,
  AspectRatioSchema,
  BeatGridSchema,
  BlendAlignSchema,
  BlendModeSchema,
  CaptionCueSchema,
  ChangeLogEntrySchema,
  ClayRevealSchema,
  ClipRefSchema,
  ClipStatusSchema,
  ClipTransitionSchema,
  CubicBezierTupleSchema,
  EffectRegionKindSchema,
  FrameRateSchema,
  GenerationGpuSchema,
  GenerationMachineSchema,
  GenerationStatusSchema,
  KeyframeEasingSchema,
  MusicLockSchema,
  OverlayManifestSchema,
  OverlayParamDefSchema,
  ProjectStateSchema,
  RevealDirectionSchema,
  ShotCardSchema,
  ShotSlotGuidePassSchema,
  ShotSlotKeySchema,
  ShotSlotRecipeSchema,
  ShotSlotRefSchema,
  ShotSlotStatusSchema,
  SourceTransportSchema,
  StudioThemeSchema,
  TextClipContentSchema,
  TimelineClipBaseSchema,
  TimelineClipSchema,
} from './schema';

// ============================================================================
// Core 15 Ops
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
  mediaId: z.string().min(1).optional(),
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

// ============================================================================
// Blend Ops
// ============================================================================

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

// ============================================================================
// Unified Between-Lanes Effect Region Ops
// ============================================================================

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

// ============================================================================
// Generations, Refs & Clip Lab Pipeline Ops
// ============================================================================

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

// Internal lossless inverse helper op (also validated)
export const RestoreClipOpSchema = z.object({
  op: z.literal('restore_clip'),
  clip: TimelineClipSchema,
});

export const RemoveMarkerOpSchema = z.object({
  op: z.literal('remove_marker'),
  markerId: z.string().min(1),
});

// ============================================================================
// HTML Overlay Layer & Captions Ops
// ============================================================================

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

// ============================================================================
// Generalized Shot Slots / Placeholders Ops
// ============================================================================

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

export const StudioOpSchema = z.discriminatedUnion('op', [
  // Core 15 + Clip Updates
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
  // HTML Overlay Layer
  AddOverlayOpSchema,
  SetOverlayParamOpSchema,
  UpdateOverlayOpSchema,
  // Shot Slots / Placeholders
  SlotSetOpSchema,
  SlotGateOpSchema,
  SlotStatusOpSchema,
  SlotTakeAddOpSchema,
  SlotTakeSelectOpSchema,
  SlotHoldOpSchema,
  SlotReleaseOpSchema,
  // Blends (4)
  SetBlendModeOpSchema,
  SetOpacityKeysOpSchema,
  SetBlendRegionOpSchema,
  RemoveBlendRegionOpSchema,
  // Unified Effect Regions (4)
  AddEffectRegionOpSchema,
  UpdateEffectRegionOpSchema,
  RemoveEffectRegionOpSchema,
  SetEffectParamOpSchema,
  // Generations, Refs & Clip Lab (14)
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
  // Inverse helpers
  RestoreClipOpSchema,
  RemoveMarkerOpSchema,
]);
export type StudioOp = z.output<typeof StudioOpSchema>;

export const OpsBatchRequestSchema = z.object({
  expectedRevision: z.number().int().nonnegative().optional(),
  actor: ActorSchema.default({ kind: 'agent' }),
  dryRun: z.boolean().optional(),
  ops: z.array(StudioOpSchema).min(1),
});
export type OpsBatchRequest = z.output<typeof OpsBatchRequestSchema>;

export const OpsBatchRefusalSchema = z.object({
  opIndex: z.number().int().nonnegative().optional(),
  op: z.string().optional(),
  code: z.string(),
  status: z.number().int().optional(),
  message: z.string(),
  details: z.unknown().optional(),
});
export type OpsBatchRefusal = z.output<typeof OpsBatchRefusalSchema>;

export const OpsBatchDiffSchema = z.object({
  addedClipIds: z.array(z.string()),
  updatedClipIds: z.array(z.string()),
  removedClipIds: z.array(z.string()),
  changedFields: z.array(z.string()),
});
export type OpsBatchDiff = z.output<typeof OpsBatchDiffSchema>;

export const OpsBatchResponseSchema = z.object({
  ok: z.literal(true),
  revision: z.number().int().nonnegative(),
  previousRevision: z.number().int().nonnegative(),
  diff: OpsBatchDiffSchema,
  appliedOps: z.array(StudioOpSchema),
  entry: ChangeLogEntrySchema,
  project: ProjectStateSchema,
});
export type OpsBatchResponse = z.output<typeof OpsBatchResponseSchema>;

export const RevisionConflictResponseSchema = z.object({
  ok: z.literal(false).optional(),
  error: z.literal('revision_conflict'),
  currentRevision: z.number().int().nonnegative(),
  expectedRevision: z.number().int().nonnegative(),
});
export type RevisionConflictResponse = z.output<typeof RevisionConflictResponseSchema>;

export const STUDIO_OP_NAMES = [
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
] as const;
export type StudioOpName = (typeof STUDIO_OP_NAMES)[number];
