import fs from 'node:fs/promises';
import path from 'node:path';
import {
  z,
} from 'zod';
import {
  BlendAlignSchema,
  BlendModeSchema,
  ClayRevealSchema,
  EffectRegionSchema,
  HttpError,
  KeyframeEasingSchema,
  LayerTransformSchema,
  resolveContainedPath,
} from '../projects.mjs';
import {
  parseMaskPropertyPath,
} from '../../src/shared/compositing-core.mjs';
import {
  validateSecretHygiene,
} from '../config.mjs';

export const OWNER_CUT_LOCK_MS = 10_000;

export const CUT_TOUCHING_OPS = new Set([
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

export function roundSec(n) {
  return Math.round(Number(n) * 1_000_000) / 1_000_000;
}

export function formatTrackNotFoundError(draft, trackId) {
  const available = (draft.timeline?.tracks || []).map((t) => `${t.id} (${t.kind})`).join(', ');
  return new HttpError(
    400,
    `Track '${trackId}' not found. Available tracks: ${available || 'none'}`,
    'track_not_found',
    { trackId, availableTracks: (draft.timeline?.tracks || []).map((t) => t.id) },
  );
}

export function formatZodIssuesSummary(zodError) {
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

export async function assertContainedWorkspaceRelPath(rawPath, { workspaceDir, projectDir = null, fieldName = 'path', allowProject = true }) {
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

export function assertNoSecretsInOpPayload(value, fieldName) {
  if (value === undefined || value === null) return;
  const errors = validateSecretHygiene(value, [fieldName]);
  if (errors.length > 0) {
    throw new HttpError(400, errors[0].message, 'secret_not_allowed', { errors });
  }
}

export function assertNotStaleVersion(draft, { targetClip = null, clipId = null, name = null, version, newestPassedVersion: explicitNewest }) {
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

export function pruneOwnerCutTimestamps(draft, nowMs) {
  if (!draft.ownerCutTimestamps || typeof draft.ownerCutTimestamps !== 'object') return;
  const pruned = {};
  for (const [cid, ts] of Object.entries(draft.ownerCutTimestamps)) {
    if (typeof ts === 'number' && nowMs - ts <= OWNER_CUT_LOCK_MS) {
      pruned[cid] = ts;
    }
  }
  draft.ownerCutTimestamps = pruned;
}

export function assertPinnedOriginalRefPreserved(existingClip, replacementClip) {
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

export function findClip(draft, clipId) {
  const idx = draft.timeline.clips.findIndex((c) => c.id === clipId);
  if (idx < 0) {
    throw new HttpError(404, `Clip '${clipId}' not found`, 'clip_not_found');
  }
  return { idx, clip: draft.timeline.clips[idx] };
}

export function findSlotClip(draft, { clipId, shotId }) {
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

export function assertSlotSpeedLock(clip, { playbackRate, nextDuration, nextIn, nextOut, opName = 'op' } = {}) {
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

export function formatOverlayParamValueForSummary(val) {
  if (val && typeof val === 'object') {
    if ('x' in val && 'y' in val) {
      return `(${val.x}, ${val.y})`;
    }
    return JSON.stringify(val);
  }
  return String(val);
}

export function findGenerationClip(draft, { clipId, generationId }) {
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

export function resolveTargetClipIdsForCutCheck(draft, op) {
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

export function assertOwnerCutNotRecentlyEdited(draft, actor, ops, nowMs) {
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

export async function readOptionalJson(filePath) {
  try {
    const text = await fs.readFile(filePath, 'utf8');
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export async function readOptionalText(filePath) {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

export async function fileExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export const PLAIN_OP_LABELS = Object.freeze({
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

export function summarizeOps(ops, actor) {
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

export function getTrackLaneLabel(draft, trackId) {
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

export function buildDefaultEffectLabel(kind, params = {}) {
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

export function applyPipTransformToClip(draft, clip, { corner = 'br', size = 25, insetPx = 8, radiusPx = undefined } = {}) {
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

export function applyLayerTransformToClip(draft, clip, nextLayerTransform) {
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

export function assertValidCompositingKeyframeValue(property, value) {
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

export function syncLegacyFromEffectRegion(draft, region, actor) {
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

export function upsertSyncedEffectRegion(draft, regionInput) {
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

export function syncQueuePositions(draft) {
  if (!Array.isArray(draft.generationQueue)) return;
  draft.generationQueue.forEach((id, idx) => {
    const clip = draft.timeline.clips.find((c) => c.id === id || c.generation?.id === id);
    if (clip?.generation) {
      clip.generation.queuePosition = idx;
    }
  });
}

export function parseVersionNumber(raw) {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) return raw;
  if (typeof raw === 'string') {
    const m = raw.trim().match(/^v?(\d+)$/i);
    if (m) return Number(m[1]);
  }
  return undefined;
}

export function isPassVerdict(verdict) {
  return typeof verdict === 'string' && /^pass\b/i.test(verdict.trim());
}

export function normalizeRevealInput(op) {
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

export function computeDuckingKeyframesForClip(clip, speechIntervals, duckDb = -12) {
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
