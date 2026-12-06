import {
  z,
} from 'zod';
import {
  GenerationSchema,
  ProjectStateSchema,
  RegionCommentSchema,
  SceneJsonSchema,
} from '../projects.mjs';
import {
  EngineAdapterManifestSchema,
  StudioConfigSchema,
} from '../config.mjs';
import {
  OpsBatchRequestSchema,
} from './schemas.mjs';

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
