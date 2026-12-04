// ============================================================================
// Generalized After-Effects-Style Layer Compositing Core (Zero Dependencies)
// Shared directly between Node backend (server/*.mjs) and Vite/TS frontend
// (src/**) so Preview == Export by construction.
// ============================================================================

export const LAYER_BLEND_MODES = Object.freeze([
  'normal',
  'screen',
  'multiply',
  'overlay',
  'add',
  'difference',
]);

export const LAYER_MASK_SHAPES = Object.freeze([
  'rect',
  'ellipse',
  'polygon',
  'bezier',
  'linear_wipe',
  'radial_wipe',
]);

export const LAYER_MASK_MODES = Object.freeze(['add', 'subtract', 'intersect']);

export const COMPOSITING_EASING_MODES = Object.freeze([
  'linear',
  'ease',
  'in',
  'out',
  'inout',
  'bezier',
]);

export const COMPOSITING_PRESET_NAMES = Object.freeze([
  'reveal-diagonal',
  'pip',
  'split-2up',
  'split-3up',
]);

export const ANIMATABLE_TRANSFORM_PROPERTIES = Object.freeze([
  'xf.pos.x',
  'xf.pos.y',
  'xf.scale.x',
  'xf.scale.y',
  'xf.scale',
  'xf.rot',
  'xf.anchor.x',
  'xf.anchor.y',
  'xf.crop.top',
  'xf.crop.right',
  'xf.crop.bottom',
  'xf.crop.left',
  'xf.opacity',
]);

export const ANIMATABLE_MASK_SUBPROPERTIES = Object.freeze([
  'progress',
  'angle',
  'feather',
  'expansion',
  'x',
  'y',
  'width',
  'height',
  'rotation',
]);

const TRANSFORM_PROP_SET = new Set(ANIMATABLE_TRANSFORM_PROPERTIES);
const MASK_PROP_RE = /^mask\.(\d+)\.(progress|angle|feather|expansion|x|y|width|height|rotation)$/;

export const DEFAULT_LAYER_TRANSFORM = Object.freeze({
  position: Object.freeze({ x: 0.5, y: 0.5 }),
  scale: Object.freeze({ x: 1, y: 1 }),
  rotation: 0,
  anchor: Object.freeze({ x: 0.5, y: 0.5 }),
  crop: Object.freeze({ top: 0, right: 0, bottom: 0, left: 0 }),
  opacity: 1,
  blendMode: 'normal',
});

