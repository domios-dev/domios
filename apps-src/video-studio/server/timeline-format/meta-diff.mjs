import { BlendModeSchema, ShotSlotStatusSchema, validateOverlayParamValue } from '../projects.mjs';
import { normalizeLayerMask, normalizeLayerTransform, parseMaskPropertyPath, resolveBeatTimeSec } from '../../src/shared/compositing-core.mjs';
import { COMP_EPS, READONLY_META_KEYS, roundSec } from './common.mjs';
import { parseXfMetaEntry, parseMaskMetaEntry, parseKeyMetaEntry, easingsEqual, masksEqual, buildMaskPatch } from './parse-meta.mjs';
import { coerceParamString, getLiveReadonlyMetaValue } from './plan-support.mjs';

export function diffMetadata({ actor, fps, aspect, fail, ast, ops, elemIndex, mediaById, solvedClips, project, options }) {
  for (const [metaId, entries] of ast.metaBlocks.entries()) {
    // Check if caption cue
    if (elemIndex.cueById.has(metaId)) {
      const { cue, captionTrackId } = elemIndex.cueById.get(metaId);
      for (const me of entries) {
        if (me.key === 'caption.text') {
          let nextText = me.value;
          if (nextText.startsWith('"') && nextText.endsWith('"')) {
            try {
              nextText = JSON.parse(nextText);
            } catch {
              nextText = nextText.slice(1, -1);
            }
          }
          if (!nextText.trim()) {
            return fail({
              line: me.line,
              column: me.column,
              elementId: metaId,
              rule: 'caption_empty',
              status: 400,
              message: `Caption "${metaId}" text cannot be empty.`,
            });
          }
          if (nextText !== cue.text) {
            ops.push({
              op: 'edit_caption',
              trackId: captionTrackId,
              cueId: cue.id,
              text: nextText,
            });
          }
        }
      }
      continue;
    }

    const clip = elemIndex.findClip(metaId);
    if (!clip) {
      return fail({
        line: entries[0]?.line || 1,
        column: entries[0]?.column || 3,
        elementId: metaId,
        rule: 'unknown_id',
        status: 404,
        message: `Element "${metaId}" in meta block not found in project.`,
      });
    }

    const slotSetPatch = {};
    let hasSlotSetPatch = false;
    const slotExtraPatch = {};
    let hasSlotExtraPatch = false;
    const parsedRefByRole = new Map();
    let sawAnyRefLine = false;
    let sawOwnerNoteLine = false;
    let parsedOwnerNoteEntry = null;
    let requestedTakeSelect = null;
    let requestedStatus = null;
    const parsedXf = {};
    let sawAnyXfLine = false;
    const parsedMasksByIndex = new Map();
    let sawAnyMaskLine = false;
    const parsedKfsByProp = new Map();
    let sawAnyKeyLine = false;
    const hasUnfilteredFullMarker = entries.some(
      (e) => e.key === 'src' || e.key === 'slot.src' || e.key === 'overlay.id',
    );

    for (const me of entries) {
      const { key, value, line, column } = me;

      // Mandatory GO Amendment: owner.note strictly READ-ONLY for agents -> HTTP 403 owner_field / readonly_field
      if (key === 'owner.note') {
        sawOwnerNoteLine = true;
        parsedOwnerNoteEntry = me;
        const liveNote = clip.slot?.ownerNote ?? '';
        if (value !== liveNote) {
          if (actor.kind !== 'owner') {
            return fail({
              line,
              column,
              elementId: metaId,
              rule: 'readonly_field',
              code: 'owner_field',
              status: 403,
              message: `Field "owner.note" is read-only for agents; only the owner may modify owner.note.`,
            });
          }
          if (clip.slot) {
            slotSetPatch.ownerNote = value;
            hasSlotSetPatch = true;
          }
        }
        continue;
      }

      // General read-only fields check
      if (READONLY_META_KEYS.has(key) || key.startsWith('gen.')) {
        const liveVal = getLiveReadonlyMetaValue(clip, key, mediaById);
        if (liveVal !== null && value !== liveVal) {
          return fail({
            line,
            column,
            elementId: metaId,
            rule: 'readonly_field',
            status: 400,
            message: `Field "${key}" is read-only (live value "${liveVal}", got "${value}").`,
          });
        }
        continue;
      }

      // Shot slot writable fields
      if (key === 'slot.src') {
        // Already handled during constraint solving!
        continue;
      }
      if (key === 'slot.status' && clip.slot) {
        if (!ShotSlotStatusSchema.safeParse(value).success) {
          return fail({
            line,
            column,
            elementId: metaId,
            rule: 'invalid_param_value',
            status: 400,
            message: `Invalid slot.status "${value}".`,
          });
        }
        if (value !== clip.slot.status) {
          if (clip.slot.status === 'hold' && value === 'selected') {
            return fail({
              line,
              column,
              elementId: metaId,
              rule: 'slot_on_hold',
              status: 409,
              message: `Shot slot "${metaId}" is on HOLD; release HOLD before finalizing.`,
            });
          }
          requestedStatus = value;
        }
        continue;
      }
      if (key === 'take.selected' && clip.slot) {
        if (value !== (clip.slot.selectedTakeId || '')) {
          if (clip.slot.status === 'hold') {
            return fail({
              line,
              column,
              elementId: metaId,
              rule: 'slot_on_hold',
              status: 409,
              message: `Shot slot "${metaId}" is on HOLD; release HOLD before selecting take "${value}".`,
            });
          }
          const exists = (clip.slot.takes || []).some((t) => t.id === value);
          if (!exists) {
            return fail({
              line,
              column,
              elementId: metaId,
              rule: 'unknown_take',
              status: 404,
              message: `Take "${value}" not found on shot slot "${metaId}".`,
            });
          }
          requestedTakeSelect = value;
        }
        continue;
      }
      if (key === 'slot.prompt' && clip.slot) {
        if (value !== (clip.slot.prompt || '')) {
          slotSetPatch.prompt = value;
          hasSlotSetPatch = true;
        }
        continue;
      }
      if (key === 'slot.dialogue' && clip.slot) {
        if (value !== (clip.slot.dialogue || '')) {
          slotSetPatch.dialogue = value;
          hasSlotSetPatch = true;
        }
        continue;
      }
      if (key === 'slot.act' && clip.slot) {
        if (value !== (clip.slot.act || '')) {
          slotSetPatch.act = value;
          hasSlotSetPatch = true;
        }
        continue;
      }
      if (key === 'slot.voice_stem' && clip.slot) {
        if (value !== (clip.slot.voiceStem || '')) {
          slotSetPatch.voiceStem = value;
          hasSlotSetPatch = true;
        }
        continue;
      }
      if (key === 'slot.hold_frames' && clip.slot) {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 0) {
          return fail({
            line,
            column,
            elementId: metaId,
            rule: 'invalid_param_value',
            status: 400,
            message: `Invalid slot.hold_frames "${value}".`,
          });
        }
        if (n !== (clip.slot.holdFrames ?? 0)) {
          slotSetPatch.holdFrames = n;
          hasSlotSetPatch = true;
        }
        continue;
      }
      if (key === 'beat.bar' && clip.slot) {
        const n = Number(value);
        if (!Number.isFinite(n)) {
          return fail({
            line,
            column,
            elementId: metaId,
            rule: 'invalid_param_value',
            status: 400,
            message: `Invalid beat.bar "${value}".`,
          });
        }
        if (n !== clip.slot.beatBar) {
          slotSetPatch.beatBar = n;
          hasSlotSetPatch = true;
        }
        continue;
      }
      if (key === 'beat.sec' && clip.slot) {
        const n = Number(value);
        if (!Number.isFinite(n)) {
          return fail({
            line,
            column,
            elementId: metaId,
            rule: 'invalid_param_value',
            status: 400,
            message: `Invalid beat.sec "${value}".`,
          });
        }
        if (n !== clip.slot.beatSec) {
          slotSetPatch.beatSec = n;
          hasSlotSetPatch = true;
        }
        continue;
      }

      // Gate verdicts: gate.<gateId>
      if (key.startsWith('gate.') && clip.slot) {
        const gateId = key.slice('gate.'.length);
        const liveVerdict = clip.slot.gateVerdicts?.[gateId];
        if (value !== liveVerdict) {
          ops.push({
            op: 'slot_gate',
            clipId: clip.id,
            gate: gateId,
            verdict: value,
          });
        }
        continue;
      }

      // Refs: ref.<role>
      if (key.startsWith('ref.')) {
        sawAnyRefLine = true;
        const role = key.slice('ref.'.length);
        const cleanPath = value
          .replace(/\s*\[pinned\]\s*/gi, ' ')
          .replace(/\s*\(src=[^)]*\)\s*/gi, ' ')
          .trim();
        parsedRefByRole.set(role, { path: cleanPath, line, column });
        continue;
      }

      // Overlay params: overlay.param.<k>
      if (key.startsWith('overlay.param.')) {
        if (!clip.overlay) {
          return fail({
            line,
            column,
            elementId: metaId,
            rule: 'invalid_param_value',
            status: 400,
            message: `Clip "${metaId}" is not an HTML overlay clip.`,
          });
        }
        const pKey = key.slice('overlay.param.'.length);
        const def = (clip.overlay.manifest?.params || []).find((d) => d.key === pKey);
        if (!def) {
          return fail({
            line,
            column,
            elementId: metaId,
            rule: 'invalid_param_value',
            status: 400,
            message: `Unknown overlay param "${pKey}" on "${metaId}".`,
          });
        }
        const coerced = coerceParamString(value, def);
        const check = validateOverlayParamValue(def, coerced, { aspect });
        if (!check.ok) {
          return fail({
            line,
            column,
            elementId: metaId,
            rule: 'invalid_param_value',
            status: 400,
            message: check.error,
          });
        }
        const liveParamVal =
          clip.overlay.params && Object.prototype.hasOwnProperty.call(clip.overlay.params, pKey)
            ? clip.overlay.params[pKey]
            : def.default;
        if (JSON.stringify(check.value) !== JSON.stringify(liveParamVal)) {
          ops.push({
            op: 'set_overlay_param',
            clipId: clip.id,
            key: pKey,
            value: check.value,
          });
        }
        continue;
      }

      // Linked audio follow
      if (key === 'link.follow' && clip.appLink) {
        if (value !== 'latest' && value !== 'pinned') {
          return fail({
            line,
            column,
            elementId: metaId,
            rule: 'invalid_param_value',
            status: 400,
            message: `Invalid link.follow "${value}" (expected "latest" or "pinned").`,
          });
        }
        if (value !== clip.appLink.follow) {
          ops.push({
            op: 'set_audio_follow',
            clipId: clip.id,
            follow: value,
          });
        }
        continue;
      }

      // Blend mode
      if (key === 'blend.mode') {
        if (!BlendModeSchema.safeParse(value).success) {
          return fail({
            line,
            column,
            elementId: metaId,
            rule: 'invalid_param_value',
            status: 400,
            message: `Invalid blend.mode "${value}".`,
          });
        }
        if (value !== clip.blendMode) {
          ops.push({
            op: 'set_blend_mode',
            clipId: clip.id,
            blendMode: value,
          });
        }
        continue;
      }

      // Generalized compositing: xf.*, mask.<n>.*, key.<prop>
      if (key.startsWith('xf.')) {
        sawAnyXfLine = true;
        const parsedXfEntry = parseXfMetaEntry(key, value, { line, column, elementId: metaId });
        if (parsedXfEntry.error) return fail(parsedXfEntry.error);
        parsedXf[parsedXfEntry.field] = parsedXfEntry.value;
        continue;
      }

      if (key.startsWith('mask.')) {
        sawAnyMaskLine = true;
        const parsedMaskEntry = parseMaskMetaEntry(key, value, { line, column, elementId: metaId });
        if (parsedMaskEntry.error) return fail(parsedMaskEntry.error);
        const rec = parsedMasksByIndex.get(parsedMaskEntry.index) || {
          fields: {},
          line,
          column,
          hasBezierHandles: false,
        };
        if (parsedMaskEntry.field === 'center') {
          rec.fields.centerX = parsedMaskEntry.value.centerX;
          rec.fields.centerY = parsedMaskEntry.value.centerY;
        } else {
          rec.fields[parsedMaskEntry.field] = parsedMaskEntry.value;
        }
        if (parsedMaskEntry.hasBezierHandles) {
          rec.hasBezierHandles = true;
        }
        parsedMasksByIndex.set(parsedMaskEntry.index, rec);
        continue;
      }

      if (key.startsWith('key.')) {
        sawAnyKeyLine = true;
        const parsedKeyEntry = parseKeyMetaEntry(key, value, { line, column, elementId: metaId });
        if (parsedKeyEntry.error) return fail(parsedKeyEntry.error);
        const arr = parsedKfsByProp.get(parsedKeyEntry.property) || [];
        arr.push({ ...parsedKeyEntry, line, column });
        parsedKfsByProp.set(parsedKeyEntry.property, arr);
        continue;
      }

      // Extensible namespaced metadata (e.g. music.chord: Am, music.bar: 9)
      if (clip.slot && key.includes('.')) {
        const liveExtra = clip.slot.extraFields?.[key];
        if (String(liveExtra ?? '') !== value) {
          slotExtraPatch[key] = value;
          hasSlotExtraPatch = true;
        }
      }
    }

    // Check if agent deleted an existing owner.note in a full slot meta block!
    if (
      !sawOwnerNoteLine &&
      clip.slot?.ownerNote &&
      actor.kind !== 'owner' &&
      ((entries.some((e) => e.key === 'slot.src') && entries.some((e) => e.key === 'slot.status')) ||
        options.strictFullBlock)
    ) {
      return fail({
        line: entries[0]?.line || 1,
        column: entries[0]?.column || 3,
        elementId: metaId,
        rule: 'readonly_field',
        code: 'owner_field',
        status: 403,
        message: `Field "owner.note" is read-only for agents and cannot be removed.`,
      });
    }

    // Check pinned original_reference immutability & diff refs!
    if (sawAnyRefLine) {
      const liveClipRefs = [...(clip.refs || clip.generation?.refs || [])];
      const liveSlotRefs = [...(clip.slot?.refs || [])];
      const liveOrigClip = liveClipRefs.find(
        (r) => r.role === 'original_reference' && r.pinned !== false,
      );
      const liveOrigSlot = liveSlotRefs.find(
        (r) => r.role === 'original_reference' && r.pinned !== false,
      );
      const liveOrig = liveOrigClip || liveOrigSlot;

      if (liveOrig) {
        const parsedOrig = parsedRefByRole.get('original_reference');
        if (!parsedOrig) {
          return fail({
            line: entries[0]?.line || 1,
            column: entries[0]?.column || 5,
            elementId: metaId,
            rule: 'original_reference_pinned',
            status: 403,
            message: `Pinned original_reference ("${liveOrig.path}") cannot be removed.`,
          });
        }
        if (parsedOrig.path !== liveOrig.path) {
          return fail({
            line: parsedOrig.line,
            column: parsedOrig.column,
            elementId: metaId,
            rule: 'original_reference_pinned',
            status: 403,
            message: `Pinned original_reference ("${liveOrig.path}") cannot be replaced with "${parsedOrig.path}".`,
          });
        }
      }

      // Apply non-pinned ref changes
      let nextSlotRefs = clip.slot ? structuredClone(liveSlotRefs) : null;
      let slotRefsChanged = false;

      for (const [role, info] of parsedRefByRole.entries()) {
        if (role.startsWith('kf-') && clip.slot?.keys?.some((k) => `kf-${k.id}` === role)) {
          continue;
        }
        if (clip.slot) {
          const idxSlot = nextSlotRefs.findIndex((r) => r.role === role);
          const idxClip = liveClipRefs.findIndex((r) => r.role === role);
          if (idxSlot >= 0) {
            if (nextSlotRefs[idxSlot].path !== info.path) {
              nextSlotRefs[idxSlot].path = info.path;
              slotRefsChanged = true;
            }
          } else if (idxClip >= 0) {
            if (liveClipRefs[idxClip].path !== info.path) {
              ops.push({
                op: 'attach_ref',
                clipId: clip.id,
                ref: { ...liveClipRefs[idxClip], path: info.path },
              });
            }
          } else {
            nextSlotRefs.push({
              role,
              category: 'canon',
              label: role,
              path: info.path,
            });
            slotRefsChanged = true;
          }
        } else {
          const idxClip = liveClipRefs.findIndex((r) => r.role === role);
          if (idxClip >= 0) {
            if (liveClipRefs[idxClip].path !== info.path) {
              ops.push({
                op: 'attach_ref',
                clipId: clip.id,
                ref: { ...liveClipRefs[idxClip], path: info.path },
              });
            }
          } else {
            ops.push({
              op: 'attach_ref',
              clipId: clip.id,
              ref: { role, path: info.path },
            });
          }
        }
      }

      if (slotRefsChanged && nextSlotRefs) {
        slotSetPatch.refs = nextSlotRefs;
        hasSlotSetPatch = true;
      }
    }

    if (hasSlotExtraPatch) {
      slotSetPatch.extraFields = slotExtraPatch;
      hasSlotSetPatch = true;
    }
    if (hasSlotSetPatch && clip.slot) {
      ops.push({ op: 'slot_set', clipId: clip.id, ...slotSetPatch });
    }
    if (requestedStatus) {
      ops.push({ op: 'slot_status', clipId: clip.id, status: requestedStatus });
    }
    if (requestedTakeSelect) {
      ops.push({ op: 'slot_take_select', clipId: clip.id, takeId: requestedTakeSelect });
    }

    // 6b. Diff Generalized Layer Compositing (xf.*, mask.<n>.*, key.<prop>)
    const canvasW = project?.metadata?.canvas?.width || 1920;
    const canvasH = project?.metadata?.canvas?.height || 1080;
    const effectiveClipStartSec = solvedClips.get(clip.id)?.startSec ?? clip.startSec;

    if (sawAnyXfLine) {
      const liveXf = normalizeLayerTransform(clip.transform, clip, {
        canvasWidth: canvasW,
        canvasHeight: canvasH,
      });
      const xfPatch = {};
      if (
        parsedXf.position &&
        (Math.abs(parsedXf.position.x - liveXf.position.x) > COMP_EPS ||
          Math.abs(parsedXf.position.y - liveXf.position.y) > COMP_EPS)
      ) {
        xfPatch.position = parsedXf.position;
      }
      if (
        parsedXf.scale &&
        (Math.abs(parsedXf.scale.x - liveXf.scale.x) > COMP_EPS ||
          Math.abs(parsedXf.scale.y - liveXf.scale.y) > COMP_EPS)
      ) {
        xfPatch.scale = parsedXf.scale;
      }
      if (
        parsedXf.rotation !== undefined &&
        Math.abs(parsedXf.rotation - liveXf.rotation) > COMP_EPS
      ) {
        xfPatch.rotation = parsedXf.rotation;
      }
      if (
        parsedXf.anchor &&
        (Math.abs(parsedXf.anchor.x - liveXf.anchor.x) > COMP_EPS ||
          Math.abs(parsedXf.anchor.y - liveXf.anchor.y) > COMP_EPS)
      ) {
        xfPatch.anchor = parsedXf.anchor;
      }
      if (
        parsedXf.crop &&
        (Math.abs(parsedXf.crop.top - liveXf.crop.top) > COMP_EPS ||
          Math.abs(parsedXf.crop.right - liveXf.crop.right) > COMP_EPS ||
          Math.abs(parsedXf.crop.bottom - liveXf.crop.bottom) > COMP_EPS ||
          Math.abs(parsedXf.crop.left - liveXf.crop.left) > COMP_EPS)
      ) {
        xfPatch.crop = parsedXf.crop;
      }
      if (
        parsedXf.opacity !== undefined &&
        Math.abs(parsedXf.opacity - liveXf.opacity) > COMP_EPS
      ) {
        xfPatch.opacity = parsedXf.opacity;
      }
      if (parsedXf.blendMode !== undefined && parsedXf.blendMode !== liveXf.blendMode) {
        xfPatch.blendMode = parsedXf.blendMode;
      }
      if (Object.keys(xfPatch).length > 0) {
        ops.push({
          op: 'set_clip_transform',
          clipId: clip.id,
          transform: xfPatch,
        });
      }
    }

    const liveMasks = (clip.masks || []).map((m, idx) => normalizeLayerMask(m, idx));
    const removedMaskIndices = new Set();

    if (sawAnyMaskLine || (hasUnfilteredFullMarker && liveMasks.length > 0)) {
      const parsedIndices = [...parsedMasksByIndex.keys()].sort((a, b) => a - b);
      const allParsedHaveShape =
        parsedIndices.length > 0 &&
        parsedIndices.every((idx) => parsedMasksByIndex.get(idx).fields.shape !== undefined);

      // Validate additions & cross-field rules before emitting ops
      let expectedNextNewIdx = liveMasks.length;
      for (const idx of parsedIndices) {
        const rec = parsedMasksByIndex.get(idx);
        const effShape =
          rec.fields.shape ?? (idx < liveMasks.length ? liveMasks[idx].shape : undefined);
        if (idx >= liveMasks.length) {
          if (!rec.fields.shape) {
            return fail({
              line: rec.line,
              column: rec.column,
              elementId: metaId,
              rule: 'invalid_mask_shape',
              status: 400,
              message: `New mask #${idx} on "${metaId}" requires "mask.${idx}.shape".`,
            });
          }
          if (idx !== expectedNextNewIdx) {
            return fail({
              line: rec.line,
              column: rec.column,
              elementId: metaId,
              rule: 'invalid_mask_shape',
              status: 400,
              message: `Mask index #${idx} on "${metaId}" is non-contiguous (expected #${expectedNextNewIdx}).`,
            });
          }
          expectedNextNewIdx += 1;
        }
        if (effShape === 'polygon' && rec.hasBezierHandles) {
          return fail({
            line: rec.line,
            column: rec.column,
            elementId: metaId,
            rule: 'invalid_mask_shape',
            status: 400,
            message: `Mask #${idx} shape "polygon" expects 2D "x,y" points, not 6-value bezier handles.`,
          });
        }
      }

      // First: update existing masks and add new masks
      for (const idx of parsedIndices) {
        const rec = parsedMasksByIndex.get(idx);
        const f = rec.fields;
        if (idx < liveMasks.length) {
          const live = liveMasks[idx];
          const isFullMaskSpec = f.shape !== undefined;
          const shapeChanged = isFullMaskSpec && f.shape !== live.shape;
          let candidateRaw;
          if (shapeChanged) {
            candidateRaw = { id: live.id, ...f };
          } else if (isFullMaskSpec) {
            // In a full mask block (with shape), omitted optional flags default back to false/0
            candidateRaw = {
              ...live,
              invert: false,
              expansion: 0,
              ...(live.shape === 'rect' || live.shape === 'ellipse' ? { rotation: 0 } : {}),
              ...f,
              id: f.id ?? live.id,
            };
          } else {
            candidateRaw = { ...live, ...f, id: f.id ?? live.id };
          }
          const nextMask = normalizeLayerMask(candidateRaw, idx);
          if (!masksEqual(nextMask, live)) {
            ops.push({
              op: 'update_clip_mask',
              clipId: clip.id,
              index: idx,
              patch: buildMaskPatch(nextMask),
            });
          }
        } else {
          const nextMask = normalizeLayerMask(f, idx);
          const maskPayload = buildMaskPatch(nextMask);
          if (f.id) maskPayload.id = f.id;
          ops.push({
            op: 'add_clip_mask',
            clipId: clip.id,
            mask: maskPayload,
          });
        }
      }

      // Remove omitted masks (only in full unfiltered block or when all remaining masks are full declarations)
      if (hasUnfilteredFullMarker || allParsedHaveShape) {
        for (let idx = liveMasks.length - 1; idx >= 0; idx--) {
          if (!parsedMasksByIndex.has(idx)) {
            removedMaskIndices.add(idx);
            ops.push({
              op: 'remove_clip_mask',
              clipId: clip.id,
              index: idx,
            });
          }
        }
      }
    }

    const liveCompKfs = Array.isArray(clip.compositingKeyframes) ? clip.compositingKeyframes : [];
    const liveKfsByProp = new Map();
    for (const kf of liveCompKfs) {
      if (!kf || typeof kf.property !== 'string') continue;
      const arr = liveKfsByProp.get(kf.property) || [];
      arr.push(kf);
      liveKfsByProp.set(kf.property, arr);
    }

    if (sawAnyKeyLine || (hasUnfilteredFullMarker && liveCompKfs.length > 0)) {
      for (const [prop, lineEntries] of parsedKfsByProp.entries()) {
        const resolvedPoints = [];
        for (const entry of lineEntries) {
          const isMulti = entry.points.length > 1;
          for (let pi = 0; pi < entry.points.length; pi++) {
            const pt = entry.points[pi];
            let timeSec;
            try {
              timeSec = resolveBeatTimeSec(
                pt.timeStr,
                project?.beatGrid,
                effectiveClipStartSec,
                fps,
              );
            } catch (err) {
              return fail({
                line: entry.line,
                column: entry.column,
                elementId: metaId,
                rule: 'invalid_keyframe',
                status: 400,
                message: err.message,
              });
            }
            resolvedPoints.push({
              timeSec: roundSec(timeSec),
              beatRef: pt.isBeatRef ? pt.timeStr : undefined,
              value: pt.value,
              easing: entry.easing,
              bezier: entry.bezier || undefined,
              isLastOfMultiLine: isMulti && pi === entry.points.length - 1,
            });
          }
        }

        // Deduplicate by timeSec (later entry wins) and sort ascending
        const byTime = [];
        for (const rp of resolvedPoints) {
          const dupIdx = byTime.findIndex((x) => Math.abs(x.timeSec - rp.timeSec) < 1e-3);
          if (dupIdx >= 0) byTime[dupIdx] = rp;
          else byTime.push(rp);
        }
        byTime.sort((a, b) => a.timeSec - b.timeSec);

        const livePropKfs = liveKfsByProp.get(prop) || [];

        // Remove live keyframes for this property that are no longer present
        for (const lk of livePropKfs) {
          const stillPresent = byTime.some((pk) => Math.abs(pk.timeSec - lk.timeSec) < 1e-3);
          if (!stillPresent) {
            ops.push({
              op: 'remove_clip_keyframe',
              clipId: clip.id,
              property: prop,
              timeSec: lk.timeSec,
            });
          }
        }

        // Add or update changed keyframes
        for (const pk of byTime) {
          const lk = livePropKfs.find((x) => Math.abs(x.timeSec - pk.timeSec) < 1e-3);
          const sameValue = lk && Math.abs(lk.value - pk.value) <= COMP_EPS;
          const sameBeatRef = lk && (lk.beatRef || undefined) === (pk.beatRef || undefined);
          const sameEase =
            lk &&
            (easingsEqual(lk, pk) ||
              (pk.isLastOfMultiLine && (lk.easing || 'linear') === 'linear'));
          if (!lk || !sameValue || !sameBeatRef || !sameEase) {
            ops.push({
              op: 'set_clip_keyframe',
              clipId: clip.id,
              property: prop,
              ...(pk.beatRef ? { time: pk.beatRef, beatRef: pk.beatRef } : { timeSec: pk.timeSec }),
              value: pk.value,
              easing: pk.easing,
              ...(pk.bezier ? { bezier: pk.bezier } : {}),
            });
          }
        }
      }

      // Remove properties completely omitted in an unfiltered full block
      if (hasUnfilteredFullMarker) {
        for (const [prop] of liveKfsByProp.entries()) {
          if (parsedKfsByProp.has(prop)) continue;
          const mp = parseMaskPropertyPath(prop);
          if (mp && removedMaskIndices.has(mp.index)) continue;
          ops.push({
            op: 'remove_clip_keyframe',
            clipId: clip.id,
            property: prop,
          });
        }
      }
    }
  }
}
