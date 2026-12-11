import { LAYER_BLEND_MODES, isDefaultLayerTransform, normalizeLayerMask, normalizeLayerTransform, resolveBeatTimeSec } from '../../src/shared/compositing-core.mjs';
import { formatDur, formatGapNum } from './common.mjs';

export function getClipTag(clip, track, mediaById) {
  if (clip.appLink) {
    const app = clip.appLink.app || 'audio';
    const proj = clip.appLink.project || clip.id;
    const rev = clip.appLink.revision ?? 0;
    return `⇄${app}:${proj}@r${rev}`;
  }
  if (clip.generation) {
    const st = clip.generation.status;
    if (st === 'running') return `gen${Math.round(clip.generation.progress ?? 0)}%`;
    if (st === 'queued') {
      return clip.generation.queuePosition !== undefined
        ? `queued#${clip.generation.queuePosition}`
        : 'queued';
    }
    if (st === 'waiting_for_node') return '!wait';
    if (st === 'failed') return '!fail';
    if (st === 'done') return 'done';
  }
  if (clip.slot) {
    if (clip.slot.status === 'hold') return '!hold';
    if (clip.slot.selectedTakeId) return clip.slot.selectedTakeId;
    if (Array.isArray(clip.slot.guidePasses) && clip.slot.guidePasses.length > 0) {
      return clip.slot.guidePasses[0].kind || 'clay';
    }
    return clip.slot.status || 'planned';
  }
  if (clip.overlay) {
    return clip.overlay.overlayId || clip.overlay.manifest?.kind || 'overlay';
  }
  if (track?.kind === 'scene3d' || clip.sceneProps) {
    return 'scene';
  }
  const media = clip.mediaId ? mediaById.get(clip.mediaId) : null;
  if (media?.kind === 'html_scene') return 'scene';
  return null;
}

export function formatElementBox(item, detail, { laneMap, mediaById, explicitAnchorSec = null }) {
  if (item.kind === 'caption') {
    const dur = formatDur(item.endSec - item.startSec);
    const anchor = explicitAnchorSec !== null ? ` @${formatDur(explicitAnchorSec)}` : '';
    return `[${item.tfId} ${dur}${anchor}]`;
  }
  const clip = item.clip;
  const dur = formatDur(clip.durationSec);
  if (detail === 'overview') {
    return `[${item.tfId} ${dur}]`;
  }

  const parts = [item.tfId];
  const tag = getClipTag(clip, item.track, mediaById);
  if (tag) parts.push(tag);
  parts.push(dur);

  if (explicitAnchorSec !== null) {
    parts.push(`@${formatDur(explicitAnchorSec)}`);
  }

  if (clip.slot?.speedLocked) {
    parts.push('1.0x!');
  } else if (clip.playbackRate && Math.abs(clip.playbackRate - 1) > 1e-4) {
    parts.push(`${Number(clip.playbackRate.toFixed(2))}x`);
  }

  if (clip.ducking?.enabled) {
    const db = Number(clip.ducking.targetDb ?? -12);
    const trigAlias =
      (clip.ducking.triggerTrackId && laneMap.aliasByTrackId.get(clip.ducking.triggerTrackId)) ||
      clip.ducking.triggerTrackId ||
      'V1';
    parts.push(`duck ${db}dB<${trigAlias}`);
  }

  return `[${parts.join(' ')}]`;
}

export function formatTransitionToken(leftItem, rightItem) {
  if (leftItem.kind !== 'clip' || rightItem.kind !== 'clip') return null;
  const tr = rightItem.clip.transitionIn || leftItem.clip.transitionOut || null;
  if (!tr || !(tr.durationSec > 0)) return null;
  const type = tr.type === 'crossfade' ? 'xfade' : tr.type;
  const dur = formatGapNum(tr.durationSec);
  const dir = tr.direction ? ` ${tr.direction}` : '';
  return `~${type} ${dur}${dir}~`;
}