export function clamp(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

export function createDefaultLayerTransform() {
  return {
    position: { x: 0.5, y: 0.5 },
    scale: { x: 1, y: 1 },
    rotation: 0,
    anchor: { x: 0.5, y: 0.5 },
    crop: { top: 0, right: 0, bottom: 0, left: 0 },
    opacity: 1,
    blendMode: 'normal',
  };
}

export function isValidCompositingProperty(property) {
  if (typeof property !== 'string' || property.length === 0) return false;
  return TRANSFORM_PROP_SET.has(property) || MASK_PROP_RE.test(property);
}

export function parseMaskPropertyPath(property) {
  if (typeof property !== 'string') return null;
  const match = MASK_PROP_RE.exec(property);
  if (!match) return null;
  return {
    index: Number(match[1]),
    field: match[2],
  };
}

/**
 * Normalizes any clip transform (new LayerTransform or legacy ClipTransform)
 * into a complete LayerTransform object.
 */
export function normalizeLayerTransform(rawTransform, clip = null, { canvasWidth = 1920, canvasHeight = 1080 } = {}) {
  const t = rawTransform && typeof rawTransform === 'object' ? rawTransform : {};
  const w = Number.isFinite(canvasWidth) && canvasWidth > 0 ? canvasWidth : 1920;
  const h = Number.isFinite(canvasHeight) && canvasHeight > 0 ? canvasHeight : 1080;

  let posX = 0.5;
  let posY = 0.5;
  if (t.position && typeof t.position === 'object') {
    if (Number.isFinite(Number(t.position.x))) posX = Number(t.position.x);
    if (Number.isFinite(Number(t.position.y))) posY = Number(t.position.y);
  } else if (Number.isFinite(Number(t.x)) || Number.isFinite(Number(t.y))) {
    const legacyX = Number.isFinite(Number(t.x)) ? Number(t.x) : 0;
    const legacyY = Number.isFinite(Number(t.y)) ? Number(t.y) : 0;
    posX = 0.5 + legacyX / w;
    posY = 0.5 + legacyY / h;
  }

  let scaleX = 1;
  let scaleY = 1;
  if (t.scale && typeof t.scale === 'object') {
    if (Number.isFinite(Number(t.scale.x)) && Number(t.scale.x) > 0) scaleX = Number(t.scale.x);
    if (Number.isFinite(Number(t.scale.y)) && Number(t.scale.y) > 0) scaleY = Number(t.scale.y);
  } else if (Number.isFinite(Number(t.scaleX)) || Number.isFinite(Number(t.scaleY))) {
    if (Number.isFinite(Number(t.scaleX)) && Number(t.scaleX) > 0) scaleX = Number(t.scaleX);
    if (Number.isFinite(Number(t.scaleY)) && Number(t.scaleY) > 0) scaleY = Number(t.scaleY);
  } else if (typeof t.scale === 'number' && Number.isFinite(t.scale) && t.scale > 0) {
    scaleX = t.scale;
    scaleY = t.scale;
  }

  const rotation = Number.isFinite(Number(t.rotation))
    ? Number(t.rotation)
    : Number.isFinite(Number(t.rotationDeg))
      ? Number(t.rotationDeg)
      : 0;

  let anchorX = 0.5;
  let anchorY = 0.5;
  if (t.anchor && typeof t.anchor === 'object') {
    if (Number.isFinite(Number(t.anchor.x))) anchorX = Number(t.anchor.x);
    if (Number.isFinite(Number(t.anchor.y))) anchorY = Number(t.anchor.y);
  } else {
    if (Number.isFinite(Number(t.anchorX))) anchorX = Number(t.anchorX);
    if (Number.isFinite(Number(t.anchorY))) anchorY = Number(t.anchorY);
  }

  const rawCrop = t.crop && typeof t.crop === 'object' ? t.crop : {};
  const crop = {
    top: clamp(rawCrop.top ?? 0, 0, 0.95),
    right: clamp(rawCrop.right ?? 0, 0, 0.95),
    bottom: clamp(rawCrop.bottom ?? 0, 0, 0.95),
    left: clamp(rawCrop.left ?? 0, 0, 0.95),
  };

  const opacity = clamp(t.opacity ?? 1, 0, 1);

  const candidateBlend = t.blendMode ?? clip?.blendMode ?? 'normal';
  const blendMode = LAYER_BLEND_MODES.includes(candidateBlend) ? candidateBlend : 'normal';

  return {
    position: { x: posX, y: posY },
    scale: { x: Math.max(0.001, scaleX), y: Math.max(0.001, scaleY) },
    rotation,
    anchor: { x: anchorX, y: anchorY },
    crop,
    opacity,
    blendMode,
  };
}

export function isDefaultLayerTransform(transform) {
  if (!transform) return true;
  const eps = 1e-5;
  return (
    Math.abs((transform.position?.x ?? 0.5) - 0.5) < eps &&
    Math.abs((transform.position?.y ?? 0.5) - 0.5) < eps &&
    Math.abs((transform.scale?.x ?? 1) - 1) < eps &&
    Math.abs((transform.scale?.y ?? 1) - 1) < eps &&
    Math.abs(transform.rotation ?? 0) < eps &&
    Math.abs((transform.anchor?.x ?? 0.5) - 0.5) < eps &&
    Math.abs((transform.anchor?.y ?? 0.5) - 0.5) < eps &&
    Math.abs(transform.crop?.top ?? 0) < eps &&
    Math.abs(transform.crop?.right ?? 0) < eps &&
    Math.abs(transform.crop?.bottom ?? 0) < eps &&
    Math.abs(transform.crop?.left ?? 0) < eps &&
    Math.abs((transform.opacity ?? 1) - 1) < eps &&
    (transform.blendMode ?? 'normal') === 'normal'
  );
}

export function normalizeLayerMask(rawMask, fallbackIdx = 0) {
  const m = rawMask && typeof rawMask === 'object' ? rawMask : {};
  const shape = LAYER_MASK_SHAPES.includes(m.shape) ? m.shape : 'rect';
  const mode = LAYER_MASK_MODES.includes(m.mode) ? m.mode : 'add';
  const base = {
    id: typeof m.id === 'string' && m.id.trim() ? m.id.trim() : `mask_${fallbackIdx}`,
    shape,
    feather: Math.max(0, Number.isFinite(Number(m.feather)) ? Number(m.feather) : 0),
    invert: Boolean(m.invert),
    expansion: Number.isFinite(Number(m.expansion)) ? Number(m.expansion) : 0,
    mode,
  };

  if (shape === 'rect' || shape === 'ellipse') {
    return {
      ...base,
      x: Number.isFinite(Number(m.x)) ? Number(m.x) : 0.5,
      y: Number.isFinite(Number(m.y)) ? Number(m.y) : 0.5,
      width: Math.max(0, Number.isFinite(Number(m.width)) ? Number(m.width) : 0.5),
      height: Math.max(0, Number.isFinite(Number(m.height)) ? Number(m.height) : 0.5),
      rotation: Number.isFinite(Number(m.rotation)) ? Number(m.rotation) : 0,
    };
  }

  if (shape === 'polygon') {
    const points = Array.isArray(m.points)
      ? m.points
          .filter((p) => p && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y)))
          .map((p) => ({ x: Number(p.x), y: Number(p.y) }))
      : [
          { x: 0.25, y: 0.25 },
          { x: 0.75, y: 0.25 },
          { x: 0.75, y: 0.75 },
          { x: 0.25, y: 0.75 },
        ];
    return { ...base, points };
  }

  if (shape === 'bezier') {
    const points = Array.isArray(m.points)
      ? m.points
          .filter((p) => p && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y)))
          .map((p) => ({
            x: Number(p.x),
            y: Number(p.y),
            ...(Number.isFinite(Number(p.inX)) ? { inX: Number(p.inX) } : {}),
            ...(Number.isFinite(Number(p.inY)) ? { inY: Number(p.inY) } : {}),
            ...(Number.isFinite(Number(p.outX)) ? { outX: Number(p.outX) } : {}),
            ...(Number.isFinite(Number(p.outY)) ? { outY: Number(p.outY) } : {}),
          }))
      : [
          { x: 0.5, y: 0.2, inX: 0.35, inY: 0.2, outX: 0.65, outY: 0.2 },
          { x: 0.8, y: 0.5, inX: 0.8, inY: 0.35, outX: 0.8, outY: 0.65 },
          { x: 0.5, y: 0.8, inX: 0.65, inY: 0.8, outX: 0.35, outY: 0.8 },
          { x: 0.2, y: 0.5, inX: 0.2, inY: 0.65, outX: 0.2, outY: 0.35 },
        ];
    return { ...base, points };
  }

  if (shape === 'linear_wipe') {
    return {
      ...base,
      angle: Number.isFinite(Number(m.angle)) ? Number(m.angle) : 45,
      progress: clamp(m.progress ?? 0.5, 0, 1),
    };
  }

  // radial_wipe
  return {
    ...base,
    centerX: Number.isFinite(Number(m.centerX)) ? Number(m.centerX) : 0.5,
    centerY: Number.isFinite(Number(m.centerY)) ? Number(m.centerY) : 0.5,
    startAngle: Number.isFinite(Number(m.startAngle)) ? Number(m.startAngle) : 0,
    progress: clamp(m.progress ?? 0.5, 0, 1),
  };
}

/**
 * Returns true when a clip uses generalized layer compositing features
 * (non-default generalized transform, masks, or compositingKeyframes).
 */
export function hasClipGeneralizedCompositing(clip, { canvasWidth = 1920, canvasHeight = 1080 } = {}) {
  if (!clip || typeof clip !== 'object') return false;
  if (Array.isArray(clip.masks) && clip.masks.length > 0) return true;
  if (Array.isArray(clip.compositingKeyframes) && clip.compositingKeyframes.length > 0) return true;
  const raw = clip.transform;
  if (!raw || typeof raw !== 'object') return false;
  // Explicit generalized LayerTransform properties present
  const hasExplicitGeneralized =
    raw.position !== undefined ||
    (raw.scale && typeof raw.scale === 'object') ||
    raw.rotation !== undefined ||
    raw.anchor !== undefined ||
    raw.blendMode !== undefined;
  const norm = normalizeLayerTransform(raw, clip, { canvasWidth, canvasHeight });
  if (hasExplicitGeneralized && !isDefaultLayerTransform(norm)) return true;
  if (Math.abs(norm.rotation) > 1e-5) return true;
  return false;
}

