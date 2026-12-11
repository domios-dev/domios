import React from 'react';
import type { LayerMask } from '../../shared/compositing';
import { clamp } from '../../shared/timeline-ops';
import './compositing.css';

export interface MaskOverlayHandlesProps {
  clipId: string;
  masks: readonly LayerMask[];
  width: number;
  height: number;
}

interface Pt {
  x: number;
  y: number;
}

function clipLineToBox(
  dx: number,
  dy: number,
  c: number,
  width: number,
  height: number,
): [Pt, Pt] | null {
  const candidates: Pt[] = [];
  const eps = 1e-6;

  if (Math.abs(dy) > eps) {
    const yAt0 = c / dy;
    if (yAt0 >= -0.5 && yAt0 <= height + 0.5) {
      candidates.push({ x: 0, y: clamp(yAt0, 0, height) });
    }
    const yAtW = (c - width * dx) / dy;
    if (yAtW >= -0.5 && yAtW <= height + 0.5) {
      candidates.push({ x: width, y: clamp(yAtW, 0, height) });
    }
  }

  if (Math.abs(dx) > eps) {
    const xAt0 = c / dx;
    if (xAt0 >= -0.5 && xAt0 <= width + 0.5) {
      candidates.push({ x: clamp(xAt0, 0, width), y: 0 });
    }
    const xAtH = (c - height * dy) / dx;
    if (xAtH >= -0.5 && xAtH <= width + 0.5) {
      candidates.push({ x: clamp(xAtH, 0, width), y: height });
    }
  }

  const unique: Pt[] = [];
  for (const pt of candidates) {
    if (!unique.some((u) => Math.hypot(u.x - pt.x, u.y - pt.y) < 0.75)) {
      unique.push(pt);
    }
  }
  if (unique.length < 2) return null;
  return [unique[0], unique[1]];
}

function clipRayToBox(
  cx: number,
  cy: number,
  angleRad: number,
  width: number,
  height: number,
): Pt {
  const dx = Math.cos(angleRad);
  const dy = Math.sin(angleRad);
  let bestT = Infinity;

  if (dx > 1e-6) bestT = Math.min(bestT, (width - cx) / dx);
  else if (dx < -1e-6) bestT = Math.min(bestT, (0 - cx) / dx);

  if (dy > 1e-6) bestT = Math.min(bestT, (height - cy) / dy);
  else if (dy < -1e-6) bestT = Math.min(bestT, (0 - cy) / dy);

  if (!Number.isFinite(bestT) || bestT < 0) {
    return { x: cx, y: cy };
  }
  return {
    x: clamp(cx + dx * bestT, 0, width),
    y: clamp(cy + dy * bestT, 0, height),
  };
}

