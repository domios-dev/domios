import { LAYER_BLEND_MODES, LAYER_MASK_MODES, LAYER_MASK_SHAPES, isValidCompositingProperty, parseEasingSpec, parseMaskPropertyPath, resolveBeatTimeSec } from '../../src/shared/compositing-core.mjs';
import { COMP_EPS } from './common.mjs';
import { makeDiagnostic, parseStrictNumber, parseUnitNumber, tokenizeParenAware } from './parse-lane.mjs';

export function parseXfMetaEntry(key, value, { line, column, elementId }) {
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

export function parseMaskPointsString(raw) {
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

export function parseMaskMetaEntry(key, value, { line, column, elementId }) {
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

export function validateKeyframePropValue(property, value) {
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

export function parseKeyMetaEntry(key, value, { line, column, elementId }) {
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

export function easingsEqual(a, b) {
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

export function masksEqual(a, b) {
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

export function buildMaskPatch(normMask) {
  const { id: _ignoreId, ...rest } = normMask;
  return rest;
}
