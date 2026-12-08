import crypto from 'node:crypto';
import {
  CompositingKeyframeSchema,
  HttpError,
  LayerMaskSchema,
} from '../projects.mjs';
import {
  createDefaultLayerTransform,
  expandCompositingPreset,
  isValidCompositingProperty,
  normalizeLayerMask,
  normalizeLayerTransform,
  parseMaskPropertyPath,
  resolveBeatTimeSec,
} from '../../src/shared/compositing-core.mjs';
import {
  roundSec,
  findClip,
  applyLayerTransformToClip,
  assertValidCompositingKeyframeValue,
} from './support.mjs';

export async function applyLayerOp(draft, op, options, result) {
  const { actor } = options;
  const { inverseOps, updatedClipIds, changedFields } = result;
  switch (op.op) {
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
      result.customSummary = `Updated layer transform on "${clip.name}" (pos=${applied.position.x.toFixed(2)},${applied.position.y.toFixed(2)} scale=${applied.scale.x.toFixed(2)}x${applied.scale.y.toFixed(2)} rot=${applied.rotation}deg opacity=${applied.opacity} blend=${applied.blendMode})`;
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
      result.customSummary = `Added ${validated.shape} mask '${validated.id}' (${validated.mode}) to "${clip.name}"`;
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
      result.customSummary = `Updated mask #${targetIdx} ('${validated.id}') on "${clip.name}"`;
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
      result.customSummary = `Removed mask '${removed.id}' (#${targetIdx}) from "${clip.name}"`;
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
      result.customSummary = `Set keyframe ${nextKf.property}=${nextKf.value} at ${nextKf.timeSec.toFixed(3)}s (${nextKf.easing}) on "${clip.name}"`;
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
        result.customSummary = `Removed ${existing.length - remaining.length} keyframe(s) for ${op.property} on "${clip.name}"`;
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
      result.customSummary = `Removed keyframe ${removed.property}@${removed.timeSec.toFixed(3)}s from "${clip.name}"`;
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
      result.customSummary = `Applied preset '${op.preset}' to ${targetClips.map((c) => `"${c.name}"`).join(', ')}`;
      break;
    }
  }
}
