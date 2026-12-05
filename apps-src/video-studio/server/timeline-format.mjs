import {
  ASPECT_RATIO_DIMENSIONS,
  AspectRatioSchema,
  BlendModeSchema,
  FrameRateSchema,
  HttpError,
  ShotSlotStatusSchema,
  getDefaultEffectDeclaredParams,
  validateOverlayParamValue,
} from './projects.mjs';
import {
  COMPOSITING_EASING_MODES,
  COMPOSITING_PRESET_NAMES,
  LAYER_BLEND_MODES,
  LAYER_MASK_MODES,
  LAYER_MASK_SHAPES,
  expandCompositingPreset,
  isDefaultLayerTransform,
  isValidCompositingProperty,
  normalizeLayerMask,
  normalizeLayerTransform,
  parseEasingSpec,
  parseMaskPropertyPath,
  resolveBeatTimeSec,
} from '../src/shared/compositing-core.mjs';

// ============================================================================
// Timeline Format (@tf 1) — Printer, Parser, Constraint Solver & Diff-to-Ops
// Implements docs/TIMELINE-FORMAT.md strictly with zero silent truncation.
// ============================================================================

const OWNER_CUT_LOCK_MS = 10_000;
const EPS = 0.002;
const COMP_EPS = 1e-4;
const DEFAULT_MAX_LINES = 60;
const DEFAULT_MAX_CHARS = 8000;

const VALID_LANE_KINDS = new Set([
  'video',
  'scenes',
  'audio',
  'overlay',
  'captions',
  'guide',
  'depth',
  'music', // accepted alias for audio
]);

const VALID_LANE_FLAGS = new Set(['muted', 'hidden', 'locked', 'curves']);
const VALID_TRANS_TYPES = new Set(['fade', 'xfade', 'crossfade', 'wipe', 'slide']);
const VALID_TRANS_DIRS = new Set(['left', 'right', 'up', 'down']);
const VALID_FX_KINDS = new Set(['blend', 'reveal', 'pip']);
const VALID_PRESET_FX_KINDS = new Set(['reveal-diagonal', 'split-2up', 'split-3up', 'preset']);
const COMPOSITING_OP_NAMES = new Set([
  'set_clip_transform',
  'add_clip_mask',
  'update_clip_mask',
  'remove_clip_mask',
  'set_clip_keyframe',
  'remove_clip_keyframe',
]);

const READONLY_META_KEYS = new Set([
  'take.count',
  'take.list',
  'slot.grid',
  'gen.status',
  'gen.engine',
  'gen.recipe',
  'gen.node',
  'gen.gpu',
  'gen.progress',
  'gen.eta',
  'gen.queue_pos',
  'gen.source',
  'link.app',
  'link.project',
  'link.rev',
  'link.latest_rev',
  'overlay.id',
  'overlay.kind',
  'overlay.dir',
  'media',
  'source',
  'status',
]);

// ============================================================================
// Numeric / Time Formatting & Parsing Helpers
// ============================================================================

export function roundSec(val) {
  return Math.round(Number(val) * 1000) / 1000;
}

export function formatDur(sec) {
  const n = Math.max(0, roundSec(Number(sec) || 0));
  const oneDec = Number(n.toFixed(1));
  if (Math.abs(n - oneDec) <= 1e-4) {
    return `${oneDec.toFixed(1)}s`;
  }
  const trimmed = n.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
  return `${trimmed}s`;
}

export function formatGapNum(sec) {
  const n = Math.max(0, roundSec(Number(sec) || 0));
  const oneDec = Number(n.toFixed(1));
  if (Math.abs(n - oneDec) <= 1e-4) {
    return oneDec.toFixed(1);
  }
  return n.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
}

export function formatTimecode(sec) {
  const s = Math.max(0, roundSec(Number(sec) || 0));
  const totalWhole = Math.floor(s);
  const mins = Math.floor(totalWhole / 60);
  const remSec = s - mins * 60;
  const wholeRem = Math.floor(remSec);
  const frac = remSec - wholeRem;
  const secStr = String(wholeRem).padStart(2, '0');
  if (frac > 0.005) {
    const fracStr = frac.toFixed(2).slice(1).replace(/0+$/, '');
    return `${mins}:${secStr}${fracStr}`;
  }
  return `${mins}:${secStr}`;
}

export function parseDurationToken(raw, fps = 24) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  const m = s.match(/^(\d+(?:\.\d+)?|\.\d+)(s|f)?$/);
  if (!m) return null;
  const num = Number(m[1]);
  if (!Number.isFinite(num) || num < 0) return null;
  if (m[2] === 'f') {
    return roundSec(num / (fps || 24));
  }
  return roundSec(num);
}

export function parseTimeVal(raw, fps = 24) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return roundSec(raw);
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  // M:SS(.ms) or H:MM:SS(.ms)
  const parts = s.split(':');
  if (parts.length === 2 || parts.length === 3) {
    const nums = parts.map((p) => Number(p));
    if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null;
    if (parts.length === 2) {
      return roundSec(nums[0] * 60 + nums[1]);
    }
    return roundSec(nums[0] * 3600 + nums[1] * 60 + nums[2]);
  }
  return parseDurationToken(s, fps);
}

export function parseRangeSpec(raw, fps = 24) {
  if (!raw) return null;
  if (typeof raw === 'object' && raw !== null) {
    const startSec = Number(raw.startSec);
    const endSec = Number(raw.endSec);
    if (Number.isFinite(startSec) && Number.isFinite(endSec) && endSec >= startSec) {
      return { startSec: roundSec(startSec), endSec: roundSec(endSec) };
    }
    return null;
  }
  const str = String(raw).trim();
  const sep = str.includes('..') ? '..' : str.includes('-') ? '-' : null;
  if (!sep) return null;
  const idx = str.indexOf(sep);
  const left = str.slice(0, idx).trim();
  const right = str.slice(idx + sep.length).trim();
  const startSec = parseTimeVal(left, fps);
  const endSec = parseTimeVal(right, fps);
  if (startSec === null || endSec === null || endSec < startSec) return null;
  return { startSec, endSec };
}

// ============================================================================
// Lane Mapping & Stable Element ID Resolution
// ============================================================================

function trackKindToTfKind(track) {
  if (!track) return 'video';
  if (track.kind === 'scene3d') return 'scenes';
  if (track.kind === 'caption') return 'captions';
  if (track.kind === 'overlay') return 'overlay';
  if (track.kind === 'audio') return 'audio';
  const idLower = String(track.id || '').toLowerCase();
  const nameLower = String(track.name || '').toLowerCase();
  if (idLower.endsWith('.depth') || nameLower.includes('depth')) return 'depth';
  if (idLower.endsWith('.clay') || idLower.endsWith('.guide') || nameLower.includes('guide')) {
    return 'guide';
  }
  return 'video';
}

export function buildLaneMap(project) {
  const tracks = [...(project?.timeline?.tracks || [])].sort(
    (a, b) => (a.order ?? 0) - (b.order ?? 0),
  );
  const videoTracks = tracks.filter((t) => t.kind === 'video');
  const sceneTracks = tracks.filter((t) => t.kind === 'scene3d');
  const overlayTracks = tracks.filter((t) => t.kind === 'overlay');
  const audioTracks = tracks.filter((t) => t.kind === 'audio');
  const captionTracks = tracks.filter((t) => t.kind === 'caption');

  const aliasByTrackId = new Map();
  const trackByAlias = new Map();
  const laneOrderByTrackId = new Map();
  const lanes = [];

  let vCounter = 0;
  for (const t of videoTracks) {
    const isSubLane = /^[A-Z]+\d+\.[A-Za-z0-9_-]+$/.test(t.id);
    const alias = isSubLane ? t.id : `V${++vCounter}`;
    aliasByTrackId.set(t.id, alias);
  }
  for (const t of sceneTracks) {
    const alias = `V${++vCounter}`;
    aliasByTrackId.set(t.id, alias);
  }
  overlayTracks.forEach((t, i) => {
    aliasByTrackId.set(t.id, `OV${i + 1}`);
  });
  audioTracks.forEach((t, i) => {
    aliasByTrackId.set(t.id, `A${i + 1}`);
  });
  captionTracks.forEach((t, i) => {
    aliasByTrackId.set(t.id, `C${i + 1}`);
  });

  // Ensure every track gets an alias
  tracks.forEach((t, idx) => {
    if (!aliasByTrackId.has(t.id)) {
      aliasByTrackId.set(t.id, t.id);
    }
    const alias = aliasByTrackId.get(t.id);
    const tfKind = trackKindToTfKind(t);
    laneOrderByTrackId.set(t.id, idx);
    const info = { track: t, trackId: t.id, alias, tfKind, order: idx };
    lanes.push(info);
    trackByAlias.set(alias, info);
    trackByAlias.set(t.id, info);
    trackByAlias.set(alias.toLowerCase(), info);
    trackByAlias.set(t.id.toLowerCase(), info);
  });

  // If project has caption cues in project.captions.tracks but no caption timeline track, synthesize C1
  const activeCapTrack =
    project?.captions?.tracks?.find((t) => t.id === project.captions.activeTrackId) ||
    project?.captions?.tracks?.[0] ||
    null;
  if (activeCapTrack && captionTracks.length === 0) {
    const synTrack = {
      id: activeCapTrack.id || 'cap_en',
      kind: 'caption',
      name: activeCapTrack.label || 'Captions',
      order: tracks.length,
      visible: true,
      muted: false,
      locked: false,
    };
    const info = {
      track: synTrack,
      trackId: synTrack.id,
      alias: 'C1',
      tfKind: 'captions',
      order: tracks.length,
      syntheticCaption: true,
    };
    lanes.push(info);
    aliasByTrackId.set(synTrack.id, 'C1');
    laneOrderByTrackId.set(synTrack.id, tracks.length);
    trackByAlias.set('C1', info);
    trackByAlias.set('c1', info);
    trackByAlias.set(synTrack.id, info);
  }

  return {
    lanes,
    aliasByTrackId,
    trackByAlias,
    laneOrderByTrackId,
    activeCapTrack,
    resolveLane(ref) {
      if (!ref) return null;
      return trackByAlias.get(ref) || trackByAlias.get(String(ref).toLowerCase()) || null;
    },
  };
}

export function buildElementIndex(project) {
  const clips = project?.timeline?.clips || [];
  const shotIdCounts = new Map();
  for (const c of clips) {
    if (c.slot?.shotId) {
      shotIdCounts.set(c.slot.shotId, (shotIdCounts.get(c.slot.shotId) || 0) + 1);
    }
  }

  const tfIdByClipId = new Map();
  const clipByTfId = new Map();
  const clipById = new Map();

  for (const c of clips) {
    clipById.set(c.id, c);
    const shotId = c.slot?.shotId;
    const useShotId = shotId && shotIdCounts.get(shotId) === 1 && !clipById.has(shotId);
    const tfId = useShotId ? shotId : c.id;
    tfIdByClipId.set(c.id, tfId);
    clipByTfId.set(tfId, c);
    clipByTfId.set(c.id, c);
    if (shotId && shotIdCounts.get(shotId) === 1) {
      clipByTfId.set(shotId, c);
    }
  }

  const cueById = new Map();
  const activeCapTrack =
    project?.captions?.tracks?.find((t) => t.id === project.captions.activeTrackId) ||
    project?.captions?.tracks?.[0] ||
    null;
  for (const cue of activeCapTrack?.cues || []) {
    cueById.set(cue.id, { cue, captionTrackId: activeCapTrack.id });
  }

  const fxById = new Map();
  for (const r of project?.timeline?.effectRegions || []) {
    fxById.set(r.id, r);
  }

  return {
    tfIdByClipId,
    clipByTfId,
    clipById,
    cueById,
    fxById,
    getTfId(clip) {
      return tfIdByClipId.get(clip.id) || clip.id;
    },
    findClip(id) {
      return clipByTfId.get(id) || clipById.get(id) || null;
    },
  };
}

function resolveMusicState(project) {
  const lock = project?.musicLock;
  if (!lock) return { state: 'unlocked', dropBar: null, dropSec: null };
  const state = lock.state || 'locked';
  const fps = lock.fps || project?.metadata?.fps || 24;
  let dropSec = null;
  let dropBar = null;
  if (typeof lock.dropFrame === 'number' && lock.dropFrame > 0) {
    dropSec = roundSec(lock.dropFrame / fps);
    const bpm = project?.beatGrid?.bpm || 120;
    const barDuration = (4 * 60) / bpm;
    dropBar = Math.max(1, Math.round(dropSec / barDuration) + 1);
  }
  return { state, dropBar, dropSec };
}

export function resolveBarStartSec(project, barNum) {
  const bg = project?.beatGrid;
  const beatIdx = Math.round((barNum - 1) * 4);
  if (Array.isArray(bg?.beats) && bg.beats.length > beatIdx && beatIdx >= 0) {
    const pt = bg.beats[beatIdx];
    const fps = bg.fps || project?.metadata?.fps || 24;
    if (typeof pt === 'number') return roundSec(pt);
    if (pt && typeof pt === 'object') {
      if (pt.timeSec !== undefined) return roundSec(pt.timeSec);
      if (pt.frame !== undefined) return roundSec(pt.frame / fps);
    }
  }
  const bpm = bg?.bpm || 120;
  return roundSec(((barNum - 1) * 4 * 60) / bpm);
}

export function resolveDropSec(project) {
  const lock = project?.musicLock;
  if (lock && typeof lock.dropFrame === 'number') {
    const fps = lock.fps || project?.metadata?.fps || 24;
    return roundSec(lock.dropFrame / fps);
  }
  const dropMarker = (project?.markers || []).find((m) => /\bdrop\b/i.test(m.label || ''));
  if (dropMarker) return roundSec(dropMarker.timeSec);
  return null;
}

function getProjectTotalDuration(project) {
  let maxEnd = 0;
  for (const c of project?.timeline?.clips || []) {
    maxEnd = Math.max(maxEnd, (c.startSec || 0) + (c.durationSec || 0));
  }
  const activeCap =
    project?.captions?.tracks?.find((t) => t.id === project.captions.activeTrackId) ||
    project?.captions?.tracks?.[0];
  for (const cue of activeCap?.cues || []) {
    maxEnd = Math.max(maxEnd, cue.endSec || 0);
  }
  return roundSec(maxEnd > 0 ? maxEnd : project?.metadata?.durationSec || 0);
}

// ============================================================================
// Lightweight Lint Collector (for # lint footer)
// ============================================================================

function collectLightweightLint(project, laneMap, elemIndex) {
  const issues = [];
  const clipsByTrack = new Map();
  for (const c of project?.timeline?.clips || []) {
    const arr = clipsByTrack.get(c.trackId) || [];
    arr.push(c);
    clipsByTrack.set(c.trackId, arr);
  }
  for (const [trackId, list] of clipsByTrack.entries()) {
    const lane = laneMap.aliasByTrackId.get(trackId) || trackId;
    const sorted = [...list].sort((a, b) => a.startSec - b.startSec);
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1];
      const cur = sorted[i];
      const prevEnd = roundSec(prev.startSec + prev.durationSec);
      const diff = roundSec(cur.startSec - prevEnd);
      if (diff > 0.05) {
        issues.push(
          `gap (${formatDur(diff)} between ${elemIndex.getTfId(prev)} and ${elemIndex.getTfId(cur)} on ${lane} at ${formatTimecode(prevEnd)})`,
        );
      } else if (diff < -0.02) {
        issues.push(
          `overlap (${formatDur(Math.abs(diff))} between ${elemIndex.getTfId(prev)} and ${elemIndex.getTfId(cur)} on ${lane})`,
        );
      }
    }
  }
  return issues;
}

// ============================================================================
// Element Formatting (overview / cut / full)
// ============================================================================