export function projectUsesGeneralizedCompositing(project) {
  if (!project?.timeline?.clips) return false;
  const tracksById = new Map((project.timeline.tracks || []).map((t) => [t.id, t]));
  const canvasWidth = project.metadata?.canvas?.width || 1920;
  const canvasHeight = project.metadata?.canvas?.height || 1080;
  return project.timeline.clips.some((clip) => {
    const tr = tracksById.get(clip.trackId);
    if (tr && (tr.kind === 'audio' || tr.visible === false)) return false;
    return hasClipGeneralizedCompositing(clip, { canvasWidth, canvasHeight });
  });
}

// ============================================================================
// Easing Curves (linear | ease | in | out | inout | bezier)
// ============================================================================

const PRESET_BEZIER_CURVES = Object.freeze({
  ease: [0.25, 0.1, 0.25, 1.0],
  in: [0.42, 0.0, 1.0, 1.0],
  easeIn: [0.42, 0.0, 1.0, 1.0],
  out: [0.0, 0.0, 0.58, 1.0],
  easeOut: [0.0, 0.0, 0.58, 1.0],
  inout: [0.42, 0.0, 0.58, 1.0],
  easeInOut: [0.42, 0.0, 0.58, 1.0],
});

function sampleCubic(u, p1, p2) {
  const inv = 1 - u;
  return 3 * inv * inv * u * p1 + 3 * inv * u * u * p2 + u * u * u;
}

function sampleCubicDerivative(u, p1, p2) {
  const inv = 1 - u;
  return 3 * inv * inv * p1 + 6 * inv * u * (p2 - p1) + 3 * u * u * (1 - p2);
}

/**
 * Evaluates a standard CSS/AE cubic-bezier(x1, y1, x2, y2) timing function at progress t in [0, 1].
 */
export function evaluateCubicBezier(t, x1, y1, x2, y2) {
  const target = clamp(t, 0, 1);
  if (target <= 0) return 0;
  if (target >= 1) return 1;
  const cx1 = clamp(x1, 0, 1);
  const cx2 = clamp(x2, 0, 1);

  // Newton-Raphson solver for x(u) = target
  let u = target;
  for (let i = 0; i < 8; i++) {
    const err = sampleCubic(u, cx1, cx2) - target;
    if (Math.abs(err) < 1e-7) break;
    const d = sampleCubicDerivative(u, cx1, cx2);
    if (Math.abs(d) < 1e-6) break;
    u -= err / d;
    if (u < 0 || u > 1) break;
  }

  // Fallback to guaranteed-convergent binary search if Newton stepped out or didn't converge
  if (u < 0 || u > 1 || Math.abs(sampleCubic(u, cx1, cx2) - target) > 1e-6) {
    let lo = 0;
    let hi = 1;
    u = target;
    for (let i = 0; i < 24; i++) {
      const x = sampleCubic(u, cx1, cx2);
      if (Math.abs(x - target) < 1e-7) break;
      if (x < target) lo = u;
      else hi = u;
      u = (lo + hi) * 0.5;
    }
  }

  return sampleCubic(u, y1, y2);
}

export function evaluateEasing(t, easing = 'linear', bezier = null) {
  const clamped = clamp(t, 0, 1);
  if (clamped <= 0) return 0;
  if (clamped >= 1) return 1;
  if (!easing || easing === 'linear') return clamped;
  if (easing === 'bezier' || easing === 'cubicBezier') {
    if (Array.isArray(bezier) && bezier.length === 4) {
      return evaluateCubicBezier(clamped, bezier[0], bezier[1], bezier[2], bezier[3]);
    }
    return evaluateCubicBezier(clamped, 0.25, 0.1, 0.25, 1.0);
  }
  const curve = PRESET_BEZIER_CURVES[easing];
  if (curve) {
    return evaluateCubicBezier(clamped, curve[0], curve[1], curve[2], curve[3]);
  }
  return clamped;
}

/**
 * Parses an easing string such as "linear", "ease", "in", "out", "inout",
 * or "bezier(0.2,0.8,0.2,1)" into { easing, bezier? }.
 */
export function parseEasingSpec(spec) {
  if (!spec || typeof spec !== 'string') {
    return { easing: 'linear' };
  }
  const trimmed = spec.trim();
  const bezMatch = /^(?:cubic-)?bezier\(\s*([^)]+)\s*\)$/i.exec(trimmed);
  if (bezMatch) {
    const parts = bezMatch[1].split(',').map((s) => Number(s.trim()));
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
      throw new Error(`Invalid bezier easing '${spec}'; expected bezier(x1,y1,x2,y2).`);
    }
    if (parts[0] < 0 || parts[0] > 1 || parts[2] < 0 || parts[2] > 1) {
      throw new Error(`Bezier control x1 and x2 must be within [0, 1] (got '${spec}').`);
    }
    return { easing: 'bezier', bezier: parts };
  }
  const lower = trimmed.toLowerCase();
  if (lower === 'easein' || lower === 'ease-in') return { easing: 'in' };
  if (lower === 'easeout' || lower === 'ease-out') return { easing: 'out' };
  if (lower === 'easeinout' || lower === 'ease-in-out') return { easing: 'inout' };
  if (COMPOSITING_EASING_MODES.includes(lower)) {
    return { easing: lower };
  }
  throw new Error(
    `Invalid easing '${spec}'; expected one of linear, ease, in, out, inout, or bezier(x1,y1,x2,y2).`,
  );
}

// ============================================================================
// Beat / Bar Time Resolution Helper
// ============================================================================