export function normalizeFieldFilters(fields) {
  if (!fields) return null;
  const list = Array.isArray(fields)
    ? fields
    : String(fields)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
  if (list.length === 0) return null;
  const expanded = new Set();
  const aliasMap = {
    refs: 'ref',
    gates: 'gate',
    takes: 'take',
    curves: 'curve',
    params: 'overlay.param',
    destinations: '@dest',
    masks: 'mask',
    keys: 'key',
    compositing: ['xf', 'mask', 'key'],
  };
  for (const raw of list) {
    const k = raw.toLowerCase();
    expanded.add(k);
    const mapped = aliasMap[k];
    if (Array.isArray(mapped)) {
      for (const m of mapped) expanded.add(m);
    } else if (mapped) {
      expanded.add(mapped);
    }
  }
  return expanded;
}

export function formatCompNum(val, { minDecimals = 0, maxDecimals = 6 } = {}) {
  const raw = Number(val);
  if (!Number.isFinite(raw)) return '0';
  const rounded = Math.abs(raw) < 1e-9 ? 0 : Number(raw.toFixed(maxDecimals));
  let str = String(rounded);
  if (minDecimals > 0) {
    const dot = str.indexOf('.');
    if (dot < 0) {
      str = `${str}.${'0'.repeat(minDecimals)}`;
    } else if (str.length - dot - 1 < minDecimals) {
      str = `${str}${'0'.repeat(minDecimals - (str.length - dot - 1))}`;
    }
  }
  return str;
}

export function formatEasingToken(easing, bezier) {
  if ((easing === 'bezier' || easing === 'cubicBezier') && Array.isArray(bezier) && bezier.length === 4) {
    return `bezier(${bezier.map((n) => formatCompNum(n)).join(',')})`;
  }
  return easing || 'linear';
}

export function matchesFieldFilter(key, filterSet) {
  if (!filterSet) return true;
  const lower = key.toLowerCase();
  for (const prefix of filterSet) {
    if (lower === prefix || lower.startsWith(`${prefix}.`)) return true;
  }
  return false;
}

