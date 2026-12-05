import { getDefaultEffectDeclaredParams, validateOverlayParamValue } from '../projects.mjs';
import { expandCompositingPreset, normalizeLayerMask, parseEasingSpec } from '../../src/shared/compositing-core.mjs';
import { EPS, roundSec, formatDur } from './common.mjs';
import { getProjectTotalDuration } from './model.mjs';
import { buildMaskPatch } from './parse-meta.mjs';
import { coerceParamString, resolveFxClipRef } from './plan-support.mjs';

export function diffEffects({ fps, aspect, fail, ast, ops, laneMap, elemIndex, windowRange, isOverviewInput, project }) {
  const seenFxIds = new Set();
  for (const fxNode of ast.fx) {
    // Compositing Preset FX Line: ALWAYS expand into plain xf/mask/key ops (never opaque preset!)
    if (fxNode.type === 'fx_preset') {
      const requiredCount =
        fxNode.presetName === 'split-3up' ? 3 : fxNode.presetName === 'split-2up' ? 2 : 1;
      if (fxNode.targetRefs.length < requiredCount) {
        return fail({
          line: fxNode.line,
          column: fxNode.column,
          elementId: fxNode.id || fxNode.presetName,
          rule: 'syntax_error',
          status: 400,
          message: `Compositing preset "${fxNode.presetName}" requires ${requiredCount} target clip(s) (got ${fxNode.targetRefs.length}).`,
        });
      }

      const targetClips = [];
      for (const ref of fxNode.targetRefs) {
        const resolved =
          elemIndex.findClip(ref) ||
          resolveFxClipRef(
            ref,
            fxNode.startSec ?? 0,
            fxNode.endSec ?? getProjectTotalDuration(project),
            project,
            laneMap,
            elemIndex,
          );
        if (!resolved) {
          return fail({
            line: fxNode.line,
            column: fxNode.column,
            elementId: ref,
            rule: 'unknown_id',
            status: 404,
            message: `FX preset target "${ref}" not found in project.`,
          });
        }
        targetClips.push(resolved);
      }

      const presetOpts = {
        ...(fxNode.params || {}),
        beatGrid: project?.beatGrid,
        fps,
        clipStartSec: targetClips[0].startSec,
        clipDurationSec: targetClips[0].durationSec,
      };
      if (fxNode.startSec !== null) presetOpts.startSec = fxNode.startSec;
      if (fxNode.endSec !== null) {
        if (fxNode.startSec !== null && fxNode.endSec < fxNode.startSec) {
          return fail({
            line: fxNode.line,
            column: fxNode.column,
            elementId: fxNode.id || fxNode.presetName,
            rule: 'fx_range_invalid',
            status: 400,
            message: `FX preset end (${formatDur(fxNode.endSec)}) precedes start (${formatDur(fxNode.startSec)}).`,
          });
        }
        presetOpts.endSec = fxNode.endSec;
      }
      if (presetOpts.ease !== undefined || presetOpts.easing !== undefined) {
        const rawEase = String(presetOpts.ease ?? presetOpts.easing).trim();
        if (!rawEase || rawEase.toLowerCase() === 'bezier') {
          return fail({
            line: fxNode.line,
            column: fxNode.column,
            elementId: fxNode.id || fxNode.presetName,
            rule: 'invalid_easing',
            status: 400,
            message: `Invalid easing "${rawEase}" on FX preset "${fxNode.presetName}".`,
          });
        }
        try {
          const parsedEase = parseEasingSpec(rawEase);
          presetOpts.easing = parsedEase.easing;
          if (parsedEase.bezier) presetOpts.bezier = parsedEase.bezier;
        } catch (err) {
          return fail({
            line: fxNode.line,
            column: fxNode.column,
            elementId: fxNode.id || fxNode.presetName,
            rule: 'invalid_easing',
            status: 400,
            message: err.message,
          });
        }
      }

      let expanded;
      try {
        expanded = expandCompositingPreset(fxNode.presetName, presetOpts);
      } catch (err) {
        return fail({
          line: fxNode.line,
          column: fxNode.column,
          elementId: fxNode.id || fxNode.presetName,
          rule: 'invalid_param_value',
          status: 400,
          message: err.message,
        });
      }

      const count = requiredCount === 1 ? targetClips.length : requiredCount;
      for (let ci = 0; ci < count; ci++) {
        const targetClip = targetClips[ci];
        const spec = expanded.clips[Math.min(ci, expanded.clips.length - 1)];
        if (spec.transform) {
          ops.push({
            op: 'set_clip_transform',
            clipId: targetClip.id,
            transform: spec.transform,
          });
        }
        if (Array.isArray(spec.masks) && spec.masks.length > 0) {
          const existingMasks = targetClip.masks || [];
          for (let mi = 0; mi < spec.masks.length; mi++) {
            const normM = normalizeLayerMask(spec.masks[mi], mi);
            const patch = buildMaskPatch(normM);
            if (mi < existingMasks.length) {
              ops.push({
                op: 'update_clip_mask',
                clipId: targetClip.id,
                index: mi,
                patch,
              });
            } else {
              ops.push({
                op: 'add_clip_mask',
                clipId: targetClip.id,
                mask: patch,
              });
            }
          }
          for (let mi = existingMasks.length - 1; mi >= spec.masks.length; mi--) {
            ops.push({
              op: 'remove_clip_mask',
              clipId: targetClip.id,
              index: mi,
            });
          }
        }
        if (Array.isArray(spec.compositingKeyframes) && spec.compositingKeyframes.length > 0) {
          const targetProps = new Set(spec.compositingKeyframes.map((k) => k.property));
          for (const existingKf of targetClip.compositingKeyframes || []) {
            if (!targetProps.has(existingKf.property)) continue;
            const kept = spec.compositingKeyframes.some(
              (nk) => nk.property === existingKf.property && Math.abs(nk.timeSec - existingKf.timeSec) < 1e-3,
            );
            if (!kept) {
              ops.push({
                op: 'remove_clip_keyframe',
                clipId: targetClip.id,
                property: existingKf.property,
                timeSec: existingKf.timeSec,
              });
            }
          }
          for (const nk of spec.compositingKeyframes) {
            ops.push({
              op: 'set_clip_keyframe',
              clipId: targetClip.id,
              property: nk.property,
              timeSec: roundSec(nk.timeSec),
              value: nk.value,
              easing: nk.easing === 'bezier' ? 'bezier' : (nk.easing || 'linear'),
              ...(presetOpts.bezier && nk.easing === 'bezier' ? { bezier: presetOpts.bezier } : {}),
            });
          }
        }
      }
      continue;
    }

    if (fxNode.endSec < fxNode.startSec) {
      return fail({
        line: fxNode.line,
        column: fxNode.column,
        elementId: fxNode.id,
        rule: 'fx_range_invalid',
        status: 400,
        message: `FX region end (${formatDur(fxNode.endSec)}) precedes start (${formatDur(fxNode.startSec)}).`,
      });
    }

    // Merge fx.param.* meta lines into params
    const mergedParams = { ...fxNode.params };
    for (const me of fxNode.meta || []) {
      if (me.key.startsWith('fx.param.')) {
        const pk = me.key.slice('fx.param.'.length);
        mergedParams[pk] = me.value;
      }
    }

    // Validate FX params against declared defaults
    const declared = getDefaultEffectDeclaredParams(fxNode.kind);
    const validatedParams = {};
    for (const [k, rawVal] of Object.entries(mergedParams)) {
      const def = declared.find((d) => d.key === k);
      if (def) {
        const coerced = coerceParamString(rawVal, def);
        const check = validateOverlayParamValue(def, coerced, { aspect });
        if (!check.ok) {
          return fail({
            line: fxNode.line,
            column: fxNode.column,
            elementId: fxNode.id || fxNode.kind,
            rule: 'invalid_param_value',
            status: 400,
            message: check.error,
          });
        }
        validatedParams[k] = check.value;
      } else {
        validatedParams[k] = rawVal;
      }
    }

    const upperClip = resolveFxClipRef(fxNode.upperRef, fxNode.startSec, fxNode.endSec, project, laneMap, elemIndex);
    if (!upperClip) {
      return fail({
        line: fxNode.line,
        column: fxNode.column,
        elementId: fxNode.upperRef,
        rule: 'unknown_id',
        status: 404,
        message: `FX upper reference "${fxNode.upperRef}" not found in project.`,
      });
    }
    const lowerClip = resolveFxClipRef(fxNode.lowerRef, fxNode.startSec, fxNode.endSec, project, laneMap, elemIndex);
    if (!lowerClip) {
      return fail({
        line: fxNode.line,
        column: fxNode.column,
        elementId: fxNode.lowerRef,
        rule: 'unknown_id',
        status: 404,
        message: `FX lower reference "${fxNode.lowerRef}" not found in project.`,
      });
    }

    const existing = fxNode.id ? elemIndex.fxById.get(fxNode.id) : null;
    if (existing) {
      seenFxIds.add(existing.id);
      const paramsChanged = Object.entries(validatedParams).some(
        ([k, v]) => JSON.stringify(existing.params?.[k]) !== JSON.stringify(v),
      );
      const rangeChanged =
        Math.abs(existing.startSec - fxNode.startSec) > EPS ||
        Math.abs(existing.endSec - fxNode.endSec) > EPS;
      const clipsChanged =
        existing.upperClipId !== upperClip.id || existing.lowerClipId !== lowerClip.id;
      if (paramsChanged || rangeChanged || clipsChanged) {
        ops.push({
          op: 'update_effect_region',
          id: existing.id,
          upperClipId: upperClip.id,
          lowerClipId: lowerClip.id,
          startSec: fxNode.startSec,
          endSec: fxNode.endSec,
          params: validatedParams,
        });
      }
    } else {
      // Check if an identical FX region already exists (for overview mode where #id is omitted!)
      const matchedWithoutId = (project.timeline.effectRegions || []).find(
        (r) =>
          !seenFxIds.has(r.id) &&
          r.kind === fxNode.kind &&
          Math.abs(r.startSec - fxNode.startSec) <= EPS &&
          Math.abs(r.endSec - fxNode.endSec) <= EPS &&
          r.upperClipId === upperClip.id &&
          r.lowerClipId === lowerClip.id,
      );
      if (matchedWithoutId) {
        seenFxIds.add(matchedWithoutId.id);
      } else {
        ops.push({
          op: 'add_effect_region',
          ...(fxNode.id ? { id: fxNode.id } : {}),
          kind: fxNode.kind,
          upperClipId: upperClip.id,
          lowerClipId: lowerClip.id,
          startSec: fxNode.startSec,
          endSec: fxNode.endSec,
          params: validatedParams,
        });
      }
    }
  }

  // Remove FX regions that were in scope but omitted in non-overview TF
  if (!isOverviewInput && ast.lanes.length > 0) {
    for (const r of project.timeline.effectRegions || []) {
      if (seenFxIds.has(r.id)) continue;
      if (windowRange) {
        const inWin = r.endSec >= windowRange.startSec - EPS && r.startSec <= windowRange.endSec + EPS;
        if (!inWin) continue;
      }
      ops.push({ op: 'remove_effect_region', id: r.id });
    }
  }
}