function extractBeatTimesSec(beatGrid, fallbackFps = 30) {
  if (!beatGrid || !Array.isArray(beatGrid.beats) || beatGrid.beats.length === 0) {
    return [];
  }
  const fps = Number.isFinite(Number(beatGrid.fps)) && Number(beatGrid.fps) > 0 ? Number(beatGrid.fps) : fallbackFps;
  const times = [];
  for (const pt of beatGrid.beats) {
    if (typeof pt === 'number' && Number.isFinite(pt)) {
      times.push(pt);
    } else if (pt && typeof pt === 'object') {
      if (Number.isFinite(Number(pt.timeSec))) {
        times.push(Number(pt.timeSec));
      } else if (Number.isFinite(Number(pt.frame))) {
        times.push(Number(pt.frame) / fps);
      }
    }
  }
  return times.sort((a, b) => a - b);
}

export function getBeatDurationSec(beatGrid, fallbackBpm = 120) {
  if (beatGrid && Number.isFinite(Number(beatGrid.bpm)) && Number(beatGrid.bpm) > 0) {
    return 60 / Number(beatGrid.bpm);
  }
  const times = extractBeatTimesSec(beatGrid);
  if (times.length >= 2) {
    const avg = (times[times.length - 1] - times[0]) / (times.length - 1);
    if (Number.isFinite(avg) && avg > 0) return avg;
  }
  return 60 / fallbackBpm;
}

/**
 * Resolves time specifications into clip-local seconds:
 *   - numeric value or "1.5s" -> 1.5
 *   - "36f" -> 36 / fps
 *   - "@beat3" -> 1-based beat index converted via beatGrid (beats[] or BPM + offsetSec) minus clipStartSec
 *   - "@bar5" -> 1-based bar index (4 beats/bar: (bar - 1) * 4) converted via beatGrid minus clipStartSec
 *   - "MM:SS" or "MM:SS.mmm" -> seconds
 */
export function resolveBeatTimeSec(spec, beatGrid = null, clipStartSec = 0, fps = 30) {
  if (typeof spec === 'number') {
    if (!Number.isFinite(spec)) throw new Error(`Invalid numeric time '${spec}'.`);
    return Math.max(0, Number(spec.toFixed(6)));
  }
  const raw = String(spec ?? '').trim();
  if (!raw) throw new Error('Time specification cannot be empty.');

  const effectiveFps =
    beatGrid && Number.isFinite(Number(beatGrid.fps)) && Number(beatGrid.fps) > 0
      ? Number(beatGrid.fps)
      : Number.isFinite(Number(fps)) && Number(fps) > 0
        ? Number(fps)
        : 30;

  // Frame spec: e.g. "36f"
  const frameMatch = /^(-?\d+(?:\.\d+)?)f$/i.exec(raw);
  if (frameMatch) {
    const frames = Number(frameMatch[1]);
    return Math.max(0, Number((frames / effectiveFps).toFixed(6)));
  }

  // Seconds spec: e.g. "1.5s" or "1.5"
  const secMatch = /^(-?\d+(?:\.\d+)?)s?$/i.exec(raw);
  if (secMatch) {
    return Math.max(0, Number(Number(secMatch[1]).toFixed(6)));
  }

  // MM:SS(.mmm) spec
  const tcMatch = /^(\d+):(\d{1,2}(?:\.\d+)?)$/.exec(raw);
  if (tcMatch) {
    const total = Number(tcMatch[1]) * 60 + Number(tcMatch[2]);
    return Math.max(0, Number(total.toFixed(6)));
  }

  // Beat / Bar spec: "@beat3", "@bar5" (1-based)
  const musicalMatch = /^@(beat|bar)(\d+(?:\.\d+)?)$/i.exec(raw);
  if (musicalMatch) {
    const unit = musicalMatch[1].toLowerCase();
    const num = Number(musicalMatch[2]);
    if (!Number.isFinite(num) || num < 1) {
      throw new Error(`Musical time '${raw}' must use a 1-based index >= 1.`);
    }
    const beatsPerBar =
      beatGrid && Number.isFinite(Number(beatGrid.beatsPerBar)) && Number(beatGrid.beatsPerBar) > 0
        ? Number(beatGrid.beatsPerBar)
        : 4;
    const beatIndex = unit === 'bar' ? (num - 1) * beatsPerBar : num - 1;
    const beatDur = getBeatDurationSec(beatGrid, 120);
    const beatTimes = extractBeatTimesSec(beatGrid, effectiveFps);
    const offsetSec = Number.isFinite(Number(beatGrid?.offsetSec ?? beatGrid?.offset))
      ? Number(beatGrid.offsetSec ?? beatGrid.offset)
      : 0;

    let absTimeSec;
    if (beatTimes.length > 0) {
      const floorIdx = Math.floor(beatIndex);
      const frac = beatIndex - floorIdx;
      if (floorIdx < beatTimes.length - 1) {
        absTimeSec = beatTimes[floorIdx] + (beatTimes[floorIdx + 1] - beatTimes[floorIdx]) * frac;
      } else if (floorIdx === beatTimes.length - 1) {
        absTimeSec = beatTimes[floorIdx] + frac * beatDur;
      } else {
        absTimeSec = beatTimes[beatTimes.length - 1] + (beatIndex - (beatTimes.length - 1)) * beatDur;
      }
    } else {
      absTimeSec = offsetSec + beatIndex * beatDur;
    }

    const localSec = absTimeSec - (Number.isFinite(Number(clipStartSec)) ? Number(clipStartSec) : 0);
    return Math.max(0, Number(localSec.toFixed(6)));
  }

  throw new Error(
    `Invalid time specification '${raw}'; expected seconds (e.g. 1.5s), frames (e.g. 36f), @beatN, or @barN.`,
  );
}

// ============================================================================
// Keyframe Evaluation at Local Clip Time
// ============================================================================

export function interpolateCompositingTrack(keyframes, localTimeSec, fallbackValue) {
  if (!Array.isArray(keyframes) || keyframes.length === 0) return fallbackValue;
  const sorted =
    keyframes.length === 1
      ? keyframes
      : [...keyframes].sort((a, b) => a.timeSec - b.timeSec);
  const t = Number(localTimeSec);
  if (!Number.isFinite(t) || t <= sorted[0].timeSec) {
    return sorted[0].value;
  }
  const last = sorted[sorted.length - 1];
  if (t >= last.timeSec) {
    return last.value;
  }
  for (let i = 0; i < sorted.length - 1; i++) {
    const k0 = sorted[i];
    const k1 = sorted[i + 1];
    if (t >= k0.timeSec && t <= k1.timeSec) {
      const dt = k1.timeSec - k0.timeSec;
      if (dt <= 1e-9) return k1.value;
      const u = (t - k0.timeSec) / dt;
      const eased = evaluateEasing(u, k0.easing, k0.bezier);
      return k0.value + (k1.value - k0.value) * eased;
    }
  }
  return last.value;
}