export function collectElementMetaLines(item, project, { laneMap, mediaById, fieldFilter }) {
  const lines = [];
  const push = (k, v) => {
    if (v === undefined || v === null || v === '') return;
    if (!matchesFieldFilter(k, fieldFilter)) return;
    lines.push(`    ${k}: ${v}`);
  };

  if (item.kind === 'caption') {
    const cue = item.cue;
    push('caption.text', JSON.stringify(cue.text ?? ''));
    if (cue.speaker) push('caption.speaker', cue.speaker);
    if (Array.isArray(cue.words) && cue.words.length > 0) {
      push(
        'caption.words',
        cue.words.map((w) => `${formatGapNum(w.startSec)}:${w.word}`).join(','),
      );
    }
    return lines;
  }

  const clip = item.clip;
  const media = clip.mediaId ? mediaById.get(clip.mediaId) : null;

  if (!clip.slot && !clip.generation && !clip.overlay) {
    push('src', `${formatDur(clip.inSec)}..${formatDur(clip.outSec)}`);
    if (media?.relPath) push('media', media.relPath);
    if (clip.status) push('status', clip.status);
    if (clip.blendMode && clip.blendMode !== 'normal' && !LAYER_BLEND_MODES.includes(clip.blendMode)) {
      push('blend.mode', clip.blendMode);
    }
  }

  if (clip.appLink) {
    push('link.app', clip.appLink.app);
    push('link.project', clip.appLink.project);
    push('link.target', clip.appLink.target);
    push('link.rev', String(clip.appLink.revision));
    push('link.follow', clip.appLink.follow || 'latest');
    if (clip.appLink.latestRevision !== undefined) {
      push('link.latest_rev', String(clip.appLink.latestRevision));
    }
  }

  if (clip.slot) {
    const s = clip.slot;
    push('slot.src', `${s.srcInFrame}..${s.srcOutFrame}`);
    push('slot.grid', `${s.gridFrames}f`);
    push('slot.status', s.status);
    if (s.act) push('slot.act', s.act);
    if (s.selectedTakeId) push('take.selected', s.selectedTakeId);
    if (Array.isArray(s.takes) && s.takes.length > 0) {
      push('take.count', String(s.takes.length));
      push('take.list', s.takes.map((t) => t.id).join(','));
    }
    if (s.prompt) push('slot.prompt', s.prompt);
    if (s.dialogue) push('slot.dialogue', s.dialogue);
    if (s.voiceStem) push('slot.voice_stem', s.voiceStem);
    if (s.holdFrames !== undefined) push('slot.hold_frames', String(s.holdFrames));
    if (s.beatBar !== undefined) push('beat.bar', String(s.beatBar));
    if (s.beatSec !== undefined) push('beat.sec', String(s.beatSec));
    if (s.recipe?.engineId) push('recipe.engine', s.recipe.engineId);
    if (s.recipe?.recipeId) push('recipe.id', s.recipe.recipeId);
    if (Array.isArray(s.recipe?.seeds) && s.recipe.seeds.length > 0) {
      push('recipe.seeds', s.recipe.seeds.join(','));
    }
    const gates = Object.entries(s.gateVerdicts || {}).sort(([a], [b]) => a.localeCompare(b));
    for (const [gateId, verdict] of gates) {
      push(`gate.${gateId}`, verdict);
    }
    if (s.extraFields && typeof s.extraFields === 'object') {
      for (const [ek, ev] of Object.entries(s.extraFields).sort(([a], [b]) => a.localeCompare(b))) {
        if (ev !== undefined && ev !== null && typeof ev !== 'object') {
          push(ek, String(ev));
        }
      }
    }
  }

  // Refs (merge clip.refs and clip.slot.refs cleanly without duplicates)
  const emittedRefRoles = new Set();
  const clipRefs = clip.refs || clip.generation?.refs || [];
  for (const r of clipRefs) {
    const pinnedTag = r.role === 'original_reference' && r.pinned !== false ? ' [pinned]' : '';
    const srcTag =
      r.sourceSequenceFrame !== undefined
        ? ` (src=f${r.sourceSequenceFrame})`
        : r.sourceClayFrame !== undefined
          ? ` (src=f${r.sourceClayFrame})`
          : '';
    push(`ref.${r.role}`, `${r.path}${pinnedTag}${srcTag}`);
    emittedRefRoles.add(`${r.role}::${r.path}`);
  }
  for (const r of clip.slot?.refs || []) {
    if (emittedRefRoles.has(`${r.role}::${r.path}`)) continue;
    const pinnedTag = r.role === 'original_reference' || r.pinned ? ' [pinned]' : '';
    push(`ref.${r.role}`, `${r.path}${pinnedTag}`);
    emittedRefRoles.add(`${r.role}::${r.path}`);
  }
  // Slot keys as ref.kf-* if not already emitted
  for (const k of clip.slot?.keys || []) {
    const role = `kf-${k.id}`;
    if (emittedRefRoles.has(`${role}::${k.path}`)) continue;
    push(`ref.${role}`, `${k.path} (src=f${k.sourceGuideFrame})`);
  }

  // Owner note (strictly read-only for agents, printed in full detail!)
  if (clip.slot?.ownerNote) {
    push('owner.note', clip.slot.ownerNote);
  }

  if (clip.generation) {
    const g = clip.generation;
    push('gen.status', g.status);
    if (g.engineId) push('gen.engine', g.engineId);
    if (g.recipe && typeof g.recipe === 'string') push('gen.recipe', g.recipe);
    if (g.nodeName) push('gen.node', g.nodeName);
    if (g.gpuLabel) push('gen.gpu', g.gpuLabel);
    if (g.progress !== undefined) push('gen.progress', `${g.progress}%`);
    if (g.eta !== undefined) push('gen.eta', String(g.eta));
    if (g.queuePosition !== undefined) push('gen.queue_pos', String(g.queuePosition));
    if (g.sourceTransport?.label) {
      push('gen.source', `${g.sourceTransport.kind}/${g.sourceTransport.label}`);
    }
  }

  if (clip.overlay) {
    const ov = clip.overlay;
    push('overlay.id', ov.overlayId);
    if (ov.manifest?.kind) push('overlay.kind', ov.manifest.kind);
    push('overlay.dir', ov.overlayDir);
    const paramDefs = ov.manifest?.params || [];
    const seen = new Set();
    for (const def of paramDefs) {
      const val =
        ov.params && Object.prototype.hasOwnProperty.call(ov.params, def.key)
          ? ov.params[def.key]
          : def.default;
      const formatted =
        val !== null && typeof val === 'object' ? JSON.stringify(val) : String(val ?? '');
      push(`overlay.param.${def.key}`, formatted);
      seen.add(def.key);
    }
    for (const [k, v] of Object.entries(ov.params || {})) {
      if (seen.has(k)) continue;
      const formatted = v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v ?? '');
      push(`overlay.param.${k}`, formatted);
    }
  }

  if (clip.ducking?.enabled) {
    const trigAlias =
      (clip.ducking.triggerTrackId && laneMap.aliasByTrackId.get(clip.ducking.triggerTrackId)) ||
      clip.ducking.triggerTrackId ||
      'V1';
    push('audio.duck', `${clip.ducking.targetDb ?? -12}dB<${trigAlias}`);
  }

  // Generalized Layer Compositing: xf.*, mask.<n>.*, key.<prop>
  // Mandatory Rule: presets ALWAYS expand to plain xf/mask/key lines; optional `# preset: <name>` is read-only comment ONLY.
  const canvasWidth = project?.metadata?.canvas?.width || 1920;
  const canvasHeight = project?.metadata?.canvas?.height || 1080;
  const projectFps = project?.metadata?.fps || 24;
  const normXf = normalizeLayerTransform(clip.transform, clip, { canvasWidth, canvasHeight });
  const hasNonDefaultXf = !isDefaultLayerTransform(normXf);
  const clipMasks = Array.isArray(clip.masks) ? clip.masks : [];
  const clipCompKfs = Array.isArray(clip.compositingKeyframes) ? clip.compositingKeyframes : [];
  const presetProvenance =
    typeof clip.compositingPresetProvenance === 'string' && clip.compositingPresetProvenance.trim()
      ? clip.compositingPresetProvenance.trim()
      : typeof clip.presetProvenance === 'string' && clip.presetProvenance.trim()
        ? clip.presetProvenance.trim()
        : null;

  if (
    presetProvenance &&
    (hasNonDefaultXf || clipMasks.length > 0 || clipCompKfs.length > 0) &&
    (!fieldFilter ||
      matchesFieldFilter('xf', fieldFilter) ||
      matchesFieldFilter('mask', fieldFilter) ||
      matchesFieldFilter('key', fieldFilter))
  ) {
    lines.push(`    # preset: ${presetProvenance}`);
  }

  if (hasNonDefaultXf) {
    if (Math.abs(normXf.position.x - 0.5) > 1e-5 || Math.abs(normXf.position.y - 0.5) > 1e-5) {
      push('xf.pos', `${formatCompNum(normXf.position.x)},${formatCompNum(normXf.position.y)}`);
    }
    if (Math.abs(normXf.scale.x - 1) > 1e-5 || Math.abs(normXf.scale.y - 1) > 1e-5) {
      push(
        'xf.scale',
        `${formatCompNum(normXf.scale.x, { minDecimals: 1 })},${formatCompNum(normXf.scale.y, { minDecimals: 1 })}`,
      );
    }
    if (Math.abs(normXf.rotation) > 1e-5) {
      push('xf.rot', `${formatCompNum(normXf.rotation)}deg`);
    }
    if (Math.abs(normXf.anchor.x - 0.5) > 1e-5 || Math.abs(normXf.anchor.y - 0.5) > 1e-5) {
      push('xf.anchor', `${formatCompNum(normXf.anchor.x)},${formatCompNum(normXf.anchor.y)}`);
    }
    if (
      normXf.crop.top > 1e-5 ||
      normXf.crop.right > 1e-5 ||
      normXf.crop.bottom > 1e-5 ||
      normXf.crop.left > 1e-5
    ) {
      push(
        'xf.crop',
        `${formatCompNum(normXf.crop.top)},${formatCompNum(normXf.crop.right)},${formatCompNum(normXf.crop.bottom)},${formatCompNum(normXf.crop.left)}`,
      );
    }
    if (Math.abs(normXf.opacity - 1) > 1e-5) {
      push('xf.opacity', formatCompNum(normXf.opacity, { minDecimals: 1 }));
    }
    if (normXf.blendMode !== 'normal') {
      push('xf.blend', normXf.blendMode);
    }
  }

  for (let mIdx = 0; mIdx < clipMasks.length; mIdx++) {
    const m = normalizeLayerMask(clipMasks[mIdx], mIdx);
    const prefix = `mask.${mIdx}`;
    push(`${prefix}.shape`, m.shape);
    if (m.shape === 'rect' || m.shape === 'ellipse') {
      push(`${prefix}.x`, formatCompNum(m.x));
      push(`${prefix}.y`, formatCompNum(m.y));
      push(`${prefix}.width`, formatCompNum(m.width));
      push(`${prefix}.height`, formatCompNum(m.height));
      if (Math.abs(m.rotation) > 1e-5) {
        push(`${prefix}.rotation`, `${formatCompNum(m.rotation)}deg`);
      }
    } else if (m.shape === 'linear_wipe') {
      push(`${prefix}.angle`, `${formatCompNum(m.angle)}deg`);
      push(`${prefix}.progress`, formatCompNum(m.progress));
    } else if (m.shape === 'radial_wipe') {
      push(`${prefix}.center`, `${formatCompNum(m.centerX)},${formatCompNum(m.centerY)}`);
      push(`${prefix}.start_angle`, `${formatCompNum(m.startAngle)}deg`);
      push(`${prefix}.progress`, formatCompNum(m.progress));
    } else if (m.shape === 'polygon') {
      const pts = (m.points || []).map((p) => `${formatCompNum(p.x)},${formatCompNum(p.y)}`).join(';');
      push(`${prefix}.points`, pts);
    } else if (m.shape === 'bezier') {
      const pts = (m.points || [])
        .map((p) =>
          p.inX !== undefined || p.inY !== undefined || p.outX !== undefined || p.outY !== undefined
            ? `${formatCompNum(p.x)},${formatCompNum(p.y)},${formatCompNum(p.inX ?? p.x)},${formatCompNum(p.inY ?? p.y)},${formatCompNum(p.outX ?? p.x)},${formatCompNum(p.outY ?? p.y)}`
            : `${formatCompNum(p.x)},${formatCompNum(p.y)}`,
        )
        .join(';');
      push(`${prefix}.points`, pts);
    }
    push(`${prefix}.feather`, `${formatCompNum(m.feather)}px`);
    if (m.invert) {
      push(`${prefix}.invert`, 'true');
    }
    if (Math.abs(m.expansion) > 1e-5) {
      push(`${prefix}.expansion`, `${formatCompNum(m.expansion)}px`);
    }
    push(`${prefix}.mode`, m.mode);
  }

  if (clipCompKfs.length > 0) {
    const kfsByProp = new Map();
    for (const kf of clipCompKfs) {
      if (!kf || typeof kf.property !== 'string') continue;
      const arr = kfsByProp.get(kf.property) || [];
      arr.push(kf);
      kfsByProp.set(kf.property, arr);
    }
    for (const prop of [...kfsByProp.keys()].sort((a, b) => a.localeCompare(b))) {
      const list = [...kfsByProp.get(prop)].sort((a, b) => a.timeSec - b.timeSec);
      const formatKfTime = (kf) => {
        if (typeof kf.beatRef === 'string' && kf.beatRef.trim().startsWith('@')) {
          try {
            const resolved = resolveBeatTimeSec(kf.beatRef.trim(), project?.beatGrid, clip.startSec, projectFps);
            if (Math.abs(resolved - kf.timeSec) <= 0.002) {
              return kf.beatRef.trim();
            }
          } catch {
            // fallback to numeric seconds
          }
        }
        return formatDur(kf.timeSec);
      };

      const active = list.length > 1 ? list.slice(0, -1) : list;
      const activeEaseTokens = active.map((kf) => formatEasingToken(kf.easing, kf.bezier));
      const allSameEase = activeEaseTokens.every((t) => t === activeEaseTokens[0]);

      if (allSameEase) {
        const sharedEase = activeEaseTokens[0] || 'linear';
        const pairs = list.map((kf) => `${formatKfTime(kf)}=${formatCompNum(kf.value)}`);
        const easePart = sharedEase !== 'linear' ? ` ease=${sharedEase}` : '';
        push(`key.${prop}`, `${pairs.join(' ')}${easePart}`);
      } else {
        for (let ki = 0; ki < list.length; ki++) {
          const kf = list[ki];
          const easeTok = formatEasingToken(kf.easing, kf.bezier);
          const easePart = easeTok !== 'linear' ? ` ease=${easeTok}` : '';
          push(`key.${prop}`, `${formatKfTime(kf)}=${formatCompNum(kf.value)}${easePart}`);
        }
      }
    }
  }

  const opacityKfs = (clip.keyframes || []).filter((k) => k.property === 'opacity');
  if (opacityKfs.length > 0) {
    push(
      'curve.opacity',
      opacityKfs.map((k) => `${formatDur(k.timeOffsetSec)}=${k.value}`).join(','),
    );
  }
  const volumeKfs = (clip.keyframes || []).filter(
    (k) => k.property === 'volume' && !String(k.id || '').startsWith('kf_duck_'),
  );
  if (volumeKfs.length > 0) {
    push(
      'curve.volume',
      volumeKfs.map((k) => `${formatDur(k.timeOffsetSec)}=${k.value}`).join(','),
    );
  }

  return lines;
}

