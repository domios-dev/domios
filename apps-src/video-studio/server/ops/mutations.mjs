
import { applyClipAndAudioOp } from './mutate-clips.mjs';
import { applyTimelineEffectsOp } from './mutate-effects.mjs';
import { applyGenerationAndMusicOp } from './mutate-generation.mjs';
import { applyImportAndSlotOp } from './mutate-slots.mjs';
import { applyLayerOp } from './mutate-layers.mjs';

const OP_HANDLERS = new Map([
  ['add_clip', applyClipAndAudioOp],
  ['move_clip', applyClipAndAudioOp],
  ['trim_clip', applyClipAndAudioOp],
  ['update_clip', applyClipAndAudioOp],
  ['set_speed', applyClipAndAudioOp],
  ['split_clip', applyClipAndAudioOp],
  ['remove_clip', applyClipAndAudioOp],
  ['swap_clips', applyClipAndAudioOp],
  ['set_transition', applyClipAndAudioOp],
  ['set_volume', applyClipAndAudioOp],
  ['set_duck', applyClipAndAudioOp],
  ['link_audio', applyClipAndAudioOp],
  ['relink_audio', applyClipAndAudioOp],
  ['set_audio_follow', applyClipAndAudioOp],
  ['set_pip', applyTimelineEffectsOp],
  ['set_scene_params', applyTimelineEffectsOp],
  ['replace_scene', applyTimelineEffectsOp],
  ['add_captions', applyTimelineEffectsOp],
  ['edit_caption', applyTimelineEffectsOp],
  ['set_format', applyTimelineEffectsOp],
  ['add_marker', applyTimelineEffectsOp],
  ['remove_marker', applyTimelineEffectsOp],
  ['resolve_note', applyTimelineEffectsOp],
  ['set_blend_mode', applyTimelineEffectsOp],
  ['set_opacity_keys', applyTimelineEffectsOp],
  ['set_blend_region', applyTimelineEffectsOp],
  ['remove_blend_region', applyTimelineEffectsOp],
  ['add_effect_region', applyTimelineEffectsOp],
  ['update_effect_region', applyTimelineEffectsOp],
  ['remove_effect_region', applyTimelineEffectsOp],
  ['set_effect_param', applyTimelineEffectsOp],
  ['add_generation', applyGenerationAndMusicOp],
  ['update_generation', applyGenerationAndMusicOp],
  ['complete_generation', applyGenerationAndMusicOp],
  ['fail_generation', applyGenerationAndMusicOp],
  ['attach_ref', applyGenerationAndMusicOp],
  ['remove_ref', applyGenerationAndMusicOp],
  ['set_music_lock', applyGenerationAndMusicOp],
  ['set_drop', applyGenerationAndMusicOp],
  ['set_active_take', applyGenerationAndMusicOp],
  ['set_framing', applyGenerationAndMusicOp],
  ['set_beat_grid', applyGenerationAndMusicOp],
  ['set_reveal', applyGenerationAndMusicOp],
  ['set_shot_card', applyGenerationAndMusicOp],
  ['queue_add', applyGenerationAndMusicOp],
  ['queue_remove', applyGenerationAndMusicOp],
  ['queue_reorder', applyGenerationAndMusicOp],
  ['import_run', applyImportAndSlotOp],
  ['restore_clip', applyImportAndSlotOp],
  ['import_captions', applyImportAndSlotOp],
  ['retime_caption', applyImportAndSlotOp],
  ['add_overlay', applyImportAndSlotOp],
  ['set_overlay_param', applyImportAndSlotOp],
  ['update_overlay', applyImportAndSlotOp],
  ['slot_set', applyImportAndSlotOp],
  ['slot_gate', applyImportAndSlotOp],
  ['slot_status', applyImportAndSlotOp],
  ['slot_take_add', applyImportAndSlotOp],
  ['slot_take_select', applyImportAndSlotOp],
  ['slot_hold', applyImportAndSlotOp],
  ['slot_release', applyImportAndSlotOp],
  ['set_clip_transform', applyLayerOp],
  ['add_clip_mask', applyLayerOp],
  ['update_clip_mask', applyLayerOp],
  ['remove_clip_mask', applyLayerOp],
  ['set_clip_keyframe', applyLayerOp],
  ['remove_clip_keyframe', applyLayerOp],
  ['apply_compositing_preset', applyLayerOp],
]);

export async function applySingleOp(
  draft,
  op,
  { actor, nowIso, nowMs, workspaceDir, projectDir, libraries = [], musicLockFileName = 'music.lock', internalUndo = false },
) {
  const result = {
    inverseOps: [],
    addedClipIds: [],
    updatedClipIds: [],
    removedClipIds: [],
    changedFields: [],
    musicLockTouched: false,
    customSummary: null,
  };
  const handler = OP_HANDLERS.get(op.op);
  if (handler) {
    await handler(draft, op, { actor, nowIso, nowMs, workspaceDir, projectDir, libraries, musicLockFileName, internalUndo }, result);
  }
  return result;
}