/**
 * Evaluates a clip's complete compositing state ({ transform, masks }) at clip-local timeSec.
 */
export function evaluateClipCompositingAt(clip, localTimeSec = 0, options = {}) {
  const transform = normalizeLayerTransform(clip?.transform, clip, options);
  const masks = Array.isArray(clip?.masks)
    ? clip.masks.map((m, idx) => normalizeLayerMask(m, idx))
    : [];

  const kfs = Array.isArray(clip?.compositingKeyframes) ? clip.compositingKeyframes : [];
  if (kfs.length === 0) {
    return { transform, masks };
  }

  // Group keyframes by property
  const byProp = new Map();
  for (const kf of kfs) {
    if (!kf || typeof kf.property !== 'string') continue;
    let list = byProp.get(kf.property);
    if (!list) {
      list = [];
      byProp.set(kf.property, list);
    }
    list.push(kf);
  }

  // Apply uniform xf.scale first so xf.scale.x / xf.scale.y can override per-axis
  if (byProp.has('xf.scale')) {
    const v = Math.max(0.001, interpolateCompositingTrack(byProp.get('xf.scale'), localTimeSec, transform.scale.x));
    transform.scale.x = v;
    transform.scale.y = v;
  }

  for (const [prop, propKfs] of byProp.entries()) {
    if (prop === 'xf.scale') continue;
    switch (prop) {
      case 'xf.pos.x':
        transform.position.x = interpolateCompositingTrack(propKfs, localTimeSec, transform.position.x);
        break;
      case 'xf.pos.y':
        transform.position.y = interpolateCompositingTrack(propKfs, localTimeSec, transform.position.y);
        break;
      case 'xf.scale.x':
        transform.scale.x = Math.max(0.001, interpolateCompositingTrack(propKfs, localTimeSec, transform.scale.x));
        break;
      case 'xf.scale.y':
        transform.scale.y = Math.max(0.001, interpolateCompositingTrack(propKfs, localTimeSec, transform.scale.y));
        break;
      case 'xf.rot':
        transform.rotation = interpolateCompositingTrack(propKfs, localTimeSec, transform.rotation);
        break;
      case 'xf.anchor.x':
        transform.anchor.x = interpolateCompositingTrack(propKfs, localTimeSec, transform.anchor.x);
        break;
      case 'xf.anchor.y':
        transform.anchor.y = interpolateCompositingTrack(propKfs, localTimeSec, transform.anchor.y);
        break;
      case 'xf.crop.top':
        transform.crop.top = clamp(interpolateCompositingTrack(propKfs, localTimeSec, transform.crop.top), 0, 0.95);
        break;
      case 'xf.crop.right':
        transform.crop.right = clamp(interpolateCompositingTrack(propKfs, localTimeSec, transform.crop.right), 0, 0.95);
        break;
      case 'xf.crop.bottom':
        transform.crop.bottom = clamp(interpolateCompositingTrack(propKfs, localTimeSec, transform.crop.bottom), 0, 0.95);
        break;
      case 'xf.crop.left':
        transform.crop.left = clamp(interpolateCompositingTrack(propKfs, localTimeSec, transform.crop.left), 0, 0.95);
        break;
      case 'xf.opacity':
        transform.opacity = clamp(interpolateCompositingTrack(propKfs, localTimeSec, transform.opacity), 0, 1);
        break;
      default: {
        const maskTarget = parseMaskPropertyPath(prop);
        if (maskTarget && maskTarget.index < masks.length) {
          const targetMask = masks[maskTarget.index];
          const val = interpolateCompositingTrack(propKfs, localTimeSec, targetMask[maskTarget.field] ?? 0);
          if (maskTarget.field === 'progress') {
            targetMask.progress = clamp(val, 0, 1);
          } else if (maskTarget.field === 'feather') {
            targetMask.feather = Math.max(0, val);
          } else if (maskTarget.field === 'width' || maskTarget.field === 'height') {
            targetMask[maskTarget.field] = Math.max(0, val);
          } else {
            targetMask[maskTarget.field] = val;
          }
        }
        break;
      }
    }
  }

  return { transform, masks };
}

// ============================================================================
// Exact Signed-Distance Mask Rasterizer (Uint8Array 0..255)
// Shared by Canvas Preview & FFmpeg Export for Pixel-Accurate Parity
// ============================================================================

function sdToAlpha(sdPx, featherPx, expansionPx, invert) {
  const d = sdPx - expansionPx;
  let a;
  if (featherPx > 1e-4) {
    const halfF = featherPx * 0.5;
    if (d <= -halfF) {
      a = 1;
    } else if (d >= halfF) {
      a = 0;
    } else {
      const t = (halfF - d) / featherPx;
      a = t * t * (3 - 2 * t);
    }
  } else {
    // 1px anti-aliased edge around d = 0
    if (d <= -0.5) a = 1;
    else if (d >= 0.5) a = 0;
    else a = 0.5 - d;
  }
  return invert ? 1 - a : a;
}

function sampleBezierPolygonPx(points, width, height, samplesPerSegment = 16) {
  const n = points.length;
  if (n < 2) return [];
  const out = [];
  for (let i = 0; i < n; i++) {
    const p0 = points[i];
    const p1 = points[(i + 1) % n];
    const x0 = p0.x * width;
    const y0 = p0.y * height;
    const cx1 = (p0.outX !== undefined ? p0.outX : p0.x) * width;
    const cy1 = (p0.outY !== undefined ? p0.outY : p0.y) * height;
    const cx2 = (p1.inX !== undefined ? p1.inX : p1.x) * width;
    const cy2 = (p1.inY !== undefined ? p1.inY : p1.y) * height;
    const x3 = p1.x * width;
    const y3 = p1.y * height;
    for (let s = 0; s < samplesPerSegment; s++) {
      const t = s / samplesPerSegment;
      const inv = 1 - t;
      const inv2 = inv * inv;
      const t2 = t * t;
      const x = inv2 * inv * x0 + 3 * inv2 * t * cx1 + 3 * inv * t2 * cx2 + t2 * t * x3;
      const y = inv2 * inv * y0 + 3 * inv2 * t * cy1 + 3 * inv * t2 * cy2 + t2 * t * y3;
      out.push({ x, y });
    }
  }
  return out;
}

