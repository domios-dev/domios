import crypto from 'node:crypto';
import {
  ASPECT_RATIO_DIMENSIONS,
  EffectRegionSchema,
  HttpError,
  generateUlid,
  getDefaultEffectDeclaredParams,
  validateOverlayParamValue,
} from '../projects.mjs';
import {
  roundSec,
  assertNoSecretsInOpPayload,
  findClip,
  formatOverlayParamValueForSummary,
  getTrackLaneLabel,
  buildDefaultEffectLabel,
  applyPipTransformToClip,
  syncLegacyFromEffectRegion,
  upsertSyncedEffectRegion,
} from './support.mjs';

export async function applyTimelineEffectsOp(draft, op, options, result) {
  const { actor, nowIso } = options;
  const { inverseOps, updatedClipIds, changedFields } = result;
  switch (op.op) {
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
      result.customSummary = `Set Picture-in-Picture (${op.corner.toUpperCase()} ${op.size}%) on "${clip.name}"`;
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
        result.customSummary = `Added Diagonal reveal (${durLabel}) between ${upperLane} and ${lowerLane}`;
      } else if (region.kind === 'pip') {
        result.customSummary = `Added Picture-in-Picture (${String(resolvedParams.corner || 'br').toUpperCase()}, ${resolvedParams.size ?? 25}%) between ${upperLane} and ${lowerLane}`;
      } else {
        result.customSummary = `Added ${label} (${durLabel}) between ${upperLane} and ${lowerLane}`;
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
      result.customSummary = `Updated ${updatedRegion.label}`;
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
      result.customSummary = `Removed ${removed.label}`;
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
      result.customSummary = `Set ${paramDef.label} to ${formatOverlayParamValueForSummary(check.value)} on ${region.label}`;
      break;
    }


  }
}
