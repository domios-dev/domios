import { clamp, normalizeLayerMask } from './compositing-core.mjs';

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