function rasterizePolygonInto(polyPx, width, height, feather, expansion, invert, outBuf) {
  const n = polyPx.length;
  if (n < 3) {
    outBuf.fill(invert ? 1 : 0);
    return;
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < n; i++) {
    const p = polyPx[i];
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }

  const margin = Math.max(0, expansion) + feather * 0.5 + 2;
  const xStart = Math.max(0, Math.floor(minX - margin));
  const xEnd = Math.min(width - 1, Math.ceil(maxX + margin));
  const yStart = Math.max(0, Math.floor(minY - margin));
  const yEnd = Math.min(height - 1, Math.ceil(maxY + margin));

  // Precompute edge arrays for tight inner loop
  const ax = new Float64Array(n);
  const ay = new Float64Array(n);
  const bx = new Float64Array(n);
  const by = new Float64Array(n);
  const ex = new Float64Array(n);
  const ey = new Float64Array(n);
  const invLenSq = new Float64Array(n);

  for (let i = 0; i < n; i++) {
    const a = polyPx[i];
    const b = polyPx[(i + 1) % n];
    ax[i] = a.x;
    ay[i] = a.y;
    bx[i] = b.x;
    by[i] = b.y;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    ex[i] = dx;
    ey[i] = dy;
    const lsq = dx * dx + dy * dy;
    invLenSq[i] = lsq > 1e-12 ? 1 / lsq : 0;
  }

  outBuf.fill(invert ? 1 : 0);

  for (let py = yStart; py <= yEnd; py++) {
    const y = py + 0.5;
    const rowOff = py * width;
    for (let px = xStart; px <= xEnd; px++) {
      const x = px + 0.5;
      let minDistSq = Infinity;
      let inside = false;

      for (let i = 0; i < n; i++) {
        const vx = x - ax[i];
        const vy = y - ay[i];
        const invL = invLenSq[i];
        let proj = invL > 0 ? (vx * ex[i] + vy * ey[i]) * invL : 0;
        if (proj < 0) proj = 0;
        else if (proj > 1) proj = 1;
        const dx = vx - ex[i] * proj;
        const dy = vy - ey[i] * proj;
        const dsq = dx * dx + dy * dy;
        if (dsq < minDistSq) minDistSq = dsq;

        // Ray casting parity test
        const yi = ay[i];
        const yj = by[i];
        if ((yi > y) !== (yj > y)) {
          const xIntersect = ax[i] + ((y - yi) * (bx[i] - ax[i])) / (yj - yi);
          if (x < xIntersect) inside = !inside;
        }
      }

      const sd = (inside ? -1 : 1) * Math.sqrt(minDistSq);
      outBuf[rowOff + px] = sdToAlpha(sd, feather, expansion, invert);
    }
  }
}