function getClipTag(clip, track, mediaById) {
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

function formatElementBox(item, detail, { laneMap, mediaById, explicitAnchorSec = null }) {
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

function formatTransitionToken(leftItem, rightItem) {
  if (leftItem.kind !== 'clip' || rightItem.kind !== 'clip') return null;
  const tr = rightItem.clip.transitionIn || leftItem.clip.transitionOut || null;
  if (!tr || !(tr.durationSec > 0)) return null;
  const type = tr.type === 'crossfade' ? 'xfade' : tr.type;
  const dur = formatGapNum(tr.durationSec);
  const dir = tr.direction ? ` ${tr.direction}` : '';
  return `~${type} ${dur}${dir}~`;
}

function normalizeFieldFilters(fields) {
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

function formatCompNum(val, { minDecimals = 0, maxDecimals = 6 } = {}) {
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

function formatEasingToken(easing, bezier) {
  if ((easing === 'bezier' || easing === 'cubicBezier') && Array.isArray(bezier) && bezier.length === 4) {
    return `bezier(${bezier.map((n) => formatCompNum(n)).join(',')})`;
  }
  return easing || 'linear';
}

function matchesFieldFilter(key, filterSet) {
  if (!filterSet) return true;
  const lower = key.toLowerCase();
  for (const prefix of filterSet) {
    if (lower === prefix || lower.startsWith(`${prefix}.`)) return true;
  }
  return false;
}

function collectElementMetaLines(item, project, { laneMap, mediaById, fieldFilter }) {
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

function formatFxLine(region, project, laneMap, elemIndex, detail, fieldFilter) {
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

function computeDenseRunsForLane(laneItems, laneAlias, { activeCommentClipIds, tightMerge = false, expandAll = false, expandIds = new Set() }) {
  const minCount = tightMerge ? 3 : 4;
  const maxAvgDur = tightMerge ? 6.0 : 2.0;

  const isMergeEligible = (item) => {
    if (item.kind !== 'clip') return false;
    const c = item.clip;
    if (c.slot?.status === 'hold') return false;
    if (c.generation && c.generation.status !== 'done') return false;
    if (activeCommentClipIds.has(c.id)) return false;
    return true;
  };

  const segments = [];
  const runs = [];
  let runSeq = 0;
  let i = 0;
  while (i < laneItems.length) {
    if (!isMergeEligible(laneItems[i])) {
      segments.push({ type: 'item', item: laneItems[i] });
      i += 1;
      continue;
    }

    // Greedily extend contiguous run with gaps <= 0.1s
    let j = i + 1;
    while (j < laneItems.length && isMergeEligible(laneItems[j])) {
      const prev = laneItems[j - 1];
      const cur = laneItems[j];
      const gap = roundSec(cur.startSec - prev.endSec);
      if (gap > 0.1001) break;
      j += 1;
    }

    const slice = laneItems.slice(i, j);
    const totalDur = slice.reduce((acc, it) => acc + (it.endSec - it.startSec), 0);
    const avgDur = slice.length > 0 ? totalDur / slice.length : 0;

    if (slice.length >= minCount && avgDur <= maxAvgDur + 1e-4) {
      runSeq += 1;
      const runId = `run_${laneAlias}_${String(runSeq).padStart(2, '0')}`;
      const runMeta = {
        id: runId,
        laneAlias,
        count: slice.length,
        startSec: slice[0].startSec,
        endSec: slice[slice.length - 1].endSec,
        avgSec: roundSec(avgDur),
        items: slice,
        elementIds: slice.map((it) => it.tfId),
        clipIds: slice.map((it) => it.clip.id),
      };
      runs.push(runMeta);

      if (expandAll || expandIds.has(runId)) {
        for (const it of slice) {
          segments.push({ type: 'item', item: it });
        }
      } else {
        segments.push({ type: 'merged_run', run: runMeta });
      }
      i = j;
    } else {
      for (const it of slice) {
        segments.push({ type: 'item', item: it });
      }
      i = j;
    }
  }

  return { segments, runs };
}

// ============================================================================
// Core Printer & Budget / Pagination Engine
// ============================================================================

function collectAllElements(project, laneMap, elemIndex, { includeCaptions = true } = {}) {
  const elements = [];
  for (const clip of project?.timeline?.clips || []) {
    const laneInfo = laneMap.resolveLane(clip.trackId);
    const track = laneInfo?.track || { id: clip.trackId, kind: 'video', order: 0 };
    const laneAlias = laneInfo?.alias || clip.trackId;
    const laneOrder = laneInfo?.order ?? 0;
    elements.push({
      kind: 'clip',
      id: clip.id,
      tfId: elemIndex.getTfId(clip),
      trackId: clip.trackId,
      laneAlias,
      laneOrder,
      track,
      clip,
      startSec: roundSec(clip.startSec),
      endSec: roundSec(clip.startSec + clip.durationSec),
      durationSec: roundSec(clip.durationSec),
    });
  }

  if (includeCaptions && laneMap.activeCapTrack) {
    const capLane = laneMap.lanes.find((l) => l.tfKind === 'captions');
    const laneAlias = capLane?.alias || 'C1';
    const laneOrder = capLane?.order ?? laneMap.lanes.length;
    const trackId = capLane?.trackId || laneMap.activeCapTrack.id;
    for (const cue of laneMap.activeCapTrack.cues || []) {
      elements.push({
        kind: 'caption',
        id: cue.id,
        tfId: cue.id,
        trackId,
        laneAlias,
        laneOrder,
        track: capLane?.track || null,
        cue,
        startSec: roundSec(cue.startSec),
        endSec: roundSec(cue.endSec),
        durationSec: roundSec(cue.endSec - cue.startSec),
      });
    }
  }

  // Canonical deterministic ordering per Section 5.2: (startSec, laneOrder, id)
  elements.sort((a, b) => {
    if (Math.abs(a.startSec - b.startSec) > 1e-6) return a.startSec - b.startSec;
    if (a.laneOrder !== b.laneOrder) return a.laneOrder - b.laneOrder;
    return String(a.tfId).localeCompare(String(b.tfId));
  });

  return elements;
}

function renderDocumentSlice({
  project,
  laneMap,
  elemIndex,
  mediaById,
  activeCommentClipIds,
  sliceElements,
  totalElementsCount,
  totalDuration,
  detail,
  focusLaneAlias = null,
  fieldFilter = null,
  windowRange = null,
  pageInfo = null,
  degradedNote = null,
  tightMerge = false,
  expandAll = false,
  expandIds = new Set(),
  studioConfig = null,
  includeFooter = true,
}) {
  const lines = [];
  const fps = project.metadata?.fps || 24;
  const aspect = project.metadata?.canvas?.aspectRatio || '16:9';
  const rev = project.metadata?.revision ?? 0;
  const music = resolveMusicState(project);

  lines.push('@tf 1');

  const projectParts = [
    `@project ${project.metadata.slug}`,
    `rev ${rev}`,
    ` fps ${fps}`,
    ` aspect ${aspect}`,
    ` music ${music.state}`,
  ];
  if (music.dropBar !== null && detail !== 'overview') {
    projectParts.push(`drop=bar${music.dropBar}`);
  }
  if (detail !== 'overview' && totalDuration > 0) {
    projectParts.push(`duration ${formatDur(totalDuration)}`);
  }
  lines.push(projectParts.join(' '));

  // Build # window / focus / degradation header line if needed
  const headerTags = [];
  if (windowRange || pageInfo || focusLaneAlias || degradedNote) {
    const winStart = windowRange
      ? windowRange.startSec
      : sliceElements.length > 0
        ? Math.min(...sliceElements.map((e) => e.startSec))
        : 0;
    const winEnd = windowRange
      ? windowRange.endSec
      : sliceElements.length > 0
        ? Math.max(...sliceElements.map((e) => e.endSec))
        : totalDuration;
    headerTags.push(
      `window ${formatTimecode(winStart)}..${formatTimecode(winEnd)} of ${formatTimecode(totalDuration)}, ${sliceElements.length} of ${totalElementsCount} elements`,
    );
    if (pageInfo) {
      headerTags.push(`page=${pageInfo.page}/${pageInfo.totalPages}`);
    }
    if (focusLaneAlias) {
      headerTags.push(`focus=${focusLaneAlias}(full)`);
      headerTags.push('others=overview');
    } else {
      headerTags.push(`detail=${detail}`);
    }
    if (degradedNote) {
      headerTags.push(`degraded=${degradedNote}`);
    }
    if (pageInfo?.nextCmd) {
      headerTags.push(`next="${pageInfo.nextCmd}"`);
    }
    if (pageInfo?.prevCmd) {
      headerTags.push(`prev="${pageInfo.prevCmd}"`);
    }
    lines.push(`# ${headerTags.join('  ')}`);
  }

  // Group sliceElements by laneAlias
  const itemsByLane = new Map();
  for (const el of sliceElements) {
    const arr = itemsByLane.get(el.laneAlias) || [];
    arr.push(el);
    itemsByLane.set(el.laneAlias, arr);
  }

  const allMergedRuns = [];
  const laneWindowBase = windowRange ? windowRange.startSec : 0;

  // Determine lane order (visual upper-to-lower, then overlay, captions, audio — matching track.order)
  for (const laneInfo of laneMap.lanes) {
    const laneItems = (itemsByLane.get(laneInfo.alias) || []).sort((a, b) => {
      if (Math.abs(a.startSec - b.startSec) > 1e-6) return a.startSec - b.startSec;
      return String(a.tfId).localeCompare(String(b.tfId));
    });

    // Determine effective detail for this lane
    const isFocusedLane =
      focusLaneAlias !== null &&
      (laneInfo.alias === focusLaneAlias || laneInfo.alias.startsWith(`${focusLaneAlias}.`));
    const laneDetail = focusLaneAlias ? (isFocusedLane ? 'full' : 'overview') : detail;

    // Skip empty lanes when windowed or caption lane in overview (unless focused)
    if (laneItems.length === 0) {
      if (laneInfo.tfKind === 'captions' && laneDetail === 'overview' && !isFocusedLane) continue;
      if (windowRange || pageInfo) continue;
      if (laneInfo.tfKind === 'captions') continue;
    }

    // Apply dense-run merge in overview mode
    let segments;
    if (laneDetail === 'overview') {
      const merged = computeDenseRunsForLane(laneItems, laneInfo.alias, {
        activeCommentClipIds,
        tightMerge,
        expandAll,
        expandIds,
      });
      segments = merged.segments;
      allMergedRuns.push(...merged.runs);
    } else {
      segments = laneItems.map((item) => ({ type: 'item', item }));
    }

    // Render lane body
    let body = '';
    let prevEnd = laneWindowBase;
    let prevItem = null;

    for (let idx = 0; idx < segments.length; idx++) {
      const seg = segments[idx];
      const segStart = seg.type === 'item' ? seg.item.startSec : seg.run.startSec;
      const segEnd = seg.type === 'item' ? seg.item.endSec : seg.run.endSec;

      if (idx === 0) {
        const leadingGap = roundSec(segStart - laneWindowBase);
        if (leadingGap > 0.01) {
          body += `-${formatGapNum(leadingGap)}-`;
        }
        const explicitAnchor =
          leadingGap < -0.01 && laneDetail !== 'overview' ? segStart : null;
        if (seg.type === 'item') {
          body += formatElementBox(seg.item, laneDetail, {
            laneMap,
            mediaById,
            explicitAnchorSec: explicitAnchor,
          });
        } else {
          const r = seg.run;
          body += `[${r.count} clips ${formatTimecode(r.startSec)}..${formatTimecode(r.endSec)} avg ${r.avgSec.toFixed(1)}s id=${r.id}]`;
        }
      } else {
        const gap = roundSec(segStart - prevEnd);
        const transToken =
          laneDetail !== 'overview' && seg.type === 'item' && prevItem
            ? formatTransitionToken(prevItem, seg.item)
            : null;
        if (transToken) {
          body += ` ${transToken} `;
        } else if (gap > 0.01) {
          body += ` -${formatGapNum(gap)}- `;
        }
        // Adjacent (gap <= 0.01): emit direct `][` with zero gap
        const explicitAnchor =
          gap < -0.01 && laneDetail !== 'overview' ? segStart : null;
        if (seg.type === 'item') {
          body += formatElementBox(seg.item, laneDetail, {
            laneMap,
            mediaById,
            explicitAnchorSec: explicitAnchor,
          });
        } else {
          const r = seg.run;
          body += `[${r.count} clips ${formatTimecode(r.startSec)}..${formatTimecode(r.endSec)} avg ${r.avgSec.toFixed(1)}s id=${r.id}]`;
        }
      }

      prevEnd = segEnd;
      prevItem = seg.type === 'item' ? seg.item : null;
    }

    // Lane flags
    const flags = [];
    if (laneInfo.track?.muted) flags.push('muted');
    if (laneInfo.track?.visible === false) flags.push('hidden');
    if (laneInfo.track?.locked) flags.push('locked');
    const hasCurves = laneItems.some(
      (it) =>
        it.kind === 'clip' &&
        ((it.clip.keyframes || []).length > 0 || (it.clip.compositingKeyframes || []).length > 0),
    );
    if (hasCurves && (laneDetail === 'cut' || laneDetail === 'full')) flags.push('curves');
    const flagSuffix = flags.length > 0 ? ` [${flags.join(',')}]` : '';

    const laneLabel = `${laneInfo.alias} ${laneInfo.tfKind}`.padEnd(10);
    lines.push(`${laneLabel}: |${body}|${flagSuffix}`);

    // Indented meta blocks for full detail
    if (laneDetail === 'full') {
      for (const seg of segments) {
        if (seg.type !== 'item') continue;
        const metaLines = collectElementMetaLines(seg.item, project, {
          laneMap,
          mediaById,
          fieldFilter,
        });
        if (metaLines.length > 0) {
          lines.push(`  ${seg.item.tfId}:`);
          lines.push(...metaLines);
        }
      }
    }
  }

  // FX regions overlapping current slice/window
  const sliceClipIds = new Set(
    sliceElements.filter((e) => e.kind === 'clip').map((e) => e.clip.id),
  );
  const fxRegions = (project?.timeline?.effectRegions || []).filter((r) => {
    if (windowRange) {
      return r.endSec >= windowRange.startSec - EPS && r.startSec <= windowRange.endSec + EPS;
    }
    if (pageInfo) {
      return sliceClipIds.has(r.upperClipId) || sliceClipIds.has(r.lowerClipId);
    }
    return true;
  });
  for (const r of fxRegions) {
    lines.push(...formatFxLine(r, project, laneMap, elemIndex, detail, fieldFilter));
  }

  // Destinations (only if --fields destinations or full with destinations configured)
  const wantDestinations = fieldFilter && fieldFilter.has('@dest');
  if (wantDestinations && Array.isArray(studioConfig?.destinations)) {
    for (const d of studioConfig.destinations) {
      const framing = d.framing ? ` framing=${d.framing}` : '';
      lines.push(
        `@dest ${d.id} ${d.aspect || '16:9'} ${d.width || 1920}x${d.height || 1080} ${d.fps || 30}fps ${d.lufs ?? -14}LUFS${framing}`,
      );
    }
  }

  // Concise read-only footer (# comments, markers, lint)
  if (includeFooter) {
    const openComments = (project?.comments || []).filter((c) => c.status !== 'resolved');
    if (openComments.length > 0) {
      if (detail === 'overview') {
        lines.push(`# comments: ${openComments.length} open`);
      } else {
        for (const cmt of openComments.slice(0, 5)) {
          const clipRef = cmt.clipId ? ` [${cmt.clipId}]` : '';
          const timeRange =
            cmt.endSec !== undefined
              ? `${formatTimecode(cmt.timeSec)}..${formatTimecode(cmt.endSec)}`
              : formatTimecode(cmt.timeSec);
          const rectPart =
            detail === 'full' && cmt.bbox
              ? ` rect=(${cmt.bbox.x},${cmt.bbox.y},${cmt.bbox.w},${cmt.bbox.h})`
              : '';
          lines.push(
            `# ▲ ${cmt.id} ${timeRange}${clipRef}${rectPart} ${cmt.status} ${JSON.stringify(cmt.text)}`,
          );
        }
        if (openComments.length > 5) {
          lines.push(`# comments: +${openComments.length - 5} more open`);
        }
      }
    }

    if (detail !== 'overview' && (project?.markers?.length || music.dropBar !== null)) {
      const mParts = [];
      if (music.dropBar !== null) {
        mParts.push(`drop=bar${music.dropBar}(f${project.musicLock.dropFrame})`);
      }
      for (const mk of (project.markers || []).slice(0, 4)) {
        mParts.push(`${mk.label}=${formatTimecode(mk.timeSec)}`);
      }
      if (mParts.length > 0) {
        lines.push(`# markers: ${mParts.join(' ')}`);
      }
    }

    const lintIssues = collectLightweightLint(project, laneMap, elemIndex);
    if (lintIssues.length > 0 && !pageInfo) {
      lines.push(`# lint: ${lintIssues.slice(0, 3).join('; ')}`);
    }
  }

  const text = `${lines.join('\n')}\n`;
  return {
    text,
    lineCount: lines.length,
    charCount: text.length,
    mergedRuns: allMergedRuns,
    elementIds: sliceElements.map((e) => e.tfId),
  };
}

function buildPaginationPartitions({
  allElements,
  project,
  laneMap,
  elemIndex,
  mediaById,
  activeCommentClipIds,
  totalDuration,
  detail,
  focusLaneAlias,
  fieldFilter,
  tightMerge,
  expandAll,
  expandIds,
  studioConfig,
  maxLines,
  maxChars,
  degradedNote,
}) {
  if (allElements.length === 0) {
    return [{ startIdx: 0, endIdx: 0, elements: [], detail, tightMerge }];
  }

  const fits = (slice, effDetail, effTight) => {
    const probe = renderDocumentSlice({
      project,
      laneMap,
      elemIndex,
      mediaById,
      activeCommentClipIds,
      sliceElements: slice,
      totalElementsCount: allElements.length,
      totalDuration,
      detail: effDetail,
      focusLaneAlias,
      fieldFilter,
      pageInfo: {
        page: 99,
        totalPages: 99,
        nextCmd: 'vs timeline --page 100 --detail overview',
        prevCmd: 'vs timeline --page 98 --detail overview',
      },
      degradedNote,
      tightMerge: effTight,
      expandAll,
      expandIds,
      studioConfig,
      includeFooter: false,
    });
    return probe.lineCount <= maxLines && probe.charCount <= maxChars;
  };

  const partitions = [];
  let cursor = 0;

  while (cursor < allElements.length) {
    const remaining = allElements.length - cursor;
    let effDetail = detail;
    let effTight = tightMerge;

    // Ensure at least 1 element fits (degrade single-page detail if needed)
    if (!fits(allElements.slice(cursor, cursor + 1), effDetail, effTight)) {
      if (effDetail === 'full') effDetail = 'cut';
      if (!fits(allElements.slice(cursor, cursor + 1), effDetail, effTight)) {
        effDetail = 'overview';
        effTight = true;
      }
    }

    // Binary search for max count in [1..remaining] that fits strictly within budget
    let lo = 1;
    let hi = remaining;
    let best = 1;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const cand = allElements.slice(cursor, cursor + mid);
      if (fits(cand, effDetail, effTight)) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    partitions.push({
      startIdx: cursor,
      endIdx: cursor + best,
      elements: allElements.slice(cursor, cursor + best),
      detail: effDetail,
      tightMerge: effTight,
    });
    cursor += best;
  }

  return partitions;
}

export function printTimelineFormat(project, options = {}) {
  const fps = project?.metadata?.fps || 24;
  const requestedDetail = ['overview', 'cut', 'full'].includes(options.detail)
    ? options.detail
    : 'cut';
  const maxLines =
    options.maxLines === 0 || options.maxLines === Infinity
      ? Number.MAX_SAFE_INTEGER
      : Math.max(8, Number(options.maxLines ?? DEFAULT_MAX_LINES));
  const maxChars =
    options.maxChars === 0 || options.maxChars === Infinity
      ? Number.MAX_SAFE_INTEGER
      : Math.max(256, Number(options.maxChars ?? DEFAULT_MAX_CHARS));

  const laneMap = buildLaneMap(project);
  const elemIndex = buildElementIndex(project);
  const mediaById = new Map((project?.mediaBin || []).map((m) => [m.id, m]));
  const activeCommentClipIds = new Set(
    (project?.comments || [])
      .filter((c) => c.status !== 'resolved' && c.clipId)
      .map((c) => c.clipId),
  );
  const fieldFilter = normalizeFieldFilters(options.fields);
  const totalDuration = getProjectTotalDuration(project);

  let focusLaneAlias = null;
  if (options.lane) {
    const resolved = laneMap.resolveLane(options.lane);
    if (!resolved) {
      const available = laneMap.lanes.map((l) => l.alias).join(', ');
      throw new HttpError(
        404,
        `Lane "${options.lane}" not found (available: ${available}).`,
        'unknown_lane',
        { rule: 'unknown_lane', elementId: options.lane },
      );
    }
    focusLaneAlias = resolved.alias;
  }

  const expandAll = options.expand === true || options.expand === 'true' || options.expand === 'all';
  const expandIds = new Set(
    typeof options.expand === 'string' && !expandAll
      ? options.expand
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : Array.isArray(options.expand)
        ? options.expand
        : [],
  );

  // Include captions unless pure overview without C1 focus
  const includeCaptions =
    requestedDetail !== 'overview' || focusLaneAlias === 'C1' || Boolean(options.includeCaptions);
  const allElements = collectAllElements(project, laneMap, elemIndex, { includeCaptions });

  // Window filtering (--range or --around + --span)
  let windowRange = null;
  if (options.range) {
    windowRange = parseRangeSpec(options.range, fps);
    if (!windowRange) {
      throw new HttpError(400, `Invalid range "${options.range}".`, 'syntax_error');
    }
  } else if (options.around !== undefined && options.around !== null && options.around !== '') {
    const spanSec =
      options.spanSec !== undefined
        ? Number(options.spanSec)
        : options.span !== undefined
          ? parseDurationToken(String(options.span), fps) ?? Number(options.span)
          : 30;
    const safeSpan = Number.isFinite(spanSec) && spanSec > 0 ? spanSec : 30;
    let centerSec = null;
    const clip = elemIndex.findClip(String(options.around));
    if (clip) {
      centerSec = clip.startSec + clip.durationSec / 2;
    } else if (elemIndex.cueById.has(String(options.around))) {
      const { cue } = elemIndex.cueById.get(String(options.around));
      centerSec = (cue.startSec + cue.endSec) / 2;
    } else {
      centerSec = parseTimeVal(String(options.around), fps);
    }
    if (centerSec === null) {
      throw new HttpError(
        404,
        `Element or time "${options.around}" not found for --around.`,
        'unknown_id',
        { rule: 'unknown_id', elementId: String(options.around) },
      );
    }
    const startSec = roundSec(Math.max(0, centerSec - safeSpan / 2));
    const endSec = roundSec(startSec + safeSpan);
    windowRange = { startSec, endSec };
  }

  let candidateElements = allElements;
  if (windowRange) {
    candidateElements = allElements.filter(
      (el) => el.endSec >= windowRange.startSec - EPS && el.startSec <= windowRange.endSec + EPS,
    );
  }

  const requestedPage =
    options.page !== undefined && options.page !== null && options.page !== ''
      ? Math.max(1, Math.floor(Number(options.page)))
      : null;

  // Explicit --page N: use deterministic exact-once partitioning directly
  if (requestedPage !== null) {
    const partitions = buildPaginationPartitions({
      allElements: candidateElements,
      project,
      laneMap,
      elemIndex,
      mediaById,
      activeCommentClipIds,
      totalDuration,
      detail: requestedDetail,
      focusLaneAlias,
      fieldFilter,
      tightMerge: false,
      expandAll,
      expandIds,
      studioConfig: options.studioConfig,
      maxLines,
      maxChars,
      degradedNote: null,
    });

    const totalPages = partitions.length;
    const clampedPage = Math.min(requestedPage, totalPages);
    const part = partitions[clampedPage - 1];
    const detailArg = part.detail !== 'cut' ? ` --detail ${part.detail}` : '';
    const pageInfo = {
      page: clampedPage,
      totalPages,
      nextCmd:
        clampedPage < totalPages ? `vs timeline --page ${clampedPage + 1}${detailArg}` : null,
      prevCmd: clampedPage > 1 ? `vs timeline --page ${clampedPage - 1}${detailArg}` : null,
    };

    const rendered = renderDocumentSlice({
      project,
      laneMap,
      elemIndex,
      mediaById,
      activeCommentClipIds,
      sliceElements: part.elements,
      totalElementsCount: allElements.length,
      totalDuration,
      detail: part.detail,
      focusLaneAlias,
      fieldFilter,
      windowRange: null,
      pageInfo,
      degradedNote:
        part.detail !== requestedDetail ? `${requestedDetail}->${part.detail} (budget)` : null,
      tightMerge: part.tightMerge,
      expandAll,
      expandIds,
      studioConfig: options.studioConfig,
      includeFooter: false,
    });

    return {
      text: rendered.text,
      detail: part.detail,
      requestedDetail,
      degraded: part.detail !== requestedDetail ? `${requestedDetail}->${part.detail}` : null,
      lineCount: rendered.lineCount,
      charCount: rendered.charCount,
      page: clampedPage,
      totalPages,
      totalElements: allElements.length,
      shownElements: part.elements.length,
      elementIds: rendered.elementIds,
      mergedRuns: rendered.mergedRuns,
      window: {
        startSec: part.elements[0]?.startSec ?? 0,
        endSec: part.elements.length > 0 ? Math.max(...part.elements.map((e) => e.endSec)) : 0,
      },
      nextPage: clampedPage < totalPages ? clampedPage + 1 : null,
      prevPage: clampedPage > 1 ? clampedPage - 1 : null,
      revision: project.metadata?.revision ?? 0,
    };
  }

  // Otherwise run the deterministic budget degradation ladder (never silently truncates!)
  const tryRender = (effDetail, effTight, degradedNote) =>
    renderDocumentSlice({
      project,
      laneMap,
      elemIndex,
      mediaById,
      activeCommentClipIds,
      sliceElements: candidateElements,
      totalElementsCount: allElements.length,
      totalDuration,
      detail: effDetail,
      focusLaneAlias,
      fieldFilter,
      windowRange,
      pageInfo: null,
      degradedNote,
      tightMerge: effTight,
      expandAll,
      expandIds,
      studioConfig: options.studioConfig,
      includeFooter: true,
    });

  const fitsBudget = (r) => r.lineCount <= maxLines && r.charCount <= maxChars;
  const budgetTag = `(budget ${maxLines} lines, ${maxChars} chars)`;

  // Step 0: Requested detail as-is
  let res = tryRender(requestedDetail, false, null);
  let effectiveDetail = requestedDetail;
  let degraded = null;

  if (!fitsBudget(res)) {
    // Step 1: full -> cut
    if (requestedDetail === 'full') {
      effectiveDetail = 'cut';
      degraded = `full->cut ${budgetTag}`;
      res = tryRender('cut', false, degraded);
    }
    // Step 2: -> overview
    if (!fitsBudget(res) && (requestedDetail === 'full' || requestedDetail === 'cut')) {
      effectiveDetail = 'overview';
      degraded = `${requestedDetail}->overview ${budgetTag}`;
      res = tryRender('overview', false, degraded);
    }
    // Step 3: -> overview+merge (tightened)
    if (!fitsBudget(res)) {
      effectiveDetail = 'overview';
      degraded = `${requestedDetail}->overview+merge ${budgetTag}`;
      res = tryRender('overview', true, degraded);
    }
    // Step 4: Auto-window Page 1 (guaranteed within budget!)
    if (!fitsBudget(res)) {
      const partitions = buildPaginationPartitions({
        allElements: candidateElements,
        project,
        laneMap,
        elemIndex,
        mediaById,
        activeCommentClipIds,
        totalDuration,
        detail: 'overview',
        focusLaneAlias: null,
        fieldFilter,
        tightMerge: true,
        expandAll,
        expandIds,
        studioConfig: options.studioConfig,
        maxLines,
        maxChars,
        degradedNote: `${requestedDetail}->overview+page1 ${budgetTag}`,
      });
      const totalPages = partitions.length;
      const part = partitions[0];
      const pageInfo = {
        page: 1,
        totalPages,
        nextCmd: totalPages > 1 ? `vs timeline --page 2 --detail overview` : null,
        prevCmd: null,
      };
      degraded = `${requestedDetail}->overview+page1 ${budgetTag}`;
      res = renderDocumentSlice({
        project,
        laneMap,
        elemIndex,
        mediaById,
        activeCommentClipIds,
        sliceElements: part.elements,
        totalElementsCount: allElements.length,
        totalDuration,
        detail: part.detail,
        focusLaneAlias: null,
        fieldFilter,
        windowRange: null,
        pageInfo,
        degradedNote: degraded,
        tightMerge: part.tightMerge,
        expandAll,
        expandIds,
        studioConfig: options.studioConfig,
        includeFooter: false,
      });
      return {
        text: res.text,
        detail: part.detail,
        requestedDetail,
        degraded,
        lineCount: res.lineCount,
        charCount: res.charCount,
        page: 1,
        totalPages,
        totalElements: allElements.length,
        shownElements: part.elements.length,
        elementIds: res.elementIds,
        mergedRuns: res.mergedRuns,
        window: {
          startSec: part.elements[0]?.startSec ?? 0,
          endSec: part.elements.length > 0 ? Math.max(...part.elements.map((e) => e.endSec)) : 0,
        },
        nextPage: totalPages > 1 ? 2 : null,
        prevPage: null,
        revision: project.metadata?.revision ?? 0,
      };
    }
  }

  return {
    text: res.text,
    detail: effectiveDetail,
    requestedDetail,
    degraded,
    lineCount: res.lineCount,
    charCount: res.charCount,
    page: 1,
    totalPages: 1,
    totalElements: allElements.length,
    shownElements: candidateElements.length,
    elementIds: res.elementIds,
    mergedRuns: res.mergedRuns,
    window: windowRange || { startSec: 0, endSec: totalDuration },
    nextPage: null,
    prevPage: null,
    revision: project.metadata?.revision ?? 0,
  };
}

export function showElement(project, elementId, options = {}) {
  const laneMap = buildLaneMap(project);
  const elemIndex = buildElementIndex(project);
  const mediaById = new Map((project?.mediaBin || []).map((m) => [m.id, m]));
  const fieldFilter = normalizeFieldFilters(options.fields);
  const totalDuration = getProjectTotalDuration(project);
  const allElements = collectAllElements(project, laneMap, elemIndex, { includeCaptions: true });

  // Check clips/slots
  const clip = elemIndex.findClip(elementId);
  if (clip) {
    const item = allElements.find((e) => e.kind === 'clip' && e.clip.id === clip.id);
    const windowRange = { startSec: item.startSec, endSec: item.endSec };
    const rendered = renderDocumentSlice({
      project,
      laneMap,
      elemIndex,
      mediaById,
      activeCommentClipIds: new Set(),
      sliceElements: [item],
      totalElementsCount: allElements.length,
      totalDuration,
      detail: 'full',
      fieldFilter,
      windowRange,
      includeFooter: false,
    });
    // Append any active comments specifically on this clip
    const extraLines = [];
    const clipComments = (project?.comments || []).filter(
      (c) => c.clipId === clip.id && c.status !== 'resolved',
    );
    for (const cmt of clipComments) {
      extraLines.push(
        `# ▲ ${cmt.id} ${formatTimecode(cmt.timeSec)} [${item.tfId}] ${cmt.status} ${JSON.stringify(cmt.text)}`,
      );
    }
    const text =
      extraLines.length > 0 ? `${rendered.text}${extraLines.join('\n')}\n` : rendered.text;
    return {
      text,
      elementId: item.tfId,
      clipId: clip.id,
      kind: clip.slot ? 'slot' : clip.overlay ? 'overlay' : clip.generation ? 'generation' : 'clip',
      window: windowRange,
      revision: project.metadata?.revision ?? 0,
    };
  }

  // Check caption cues
  if (elemIndex.cueById.has(elementId)) {
    const item = allElements.find((e) => e.kind === 'caption' && e.id === elementId);
    const windowRange = { startSec: item.startSec, endSec: item.endSec };
    const rendered = renderDocumentSlice({
      project,
      laneMap,
      elemIndex,
      mediaById,
      activeCommentClipIds: new Set(),
      sliceElements: [item],
      totalElementsCount: allElements.length,
      totalDuration,
      detail: 'full',
      fieldFilter,
      windowRange,
      includeFooter: false,
    });
    return {
      text: rendered.text,
      elementId: item.tfId,
      kind: 'caption',
      window: windowRange,
      revision: project.metadata?.revision ?? 0,
    };
  }

  // Check FX regions
  const region = elemIndex.fxById.get(elementId);
  if (region) {
    const fps = project.metadata?.fps || 24;
    const aspect = project.metadata?.canvas?.aspectRatio || '16:9';
    const music = resolveMusicState(project);
    const lines = [
      '@tf 1',
      `@project ${project.metadata.slug} rev ${project.metadata.revision ?? 0}  fps ${fps}  aspect ${aspect}  music ${music.state}`,
      `# window ${formatTimecode(region.startSec)}..${formatTimecode(region.endSec)} of ${formatTimecode(totalDuration)}, 1 of ${allElements.length} elements  detail=full`,
      ...formatFxLine(region, project, laneMap, elemIndex, 'full', fieldFilter),
    ];
    return {
      text: `${lines.join('\n')}\n`,
      elementId: region.id,
      kind: 'fx',
      window: { startSec: region.startSec, endSec: region.endSec },
      revision: project.metadata?.revision ?? 0,
    };
  }

  throw new HttpError(
    404,
    `Element "${elementId}" not found in project.`,
    'unknown_id',
    { rule: 'unknown_id', elementId },
  );
}

export function printAffectedLaneRows(project, trackIds = []) {
  const laneMap = buildLaneMap(project);
  const elemIndex = buildElementIndex(project);
  const mediaById = new Map((project?.mediaBin || []).map((m) => [m.id, m]));
  const allElements = collectAllElements(project, laneMap, elemIndex, { includeCaptions: false });
  const targetTrackIds = new Set(trackIds.filter(Boolean));
  const targetAliases = new Set();
  for (const tid of targetTrackIds) {
    const info = laneMap.resolveLane(tid);
    if (info) targetAliases.add(info.alias);
  }

  const outLines = [];
  for (const laneInfo of laneMap.lanes) {
    if (targetAliases.size > 0 && !targetAliases.has(laneInfo.alias)) continue;
    const laneItems = allElements.filter((e) => e.laneAlias === laneInfo.alias);
    let body = '';
    let prevEnd = 0;
    let prevItem = null;
    for (let i = 0; i < laneItems.length; i++) {
      const it = laneItems[i];
      if (i === 0) {
        if (it.startSec > 0.01) body += `-${formatGapNum(it.startSec)}-`;
      } else {
        const trans = prevItem ? formatTransitionToken(prevItem, it) : null;
        const gap = roundSec(it.startSec - prevEnd);
        if (trans) body += ` ${trans} `;
        else if (gap > 0.01) body += ` -${formatGapNum(gap)}- `;
      }
      body += formatElementBox(it, 'cut', { laneMap, mediaById });
      prevEnd = it.endSec;
      prevItem = it;
    }
    const label = `${laneInfo.alias} ${laneInfo.tfKind}`.padEnd(10);
    outLines.push(`${label}: |${body}|`);
  }
  return outLines.join('\n');
}

// ============================================================================
// Complete @tf 1 Parser (with Exact 1-Based Line & Column Diagnostics)
// ============================================================================

function makeDiagnostic({ line, column, elementId = null, rule, code = null, status = 400, message }) {
  return {
    line,
    column,
    elementId,
    rule,
    code: code || rule,
    status,
    message,
  };
}

function parseElementBoxContent(content, lineNum, boxColStart, fps) {
  const trimmed = content.trim();
  const leadOffset = content.indexOf(trimmed);
  const contentCol = boxColStart + 1 + Math.max(0, leadOffset);

  if (!trimmed) {
    return {
      error: makeDiagnostic({
        line: lineNum,
        column: boxColStart,
        rule: 'syntax_error',
        message: 'Empty element box "[]".',
      }),
    };
  }

  // Check merged run: [12 clips 0:41..0:58 avg 1.4s id=run_V1_01]
  const mergedMatch = trimmed.match(
    /^(\d+)\s+clips\s+(\S+)\.\.(\S+)\s+avg\s+(\S+)(?:\s+id=([^\s\]]+))?$/,
  );
  if (mergedMatch) {
    const count = Number(mergedMatch[1]);
    const startSec = parseTimeVal(mergedMatch[2], fps);
    const endSec = parseTimeVal(mergedMatch[3], fps);
    const avgSec = parseDurationToken(mergedMatch[4], fps);
    if (startSec === null || endSec === null || avgSec === null) {
      return {
        error: makeDiagnostic({
          line: lineNum,
          column: contentCol,
          elementId: mergedMatch[5] || null,
          rule: 'syntax_error',
          message: `Malformed merged run time/duration in "[${trimmed}]".`,
        }),
      };
    }
    return {
      node: {
        type: 'merged_run',
        count,
        startStr: mergedMatch[2],
        endStr: mergedMatch[3],
        startSec,
        endSec,
        avgSec,
        id: mergedMatch[5] || null,
        line: lineNum,
        column: boxColStart,
        raw: trimmed,
      },
    };
  }

  // Tokenize inside element box preserving parenthesized constraints `(...)`
  const tokens = [];
  let i = 0;
  while (i < content.length) {
    while (i < content.length && /\s/.test(content[i])) i += 1;
    if (i >= content.length) break;
    const tokStart = i;
    if (content[i] === '(') {
      let depth = 1;
      i += 1;
      while (i < content.length && depth > 0) {
        if (content[i] === '(') depth += 1;
        else if (content[i] === ')') depth -= 1;
        i += 1;
      }
      if (depth !== 0) {
        return {
          error: makeDiagnostic({
            line: lineNum,
            column: boxColStart + 1 + tokStart,
            rule: 'syntax_error',
            message: `Unclosed constraint parenthesis in "[${trimmed}]".`,
          }),
        };
      }
      tokens.push({ text: content.slice(tokStart, i), col: boxColStart + 1 + tokStart });
    } else {
      while (i < content.length && !/\s/.test(content[i])) i += 1;
      tokens.push({ text: content.slice(tokStart, i), col: boxColStart + 1 + tokStart });
    }
  }

  if (tokens.length < 2) {
    return {
      error: makeDiagnostic({
        line: lineNum,
        column: boxColStart,
        elementId: tokens[0]?.text || null,
        rule: 'syntax_error',
        message: `Element box "[${trimmed}]" must contain an id and a duration.`,
      }),
    };
  }

  const elemId = tokens[0].text;
  if (!/^[A-Za-z0-9_./-]+$/.test(elemId)) {
    return {
      error: makeDiagnostic({
        line: lineNum,
        column: tokens[0].col,
        elementId: elemId,
        rule: 'syntax_error',
        message: `Invalid element ID "${elemId}".`,
      }),
    };
  }

  // Find the duration token (either tokens[1] or tokens[2] if tokens[1] is elem_tag)
  let durIdx = -1;
  let durationSec = null;
  let tag = null;

  const tryDur1 = parseDurationToken(tokens[1].text, fps);
  if (tryDur1 !== null) {
    durIdx = 1;
    durationSec = tryDur1;
  } else if (tokens.length >= 3) {
    const tryDur2 = parseDurationToken(tokens[2].text, fps);
    if (tryDur2 !== null) {
      tag = tokens[1].text;
      durIdx = 2;
      durationSec = tryDur2;
    }
  }

  if (durIdx < 0 || durationSec === null || durationSec <= 0) {
    return {
      error: makeDiagnostic({
        line: lineNum,
        column: tokens[1].col,
        elementId: elemId,
        rule: 'syntax_error',
        message: `Missing or invalid duration in element "${elemId}".`,
      }),
    };
  }

  const modifiers = [];
  let anchor = null;
  const constraints = [];
  let duck = null;
  let speed = null;
  const statusTokens = [];
  if (tag && tag.startsWith('!')) {
    statusTokens.push({ value: tag.slice(1), line: lineNum, column: tokens[1].col });
  }

  for (let t = durIdx + 1; t < tokens.length; t++) {
    const tok = tokens[t];
    if (tok.text.startsWith('@')) {
      const ref = tok.text.slice(1);
      if (!ref) {
        return {
          error: makeDiagnostic({
            line: lineNum,
            column: tok.col,
            elementId: elemId,
            rule: 'syntax_error',
            message: `Empty anchor "@" on element "${elemId}".`,
          }),
        };
      }
      anchor = { ref, line: lineNum, column: tok.col };
      modifiers.push({ type: 'anchor', ...anchor });
    } else if (tok.text.startsWith('(') && tok.text.endsWith(')')) {
      const inner = tok.text.slice(1, -1).trim();
      if (!inner) {
        return {
          error: makeDiagnostic({
            line: lineNum,
            column: tok.col,
            elementId: elemId,
            rule: 'syntax_error',
            message: `Empty constraint "()" on element "${elemId}".`,
          }),
        };
      }
      const exprParts = inner.split(',').map((s) => s.trim());
      for (const ep of exprParts) {
        const cm = ep.match(/^(>=|<=|=)(.+)$/);
        if (!cm) {
          return {
            error: makeDiagnostic({
              line: lineNum,
              column: tok.col,
              elementId: elemId,
              rule: 'syntax_error',
              message: `Invalid constraint expression "${ep}" on element "${elemId}".`,
            }),
          };
        }
        const op = cm[1];
        const valRaw = cm[2].trim();
        const durVal = parseDurationToken(valRaw, fps);
        const expr = {
          op,
          rawValue: valRaw,
          durationSec: durVal,
          refElemId: durVal === null ? valRaw : null,
          line: lineNum,
          column: tok.col,
        };
        constraints.push(expr);
      }
      modifiers.push({ type: 'constraint', exprs: constraints, line: lineNum, column: tok.col });
    } else if (tok.text === 'duck') {
      const nextTok = tokens[t + 1];
      if (!nextTok) {
        return {
          error: makeDiagnostic({
            line: lineNum,
            column: tok.col,
            elementId: elemId,
            rule: 'syntax_error',
            message: `Expected "<dB><<lane>" after "duck" on element "${elemId}".`,
          }),
        };
      }
      const dm = nextTok.text.match(/^(-?\d+(?:\.\d+)?)dB<([A-Za-z0-9_./-]+)$/);
      if (!dm) {
        return {
          error: makeDiagnostic({
            line: lineNum,
            column: nextTok.col,
            elementId: elemId,
            rule: 'syntax_error',
            message: `Invalid duck specification "${nextTok.text}" on element "${elemId}" (expected e.g. -12dB<V1).`,
          }),
        };
      }
      duck = {
        targetDb: Number(dm[1]),
        triggerLane: dm[2],
        line: lineNum,
        column: tok.col,
        laneColumn: nextTok.col + nextTok.text.indexOf('<') + 1,
      };
      modifiers.push({ type: 'duck', ...duck });
      t += 1;
    } else if (/^(\d+(?:\.\d+)?|\.\d+)x(!)?$/.test(tok.text)) {
      const sm = tok.text.match(/^(\d+(?:\.\d+)?|\.\d+)x(!)?$/);
      speed = {
        value: Number(sm[1]),
        locked: Boolean(sm[2]),
        line: lineNum,
        column: tok.col,
      };
      modifiers.push({ type: 'speed', ...speed });
    } else if (tok.text.startsWith('!') && tok.text.length > 1) {
      statusTokens.push({ value: tok.text.slice(1), line: lineNum, column: tok.col });
      modifiers.push({ type: 'status', value: tok.text.slice(1), line: lineNum, column: tok.col });
    } else {
      return {
        error: makeDiagnostic({
          line: lineNum,
          column: tok.col,
          elementId: elemId,
          rule: 'syntax_error',
          message: `Unexpected modifier token "${tok.text}" in element "${elemId}".`,
        }),
      };
    }
  }

  return {
    node: {
      type: 'element',
      id: elemId,
      tag,
      durationSec,
      rawDuration: tokens[durIdx].text,
      anchor,
      constraints,
      duck,
      speed,
      statusTokens,
      modifiers,
      line: lineNum,
      column: boxColStart,
      durColumn: tokens[durIdx].col,
    },
  };
}

function parseLaneBody(bodyStr, lineNum, bodyStartCol, fps) {
  const items = [];
  const separators = [];
  let leadingGap = null;
  let trailingGap = null;

  let i = 0;
  const len = bodyStr.length;
  const skipWs = () => {
    while (i < len && /\s/.test(bodyStr[i])) i += 1;
  };

  skipWs();
  // Optional leading gap: -<dur>-
  if (i < len && bodyStr[i] === '-') {
    const startCol = bodyStartCol + i;
    const endDash = bodyStr.indexOf('-', i + 1);
    if (endDash < 0) {
      return {
        error: makeDiagnostic({
          line: lineNum,
          column: startCol,
          rule: 'syntax_error',
          message: 'Unclosed leading gap marker "-".',
        }),
      };
    }
    const durRaw = bodyStr.slice(i + 1, endDash).trim();
    const durSec = parseDurationToken(durRaw, fps);
    if (durSec === null) {
      return {
        error: makeDiagnostic({
          line: lineNum,
          column: startCol,
          rule: 'syntax_error',
          message: `Invalid leading gap duration "-${durRaw}-".`,
        }),
      };
    }
    leadingGap = { durationSec: durSec, raw: durRaw, line: lineNum, column: startCol };
    i = endDash + 1;
  }

  while (i < len) {
    skipWs();
    if (i >= len) break;

    // If we already parsed an item, check separator or trailing gap
    if (items.length > 0) {
      if (bodyStr[i] === '-') {
        const startCol = bodyStartCol + i;
        const endDash = bodyStr.indexOf('-', i + 1);
        if (endDash < 0) {
          return {
            error: makeDiagnostic({
              line: lineNum,
              column: startCol,
              rule: 'syntax_error',
              message: 'Unclosed gap marker "-".',
            }),
          };
        }
        const durRaw = bodyStr.slice(i + 1, endDash).trim();
        const durSec = parseDurationToken(durRaw, fps);
        if (durSec === null) {
          return {
            error: makeDiagnostic({
              line: lineNum,
              column: startCol,
              rule: 'syntax_error',
              message: `Invalid gap duration "-${durRaw}-".`,
            }),
          };
        }
        i = endDash + 1;
        skipWs();
        if (i >= len) {
          trailingGap = { durationSec: durSec, raw: durRaw, line: lineNum, column: startCol };
          break;
        }
        separators.push({ type: 'gap', durationSec: durSec, raw: durRaw, line: lineNum, column: startCol });
      } else if (bodyStr[i] === '~') {
        const startCol = bodyStartCol + i;
        const endTilde = bodyStr.indexOf('~', i + 1);
        if (endTilde < 0) {
          return {
            error: makeDiagnostic({
              line: lineNum,
              column: startCol,
              rule: 'syntax_error',
              message: 'Unclosed transition marker "~".',
            }),
          };
        }
        const inner = bodyStr.slice(i + 1, endTilde).trim();
        const tParts = inner.split(/\s+/).filter(Boolean);
        if (tParts.length < 2 || tParts.length > 3) {
          return {
            error: makeDiagnostic({
              line: lineNum,
              column: startCol,
              rule: 'syntax_error',
              message: `Invalid transition "~${inner}~" (expected "~<type> <dur> [dir]~").`,
            }),
          };
        }
        const tType = tParts[0];
        if (!VALID_TRANS_TYPES.has(tType)) {
          return {
            error: makeDiagnostic({
              line: lineNum,
              column: startCol + 1,
              rule: 'syntax_error',
              message: `Unknown transition type "${tType}".`,
            }),
          };
        }
        const tDur = parseDurationToken(tParts[1], fps);
        if (tDur === null || tDur <= 0) {
          return {
            error: makeDiagnostic({
              line: lineNum,
              column: startCol,
              rule: 'syntax_error',
              message: `Invalid transition duration "${tParts[1]}".`,
            }),
          };
        }
        const tDir = tParts[2] || undefined;
        if (tDir && !VALID_TRANS_DIRS.has(tDir)) {
          return {
            error: makeDiagnostic({
              line: lineNum,
              column: startCol,
              rule: 'syntax_error',
              message: `Invalid transition direction "${tDir}".`,
            }),
          };
        }
        separators.push({
          type: 'transition',
          transType: tType === 'xfade' ? 'crossfade' : tType,
          durationSec: tDur,
          direction: tDir,
          line: lineNum,
          column: startCol,
        });
        i = endTilde + 1;
        skipWs();
      } else if (bodyStr[i] === '[') {
        separators.push({ type: 'adjacency', durationSec: 0, line: lineNum, column: bodyStartCol + i });
      } else {
        return {
          error: makeDiagnostic({
            line: lineNum,
            column: bodyStartCol + i,
            rule: 'syntax_error',
            message: `Unexpected character "${bodyStr[i]}" between lane elements.`,
          }),
        };
      }
    }

    skipWs();
    if (i >= len) break;

    if (bodyStr[i] !== '[') {
      return {
        error: makeDiagnostic({
          line: lineNum,
          column: bodyStartCol + i,
          rule: 'syntax_error',
          message: `Expected "[" to start lane element, got "${bodyStr[i]}".`,
        }),
      };
    }

    const boxCol = bodyStartCol + i;
    const closeIdx = bodyStr.indexOf(']', i + 1);
    if (closeIdx < 0) {
      return {
        error: makeDiagnostic({
          line: lineNum,
          column: boxCol,
          rule: 'syntax_error',
          message: `Unclosed element bracket near "${bodyStr.slice(i, Math.min(len, i + 30))}".`,
        }),
      };
    }
    const innerContent = bodyStr.slice(i + 1, closeIdx);
    const parsedBox = parseElementBoxContent(innerContent, lineNum, boxCol, fps);
    if (parsedBox.error) return { error: parsedBox.error };
    items.push(parsedBox.node);
    i = closeIdx + 1;
  }

  return { leadingGap, trailingGap, items, separators };
}

// ============================================================================
// Generalized Compositing Meta Parsers & Validators (xf.*, mask.<n>.*, key.*)
// ============================================================================

function parseStrictNumber(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function parseUnitNumber(raw, unitSuffix) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  const re = new RegExp(`^([+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+))(?:${unitSuffix})?$`, 'i');
  const m = s.match(re);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

function tokenizeParenAware(str) {
  const tokens = [];
  let i = 0;
  const len = str.length;
  while (i < len) {
    while (i < len && /\s/.test(str[i])) i += 1;
    if (i >= len) break;
    const start = i;
    let depth = 0;
    while (i < len) {
      const ch = str[i];
      if (ch === '(') {
        depth += 1;
        i += 1;
      } else if (ch === ')') {
        depth -= 1;
        if (depth < 0) return { error: 'Unmatched closing parenthesis ")"' };
        i += 1;
      } else if (depth === 0 && /\s/.test(ch)) {
        break;
      } else {
        i += 1;
      }
    }
    if (depth !== 0) return { error: 'Unclosed parenthesis "("' };
    tokens.push(str.slice(start, i));
  }
  return { tokens };
}

function parseXfMetaEntry(key, value, { line, column, elementId }) {
  const bad = (message) => ({
    error: makeDiagnostic({
      line,
      column,
      elementId,
      rule: 'invalid_transform',
      status: 400,
      message,
    }),
  });

  switch (key) {
    case 'xf.pos': {
      const parts = value.split(',');
      if (parts.length !== 2) {
        return bad(`"${key}" expects "<x>,<y>" (got "${value}").`);
      }
      const x = parseStrictNumber(parts[0]);
      const y = parseStrictNumber(parts[1]);
      if (x === null || y === null) {
        return bad(`"${key}" coordinates must be finite numbers (got "${value}").`);
      }
      return { field: 'position', value: { x, y } };
    }
    case 'xf.scale': {
      const parts = value.split(',');
      if (parts.length !== 1 && parts.length !== 2) {
        return bad(`"${key}" expects "<sx>,<sy>" or "<s>" (got "${value}").`);
      }
      const sx = parseStrictNumber(parts[0]);
      const sy = parts.length === 2 ? parseStrictNumber(parts[1]) : sx;
      if (sx === null || sy === null || sx <= 0 || sy <= 0) {
        return bad(`"${key}" scale values must be > 0 (got "${value}").`);
      }
      return { field: 'scale', value: { x: sx, y: sy } };
    }
    case 'xf.rot': {
      const deg = parseUnitNumber(value, 'deg');
      if (deg === null) {
        return bad(`"${key}" must be a finite angle in degrees (got "${value}").`);
      }
      return { field: 'rotation', value: deg };
    }
    case 'xf.anchor': {
      const parts = value.split(',');
      if (parts.length !== 2) {
        return bad(`"${key}" expects "<ax>,<ay>" (got "${value}").`);
      }
      const x = parseStrictNumber(parts[0]);
      const y = parseStrictNumber(parts[1]);
      if (x === null || y === null) {
        return bad(`"${key}" coordinates must be finite numbers (got "${value}").`);
      }
      return { field: 'anchor', value: { x, y } };
    }
    case 'xf.crop': {
      const parts = value.split(',');
      if (parts.length !== 4) {
        return bad(`"${key}" expects "<top>,<right>,<bottom>,<left>" (got "${value}").`);
      }
      const nums = parts.map((p) => parseStrictNumber(p));
      if (nums.some((n) => n === null || n < 0 || n > 1)) {
        return bad(`"${key}" crop edges must be within 0..1 (got "${value}").`);
      }
      const [top, right, bottom, left] = nums;
      if (top + bottom >= 0.98 || left + right >= 0.98) {
        return bad(`"${key}" opposing crop edges must sum to < 0.98 (got "${value}").`);
      }
      return { field: 'crop', value: { top, right, bottom, left } };
    }
    case 'xf.opacity': {
      const op = parseStrictNumber(value);
      if (op === null || op < 0 || op > 1) {
        return bad(`"${key}" ${value} must be within 0..1.`);
      }
      return { field: 'opacity', value: op };
    }
    case 'xf.blend': {
      const mode = value.trim();
      if (!LAYER_BLEND_MODES.includes(mode)) {
        return bad(
          `Unknown "${key}" mode "${mode}" (expected ${LAYER_BLEND_MODES.join(', ')}).`,
        );
      }
      return { field: 'blendMode', value: mode };
    }
    default:
      return bad(`Unknown transform field "${key}".`);
  }
}

function parseMaskPointsString(raw) {
  const segs = raw
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  if (segs.length < 3) return null;
  const points = [];
  let hasBezierHandles = false;
  for (const seg of segs) {
    const coords = seg.split(',').map((c) => parseStrictNumber(c));
    if (coords.some((c) => c === null)) return null;
    if (coords.length === 2) {
      points.push({ x: coords[0], y: coords[1] });
    } else if (coords.length === 6) {
      hasBezierHandles = true;
      points.push({
        x: coords[0],
        y: coords[1],
        inX: coords[2],
        inY: coords[3],
        outX: coords[4],
        outY: coords[5],
      });
    } else {
      return null;
    }
  }
  return { points, hasBezierHandles };
}

function parseMaskMetaEntry(key, value, { line, column, elementId }) {
  const badShape = (message) => ({
    error: makeDiagnostic({
      line,
      column,
      elementId,
      rule: 'invalid_mask_shape',
      status: 400,
      message,
    }),
  });
  const badMode = (message) => ({
    error: makeDiagnostic({
      line,
      column,
      elementId,
      rule: 'invalid_mask_mode',
      status: 400,
      message,
    }),
  });

  const m = key.match(/^mask\.(\d+)\.([A-Za-z_]+)$/);
  if (!m) {
    return badShape(`Malformed mask field "${key}" (expected "mask.<n>.<field>").`);
  }
  const index = Number(m[1]);
  const field = m[2];

  switch (field) {
    case 'shape': {
      const shape = value.trim();
      if (!LAYER_MASK_SHAPES.includes(shape)) {
        return badShape(
          `Unknown mask shape "${shape}" (expected ${LAYER_MASK_SHAPES.join(', ')}).`,
        );
      }
      return { index, field: 'shape', value: shape };
    }
    case 'mode': {
      const mode = value.trim();
      if (!LAYER_MASK_MODES.includes(mode)) {
        return badMode(
          `Unknown mask mode "${mode}" (expected ${LAYER_MASK_MODES.join(', ')}).`,
        );
      }
      return { index, field: 'mode', value: mode };
    }
    case 'points': {
      const parsedPts = parseMaskPointsString(value);
      if (!parsedPts) {
        return badShape(
          `Malformed "${key}" points "${value}" (expected at least 3 "x,y" points separated by ";").`,
        );
      }
      return {
        index,
        field: 'points',
        value: parsedPts.points,
        hasBezierHandles: parsedPts.hasBezierHandles,
      };
    }
    case 'angle': {
      const deg = parseUnitNumber(value, 'deg');
      if (deg === null) return badShape(`Invalid "${key}" angle "${value}".`);
      return { index, field: 'angle', value: deg };
    }
    case 'start_angle':
    case 'startAngle': {
      const deg = parseUnitNumber(value, 'deg');
      if (deg === null) return badShape(`Invalid "${key}" angle "${value}".`);
      return { index, field: 'startAngle', value: deg };
    }
    case 'rotation':
    case 'rot': {
      const deg = parseUnitNumber(value, 'deg');
      if (deg === null) return badShape(`Invalid "${key}" angle "${value}".`);
      return { index, field: 'rotation', value: deg };
    }
    case 'progress': {
      const p = parseStrictNumber(value);
      if (p === null || p < 0 || p > 1) {
        return badShape(`"${key}" progress must be within 0..1 (got "${value}").`);
      }
      return { index, field: 'progress', value: p };
    }
    case 'x':
    case 'y': {
      const n = parseStrictNumber(value);
      if (n === null) return badShape(`"${key}" must be a finite number (got "${value}").`);
      return { index, field, value: n };
    }
    case 'width':
    case 'height': {
      const n = parseStrictNumber(value);
      if (n === null || n < 0) {
        return badShape(`"${key}" must be >= 0 (got "${value}").`);
      }
      return { index, field, value: n };
    }
    case 'center': {
      const parts = value.split(',');
      if (parts.length !== 2) {
        return badShape(`"${key}" expects "<cx>,<cy>" (got "${value}").`);
      }
      const cx = parseStrictNumber(parts[0]);
      const cy = parseStrictNumber(parts[1]);
      if (cx === null || cy === null) {
        return badShape(`"${key}" center coordinates must be finite numbers (got "${value}").`);
      }
      return { index, field: 'center', value: { centerX: cx, centerY: cy } };
    }
    case 'center_x':
    case 'centerX': {
      const n = parseStrictNumber(value);
      if (n === null) return badShape(`"${key}" must be a finite number (got "${value}").`);
      return { index, field: 'centerX', value: n };
    }
    case 'center_y':
    case 'centerY': {
      const n = parseStrictNumber(value);
      if (n === null) return badShape(`"${key}" must be a finite number (got "${value}").`);
      return { index, field: 'centerY', value: n };
    }
    case 'feather': {
      const px = parseUnitNumber(value, 'px');
      if (px === null || px < 0) {
        return badShape(`"${key}" feather must be >= 0px (got "${value}").`);
      }
      return { index, field: 'feather', value: px };
    }
    case 'expansion': {
      const px = parseUnitNumber(value, 'px');
      if (px === null) {
        return badShape(`"${key}" expansion must be a finite pixel value (got "${value}").`);
      }
      return { index, field: 'expansion', value: px };
    }
    case 'invert': {
      const low = value.trim().toLowerCase();
      if (low !== 'true' && low !== 'false') {
        return badShape(`"${key}" must be true or false (got "${value}").`);
      }
      return { index, field: 'invert', value: low === 'true' };
    }
    case 'id': {
      const id = value.trim();
      if (!id) return badShape(`"${key}" cannot be empty.`);
      return { index, field: 'id', value: id };
    }
    default:
      return badShape(`Unknown mask field "${key}".`);
  }
}

function validateKeyframePropValue(property, value) {
  if (property === 'xf.opacity') {
    if (value < 0 || value > 1) return `Keyframe value for "${property}" must be within 0..1 (got ${value}).`;
  } else if (property === 'xf.scale' || property === 'xf.scale.x' || property === 'xf.scale.y') {
    if (value <= 0) return `Keyframe value for "${property}" must be > 0 (got ${value}).`;
  } else if (property.startsWith('xf.crop.')) {
    if (value < 0 || value > 0.95) return `Keyframe value for "${property}" must be within 0..0.95 (got ${value}).`;
  } else {
    const mp = parseMaskPropertyPath(property);
    if (mp) {
      if (mp.field === 'progress' && (value < 0 || value > 1)) {
        return `Keyframe value for "${property}" must be within 0..1 (got ${value}).`;
      }
      if ((mp.field === 'feather' || mp.field === 'width' || mp.field === 'height') && value < 0) {
        return `Keyframe value for "${property}" must be >= 0 (got ${value}).`;
      }
    }
  }
  return null;
}

function parseKeyMetaEntry(key, value, { line, column, elementId }) {
  const prop = key.slice('key.'.length);
  if (!isValidCompositingProperty(prop)) {
    return {
      error: makeDiagnostic({
        line,
        column,
        elementId,
        rule: 'unknown_key_prop',
        status: 400,
        message: `Property "${prop}" is not animatable.`,
      }),
    };
  }

  const tokRes = tokenizeParenAware(value);
  if (tokRes.error) {
    return {
      error: makeDiagnostic({
        line,
        column,
        elementId,
        rule: 'invalid_keyframe',
        status: 400,
        message: `Malformed keyframe line for "${prop}": ${tokRes.error}.`,
      }),
    };
  }

  let easing = 'linear';
  let bezier = null;
  const points = [];

  for (const tok of tokRes.tokens) {
    if (/^ease=/i.test(tok)) {
      const rawEase = tok.slice('ease='.length).trim();
      if (!rawEase || rawEase.toLowerCase() === 'bezier') {
        return {
          error: makeDiagnostic({
            line,
            column,
            elementId,
            rule: 'invalid_easing',
            status: 400,
            message: `Invalid easing "${rawEase || '(empty)'}" (expected linear, ease, in, out, inout, or bezier(x1,y1,x2,y2)).`,
          }),
        };
      }
      try {
        const spec = parseEasingSpec(rawEase);
        easing = spec.easing;
        bezier = spec.bezier || null;
      } catch (err) {
        return {
          error: makeDiagnostic({
            line,
            column,
            elementId,
            rule: 'invalid_easing',
            status: 400,
            message: err.message,
          }),
        };
      }
      continue;
    }

    const eq = tok.indexOf('=');
    if (eq <= 0 || eq === tok.length - 1) {
      return {
        error: makeDiagnostic({
          line,
          column,
          elementId,
          rule: 'invalid_keyframe',
          status: 400,
          message: `Invalid keyframe token "${tok}" on "${key}" (expected "<time>=<value>").`,
        }),
      };
    }

    const timeStr = tok.slice(0, eq).trim();
    const valStr = tok.slice(eq + 1).trim();
    try {
      resolveBeatTimeSec(timeStr, { bpm: 120, fps: 24 }, 0, 24);
    } catch (err) {
      return {
        error: makeDiagnostic({
          line,
          column,
          elementId,
          rule: 'invalid_keyframe',
          status: 400,
          message: err.message,
        }),
      };
    }

    const numVal = parseStrictNumber(valStr);
    if (numVal === null) {
      return {
        error: makeDiagnostic({
          line,
          column,
          elementId,
          rule: 'invalid_keyframe',
          status: 400,
          message: `Invalid numeric keyframe value "${valStr}" in "${tok}".`,
        }),
      };
    }

    const rangeErr = validateKeyframePropValue(prop, numVal);
    if (rangeErr) {
      return {
        error: makeDiagnostic({
          line,
          column,
          elementId,
          rule: 'invalid_keyframe',
          status: 400,
          message: rangeErr,
        }),
      };
    }

    points.push({
      timeStr,
      isBeatRef: timeStr.startsWith('@'),
      value: numVal,
    });
  }

  if (points.length === 0) {
    return {
      error: makeDiagnostic({
        line,
        column,
        elementId,
        rule: 'invalid_keyframe',
        status: 400,
        message: `Keyframe line "${key}" must specify at least one "<time>=<value>" pair.`,
      }),
    };
  }

  return {
    property: prop,
    easing,
    bezier,
    points,
  };
}

function easingsEqual(a, b) {
  const easeA = a?.easing || 'linear';
  const easeB = b?.easing || 'linear';
  if (easeA !== easeB) return false;
  if (easeA === 'bezier') {
    const ba = a?.bezier || [];
    const bb = b?.bezier || [];
    if (ba.length !== 4 || bb.length !== 4) return false;
    return ba.every((v, idx) => Math.abs(v - bb[idx]) <= COMP_EPS);
  }
  return true;
}

function masksEqual(a, b) {
  if (!a || !b) return false;
  if (a.shape !== b.shape) return false;
  if (a.mode !== b.mode) return false;
  if (Boolean(a.invert) !== Boolean(b.invert)) return false;
  if (Math.abs((a.feather ?? 0) - (b.feather ?? 0)) > COMP_EPS) return false;
  if (Math.abs((a.expansion ?? 0) - (b.expansion ?? 0)) > COMP_EPS) return false;

  if (a.shape === 'rect' || a.shape === 'ellipse') {
    return (
      Math.abs((a.x ?? 0.5) - (b.x ?? 0.5)) <= COMP_EPS &&
      Math.abs((a.y ?? 0.5) - (b.y ?? 0.5)) <= COMP_EPS &&
      Math.abs((a.width ?? 0.5) - (b.width ?? 0.5)) <= COMP_EPS &&
      Math.abs((a.height ?? 0.5) - (b.height ?? 0.5)) <= COMP_EPS &&
      Math.abs((a.rotation ?? 0) - (b.rotation ?? 0)) <= COMP_EPS
    );
  }
  if (a.shape === 'linear_wipe') {
    return (
      Math.abs((a.angle ?? 45) - (b.angle ?? 45)) <= COMP_EPS &&
      Math.abs((a.progress ?? 0.5) - (b.progress ?? 0.5)) <= COMP_EPS
    );
  }
  if (a.shape === 'radial_wipe') {
    return (
      Math.abs((a.centerX ?? 0.5) - (b.centerX ?? 0.5)) <= COMP_EPS &&
      Math.abs((a.centerY ?? 0.5) - (b.centerY ?? 0.5)) <= COMP_EPS &&
      Math.abs((a.startAngle ?? 0) - (b.startAngle ?? 0)) <= COMP_EPS &&
      Math.abs((a.progress ?? 0.5) - (b.progress ?? 0.5)) <= COMP_EPS
    );
  }
  if (a.shape === 'polygon' || a.shape === 'bezier') {
    const pa = a.points || [];
    const pb = b.points || [];
    if (pa.length !== pb.length) return false;
    for (let i = 0; i < pa.length; i++) {
      if (Math.abs(pa[i].x - pb[i].x) > COMP_EPS || Math.abs(pa[i].y - pb[i].y) > COMP_EPS) {
        return false;
      }
      if (a.shape === 'bezier') {
        const cmpOpt = (u, v) =>
          (u === undefined && v === undefined) ||
          (u !== undefined && v !== undefined && Math.abs(u - v) <= COMP_EPS);
        if (
          !cmpOpt(pa[i].inX, pb[i].inX) ||
          !cmpOpt(pa[i].inY, pb[i].inY) ||
          !cmpOpt(pa[i].outX, pb[i].outX) ||
          !cmpOpt(pa[i].outY, pb[i].outY)
        ) {
          return false;
        }
      }
    }
    return true;
  }
  return true;
}

function buildMaskPatch(normMask) {
  const { id: _ignoreId, ...rest } = normMask;
  return rest;
}

function parseFxLine(line, lineNum, fps) {
  const headMatch = line.match(/^FX\s*:\s*([A-Za-z0-9_-]+)\(/);
  if (!headMatch) {
    return {
      error: makeDiagnostic({
        line: lineNum,
        column: 1,
        rule: 'syntax_error',
        message: `Malformed FX line: "${line.trim()}".`,
      }),
    };
  }
  const kind = headMatch[1];
  const kindCol = line.indexOf(kind) + 1;
  const openIdx = line.indexOf('(');
  let depth = 0;
  let closeIdx = -1;
  for (let i = openIdx; i < line.length; i++) {
    if (line[i] === '(') depth += 1;
    else if (line[i] === ')') {
      depth -= 1;
      if (depth === 0) {
        closeIdx = i;
        break;
      }
    }
  }
  if (closeIdx < 0) {
    return {
      error: makeDiagnostic({
        line: lineNum,
        column: openIdx + 1,
        rule: 'syntax_error',
        message: `Unclosed parenthesis in FX line: "${line.trim()}".`,
      }),
    };
  }

  const trailing = line.slice(closeIdx + 1).trim();
  let fxId = null;
  if (trailing) {
    const idMatch = trailing.match(/^#([A-Za-z0-9_./-]+)$/);
    if (!idMatch) {
      return {
        error: makeDiagnostic({
          line: lineNum,
          column: closeIdx + 2,
          rule: 'syntax_error',
          message: `Unexpected trailing tokens "${trailing}" on FX line.`,
        }),
      };
    }
    fxId = idMatch[1];
  }

  const inner = line.slice(openIdx + 1, closeIdx).trim();
  const parenCol = openIdx + 2;
  const tokRes = tokenizeParenAware(inner);
  if (tokRes.error) {
    return {
      error: makeDiagnostic({
        line: lineNum,
        column: parenCol,
        elementId: fxId,
        rule: 'syntax_error',
        message: `Malformed FX arguments "${inner}": ${tokRes.error}.`,
      }),
    };
  }
  const parts = tokRes.tokens;

  // Check compositing preset FX invocation:
  //   FX : reveal-diagonal(<clip> [start..end] [angle=45] [feather=14] [beats=3] [ease=inout])
  //   FX : split-2up(<clipA>,<clipB> [direction=tb|lr])
  //   FX : split-3up(<clipA>,<clipB>,<clipC> [direction=tb|lr])
  //   FX : preset(<presetName> <clip1>[,<clip2>...] [params...])
  //   FX : pip(<clip> [corner=br] [scale=0.32])  (without `upper>lower`)
  //   FX : reveal(<clip> [angle=45] [beats=3])   (without `upper>lower`)
  const isExplicitPreset = VALID_PRESET_FX_KINDS.has(kind);
  const isSingleClipPresetForm =
    (kind === 'pip' || kind === 'reveal') && parts.length >= 1 && !parts[0].includes('>');

  if (isExplicitPreset || isSingleClipPresetForm) {
    let presetName = kind === 'reveal' ? 'reveal-diagonal' : kind;
    let argStart = 0;
    if (kind === 'preset') {
      if (parts.length < 2) {
        return {
          error: makeDiagnostic({
            line: lineNum,
            column: parenCol,
            elementId: fxId,
            rule: 'syntax_error',
            message: `FX preset requires "<presetName> <clipId...> [params]".`,
          }),
        };
      }
      presetName = parts[0];
      argStart = 1;
    }

    if (!COMPOSITING_PRESET_NAMES.includes(presetName)) {
      return {
        error: makeDiagnostic({
          line: lineNum,
          column: kindCol,
          elementId: fxId,
          rule: 'invalid_fx_kind',
          message: `Unknown compositing preset "${presetName}" (expected ${COMPOSITING_PRESET_NAMES.join(', ')}).`,
        }),
      };
    }

    if (argStart >= parts.length) {
      return {
        error: makeDiagnostic({
          line: lineNum,
          column: parenCol,
          elementId: fxId,
          rule: 'syntax_error',
          message: `FX preset "${presetName}" requires at least one target clip ID.`,
        }),
      };
    }

    const rawTargets = parts[argStart];
    const targetRefs = rawTargets.includes('>')
      ? rawTargets.split('>').filter(Boolean)
      : rawTargets.split(',').filter(Boolean);
    if (targetRefs.length === 0) {
      return {
        error: makeDiagnostic({
          line: lineNum,
          column: parenCol,
          elementId: fxId,
          rule: 'syntax_error',
          message: `Invalid FX preset target "${rawTargets}".`,
        }),
      };
    }

    let startSec = null;
    let endSec = null;
    let k = argStart + 1;
    if (k < parts.length && parts[k].includes('..') && !parts[k].includes('=')) {
      const rm = parts[k].match(/^(.+)\.\.(.+)$/);
      if (rm) {
        const s = parseTimeVal(rm[1], fps);
        const e = parseTimeVal(rm[2], fps);
        if (s === null || e === null) {
          return {
            error: makeDiagnostic({
              line: lineNum,
              column: line.indexOf(parts[k]) + 1,
              elementId: fxId,
              rule: 'syntax_error',
              message: `Invalid FX time range "${parts[k]}".`,
            }),
          };
        }
        startSec = s;
        endSec = e;
        k += 1;
      }
    }

    const params = {};
    for (; k < parts.length; k++) {
      const kv = parts[k];
      const eq = kv.indexOf('=');
      if (eq <= 0) {
        return {
          error: makeDiagnostic({
            line: lineNum,
            column: line.indexOf(kv) + 1,
            elementId: fxId,
            rule: 'syntax_error',
            message: `Invalid FX preset param "${kv}" (expected key=value).`,
          }),
        };
      }
      const rawKey = kv.slice(0, eq);
      const rawVal = kv.slice(eq + 1).replace(/^"|"$/g, '');
      const key = rawKey === 'dir' ? 'direction' : rawKey;
      const num = parseStrictNumber(rawVal);
      params[key] =
        rawVal === 'true'
          ? true
          : rawVal === 'false'
            ? false
            : num !== null
              ? num
              : rawVal;
    }

    return {
      node: {
        type: 'fx_preset',
        id: fxId,
        presetName,
        targetRefs,
        startSec,
        endSec,
        params,
        meta: [],
        line: lineNum,
        column: 1,
      },
    };
  }

  if (!VALID_FX_KINDS.has(kind)) {
    return {
      error: makeDiagnostic({
        line: lineNum,
        column: kindCol,
        elementId: fxId,
        rule: 'invalid_fx_kind',
        message: `Unsupported FX kind "${kind}" (expected blend, reveal, pip, or compositing preset).`,
      }),
    };
  }

  if (parts.length < 2 || !parts[0].includes('>')) {
    return {
      error: makeDiagnostic({
        line: lineNum,
        column: parenCol,
        elementId: fxId,
        rule: 'syntax_error',
        message: `Malformed FX arguments "${inner}" (expected "<upper>><lower> <start>..<end> [params]").`,
      }),
    };
  }

  const [upperRef, lowerRef] = parts[0].split('>');
  if (!upperRef || !lowerRef) {
    return {
      error: makeDiagnostic({
        line: lineNum,
        column: parenCol,
        elementId: fxId,
        rule: 'syntax_error',
        message: `Invalid FX lane/clip pair "${parts[0]}".`,
      }),
    };
  }

  const rangeMatch = parts[1].match(/^(.+)\.\.(.+)$/);
  if (!rangeMatch) {
    return {
      error: makeDiagnostic({
        line: lineNum,
        column: line.indexOf(parts[1]) + 1,
        elementId: fxId,
        rule: 'syntax_error',
        message: `Invalid FX time range "${parts[1]}" (expected "<start>..<end>").`,
      }),
    };
  }
  const startSec = parseTimeVal(rangeMatch[1], fps);
  const endSec = parseTimeVal(rangeMatch[2], fps);
  if (startSec === null || endSec === null) {
    return {
      error: makeDiagnostic({
        line: lineNum,
        column: line.indexOf(parts[1]) + 1,
        elementId: fxId,
        rule: 'syntax_error',
        message: `Invalid FX timestamps in "${parts[1]}".`,
      }),
    };
  }

  const params = {};
  for (let k = 2; k < parts.length; k++) {
    const kv = parts[k];
    const eq = kv.indexOf('=');
    if (eq <= 0) {
      return {
        error: makeDiagnostic({
          line: lineNum,
          column: line.indexOf(kv) + 1,
          elementId: fxId,
          rule: 'syntax_error',
          message: `Invalid FX param "${kv}" (expected key=value).`,
        }),
      };
    }
    const rawKey = kv.slice(0, eq);
    const rawVal = kv.slice(eq + 1).replace(/^"|"$/g, '');
    const key = rawKey === 'dir' ? 'direction' : rawKey === 'band' ? 'bandWidth' : rawKey;
    const num = Number(rawVal);
    params[key] =
      rawVal === 'true'
        ? true
        : rawVal === 'false'
          ? false
          : rawVal !== '' && !Number.isNaN(num) && /^-?\d+(?:\.\d+)?$/.test(rawVal)
            ? num
            : rawVal;
  }

  return {
    node: {
      type: 'fx',
      id: fxId,
      kind,
      upperRef,
      lowerRef,
      startSec,
      endSec,
      params,
      meta: [],
      line: lineNum,
      column: 1,
    },
  };
}

export function parseTimelineFormat(text) {
  if (typeof text !== 'string') {
    return {
      ok: false,
      ast: null,
      errors: [
        makeDiagnostic({
          line: 1,
          column: 1,
          rule: 'syntax_error',
          message: 'Timeline Format input must be a string.',
        }),
      ],
    };
  }

  const rawLines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const errors = [];

  // 1. Version header
  let idx = 0;
  while (idx < rawLines.length && rawLines[idx].trim() === '') idx += 1;
  if (idx >= rawLines.length) {
    return {
      ok: false,
      ast: null,
      errors: [
        makeDiagnostic({
          line: 1,
          column: 1,
          rule: 'unsupported_tf_version',
          message: 'Expected "@tf 1".',
        }),
      ],
    };
  }

  const versionLine = rawLines[idx].trim();
  const verMatch = versionLine.match(/^@tf\s+(\S+)$/);
  if (!verMatch || verMatch[1] !== '1') {
    return {
      ok: false,
      ast: null,
      errors: [
        makeDiagnostic({
          line: idx + 1,
          column: 1,
          rule: 'unsupported_tf_version',
          message: `Expected "@tf 1", got "${versionLine}".`,
        }),
      ],
    };
  }
  idx += 1;

  // 2. Project header
  while (idx < rawLines.length && (rawLines[idx].trim() === '' || rawLines[idx].trimStart().startsWith('#'))) {
    idx += 1;
  }
  if (idx >= rawLines.length || !rawLines[idx].startsWith('@project ')) {
    return {
      ok: false,
      ast: null,
      errors: [
        makeDiagnostic({
          line: Math.min(idx + 1, rawLines.length),
          column: 1,
          rule: 'syntax_error',
          message: 'Expected "@project <slug> rev <N> fps <F> aspect <A>" header.',
        }),
      ],
    };
  }

  const projLine = rawLines[idx];
  const projLineNum = idx + 1;
  const projMatch = projLine.match(
    /^@project\s+([a-z0-9][a-z0-9_-]*)\s+rev\s+(\d+)\s+fps\s+(\d+(?:\.\d+)?)\s+aspect\s+(\d+:\d+)(?:\s+music\s+(locked|changed|unlocked)(?:\s+drop=([^\s]+))?)?(?:\s+duration\s+([^\s]+))?\s*$/,
  );
  if (!projMatch) {
    return {
      ok: false,
      ast: null,
      errors: [
        makeDiagnostic({
          line: projLineNum,
          column: 1,
          elementId: 'project',
          rule: 'syntax_error',
          message: `Malformed @project header: "${projLine}".`,
        }),
      ],
    };
  }

  const fps = Number(projMatch[3]);
  const projectHeader = {
    slug: projMatch[1],
    rev: Number(projMatch[2]),
    revColumn: projLine.indexOf('rev ') + 5,
    fps,
    fpsColumn: projLine.indexOf('fps ') + 5,
    aspect: projMatch[4],
    aspectColumn: projLine.indexOf('aspect ') + 8,
    musicState: projMatch[5] || null,
    dropRef: projMatch[6] || null,
    durationSec: projMatch[7] ? parseDurationToken(projMatch[7], fps) : null,
    line: projLineNum,
    column: 1,
  };
  idx += 1;

  const ast = {
    version: 1,
    project: projectHeader,
    window: null,
    headerDetail: null,
    lanes: [],
    fx: [],
    destinations: [],
    metaBlocks: new Map(), // elemId -> [{ key, value, line, column }]
    comments: [],
  };

  let currentContext = null; // { kind: 'lane', lane } | { kind: 'meta', elemId } | { kind: 'fx', fx }

  for (; idx < rawLines.length; idx++) {
    const line = rawLines[idx];
    const lineNum = idx + 1;
    const trimmed = line.trim();

    if (trimmed === '') {
      continue;
    }

    // Read-only # comment line
    if (trimmed.startsWith('#')) {
      ast.comments.push({ line: lineNum, text: trimmed });
      // Extract optional # window a..b metadata header
      const winMatch = trimmed.match(/^#\s*window\s+(\S+?)\.\.([^\s,]+)/);
      if (winMatch && !ast.window) {
        const startSec = parseTimeVal(winMatch[1], fps);
        const endSec = parseTimeVal(winMatch[2], fps);
        if (startSec !== null && endSec !== null) {
          ast.window = {
            startStr: winMatch[1],
            endStr: winMatch[2],
            startSec,
            endSec,
            line: lineNum,
            column: line.indexOf('window') + 1,
          };
        }
      }
      const detMatch = trimmed.match(/\bdetail=(overview|cut|full)\b/);
      if (detMatch && !ast.headerDetail) {
        ast.headerDetail = detMatch[1];
      }
      continue;
    }

    // Indented 4-space meta line
    if (/^    \S/.test(line)) {
      const m = line.match(/^    ([A-Za-z0-9_.-]+):\s*(.*)$/);
      if (!m) {
        errors.push(
          makeDiagnostic({
            line: lineNum,
            column: 5,
            rule: 'syntax_error',
            message: `Malformed meta line "${trimmed}" (expected "    key: value").`,
          }),
        );
        continue;
      }
      if (!currentContext || (currentContext.kind !== 'meta' && currentContext.kind !== 'fx')) {
        errors.push(
          makeDiagnostic({
            line: lineNum,
            column: 5,
            rule: 'syntax_error',
            message: `Meta line "${m[1]}" has no preceding element or FX header.`,
          }),
        );
        continue;
      }
      const entry = { key: m[1], value: m[2].trim(), line: lineNum, column: 5 };
      if (currentContext.kind === 'fx') {
        currentContext.fx.meta.push(entry);
      } else {
        const list = ast.metaBlocks.get(currentContext.elemId) || [];
        list.push(entry);
        ast.metaBlocks.set(currentContext.elemId, list);
      }
      continue;
    }

    // Indented 2-space meta block header: `  S01:`
    if (/^  \S/.test(line)) {
      const m = line.match(/^  ([A-Za-z0-9_./-]+):\s*$/);
      if (!m) {
        errors.push(
          makeDiagnostic({
            line: lineNum,
            column: 3,
            rule: 'syntax_error',
            message: `Malformed meta block header "${trimmed}" (expected "  <elemId>:").`,
          }),
        );
        continue;
      }
      currentContext = { kind: 'meta', elemId: m[1] };
      if (!ast.metaBlocks.has(m[1])) {
        ast.metaBlocks.set(m[1], []);
      }
      continue;
    }

    // FX line
    if (/^FX\s*:/.test(line)) {
      const parsedFx = parseFxLine(line, lineNum, fps);
      if (parsedFx.error) {
        errors.push(parsedFx.error);
        currentContext = null;
      } else {
        ast.fx.push(parsedFx.node);
        currentContext = { kind: 'fx', fx: parsedFx.node };
      }
      continue;
    }

    // @dest line
    if (line.startsWith('@dest ')) {
      const dm = line.match(
        /^@dest\s+([A-Za-z0-9_./-]+)\s+(\d+:\d+)\s+(\d+)x(\d+)\s+(\d+(?:\.\d+)?)fps\s+(-?\d+(?:\.\d+)?)LUFS(?:\s+framing=([A-Za-z0-9_-]+))?\s*$/,
      );
      if (!dm) {
        errors.push(
          makeDiagnostic({
            line: lineNum,
            column: 1,
            rule: 'syntax_error',
            message: `Malformed @dest line: "${trimmed}".`,
          }),
        );
      } else {
        ast.destinations.push({
          id: dm[1],
          aspect: dm[2],
          width: Number(dm[3]),
          height: Number(dm[4]),
          fps: Number(dm[5]),
          lufs: Number(dm[6]),
          framing: dm[7] || null,
          line: lineNum,
          column: 1,
        });
      }
      currentContext = null;
      continue;
    }

    // Lane header: <lane_id> <lane_kind> : |<body>| [flags]
    const laneMatch = line.match(
      /^([A-Za-z0-9_./-]+)\s+([A-Za-z0-9_-]+)\s*:\s*\|(.*)\|(?:\s+\[([^\]]*)\])?\s*$/,
    );
    if (!laneMatch) {
      // Check if it looks like a lane header with missing closing `|`
      const colPos = line.includes('|') ? line.indexOf('|') + 1 : 1;
      errors.push(
        makeDiagnostic({
          line: lineNum,
          column: colPos,
          rule: 'syntax_error',
          message: `Malformed lane or statement on line ${lineNum}: "${trimmed.slice(0, 60)}".`,
        }),
      );
      currentContext = null;
      continue;
    }

    const laneId = laneMatch[1];
    const laneKind = laneMatch[2];
    if (!VALID_LANE_KINDS.has(laneKind)) {
      errors.push(
        makeDiagnostic({
          line: lineNum,
          column: line.indexOf(laneKind) + 1,
          elementId: laneId,
          rule: 'syntax_error',
          message: `Unknown lane kind "${laneKind}" on lane "${laneId}".`,
        }),
      );
      currentContext = null;
      continue;
    }

    const flags = [];
    if (laneMatch[4] !== undefined) {
      const rawFlags = laneMatch[4]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      for (const f of rawFlags) {
        if (!VALID_LANE_FLAGS.has(f)) {
          errors.push(
            makeDiagnostic({
              line: lineNum,
              column: line.lastIndexOf(f) + 1,
              elementId: laneId,
              rule: 'syntax_error',
              message: `Unknown lane flag "${f}" on lane "${laneId}".`,
            }),
          );
        } else {
          flags.push(f);
        }
      }
    }

    const bodyStartCol = line.indexOf('|') + 2;
    const parsedBody = parseLaneBody(laneMatch[3], lineNum, bodyStartCol, fps);
    if (parsedBody.error) {
      errors.push(parsedBody.error);
      currentContext = null;
      continue;
    }

    const laneNode = {
      laneId,
      laneKind: laneKind === 'music' ? 'audio' : laneKind,
      flags,
      leadingGap: parsedBody.leadingGap,
      trailingGap: parsedBody.trailingGap,
      items: parsedBody.items,
      separators: parsedBody.separators,
      line: lineNum,
      column: 1,
    };
    ast.lanes.push(laneNode);
    currentContext = { kind: 'lane', lane: laneNode };
  }

  // Validate generalized compositing meta lines (xf.*, mask.<n>.*, key.<prop>)
  // Enforces all 5 compositing refusal codes with exact (line, column, elementId, rule).
  for (const [elemId, entries] of ast.metaBlocks.entries()) {
    const maskMetaByIdx = new Map();
    for (const me of entries) {
      const { key, value, line, column } = me;
      if (key.startsWith('xf.')) {
        const res = parseXfMetaEntry(key, value, { line, column, elementId: elemId });
        if (res.error) errors.push(res.error);
      } else if (key.startsWith('mask.')) {
        const res = parseMaskMetaEntry(key, value, { line, column, elementId: elemId });
        if (res.error) {
          errors.push(res.error);
        } else {
          const rec = maskMetaByIdx.get(res.index) || { line, column };
          rec[res.field] = res.value;
          if (res.hasBezierHandles) {
            rec.hasBezierHandles = true;
            rec.pointsLine = line;
            rec.pointsCol = column;
          }
          maskMetaByIdx.set(res.index, rec);
        }
      } else if (key.startsWith('key.')) {
        const res = parseKeyMetaEntry(key, value, { line, column, elementId: elemId });
        if (res.error) errors.push(res.error);
      }
    }
    for (const [mIdx, rec] of maskMetaByIdx.entries()) {
      if (rec.shape === 'polygon' && rec.hasBezierHandles) {
        errors.push(
          makeDiagnostic({
            line: rec.pointsLine ?? rec.line,
            column: rec.pointsCol ?? rec.column,
            elementId: elemId,
            rule: 'invalid_mask_shape',
            status: 400,
            message: `Mask #${mIdx} shape "polygon" expects 2D "x,y" points, not 6-value bezier handles.`,
          }),
        );
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, ast: null, errors };
  }
  return { ok: true, ast, errors: [] };
}

// ============================================================================
// Constraint Solver, Validation & Diff-to-Ops (`applyTimelineFormat`)
// ============================================================================

function checkLaneKindCompatibility(clip, targetTrack, sourceTrack, mediaById) {
  const isAudioClip =
    sourceTrack?.kind === 'audio' ||
    Boolean(clip.appLink) ||
    mediaById.get(clip.mediaId)?.kind === 'audio';
  const targetIsAudio = targetTrack.kind === 'audio';
  const targetIsCaption = targetTrack.kind === 'caption';
  if (targetIsCaption) return false;
  if (isAudioClip && !targetIsAudio) return false;
  if (!isAudioClip && targetIsAudio) return false;
  return true;
}

function isLockedMusicClip(project, clip) {
  const lock = project?.musicLock;
  if (!lock || lock.state === 'unlocked') return false;
  if (lock.clipId && clip.id === lock.clipId) return true;
  const media = (project.mediaBin || []).find((m) => m.id === clip.mediaId);
  if (lock.trackPath && media?.relPath && media.relPath === lock.trackPath) return true;
  if (lock.track && (clip.name === lock.track || clip.id === lock.track || media?.name === lock.track)) {
    return true;
  }
  return false;
}

function coerceParamString(rawVal, paramDef) {
  if (!paramDef) return rawVal;
  switch (paramDef.type) {
    case 'number':
    case 'duration': {
      const cleaned = String(rawVal).replace(/s$/i, '');
      const n = Number(cleaned);
      return Number.isFinite(n) ? n : rawVal;
    }
    case 'bool': {
      if (rawVal === 'true') return true;
      if (rawVal === 'false') return false;
      return rawVal;
    }
    case 'position': {
      if (typeof rawVal === 'string' && rawVal.trim().startsWith('{')) {
        try {
          return JSON.parse(rawVal);
        } catch {
          return rawVal;
        }
      }
      return rawVal;
    }
    default:
      return rawVal;
  }
}

export function planTimelineFormatApply(project, tfText, options = {}) {
  const actor = options.actor || { kind: 'agent' };
  const allowOutside = Boolean(options.allowOutside);
  const nowMs = options.nowMs ?? Date.now();
  const fps = project?.metadata?.fps || 24;
  const aspect = project?.metadata?.canvas?.aspectRatio || '16:9';

  const refusals = [];
  const fail = (diag) => {
    refusals.push(makeDiagnostic(diag));
    return { ok: false, ops: [], refusals, summary: diag.message };
  };

  // 1. Parse TF
  const parsed = parseTimelineFormat(tfText);
  if (!parsed.ok) {
    return {
      ok: false,
      ops: [],
      refusals: parsed.errors,
      summary: parsed.errors[0]?.message || 'TF syntax error',
    };
  }
  const ast = parsed.ast;

  // 2. Project header checks (revision, slug, fps, aspect, music lock)
  const liveRev = project?.metadata?.revision ?? 0;
  const expectRev =
    options.expectRevision !== undefined && options.expectRevision !== null
      ? Number(options.expectRevision)
      : ast.project.rev;

  if (options.expectRevision !== undefined && options.expectRevision !== null) {
    if (expectRev !== liveRev) {
      return fail({
        line: ast.project.line,
        column: ast.project.revColumn,
        elementId: 'project',
        rule: 'revision_conflict',
        status: 409,
        message: `Expected rev ${expectRev}, live project is rev ${liveRev}.`,
      });
    }
  } else if (ast.project.rev !== liveRev) {
    return fail({
      line: ast.project.line,
      column: ast.project.revColumn,
      elementId: 'project',
      rule: 'revision_conflict',
      status: 409,
      message: `Expected rev ${ast.project.rev}, live project is rev ${liveRev}.`,
    });
  }

  if (ast.project.slug !== project.metadata.slug) {
    return fail({
      line: ast.project.line,
      column: 10,
      elementId: 'project',
      rule: 'readonly_field',
      status: 400,
      message: `Project slug "${project.metadata.slug}" is read-only (got "${ast.project.slug}").`,
    });
  }

  const liveMusic = resolveMusicState(project);
  if (ast.project.musicState && ast.project.musicState !== liveMusic.state) {
    return fail({
      line: ast.project.line,
      column: 1,
      elementId: 'music.lock',
      rule: 'music_lock_mismatch',
      status: 409,
      message: `Music lock state is "${liveMusic.state}" (got "${ast.project.musicState}"); use "vs lock-music" to change music lock.`,
    });
  }

  const ops = [];
  const formatOp = {};
  if (ast.project.fps !== fps) {
    if (!FrameRateSchema.safeParse(ast.project.fps).success) {
      return fail({
        line: ast.project.line,
        column: ast.project.fpsColumn,
        elementId: 'project',
        rule: 'invalid_fps',
        status: 400,
        message: `Unsupported fps ${ast.project.fps} (supported: 24, 30, 60).`,
      });
    }
    formatOp.fps = ast.project.fps;
  }
  if (ast.project.aspect !== aspect) {
    if (!AspectRatioSchema.safeParse(ast.project.aspect).success) {
      return fail({
        line: ast.project.line,
        column: ast.project.aspectColumn,
        elementId: 'project',
        rule: 'invalid_aspect',
        status: 400,
        message: `Unsupported aspect ratio "${ast.project.aspect}".`,
      });
    }
    formatOp.aspectRatio = ast.project.aspect;
  }
  if (Object.keys(formatOp).length > 0) {
    ops.push({ op: 'set_format', ...formatOp });
  }

  // Destinations are strictly read-only in TF
  if (ast.destinations.length > 0 && Array.isArray(options.studioConfig?.destinations)) {
    for (const d of ast.destinations) {
      const liveDest = options.studioConfig.destinations.find((x) => x.id === d.id);
      if (
        !liveDest ||
        liveDest.aspect !== d.aspect ||
        liveDest.width !== d.width ||
        liveDest.height !== d.height
      ) {
        return fail({
          line: d.line,
          column: d.column,
          elementId: d.id,
          rule: 'readonly_field',
          status: 400,
          message: `Destination "${d.id}" is read-only in TF; configure destinations in Settings.`,
        });
      }
    }
  }

  const laneMap = buildLaneMap(project);
  const elemIndex = buildElementIndex(project);
  const mediaById = new Map((project?.mediaBin || []).map((m) => [m.id, m]));
  const activeCommentClipIds = new Set(
    (project?.comments || [])
      .filter((c) => c.status !== 'resolved' && c.clipId)
      .map((c) => c.clipId),
  );
  const allLiveElements = collectAllElements(project, laneMap, elemIndex, { includeCaptions: true });

  // 3. Determine Window Scope
  const explicitRange = options.range ? parseRangeSpec(options.range, fps) : null;
  const windowRange = explicitRange || (ast.window ? { startSec: ast.window.startSec, endSec: ast.window.endSec } : null);
  const isOverviewInput = ast.headerDetail === 'overview';

  // Compute expected dense runs per lane (for validating merged_run_readonly)
  const liveRunsById = new Map();
  for (const laneInfo of laneMap.lanes) {
    const laneEls = allLiveElements.filter((e) => {
      if (e.laneAlias !== laneInfo.alias) return false;
      if (windowRange) {
        return e.endSec >= windowRange.startSec - EPS && e.startSec <= windowRange.endSec + EPS;
      }
      return true;
    });
    for (const tight of [false, true]) {
      const { runs } = computeDenseRunsForLane(laneEls, laneInfo.alias, {
        activeCommentClipIds,
        tightMerge: tight,
      });
      for (const r of runs) {
        if (!liveRunsById.has(r.id)) liveRunsById.set(r.id, r);
      }
    }
  }

  // Check if any meta block targets a merged run ID
  for (const [metaId, entries] of ast.metaBlocks.entries()) {
    if (liveRunsById.has(metaId) || /^run_/.test(metaId)) {
      const firstLine = entries[0]?.line || 1;
      const firstCol = entries[0]?.column || 3;
      return fail({
        line: firstLine,
        column: firstCol,
        elementId: metaId,
        rule: 'merged_run_readonly',
        status: 400,
        message: `Merged run "${metaId}" is read-only; expand "${metaId}" before editing its clips.`,
      });
    }
  }

  // Pre-collect parsed durations by element ID so `(=otherId)` constraints can resolve across lanes
  const parsedDurById = new Map();
  for (const lane of ast.lanes) {
    for (const item of lane.items) {
      if (item.type === 'element') {
        parsedDurById.set(item.id, item.durationSec);
      }
    }
  }

  // Track solved placement per clip / caption
  const solvedClips = new Map(); // clipId -> { clip, tfId, startSec, endSec, durationSec, trackId, laneAlias, item, transitionIn }
  const solvedCues = new Map(); // cueId -> { cue, captionTrackId, startSec, endSec, item }
  const touchedClipIds = new Set();
  const touchedMergedRunClipIds = new Set();

  // 4. Validate Lanes & Solve Positions/Constraints
  for (const laneNode of ast.lanes) {
    const laneInfo = laneMap.resolveLane(laneNode.laneId);
    if (!laneInfo) {
      const available = laneMap.lanes.map((l) => l.alias).join(', ');
      return fail({
        line: laneNode.line,
        column: laneNode.column,
        elementId: laneNode.laneId,
        rule: 'unknown_lane',
        status: 404,
        message: `Lane "${laneNode.laneId}" not found (available: ${available}).`,
      });
    }

    const baseStart = windowRange ? windowRange.startSec : 0;
    let cursor = baseStart;
    if (laneNode.leadingGap) {
      cursor = roundSec(baseStart + laneNode.leadingGap.durationSec);
    }

    const lanePlaced = []; // { id, startSec, endSec, item }

    for (let i = 0; i < laneNode.items.length; i++) {
      const item = laneNode.items[i];
      const sep = i > 0 ? laneNode.separators[i - 1] : null;
      const prevEnd = i > 0 ? lanePlaced[i - 1].endSec : cursor;

      if (item.type === 'merged_run') {
        const liveRun = item.id ? liveRunsById.get(item.id) : null;
        if (!liveRun) {
          return fail({
            line: item.line,
            column: item.column,
            elementId: item.id || 'merged_run',
            rule: 'merged_run_readonly',
            status: 400,
            message: `Merged run "${item.id || item.raw}" does not match an existing dense run; expand before editing.`,
          });
        }
        // Verify merged run wasn't modified (count, start, end, avg, or moved!)
        const expectedStart = i === 0 ? cursor : roundSec(prevEnd + (sep?.type === 'gap' ? sep.durationSec : 0));
        const movedRun =
          Math.abs(item.startSec - liveRun.startSec) > 0.6 ||
          Math.abs(item.endSec - liveRun.endSec) > 0.6 ||
          item.count !== liveRun.count ||
          Math.abs(item.avgSec - liveRun.avgSec) > 0.15 ||
          Math.abs(expectedStart - liveRun.startSec) > 0.6;
        if (movedRun) {
          return fail({
            line: item.line,
            column: item.column,
            elementId: liveRun.id,
            rule: 'merged_run_readonly',
            status: 400,
            message: `Expand ${liveRun.id} before editing its clips.`,
          });
        }
        for (const cid of liveRun.clipIds) {
          touchedMergedRunClipIds.add(cid);
        }
        lanePlaced.push({
          id: liveRun.id,
          startSec: liveRun.startSec,
          endSec: liveRun.endSec,
          item,
        });
        cursor = liveRun.endSec;
        continue;
      }

      // Caption lane element
      if (laneInfo.tfKind === 'captions') {
        const cueEntry = elemIndex.cueById.get(item.id);
        if (!cueEntry) {
          return fail({
            line: item.line,
            column: item.column,
            elementId: item.id,
            rule: 'unknown_id',
            status: 404,
            message: `Caption cue "${item.id}" not found in project.`,
          });
        }
        let startSec = i === 0 ? cursor : roundSec(prevEnd + (sep?.type === 'gap' ? sep.durationSec : 0));
        if (item.anchor) {
          const resolved = resolveAnchorToken(project, item.anchor, item.id);
          if (resolved.error) return fail(resolved.error);
          if (i > 0 && resolved.sec < prevEnd - EPS) {
            const isNamedAnchor = /^(bar\d+|drop)$/i.test(item.anchor.ref);
            return fail({
              line: item.anchor.line,
              column: item.anchor.column,
              elementId: item.id,
              rule: isNamedAnchor ? 'anchor_conflict' : 'overlap',
              status: 409,
              message: isNamedAnchor
                ? `"@${item.anchor.ref}" (${formatDur(resolved.sec)}) precedes end of "${lanePlaced[i - 1].id}" (${formatDur(prevEnd)}).`
                : `"${item.id}" overlaps "${lanePlaced[i - 1].id}" on ${laneInfo.alias}.`,
            });
          }
          startSec = resolved.sec;
        }
        const endSec = roundSec(startSec + item.durationSec);
        lanePlaced.push({ id: item.id, startSec, endSec, item });
        solvedCues.set(item.id, {
          cue: cueEntry.cue,
          captionTrackId: cueEntry.captionTrackId,
          startSec,
          endSec,
          item,
        });
        cursor = endSec;
        continue;
      }

      // Clip / Slot / Overlay / Generation element
      const clip = elemIndex.findClip(item.id);
      if (!clip) {
        return fail({
          line: item.line,
          column: item.column,
          elementId: item.id,
          rule: 'unknown_id',
          status: 404,
          message: `Element "${item.id}" not found in project.`,
        });
      }

      const sourceLane = laneMap.resolveLane(clip.trackId);
      // Lane kind mismatch check
      if (!checkLaneKindCompatibility(clip, laneInfo.track, sourceLane?.track, mediaById)) {
        return fail({
          line: item.line,
          column: item.column,
          elementId: item.id,
          rule: 'lane_kind_mismatch',
          status: 400,
          message: `Element "${item.id}" cannot move onto ${laneInfo.tfKind} lane ${laneInfo.alias}.`,
        });
      }

      // Speed lock check for shot slots
      if (clip.slot) {
        if (item.speed && Math.abs(item.speed.value - 1.0) > 1e-4) {
          return fail({
            line: item.speed.line,
            column: item.speed.column,
            elementId: item.id,
            rule: 'slot_speed_locked',
            status: 409,
            message: `Shot slot "${item.id}" is speed-locked at 1.0x; adjust slot.src frames instead.`,
          });
        }
        if (clip.sourceDurationSec && item.durationSec > clip.sourceDurationSec + 0.05) {
          return fail({
            line: item.line,
            column: item.durColumn,
            elementId: item.id,
            rule: 'slot_speed_locked',
            status: 409,
            message: `Shot slot "${item.id}" duration ${formatDur(item.durationSec)} exceeds source duration ${formatDur(clip.sourceDurationSec)} at locked 1.0x.`,
          });
        }
      }

      // Duck target lane check
      if (item.duck) {
        const duckTarget = laneMap.resolveLane(item.duck.triggerLane);
        if (!duckTarget) {
          const available = laneMap.lanes.map((l) => l.alias).join(', ');
          return fail({
            line: item.duck.line,
            column: item.duck.laneColumn,
            elementId: item.duck.triggerLane,
            rule: 'unknown_lane',
            status: 404,
            message: `Lane "${item.duck.triggerLane}" not found (available: ${available}).`,
          });
        }
      }

      // Length constraints check: (>=min, <=max, =otherId)
      for (const c of item.constraints) {
        let bound = c.durationSec;
        if (bound === null && c.refElemId) {
          if (parsedDurById.has(c.refElemId)) {
            bound = parsedDurById.get(c.refElemId);
          } else {
            const refClip = elemIndex.findClip(c.refElemId);
            if (!refClip) {
              return fail({
                line: c.line,
                column: c.column,
                elementId: c.refElemId,
                rule: 'unknown_id',
                status: 404,
                message: `Constraint reference "${c.refElemId}" not found in project.`,
              });
            }
            bound = refClip.durationSec;
          }
        }
        if (c.op === '>=' && item.durationSec < bound - 0.01) {
          return fail({
            line: c.line,
            column: c.column,
            elementId: item.id,
            rule: 'constraint_violation',
            status: 400,
            message: `Duration ${formatDur(item.durationSec)} violates constraint (>=${c.rawValue}).`,
          });
        }
        if (c.op === '<=' && item.durationSec > bound + 0.01) {
          return fail({
            line: c.line,
            column: c.column,
            elementId: item.id,
            rule: 'constraint_violation',
            status: 400,
            message: `Duration ${formatDur(item.durationSec)} violates constraint (<=${c.rawValue}).`,
          });
        }
        if (c.op === '=' && Math.abs(item.durationSec - bound) > 0.02) {
          return fail({
            line: c.line,
            column: c.column,
            elementId: item.id,
            rule: 'constraint_violation',
            status: 400,
            message: `Duration ${formatDur(item.durationSec)} violates constraint (=${c.rawValue}, expected ${formatDur(bound)}).`,
          });
        }
      }

      // Compute startSec from previous element, separator, and optional @anchor
      let startSec;
      if (i === 0) {
        if (item.anchor) {
          const resolved = resolveAnchorToken(project, item.anchor, item.id);
          if (resolved.error) return fail(resolved.error);
          if (laneNode.leadingGap && Math.abs(cursor - resolved.sec) > 0.05) {
            return fail({
              line: item.anchor.line,
              column: item.anchor.column,
              elementId: item.id,
              rule: 'anchor_conflict',
              status: 409,
              message: `"@${item.anchor.ref}" (${formatDur(resolved.sec)}) conflicts with leading gap (${formatDur(cursor)}).`,
            });
          }
          startSec = resolved.sec;
        } else if (windowRange && !laneNode.leadingGap && clip.startSec < windowRange.startSec - EPS && isOverviewInput) {
          startSec = clip.startSec;
        } else {
          startSec = cursor;
        }
      } else {
        const expectedSequential =
          sep?.type === 'gap' ? roundSec(prevEnd + sep.durationSec) : prevEnd;
        if (item.anchor) {
          const resolved = resolveAnchorToken(project, item.anchor, item.id);
          if (resolved.error) return fail(resolved.error);
          const isNamedAnchor = /^(bar\d+|drop)$/i.test(item.anchor.ref);
          if (sep?.type === 'gap' && Math.abs(expectedSequential - resolved.sec) > 0.05) {
            return fail({
              line: item.anchor.line,
              column: item.anchor.column,
              elementId: item.id,
              rule: 'anchor_conflict',
              status: 409,
              message: `"@${item.anchor.ref}" (${formatDur(resolved.sec)}) conflicts with preceding gap ending at ${formatDur(expectedSequential)}.`,
            });
          }
          if (resolved.sec < prevEnd - EPS) {
            return fail({
              line: item.anchor.line,
              column: item.anchor.column,
              elementId: item.id,
              rule: isNamedAnchor ? 'anchor_conflict' : 'overlap',
              status: 409,
              message: isNamedAnchor
                ? `"@${item.anchor.ref}" (${formatDur(resolved.sec)}) precedes end of "${lanePlaced[i - 1].id}" (${formatDur(prevEnd)}).`
                : `"${item.id}" (${formatDur(resolved.sec)}..${formatDur(resolved.sec + item.durationSec)}) overlaps "${lanePlaced[i - 1].id}" (${formatDur(lanePlaced[i - 1].startSec)}..${formatDur(prevEnd)}) on ${laneInfo.alias}.`,
            });
          }
          startSec = resolved.sec;
        } else {
          startSec = expectedSequential;
        }
      }

      // Check transition validity
      let transitionIn = undefined; // undefined = don't touch; null = clear; object = set
      if (!isOverviewInput) {
        if (sep?.type === 'transition') {
          const prevDur = lanePlaced[i - 1].endSec - lanePlaced[i - 1].startSec;
          if (sep.durationSec > Math.min(prevDur, item.durationSec) + 0.02) {
            return fail({
              line: sep.line,
              column: sep.column,
              elementId: item.id,
              rule: 'transition_exceeds_clip',
              status: 400,
              message: `Transition duration ${formatDur(sep.durationSec)} exceeds adjacent clip duration.`,
            });
          }
          transitionIn = {
            type: sep.transType,
            durationSec: sep.durationSec,
            ...(sep.direction ? { direction: sep.direction } : {}),
            easing: 'easeInOut',
          };
        } else if (i > 0) {
          // Explicit gap or adjacency in cut/full detail means no transition on this cut
          transitionIn = null;
        }
      }

      // Check if meta block has slot.src that dictates duration
      const metaEntries = ast.metaBlocks.get(item.id) || ast.metaBlocks.get(clip.id) || [];
      let nextDuration = item.durationSec;
      let slotSrcOverride = null;
      for (const me of metaEntries) {
        if (me.key === 'slot.src' && clip.slot) {
          const sm = me.value.match(/^(\d+)\.\.(\d+)$/);
          if (!sm) {
            return fail({
              line: me.line,
              column: me.column,
              elementId: item.id,
              rule: 'syntax_error',
              status: 400,
              message: `Invalid slot.src range "${me.value}" (expected "<in>..<out>").`,
            });
          }
          const srcIn = Number(sm[1]);
          const srcOut = Number(sm[2]);
          if (srcOut <= srcIn) {
            return fail({
              line: me.line,
              column: me.column,
              elementId: item.id,
              rule: 'slot_speed_locked',
              status: 409,
              message: `slot.src out frame (${srcOut}) must be greater than in frame (${srcIn}).`,
            });
          }
          const srcDur = roundSec((srcOut - srcIn) / fps);
          const bracketChanged = Math.abs(item.durationSec - clip.durationSec) > 0.02;
          const srcChanged = srcIn !== clip.slot.srcInFrame || srcOut !== clip.slot.srcOutFrame;
          if (srcChanged && bracketChanged && Math.abs(srcDur - item.durationSec) > 1 / fps + 0.03) {
            return fail({
              line: me.line,
              column: me.column,
              elementId: item.id,
              rule: 'slot_speed_locked',
              status: 409,
              message: `Shot slot "${item.id}" bracket duration (${formatDur(item.durationSec)}) disagrees with slot.src (${formatDur(srcDur)}) at locked 1.0x.`,
            });
          }
          if (srcChanged) {
            nextDuration = srcDur;
            slotSrcOverride = { srcInFrame: srcIn, srcOutFrame: srcOut };
          }
        }
      }

      const endSec = roundSec(startSec + nextDuration);

      // Generation box lock check (active generation boxes cannot be moved or trimmed!)
      const movedOrTrimmed =
        Math.abs(startSec - clip.startSec) > EPS ||
        Math.abs(nextDuration - clip.durationSec) > EPS ||
        laneInfo.trackId !== clip.trackId;

      if (clip.generation && movedOrTrimmed) {
        return fail({
          line: item.line,
          column: item.column,
          elementId: item.id,
          rule: 'generation_box_locked',
          status: 409,
          message: `Generation box "${item.id}" (${clip.generation.status}) cannot be moved or trimmed in TF.`,
        });
      }

      // Music lock check (cannot move/trim locked music track via TF!)
      if (movedOrTrimmed && isLockedMusicClip(project, clip)) {
        return fail({
          line: item.line,
          column: item.column,
          elementId: item.id,
          rule: 'music_lock_mismatch',
          status: 409,
          message: `Use "vs lock-music" to update the locked music track "${item.id}".`,
        });
      }

      // Window boundary conflict check
      if (windowRange && movedOrTrimmed && !allowOutside) {
        // Only flag boundary escape if the edit pushes the element outside the window
        // (allow elements that ALREADY started before windowStart / ended after windowEnd to stay at their existing edge!)
        const escapedStart =
          startSec < windowRange.startSec - 0.02 && startSec < clip.startSec - EPS;
        const escapedEnd =
          endSec > windowRange.endSec + 0.02 && endSec > clip.startSec + clip.durationSec + EPS;
        if (escapedStart || escapedEnd) {
          return fail({
            line: item.line,
            column: item.column,
            elementId: item.id,
            rule: 'window_boundary_conflict',
            status: 409,
            message: `"${item.id}" (${formatTimecode(startSec)}..${formatTimecode(endSec)}) crosses window ${formatTimecode(windowRange.startSec)}..${formatTimecode(windowRange.endSec)}; re-run with --allow-outside or widen window.`,
          });
        }
      }

      // Owner cut lock check (agent touching a cut edited by owner within 10s)
      if (actor.kind !== 'owner') {
        const ownerTs = project?.ownerCutTimestamps?.[clip.id];
        const transitionChanged =
          transitionIn !== undefined && !transitionsEqual(transitionIn, clip.transitionIn || null);
        if (
          typeof ownerTs === 'number' &&
          nowMs - ownerTs < OWNER_CUT_LOCK_MS &&
          (movedOrTrimmed || transitionChanged)
        ) {
          const agoSec = Math.max(0, Math.round((nowMs - ownerTs) / 1000));
          return fail({
            line: item.line,
            column: item.column,
            elementId: item.id,
            rule: 'owner_cut_conflict',
            status: 409,
            message: `Owner edited cut on "${item.id}" ${agoSec}s ago; wait or ask owner.`,
          });
        }
      }

      lanePlaced.push({ id: item.id, startSec, endSec, item });
      touchedClipIds.add(clip.id);
      solvedClips.set(clip.id, {
        clip,
        tfId: item.id,
        startSec,
        endSec,
        durationSec: nextDuration,
        trackId: laneInfo.trackId,
        laneAlias: laneInfo.alias,
        item,
        transitionIn,
        slotSrcOverride,
      });
      cursor = endSec;
    }

    // Check overlaps against untouched elements on the SAME lane (e.g. when allowOutside=true in windowed apply)
    if (laneInfo.tfKind !== 'captions') {
      const untouchedOnLane = (project.timeline.clips || []).filter(
        (c) =>
          c.trackId === laneInfo.trackId &&
          !touchedClipIds.has(c.id) &&
          !touchedMergedRunClipIds.has(c.id),
      );
      for (const placed of lanePlaced) {
        if (placed.item.type === 'merged_run') continue;
        for (const other of untouchedOnLane) {
          const otherEnd = roundSec(other.startSec + other.durationSec);
          if (placed.startSec < otherEnd - 0.02 && placed.endSec > other.startSec + 0.02) {
            return fail({
              line: placed.item.line,
              column: placed.item.column,
              elementId: placed.id,
              rule: 'overlap',
              status: 409,
              message: `"${placed.id}" (${formatDur(placed.startSec)}..${formatDur(placed.endSec)}) overlaps "${elemIndex.getTfId(other)}" (${formatDur(other.startSec)}..${formatDur(otherEnd)}) on ${laneInfo.alias}.`,
            });
          }
        }
      }
    }
  }

  // 5. Diff Solved Clips -> Typed Ops
  for (const [, solved] of solvedClips.entries()) {
    const { clip, tfId, startSec, durationSec, trackId, item, transitionIn, slotSrcOverride } = solved;

    // 5a. Slot src frame update (if duration changed or slot.src changed)
    let slotSrcChanged = false;
    let nextSrcIn = clip.slot?.srcInFrame;
    let nextSrcOut = clip.slot?.srcOutFrame;
    if (clip.slot) {
      if (slotSrcOverride) {
        nextSrcIn = slotSrcOverride.srcInFrame;
        nextSrcOut = slotSrcOverride.srcOutFrame;
        slotSrcChanged =
          nextSrcIn !== clip.slot.srcInFrame || nextSrcOut !== clip.slot.srcOutFrame;
      } else if (Math.abs(durationSec - clip.durationSec) > EPS) {
        nextSrcIn = clip.slot.srcInFrame;
        nextSrcOut = clip.slot.srcInFrame + Math.max(1, Math.round(durationSec * fps));
        slotSrcChanged = nextSrcOut !== clip.slot.srcOutFrame;
      }
    }

    if (slotSrcChanged && clip.slot) {
      const updatedClip = structuredClone(clip);
      updatedClip.slot.srcInFrame = nextSrcIn;
      updatedClip.slot.srcOutFrame = nextSrcOut;
      ops.push({ op: 'restore_clip', clip: updatedClip });
    }

    // 5b. Position / lane change -> move_clip
    const startChanged = Math.abs(startSec - clip.startSec) > EPS;
    const trackChanged = trackId !== clip.trackId;
    if (startChanged || trackChanged) {
      ops.push({
        op: 'move_clip',
        clipId: clip.id,
        startSec: roundSec(startSec),
        ...(trackChanged ? { trackId } : {}),
      });
    }

    // 5c. Duration / trim change -> trim_clip
    if (Math.abs(durationSec - clip.durationSec) > EPS || slotSrcChanged) {
      const rate = clip.playbackRate || 1;
      const inSec = clip.slot ? roundSec(nextSrcIn / fps) : clip.inSec;
      const outSec = clip.slot
        ? roundSec(inSec + durationSec)
        : roundSec(inSec + durationSec * rate);
      ops.push({
        op: 'trim_clip',
        clipId: clip.id,
        durationSec: roundSec(durationSec),
        inSec,
        outSec,
      });
    }

    // 5d. Transition change -> set_transition
    if (transitionIn !== undefined && !transitionsEqual(transitionIn, clip.transitionIn || null)) {
      ops.push({
        op: 'set_transition',
        clipId: clip.id,
        edge: 'in',
        transition: transitionIn,
      });
    }

    // 5e. Audio ducking change -> set_duck
    if (!isOverviewInput && item.duck) {
      const trigInfo = laneMap.resolveLane(item.duck.triggerLane);
      const nextTrigId = trigInfo.trackId;
      const curDuck = clip.ducking;
      if (
        !curDuck?.enabled ||
        Math.abs((curDuck.targetDb ?? -12) - item.duck.targetDb) > 1e-4 ||
        curDuck.triggerTrackId !== nextTrigId
      ) {
        ops.push({
          op: 'set_duck',
          clipId: clip.id,
          enabled: true,
          targetDb: item.duck.targetDb,
          triggerTrackId: nextTrigId,
        });
      }
    } else if (!isOverviewInput && !item.duck && clip.ducking?.enabled) {
      ops.push({
        op: 'set_duck',
        clipId: clip.id,
        enabled: false,
        targetDb: clip.ducking.targetDb ?? -12,
        ...(clip.ducking.triggerTrackId ? { triggerTrackId: clip.ducking.triggerTrackId } : {}),
      });
    }
  }

  // 5f. Caption cue timing edits
  for (const [, sc] of solvedCues.entries()) {
    const { cue, captionTrackId, startSec, endSec } = sc;
    if (Math.abs(startSec - cue.startSec) > EPS || Math.abs(endSec - cue.endSec) > EPS) {
      ops.push({
        op: 'edit_caption',
        trackId: captionTrackId,
        cueId: cue.id,
        startSec: roundSec(startSec),
        endSec: roundSec(endSec),
      });
    }
  }

  // 6. Diff Indented Meta Blocks (Full Detail) — Enforcing owner.note 403 & Pinned Refs!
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

  // 7. Diff FX Regions (add / update / remove) & Expand Compositing Preset FX Lines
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

  return {
    ok: true,
    ops,
    refusals: [],
    window: windowRange,
    revision: liveRev,
  };
}

function resolveAnchorToken(project, anchor, elemId) {
  const ref = anchor.ref;
  const fps = project?.metadata?.fps || 24;
  if (/^bar(\d+)$/i.test(ref)) {
    const barNum = Number(ref.slice(3));
    if (!Number.isInteger(barNum) || barNum < 1) {
      return {
        error: {
          line: anchor.line,
          column: anchor.column,
          elementId: elemId,
          rule: 'anchor_conflict',
          status: 409,
          message: `Invalid bar anchor "@${ref}".`,
        },
      };
    }
    return { sec: resolveBarStartSec(project, barNum) };
  }
  if (/^drop$/i.test(ref)) {
    const dropSec = resolveDropSec(project);
    if (dropSec === null) {
      return {
        error: {
          line: anchor.line,
          column: anchor.column,
          elementId: elemId,
          rule: 'anchor_conflict',
          status: 409,
          message: `Anchor "@drop" cannot be resolved: no music.lock dropFrame or drop marker is set.`,
        },
      };
    }
    return { sec: dropSec };
  }
  const sec = parseTimeVal(ref, fps);
  if (sec === null) {
    return {
      error: {
        line: anchor.line,
        column: anchor.column,
        elementId: elemId,
        rule: 'syntax_error',
        status: 400,
        message: `Invalid anchor "@${ref}" on element "${elemId}".`,
      },
    };
  }
  return { sec };
}

function resolveFxClipRef(ref, startSec, endSec, project, laneMap, elemIndex) {
  const direct = elemIndex.findClip(ref);
  if (direct) return direct;
  const lane = laneMap.resolveLane(ref);
  if (!lane) return null;
  const clipsOnLane = (project.timeline.clips || []).filter((c) => c.trackId === lane.trackId);
  if (clipsOnLane.length === 0) return null;
  // Prefer a clip overlapping [startSec, endSec]
  const overlapping = clipsOnLane.find(
    (c) => c.startSec + c.durationSec > startSec - EPS && c.startSec < endSec + EPS,
  );
  return overlapping || clipsOnLane[0];
}

function transitionsEqual(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  const typeA = a.type === 'xfade' ? 'crossfade' : a.type;
  const typeB = b.type === 'xfade' ? 'crossfade' : b.type;
  return (
    typeA === typeB &&
    Math.abs((a.durationSec || 0) - (b.durationSec || 0)) <= 0.01 &&
    (a.direction || undefined) === (b.direction || undefined)
  );
}

function getLiveReadonlyMetaValue(clip, key, mediaById) {
  switch (key) {
    case 'take.count':
      return clip.slot ? String((clip.slot.takes || []).length) : null;
    case 'take.list':
      return clip.slot ? (clip.slot.takes || []).map((t) => t.id).join(',') : null;
    case 'slot.grid':
      return clip.slot ? `${clip.slot.gridFrames}f` : null;
    case 'gen.status':
      return clip.generation?.status ?? null;
    case 'gen.engine':
      return clip.generation?.engineId ?? null;
    case 'gen.node':
      return clip.generation?.nodeName ?? null;
    case 'gen.gpu':
      return clip.generation?.gpuLabel ?? null;
    case 'gen.progress':
      return clip.generation?.progress !== undefined ? `${clip.generation.progress}%` : null;
    case 'gen.eta':
      return clip.generation?.eta !== undefined ? String(clip.generation.eta) : null;
    case 'gen.queue_pos':
      return clip.generation?.queuePosition !== undefined
        ? String(clip.generation.queuePosition)
        : null;
    case 'link.app':
      return clip.appLink?.app ?? null;
    case 'link.project':
      return clip.appLink?.project ?? null;
    case 'link.rev':
      return clip.appLink?.revision !== undefined ? String(clip.appLink.revision) : null;
    case 'link.latest_rev':
      return clip.appLink?.latestRevision !== undefined
        ? String(clip.appLink.latestRevision)
        : null;
    case 'overlay.id':
      return clip.overlay?.overlayId ?? null;
    case 'overlay.kind':
      return clip.overlay?.manifest?.kind ?? null;
    case 'overlay.dir':
      return clip.overlay?.overlayDir ?? null;
    case 'media':
      return clip.mediaId ? mediaById.get(clip.mediaId)?.relPath ?? null : null;
    case 'status':
      return clip.status ?? null;
    default:
      return null;
  }
}

// ============================================================================
// High-Level Apply Wrapper (integrates atomically with applyOpsBatch)
// ============================================================================

export async function applyTimelineFormat({
  projectStore,
  sseHub,
  configStore = null,
  slug,
  tf,
  expectRevision = undefined,
  dryRun = false,
  allowOutside = false,
  range = undefined,
  actor = { kind: 'agent' },
  applyOpsBatch,
}) {
  const project = await projectStore.getProject(slug);
  let studioConfig = null;
  if (configStore) {
    try {
      studioConfig = await configStore.getConfig();
    } catch {
      studioConfig = null;
    }
  }

  const plan = planTimelineFormatApply(project, tf, {
    expectRevision,
    allowOutside,
    range,
    actor,
    studioConfig,
  });

  const effectiveRange = range || plan.window || undefined;
  const hasCompositingOps = plan.ops.some((o) => COMPOSITING_OP_NAMES.has(o.op));
  const previewDetail = hasCompositingOps ? 'full' : 'cut';
  const previewBudget = hasCompositingOps ? { maxLines: 0, maxChars: 0 } : {};
  const beforeTf = printTimelineFormat(project, {
    detail: previewDetail,
    range: effectiveRange,
    studioConfig,
    ...previewBudget,
  }).text;

  if (!plan.ok) {
    const primary = plan.refusals[0];
    return {
      ok: false,
      status: primary?.status || 400,
      code: primary?.code || primary?.rule || 'tf_refused',
      rule: primary?.rule || 'tf_refused',
      message: primary?.message || 'Timeline Format apply refused.',
      refusals: plan.refusals,
      ops: [],
      revision: project.metadata.revision,
      dryRun: Boolean(dryRun),
      beforeTf,
    };
  }

  // Exact no-op round trip: 0 ops -> do NOT touch project.json or bump revision!
  if (plan.ops.length === 0) {
    return {
      ok: true,
      status: 200,
      dryRun: Boolean(dryRun),
      noOp: true,
      ops: [],
      refusals: [],
      revision: project.metadata.revision,
      beforeTf,
      afterTf: beforeTf,
    };
  }

  // Execute via existing atomic applyOpsBatch (including dryRun clone support!)
  const batchRes = await applyOpsBatch({
    projectStore,
    sseHub,
    configStore,
    slug,
    rawBody: {
      expectedRevision: project.metadata.revision,
      actor,
      dryRun: Boolean(dryRun),
      ops: plan.ops,
    },
  });

  if (dryRun) {
    if (batchRes.ok === false || (batchRes.refusals && batchRes.refusals.length > 0)) {
      const firstRef = batchRes.refusals?.[0];
      return {
        ok: false,
        status: firstRef?.status || 409,
        code: firstRef?.code || 'refused',
        rule: firstRef?.code || 'refused',
        message: firstRef?.message || 'Dry-run refused.',
        refusals: batchRes.refusals || [],
        ops: plan.ops,
        revision: project.metadata.revision,
        dryRun: true,
        beforeTf,
      };
    }
    const afterTf = batchRes.project
      ? printTimelineFormat(batchRes.project, {
          detail: previewDetail,
          range: effectiveRange,
          studioConfig,
          ...previewBudget,
        }).text
      : beforeTf;
    return {
      ok: true,
      status: 200,
      dryRun: true,
      noOp: false,
      ops: plan.ops,
      refusals: [],
      revision: project.metadata.revision,
      diff: batchRes.diff,
      beforeTf,
      afterTf,
    };
  }

  const updatedProject = batchRes.project || (await projectStore.getProject(slug));
  const afterTf = printTimelineFormat(updatedProject, {
    detail: previewDetail,
    range: effectiveRange,
    studioConfig,
    ...previewBudget,
  }).text;

  return {
    ok: true,
    status: 200,
    dryRun: false,
    noOp: false,
    ops: plan.ops,
    refusals: [],
    revision: updatedProject.metadata.revision,
    diff: batchRes.diff,
    entry: batchRes.entry,
    beforeTf,
    afterTf,
  };
}