export function formatFxLine(region, project, laneMap, elemIndex, detail, fieldFilter) {
  const upperClip = elemIndex.clipById.get(region.upperClipId);
  const lowerClip = elemIndex.clipById.get(region.lowerClipId);
  const upperLabel =
    (upperClip && laneMap.aliasByTrackId.get(upperClip.trackId)) ||
    (upperClip && elemIndex.getTfId(upperClip)) ||
    region.upperClipId;
  const lowerLabel =
    (lowerClip && laneMap.aliasByTrackId.get(lowerClip.trackId)) ||
    (lowerClip && elemIndex.getTfId(lowerClip)) ||
    region.lowerClipId;

  const rangeStr = `${formatDur(region.startSec)}..${formatDur(region.endSec)}`;
  const inlineParts = [];
  const p = region.params || {};
  if (detail !== 'overview') {
    if (region.kind === 'reveal') {
      if (p.direction) inlineParts.push(`dir=${p.direction}`);
      if (p.bandWidth !== undefined && Math.abs(Number(p.bandWidth) - 0.08) > 1e-4) {
        inlineParts.push(`band=${p.bandWidth}`);
      }
    } else if (region.kind === 'blend') {
      if (p.mode) inlineParts.push(`mode=${p.mode}`);
      if (p.curve && p.curve !== 'easeInOut') inlineParts.push(`curve=${p.curve}`);
    } else if (region.kind === 'pip') {
      if (p.corner) inlineParts.push(`corner=${p.corner}`);
      if (p.size !== undefined) inlineParts.push(`size=${p.size}`);
    }
  }
  const inlineStr = inlineParts.length > 0 ? ` ${inlineParts.join(' ')}` : '';
  const idSuffix = detail === 'overview' ? '' : ` #${region.id}`;
  const out = [`FX        : ${region.kind}(${upperLabel}>${lowerLabel} ${rangeStr}${inlineStr})${idSuffix}`];

  if (detail === 'full') {
    const pushFx = (k, v) => {
      if (v === undefined || v === null || v === '') return;
      if (!matchesFieldFilter(k, fieldFilter)) return;
      out.push(`    ${k}: ${v}`);
    };
    pushFx('fx.kind', region.kind);
    pushFx('fx.upper', upperClip ? elemIndex.getTfId(upperClip) : region.upperClipId);
    pushFx('fx.lower', lowerClip ? elemIndex.getTfId(lowerClip) : region.lowerClipId);
    pushFx('fx.range', rangeStr);
    for (const [k, v] of Object.entries(p).sort(([a], [b]) => a.localeCompare(b))) {
      if (v !== undefined && v !== null && typeof v !== 'object') {
        pushFx(`fx.param.${k}`, String(v));
      }
    }
  }
  return out;
}

// ============================================================================
// Dense-Run Merging
// ============================================================================