function rasterizeSingleMask(mask, width, height, outBuf) {
  const feather = Math.max(0, Number(mask.feather) || 0);
  const expansion = Number(mask.expansion) || 0;
  const invert = Boolean(mask.invert);

  switch (mask.shape) {
    case 'rect': {
      const cx = (mask.x ?? 0.5) * width;
      const cy = (mask.y ?? 0.5) * height;
      const halfW = Math.max(0, (mask.width ?? 0.5) * width * 0.5);
      const halfH = Math.max(0, (mask.height ?? 0.5) * height * 0.5);
      const rad = -((Number(mask.rotation) || 0) * Math.PI) / 180;
      const cosR = Math.cos(rad);
      const sinR = Math.sin(rad);

      for (let py = 0; py < height; py++) {
        const dy0 = py + 0.5 - cy;
        const rowOff = py * width;
        for (let px = 0; px < width; px++) {
          const dx0 = px + 0.5 - cx;
          const lx = dx0 * cosR - dy0 * sinR;
          const ly = dx0 * sinR + dy0 * cosR;
          const qx = Math.abs(lx) - halfW;
          const qy = Math.abs(ly) - halfH;
          const ox = qx > 0 ? qx : 0;
          const oy = qy > 0 ? qy : 0;
          const inside = Math.min(Math.max(qx, qy), 0);
          const sd = Math.hypot(ox, oy) + inside;
          outBuf[rowOff + px] = sdToAlpha(sd, feather, expansion, invert);
        }
      }
      return;
    }

    case 'ellipse': {
      const cx = (mask.x ?? 0.5) * width;
      const cy = (mask.y ?? 0.5) * height;
      const rx = Math.max(1e-4, (mask.width ?? 0.5) * width * 0.5);
      const ry = Math.max(1e-4, (mask.height ?? 0.5) * height * 0.5);
      const invRx = 1 / rx;
      const invRy = 1 / ry;
      const invRx2 = invRx * invRx;
      const invRy2 = invRy * invRy;
      const minR = Math.min(rx, ry);
      const rad = -((Number(mask.rotation) || 0) * Math.PI) / 180;
      const cosR = Math.cos(rad);
      const sinR = Math.sin(rad);

      for (let py = 0; py < height; py++) {
        const dy0 = py + 0.5 - cy;
        const rowOff = py * width;
        for (let px = 0; px < width; px++) {
          const dx0 = px + 0.5 - cx;
          const lx = dx0 * cosR - dy0 * sinR;
          const ly = dx0 * sinR + dy0 * cosR;
          const k0 = Math.hypot(lx * invRx, ly * invRy);
          let sd;
          if (k0 < 1e-6) {
            sd = -minR;
          } else {
            const k1 = Math.hypot(lx * invRx2, ly * invRy2);
            sd = (k0 * (k0 - 1)) / k1;
          }
          outBuf[rowOff + px] = sdToAlpha(sd, feather, expansion, invert);
        }
      }
      return;
    }

    case 'polygon': {
      const polyPx = (mask.points || []).map((p) => ({
        x: p.x * width,
        y: p.y * height,
      }));
      rasterizePolygonInto(polyPx, width, height, feather, expansion, invert, outBuf);
      return;
    }

    case 'bezier': {
      const polyPx = sampleBezierPolygonPx(mask.points || [], width, height, 16);
      rasterizePolygonInto(polyPx, width, height, feather, expansion, invert, outBuf);
      return;
    }

    case 'linear_wipe': {
      const progress = clamp(mask.progress ?? 0.5, 0, 1);
      if (progress <= 0) {
        outBuf.fill(invert ? 1 : 0);
        return;
      }
      if (progress >= 1) {
        outBuf.fill(invert ? 0 : 1);
        return;
      }
      const rad = ((Number(mask.angle ?? 45)) * Math.PI) / 180;
      const dx = Math.cos(rad);
      const dy = Math.sin(rad);

      // Compute exact min/max projection across all 4 canvas corners
      const p00 = 0;
      const p10 = width * dx;
      const p01 = height * dy;
      const p11 = width * dx + height * dy;
      const minProj = Math.min(p00, p10, p01, p11);
      const maxProj = Math.max(p00, p10, p01, p11);

      const margin = feather * 0.5 + Math.abs(expansion) + 1;
      const startPos = minProj - margin;
      const endPos = maxProj + margin;
      const wipePos = startPos + progress * (endPos - startPos);

      for (let py = 0; py < height; py++) {
        const yTerm = (py + 0.5) * dy - wipePos;
        const rowOff = py * width;
        for (let px = 0; px < width; px++) {
          const sd = (px + 0.5) * dx + yTerm;
          outBuf[rowOff + px] = sdToAlpha(sd, feather, expansion, invert);
        }
      }
      return;
    }

    case 'radial_wipe': {
      const progress = clamp(mask.progress ?? 0.5, 0, 1);
      if (progress <= 0) {
        outBuf.fill(invert ? 1 : 0);
        return;
      }
      if (progress >= 1) {
        outBuf.fill(invert ? 0 : 1);
        return;
      }
      const cx = (mask.centerX ?? 0.5) * width;
      const cy = (mask.centerY ?? 0.5) * height;
      const startRad = (((Number(mask.startAngle) || 0) - 90) * Math.PI) / 180;
      const sweepRad = progress * Math.PI * 2;
      const twoPi = Math.PI * 2;

      for (let py = 0; py < height; py++) {
        const dy = py + 0.5 - cy;
        const rowOff = py * width;
        for (let px = 0; px < width; px++) {
          const dx = px + 0.5 - cx;
          const r = Math.hypot(dx, dy);
          let rel = Math.atan2(dy, dx) - startRad;
          rel = ((rel % twoPi) + twoPi) % twoPi;

          // Signed angular distance to the active sector [0, sweepRad]
          let sd;
          if (rel <= sweepRad) {
            const dStart = rel;
            const dEnd = sweepRad - rel;
            const minAng = Math.min(dStart, dEnd);
            sd = -r * (minAng >= Math.PI * 0.5 ? 1 : Math.sin(minAng));
          } else {
            const dEnd = rel - sweepRad;
            const dStart = twoPi - rel;
            const minAng = Math.min(dStart, dEnd);
            sd = r * (minAng >= Math.PI * 0.5 ? 1 : Math.sin(minAng));
          }
          outBuf[rowOff + px] = sdToAlpha(sd, feather, expansion, invert);
        }
      }
      return;
    }

    default:
      outBuf.fill(invert ? 0 : 1);
  }
}

/**
 * Rasterizes an ordered array of LayerMasks into a Uint8Array(width * height) alpha buffer (0..255).
 * Supports all 6 shapes (rect, ellipse, polygon, bezier, linear_wipe, radial_wipe),
 * expansion (px), smoothstep feather (px), invert, and add/subtract/intersect modes.
 */
export function rasterizeMasksAlpha(masks, width, height, { opacityMultiplier = 1 } = {}) {
  const w = Math.max(1, Math.floor(Number(width) || 1));
  const h = Math.max(1, Math.floor(Number(height) || 1));
  const total = w * h;
  const out = new Uint8Array(total);
  const opMul = clamp(opacityMultiplier, 0, 1);

  if (!Array.isArray(masks) || masks.length === 0) {
    out.fill(Math.round(opMul * 255));
    return out;
  }

  const acc = new Float32Array(total);
  const scratch = new Float32Array(total);

  for (let mIdx = 0; mIdx < masks.length; mIdx++) {
    const mask = normalizeLayerMask(masks[mIdx], mIdx);
    rasterizeSingleMask(mask, w, h, scratch);

    if (mIdx === 0) {
      if (mask.mode === 'subtract') {
        for (let i = 0; i < total; i++) {
          acc[i] = Math.max(0, 1 - scratch[i]);
        }
      } else {
        // add or intersect on initial empty/full layer produces scratch directly
        acc.set(scratch);
      }
    } else if (mask.mode === 'subtract') {
      for (let i = 0; i < total; i++) {
        const v = acc[i] - scratch[i];
        acc[i] = v > 0 ? v : 0;
      }
    } else if (mask.mode === 'intersect') {
      for (let i = 0; i < total; i++) {
        const s = scratch[i];
        if (s < acc[i]) acc[i] = s;
      }
    } else {
      // 'add'
      for (let i = 0; i < total; i++) {
        const v = acc[i] + scratch[i];
        acc[i] = v < 1 ? v : 1;
      }
    }
  }

  const scale = opMul * 255;
  for (let i = 0; i < total; i++) {
    const v = Math.round(acc[i] * scale);
    out[i] = v < 0 ? 0 : v > 255 ? 255 : v;
  }
  return out;
}

// ============================================================================
// Presets as Data (Never Opaque Magic!)
// ============================================================================

/**
 * Expands a named compositing preset into concrete LayerTransform, LayerMask[],
 * and CompositingKeyframe[] data for 1..3 target clips.
 */