function rotatePoint(cx: number, cy: number, lx: number, ly: number, deg: number): Pt {
  const rad = (deg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return {
    x: cx + lx * c - ly * s,
    y: cy + lx * s + ly * c,
  };
}

function renderMaskGeometry(mask: LayerMask, width: number, height: number): React.ReactNode {
  const expansion = Number(mask.expansion) || 0;
  const feather = Math.max(0, Number(mask.feather) || 0);

  switch (mask.shape) {
    case 'linear_wipe': {
      const progress = clamp(mask.progress ?? 0.5, 0, 1);
      const rad = ((Number(mask.angle ?? 45)) * Math.PI) / 180;
      const dx = Math.cos(rad);
      const dy = Math.sin(rad);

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
      const seamC = wipePos + expansion;

      let seg = clipLineToBox(dx, dy, seamC, width, height);
      let isEdgeRest = false;
      if (!seg) {
        const clampedC = clamp(seamC, minProj + 6, maxProj - 6);
        seg = clipLineToBox(dx, dy, clampedC, width, height);
        isEdgeRest = true;
      }
      if (!seg) return null;

      const [p1, p2] = seg;
      const featherLo =
        !isEdgeRest && feather > 0.5
          ? clipLineToBox(dx, dy, seamC - feather * 0.5, width, height)
          : null;
      const featherHi =
        !isEdgeRest && feather > 0.5
          ? clipLineToBox(dx, dy, seamC + feather * 0.5, width, height)
          : null;

      return (
        <g
          key={mask.id}
          data-mask-id={mask.id}
          data-mask-shape="linear_wipe"
          opacity={isEdgeRest ? 0.52 : 1}
        >
          {featherLo && (
            <>
              <line
                x1={featherLo[0].x}
                y1={featherLo[0].y}
                x2={featherLo[1].x}
                y2={featherLo[1].y}
                strokeDasharray="3 4"
                className="vs-mask-stroke-feather-halo"
              />
              <line
                x1={featherLo[0].x}
                y1={featherLo[0].y}
                x2={featherLo[1].x}
                y2={featherLo[1].y}
                strokeDasharray="3 4"
                className="vs-mask-stroke-feather"
              />
            </>
          )}
          {featherHi && (
            <>
              <line
                x1={featherHi[0].x}
                y1={featherHi[0].y}
                x2={featherHi[1].x}
                y2={featherHi[1].y}
                strokeDasharray="3 4"
                className="vs-mask-stroke-feather-halo"
              />
              <line
                x1={featherHi[0].x}
                y1={featherHi[0].y}
                x2={featherHi[1].x}
                y2={featherHi[1].y}
                strokeDasharray="3 4"
                className="vs-mask-stroke-feather"
              />
            </>
          )}

          <line
            x1={p1.x}
            y1={p1.y}
            x2={p2.x}
            y2={p2.y}
            strokeDasharray="5 4"
            className="vs-mask-stroke-halo"
          />
          <line
            x1={p1.x}
            y1={p1.y}
            x2={p2.x}
            y2={p2.y}
            strokeDasharray="5 4"
            className="vs-mask-stroke-main"
          />
        </g>
      );
    }

    case 'radial_wipe': {
      const progress = clamp(mask.progress ?? 0.5, 0, 1);
      const cx = (mask.centerX ?? 0.5) * width;
      const cy = (mask.centerY ?? 0.5) * height;
      const startRad = (((Number(mask.startAngle) || 0) - 90) * Math.PI) / 180;
      const sweepRad = progress * Math.PI * 2;
      const endRad = startRad + sweepRad;

      const startEnd = clipRayToBox(cx, cy, startRad, width, height);
      const sweepEnd = clipRayToBox(cx, cy, endRad, width, height);

      const arcR = Math.max(16, Math.min(width, height) * 0.22);
      const arcStart: Pt = {
        x: cx + Math.cos(startRad) * arcR,
        y: cy + Math.sin(startRad) * arcR,
      };
      const arcEnd: Pt = {
        x: cx + Math.cos(endRad) * arcR,
        y: cy + Math.sin(endRad) * arcR,
      };
      const largeArc = sweepRad > Math.PI ? 1 : 0;
      const arcPath =
        progress > 0.002 && progress < 0.998
          ? `M ${arcStart.x.toFixed(2)} ${arcStart.y.toFixed(2)} A ${arcR.toFixed(2)} ${arcR.toFixed(2)} 0 ${largeArc} 1 ${arcEnd.x.toFixed(2)} ${arcEnd.y.toFixed(2)}`
          : null;

      return (
        <g key={mask.id} data-mask-id={mask.id} data-mask-shape="radial_wipe">
          {arcPath ? (
            <>
              <path d={arcPath} strokeDasharray="3 4" className="vs-mask-stroke-feather-halo" />
              <path d={arcPath} strokeDasharray="3 4" className="vs-mask-stroke-feather" />
            </>
          ) : progress >= 0.998 ? (
            <>
              <circle cx={cx} cy={cy} r={arcR} strokeDasharray="3 4" className="vs-mask-stroke-feather-halo" />
              <circle cx={cx} cy={cy} r={arcR} strokeDasharray="3 4" className="vs-mask-stroke-feather" />
            </>
          ) : null}

          {/* Start angle ray */}
          <line
            x1={cx}
            y1={cy}
            x2={startEnd.x}
            y2={startEnd.y}
            strokeDasharray="5 4"
            className="vs-mask-stroke-halo"
          />
          <line
            x1={cx}
            y1={cy}
            x2={startEnd.x}
            y2={startEnd.y}
            strokeDasharray="5 4"
            className="vs-mask-stroke-main"
          />

          {/* Swept progress ray */}
          {progress > 0.002 && progress < 0.998 && (
            <>
              <line
                x1={cx}
                y1={cy}
                x2={sweepEnd.x}
                y2={sweepEnd.y}
                strokeDasharray="5 4"
                className="vs-mask-stroke-halo"
              />
              <line
                x1={cx}
                y1={cy}
                x2={sweepEnd.x}
                y2={sweepEnd.y}
                strokeDasharray="5 4"
                className="vs-mask-stroke-main"
              />
            </>
          )}
        </g>
      );
    }

    case 'rect': {
      const cx = (mask.x ?? 0.5) * width;
      const cy = (mask.y ?? 0.5) * height;
      const halfW = Math.max(1, (mask.width ?? 0.5) * width * 0.5 + expansion);
      const halfH = Math.max(1, (mask.height ?? 0.5) * height * 0.5 + expansion);
      const rot = Number(mask.rotation) || 0;

      const corners = [
        rotatePoint(cx, cy, -halfW, -halfH, rot),
        rotatePoint(cx, cy, halfW, -halfH, rot),
        rotatePoint(cx, cy, halfW, halfH, rot),
        rotatePoint(cx, cy, -halfW, halfH, rot),
      ];
      const polyPoints = corners.map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(' ');

      return (
        <g key={mask.id} data-mask-id={mask.id} data-mask-shape="rect">
          <polygon
            points={polyPoints}
            strokeDasharray="5 4"
            className="vs-mask-stroke-halo"
          />
          <polygon
            points={polyPoints}
            strokeDasharray="5 4"
            className="vs-mask-stroke-main"
          />
        </g>
      );
    }

    case 'ellipse': {
      const cx = (mask.x ?? 0.5) * width;
      const cy = (mask.y ?? 0.5) * height;
      const rx = Math.max(1, (mask.width ?? 0.5) * width * 0.5 + expansion);
      const ry = Math.max(1, (mask.height ?? 0.5) * height * 0.5 + expansion);
      const rot = Number(mask.rotation) || 0;
      const transform = rot ? `rotate(${rot} ${cx.toFixed(2)} ${cy.toFixed(2)})` : undefined;

      return (
        <g key={mask.id} data-mask-id={mask.id} data-mask-shape="ellipse">
          <ellipse
            cx={cx}
            cy={cy}
            rx={rx}
            ry={ry}
            transform={transform}
            strokeDasharray="5 4"
            className="vs-mask-stroke-halo"
          />
          <ellipse
            cx={cx}
            cy={cy}
            rx={rx}
            ry={ry}
            transform={transform}
            strokeDasharray="5 4"
            className="vs-mask-stroke-main"
          />
        </g>
      );
    }

    case 'polygon': {
      const pts = (mask.points || []).map((p) => ({
        x: p.x * width,
        y: p.y * height,
      }));
      if (pts.length < 2) return null;
      const polyPoints = pts.map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(' ');

      return (
        <g key={mask.id} data-mask-id={mask.id} data-mask-shape="polygon">
          <polygon
            points={polyPoints}
            strokeDasharray="5 4"
            className="vs-mask-stroke-halo"
          />
          <polygon
            points={polyPoints}
            strokeDasharray="5 4"
            className="vs-mask-stroke-main"
          />
        </g>
      );
    }

    case 'bezier': {
      const pts = mask.points || [];
      if (pts.length < 2) return null;

      const segments: string[] = [];
      const pFirst = pts[0];
      segments.push(`M ${(pFirst.x * width).toFixed(2)} ${(pFirst.y * height).toFixed(2)}`);

      for (let i = 0; i < pts.length; i += 1) {
        const p0 = pts[i];
        const p1 = pts[(i + 1) % pts.length];
        const c1x = (p0.outX !== undefined ? p0.outX : p0.x) * width;
        const c1y = (p0.outY !== undefined ? p0.outY : p0.y) * height;
        const c2x = (p1.inX !== undefined ? p1.inX : p1.x) * width;
        const c2y = (p1.inY !== undefined ? p1.inY : p1.y) * height;
        const x = p1.x * width;
        const y = p1.y * height;
        segments.push(
          `C ${c1x.toFixed(2)} ${c1y.toFixed(2)} ${c2x.toFixed(2)} ${c2y.toFixed(2)} ${x.toFixed(2)} ${y.toFixed(2)}`,
        );
      }
      segments.push('Z');
      const d = segments.join(' ');

      return (
        <g key={mask.id} data-mask-id={mask.id} data-mask-shape="bezier">
          <path d={d} strokeDasharray="5 4" className="vs-mask-stroke-halo" />
          <path d={d} strokeDasharray="5 4" className="vs-mask-stroke-main" />
        </g>
      );
    }

    default:
      return null;
  }
}

/**
 * Selected-only, strictly read-only SVG mask guide outlines (handleless).
 * Renders zero drag handles, text banners, or floating badges over the stage.
 */
export const MaskOverlayHandles: React.FC<MaskOverlayHandlesProps> = ({
  clipId,
  masks,
  width,
  height,
}) => {
  if (!masks || masks.length === 0 || width <= 0 || height <= 0) {
    return null;
  }

  return (
    <svg
      data-testid="preview-mask-handles"
      data-clip-id={clipId}
      className="vs-mask-handles-svg"
      viewBox={`0 0 ${width} ${height}`}
      width={width}
      height={height}
      aria-hidden="true"
    >
      {masks.map((mask) => renderMaskGeometry(mask, width, height))}
    </svg>
  );
};