export function expandCompositingPreset(presetName, options = {}) {
  const name = String(presetName || '').trim().toLowerCase();

  if (name === 'reveal-diagonal') {
    const angle = Number.isFinite(Number(options.angle)) ? Number(options.angle) : 45;
    const feather = Math.max(0, Number.isFinite(Number(options.feather)) ? Number(options.feather) : 14);
    const easing = typeof options.easing === 'string' && COMPOSITING_EASING_MODES.includes(options.easing)
      ? options.easing
      : 'inout';
    const startSec =
      options.startSec !== undefined
        ? Math.max(0, Number(options.startSec))
        : options.start !== undefined
          ? resolveBeatTimeSec(options.start, options.beatGrid, options.clipStartSec ?? 0, options.fps ?? 30)
          : 0;

    let endSec;
    if (options.endSec !== undefined) {
      endSec = Math.max(startSec + 0.05, Number(options.endSec));
    } else if (options.end !== undefined) {
      endSec = Math.max(
        startSec + 0.05,
        resolveBeatTimeSec(options.end, options.beatGrid, options.clipStartSec ?? 0, options.fps ?? 30),
      );
    } else {
      const beats = Number.isFinite(Number(options.beats)) && Number(options.beats) > 0
        ? Number(options.beats)
        : 3;
      const beatDur = getBeatDurationSec(options.beatGrid, 120);
      endSec = Number((startSec + beats * beatDur).toFixed(6));
    }

    const maskId = typeof options.maskId === 'string' && options.maskId.trim()
      ? options.maskId.trim()
      : 'mask_reveal_diagonal';

    const masks = [
      normalizeLayerMask(
        {
          id: maskId,
          shape: 'linear_wipe',
          angle,
          progress: 0,
          feather,
          invert: false,
          expansion: 0,
          mode: 'add',
        },
        0,
      ),
    ];

    const compositingKeyframes = [
      {
        id: 'kf_reveal_diag_start',
        property: 'mask.0.progress',
        timeSec: Number(startSec.toFixed(6)),
        value: 0,
        easing,
      },
      {
        id: 'kf_reveal_diag_end',
        property: 'mask.0.progress',
        timeSec: Number(endSec.toFixed(6)),
        value: 1,
        easing: 'linear',
      },
    ];

    const clipSpec = {
      transform: null, // preserve existing clip transform
      masks,
      compositingKeyframes,
    };
    return {
      preset: 'reveal-diagonal',
      clips: [clipSpec],
      transform: null,
      masks,
      compositingKeyframes,
    };
  }

  if (name === 'pip') {
    const corner = ['tl', 'tr', 'bl', 'br'].includes(String(options.corner || 'br').toLowerCase())
      ? String(options.corner || 'br').toLowerCase()
      : 'br';
    const scale = clamp(options.scale ?? 0.32, 0.05, 0.95);
    const inset = clamp(options.inset ?? 0.04, 0, 0.4);
    const half = scale * 0.5;
    const isLeft = corner === 'tl' || corner === 'bl';
    const isTop = corner === 'tl' || corner === 'tr';
    const posX = Number((isLeft ? inset + half : 1 - inset - half).toFixed(6));
    const posY = Number((isTop ? inset + half : 1 - inset - half).toFixed(6));

    const transform = {
      ...createDefaultLayerTransform(),
      position: { x: posX, y: posY },
      scale: { x: scale, y: scale },
    };

    const masks = options.withRectMask
      ? [
          normalizeLayerMask(
            {
              id: 'mask_pip_rect',
              shape: 'rect',
              x: posX,
              y: posY,
              width: scale,
              height: scale,
              rotation: 0,
              feather: Math.max(0, Number(options.feather) || 0),
              invert: false,
              expansion: 0,
              mode: 'add',
            },
            0,
          ),
        ]
      : [];

    const clipSpec = { transform, masks, compositingKeyframes: [] };
    return {
      preset: 'pip',
      clips: [clipSpec],
      transform,
      masks,
      compositingKeyframes: [],
    };
  }

  if (name === 'split-2up') {
    const dir = String(options.direction || 'lr').toLowerCase() === 'tb' ? 'tb' : 'lr';
    const clips =
      dir === 'tb'
        ? [
            {
              transform: {
                ...createDefaultLayerTransform(),
                position: { x: 0.5, y: 0.25 },
                scale: { x: 1, y: 1 },
                crop: { top: 0.25, right: 0, bottom: 0.25, left: 0 },
              },
              masks: [],
              compositingKeyframes: [],
            },
            {
              transform: {
                ...createDefaultLayerTransform(),
                position: { x: 0.5, y: 0.75 },
                scale: { x: 1, y: 1 },
                crop: { top: 0.25, right: 0, bottom: 0.25, left: 0 },
              },
              masks: [],
              compositingKeyframes: [],
            },
          ]
        : [
            {
              transform: {
                ...createDefaultLayerTransform(),
                position: { x: 0.25, y: 0.5 },
                scale: { x: 1, y: 1 },
                crop: { top: 0, right: 0.25, bottom: 0, left: 0.25 },
              },
              masks: [],
              compositingKeyframes: [],
            },
            {
              transform: {
                ...createDefaultLayerTransform(),
                position: { x: 0.75, y: 0.5 },
                scale: { x: 1, y: 1 },
                crop: { top: 0, right: 0.25, bottom: 0, left: 0.25 },
              },
              masks: [],
              compositingKeyframes: [],
            },
          ];

    return {
      preset: 'split-2up',
      direction: dir,
      clips,
    };
  }

  if (name === 'split-3up') {
    const dir = String(options.direction || 'lr').toLowerCase() === 'tb' ? 'tb' : 'lr';
    const third = Number((1 / 3).toFixed(6));
    const centers = [Number((1 / 6).toFixed(6)), 0.5, Number((5 / 6).toFixed(6))];
    const clips = centers.map((c) => ({
      transform: {
        ...createDefaultLayerTransform(),
        position: dir === 'tb' ? { x: 0.5, y: c } : { x: c, y: 0.5 },
        scale: { x: 1, y: 1 },
        crop:
          dir === 'tb'
            ? { top: third, right: 0, bottom: third, left: 0 }
            : { top: 0, right: third, bottom: 0, left: third },
      },
      masks: [],
      compositingKeyframes: [],
    }));

    return {
      preset: 'split-3up',
      direction: dir,
      clips,
    };
  }

  throw new Error(
    `Unknown compositing preset '${presetName}'; valid presets: ${COMPOSITING_PRESET_NAMES.join(', ')}.`,
  );
}
