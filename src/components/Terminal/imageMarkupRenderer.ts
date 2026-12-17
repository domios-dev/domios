import {
  arrowBarbs,
  brushDabMetrics,
  contrastEdgeColor,
  eraserRadius,
  MARKER_CHISEL_ANGLE,
  MARKER_OPACITY,
  markerWidth,
  MARKUP_FONT,
  penRadius,
  penTaperFactor,
  rgbToHex,
  toolBaseWidth,
  type MarkupMark,
  type MarkupPoint,
  type MarkupScale,
  type StrokeSample,
} from "./imageMarkupModel";

const DAB_SIZE = 64;
const DAB_HALF = DAB_SIZE / 2;

export interface LiveStrokeCursor {
  mark: Extract<MarkupMark, { points: StrokeSample[] }>;
  renderedIndex: number;
  arcLength: number;
  brushCarry: number;
  lastMidpoint: MarkupPoint | null;
}

interface DabCache {
  color: string;
  canvas: HTMLCanvasElement;
}

function createSoftDab(color: string): HTMLCanvasElement | null {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = DAB_SIZE;
  canvas.height = DAB_SIZE;
  const ctx = canvas.getContext("2d");
  if (!ctx || typeof ctx.createRadialGradient !== "function") return null;
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, DAB_SIZE, DAB_SIZE);
  // Gaussian-like alpha falloff produces a soft painterly edge with zero hard rings.
  const mask = ctx.createRadialGradient(DAB_HALF, DAB_HALF, 0, DAB_HALF, DAB_HALF, DAB_HALF);
  mask.addColorStop(0, "rgba(0, 0, 0, 1)");
  mask.addColorStop(0.28, "rgba(0, 0, 0, 0.86)");
  mask.addColorStop(0.58, "rgba(0, 0, 0, 0.36)");
  mask.addColorStop(0.84, "rgba(0, 0, 0, 0.08)");
  mask.addColorStop(1, "rgba(0, 0, 0, 0)");
  ctx.globalCompositeOperation = "destination-in";
  ctx.fillStyle = mask;
  ctx.fillRect(0, 0, DAB_SIZE, DAB_SIZE);
  ctx.globalCompositeOperation = "source-over";
  return canvas;
}

function quadPoint(p0: MarkupPoint, cp: MarkupPoint, p1: MarkupPoint, t: number): MarkupPoint {
  const u = 1 - t;
  return {
    x: u * u * p0.x + 2 * u * t * cp.x + t * t * p1.x,
    y: u * u * p0.y + 2 * u * t * cp.y + t * t * p1.y,
  };
}

function fillCircle(ctx: CanvasRenderingContext2D, x: number, y: number, r: number): void {
  if (typeof ctx.arc !== "function" || typeof ctx.fill !== "function") return;
  ctx.beginPath();
  ctx.arc(x, y, Math.max(0.25, r), 0, Math.PI * 2);
  ctx.fill();
}

function drawTaperedCapsule(
  ctx: CanvasRenderingContext2D,
  x0: number,
  y0: number,
  r0: number,
  x1: number,
  y1: number,
  r1: number,
): void {
  if (typeof ctx.fill !== "function") return;
  const dx = x1 - x0;
  const dy = y1 - y0;
  const dist = Math.hypot(dx, dy);
  if (dist < 0.01) {
    fillCircle(ctx, x0, y0, Math.max(r0, r1));
    return;
  }
  const nx = -dy / dist;
  const ny = dx / dist;
  ctx.beginPath();
  ctx.moveTo(x0 + nx * r0, y0 + ny * r0);
  ctx.lineTo(x1 + nx * r1, y1 + ny * r1);
  ctx.lineTo(x1 - nx * r1, y1 - ny * r1);
  ctx.lineTo(x0 - nx * r0, y0 - ny * r0);
  ctx.closePath?.();
  ctx.fill();
  fillCircle(ctx, x1, y1, r1);
}

function drawPenSegment(
  ctx: CanvasRenderingContext2D,
  p0: MarkupPoint,
  cp: MarkupPoint,
  p1: MarkupPoint,
  r0: number,
  r1: number,
): void {
  const approxLen = Math.hypot(cp.x - p0.x, cp.y - p0.y) + Math.hypot(p1.x - cp.x, p1.y - cp.y);
  const steps = Math.max(1, Math.min(28, Math.ceil(approxLen / Math.max(1, Math.min(r0, r1) * 0.55))));
  let prevX = p0.x;
  let prevY = p0.y;
  let prevR = r0;
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    const pt = quadPoint(p0, cp, p1, t);
    const r = r0 + (r1 - r0) * t;
    drawTaperedCapsule(ctx, prevX, prevY, prevR, pt.x, pt.y, r);
    prevX = pt.x;
    prevY = pt.y;
    prevR = r;
  }
}

function drawChiselNib(ctx: CanvasRenderingContext2D, x: number, y: number, width: number): void {
  if (typeof ctx.fill !== "function") return;
  const halfLen = width / 2;
  const halfThick = Math.max(1, width * 0.09);
  const cos = Math.cos(MARKER_CHISEL_ANGLE);
  const sin = Math.sin(MARKER_CHISEL_ANGLE);
  const nx = -sin;
  const ny = cos;
  ctx.beginPath();
  ctx.moveTo(x - cos * halfLen - nx * halfThick, y - sin * halfLen - ny * halfThick);
  ctx.lineTo(x + cos * halfLen - nx * halfThick, y + sin * halfLen - ny * halfThick);
  ctx.lineTo(x + cos * halfLen + nx * halfThick, y + sin * halfLen + ny * halfThick);
  ctx.lineTo(x - cos * halfLen + nx * halfThick, y - sin * halfLen + ny * halfThick);
  ctx.closePath?.();
  ctx.fill();
}

interface MarkerRibbonSample {
  x: number;
  y: number;
  half: number;
  thick: number;
}

const MARKER_JOIN_OVERLAP_PX = 1.5;

function fillMonotonicRibbons(
  ctx: CanvasRenderingContext2D,
  samples: readonly MarkerRibbonSample[],
  ux: number,
  uy: number,
  useThickness: boolean,
): void {
  if (samples.length < 2) return;
  let runStart = 0;
  let runSign = 0;

  const flushRun = (start: number, end: number, sign: number) => {
    if (end <= start) return;
    ctx.beginPath();
    const s0 = samples[start];
    const r0 = useThickness ? s0.thick : s0.half;
    if (sign > 0) {
      ctx.moveTo(s0.x - ux * r0, s0.y - uy * r0);
      for (let k = start; k <= end; k += 1) {
        const s = samples[k];
        const r = useThickness ? s.thick : s.half;
        ctx.lineTo(s.x + ux * r, s.y + uy * r);
      }
      for (let k = end; k >= start; k -= 1) {
        const s = samples[k];
        const r = useThickness ? s.thick : s.half;
        ctx.lineTo(s.x - ux * r, s.y - uy * r);
      }
    } else {
      ctx.moveTo(s0.x + ux * r0, s0.y + uy * r0);
      for (let k = start; k <= end; k += 1) {
        const s = samples[k];
        const r = useThickness ? s.thick : s.half;
        ctx.lineTo(s.x - ux * r, s.y - uy * r);
      }
      for (let k = end; k >= start; k -= 1) {
        const s = samples[k];
        const r = useThickness ? s.thick : s.half;
        ctx.lineTo(s.x + ux * r, s.y + uy * r);
      }
    }
    ctx.closePath?.();
    ctx.fill();
  };

  for (let i = 1; i < samples.length; i += 1) {
    const prev = samples[i - 1];
    const curr = samples[i];
    const dx = curr.x - prev.x;
    const dy = curr.y - prev.y;
    const stepLen = Math.hypot(dx, dy);
    if (stepLen < 1e-4) continue;
    // Consistent winding across monotonic runs keeps the swept ribbon simple (no self-intersecting bowties).
    const cross = dx * uy - dy * ux;
    if (Math.abs(cross) < stepLen * 1e-3) {
      if (runSign !== 0) {
        flushRun(runStart, i - 1, runSign);
        if (!useThickness) drawChiselNib(ctx, prev.x, prev.y, prev.half * 2);
        runSign = 0;
      }
      continue;
    }
    const sign = cross > 0 ? 1 : -1;
    if (runSign === 0) {
      runStart = i - 1;
      runSign = sign;
    } else if (sign !== runSign) {
      flushRun(runStart, i - 1, runSign);
      if (!useThickness) drawChiselNib(ctx, prev.x, prev.y, prev.half * 2);
      runStart = i - 1;
      runSign = sign;
    }
  }
  if (runSign !== 0) {
    flushRun(runStart, samples.length - 1, runSign);
  }
}

function appendMarkerQuadSamples(
  out: MarkerRibbonSample[],
  p0: MarkupPoint,
  cp: MarkupPoint,
  p1: MarkupPoint,
  w0: number,
  w1: number,
): void {
  const approxLen = Math.hypot(cp.x - p0.x, cp.y - p0.y) + Math.hypot(p1.x - cp.x, p1.y - cp.y);
  const steps = Math.max(2, Math.min(28, Math.ceil(approxLen / 3)));
  if (out.length === 0) {
    out.push({ x: p0.x, y: p0.y, half: w0 / 2, thick: Math.max(1.2, w0 * 0.1) });
  }
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    const pt = quadPoint(p0, cp, p1, t);
    const width = w0 + (w1 - w0) * t;
    out.push({ x: pt.x, y: pt.y, half: width / 2, thick: Math.max(1.2, width * 0.1) });
  }
}

function fillMarkerRibbonSamples(ctx: CanvasRenderingContext2D, samples: readonly MarkerRibbonSample[]): void {
  if (typeof ctx.fill !== "function" || samples.length < 2) return;
  const cos = Math.cos(MARKER_CHISEL_ANGLE);
  const sin = Math.sin(MARKER_CHISEL_ANGLE);
  // Fill one continuous polygon per monotonic run so anti-aliasing never creates diagonal seams between steps.
  fillMonotonicRibbons(ctx, samples, cos, sin, false);
  // Sweep the perpendicular nib thickness too so drags parallel to the chisel angle stay visible.
  fillMonotonicRibbons(ctx, samples, -sin, cos, true);
}

function drawMarkerSegment(
  ctx: CanvasRenderingContext2D,
  p0: MarkupPoint,
  cp: MarkupPoint,
  p1: MarkupPoint,
  w0: number,
  w1: number,
  overlapStart = false,
): void {
  if (typeof ctx.fill !== "function") return;
  const samples: MarkerRibbonSample[] = [];
  appendMarkerQuadSamples(samples, p0, cp, p1, w0, w1);
  if (overlapStart && samples.length >= 2) {
    const dx = samples[1].x - samples[0].x;
    const dy = samples[1].y - samples[0].y;
    const len = Math.hypot(dx, dy);
    if (len > 1e-4) {
      samples.unshift({
        x: samples[0].x - (dx / len) * MARKER_JOIN_OVERLAP_PX,
        y: samples[0].y - (dy / len) * MARKER_JOIN_OVERLAP_PX,
        half: samples[0].half,
        thick: samples[0].thick,
      });
    }
  }
  fillMarkerRibbonSamples(ctx, samples);
}

function renderCompleteMarker(
  ctx: CanvasRenderingContext2D,
  pts: readonly StrokeSample[],
  baseWidth: number,
): void {
  const samples: MarkerRibbonSample[] = [];
  let lastMid: MarkupPoint = { x: pts[0].x, y: pts[0].y };
  for (let i = 1; i < pts.length; i += 1) {
    const prev = pts[i - 1];
    const curr = pts[i];
    const isLast = i === pts.length - 1;
    const end: MarkupPoint = isLast
      ? { x: curr.x, y: curr.y }
      : { x: (prev.x + curr.x) / 2, y: (prev.y + curr.y) / 2 };
    appendMarkerQuadSamples(
      samples,
      lastMid,
      { x: prev.x, y: prev.y },
      end,
      markerWidth(baseWidth, prev.pressure),
      markerWidth(baseWidth, curr.pressure),
    );
    lastMid = end;
  }
  fillMarkerRibbonSamples(ctx, samples);
}

function drawBrushSegment(
  ctx: CanvasRenderingContext2D,
  p0: MarkupPoint,
  cp: MarkupPoint,
  p1: MarkupPoint,
  pStart: number,
  pEnd: number,
  tStart: number,
  tEnd: number,
  baseWidth: number,
  dab: HTMLCanvasElement | null,
  color: string,
  carry: number,
): number {
  const approxLen = Math.hypot(cp.x - p0.x, cp.y - p0.y) + Math.hypot(p1.x - cp.x, p1.y - cp.y);
  const samples = Math.max(2, Math.min(48, Math.ceil(approxLen / 2)));
  let remaining = carry;
  let prev = p0;
  for (let i = 1; i <= samples; i += 1) {
    const t = i / samples;
    const pt = quadPoint(p0, cp, p1, t);
    const segLen = Math.hypot(pt.x - prev.x, pt.y - prev.y);
    const pressure = pStart + (pEnd - pStart) * t;
    const taper = tStart + (tEnd - tStart) * t;
    const { radius, dabAlpha } = brushDabMetrics(baseWidth, pressure, taper);
    const spacing = Math.max(1.1, radius * 0.18);
    let travelled = remaining;
    while (travelled <= segLen) {
      const ratio = segLen > 0 ? travelled / segLen : 0;
      const sx = prev.x + (pt.x - prev.x) * ratio;
      const sy = prev.y + (pt.y - prev.y) * ratio;
      ctx.globalAlpha = dabAlpha;
      if (dab) {
        ctx.drawImage(dab, sx - radius, sy - radius, radius * 2, radius * 2);
      } else {
        ctx.fillStyle = color;
        fillCircle(ctx, sx, sy, radius);
      }
      travelled += spacing;
    }
    remaining = travelled - segLen;
    prev = pt;
  }
  return remaining;
}

function drawShapeMark(
  ctx: CanvasRenderingContext2D,
  mark: Extract<MarkupMark, { tool: "arrow" | "rectangle" }>,
  scale: MarkupScale,
): void {
  const lineWidth = toolBaseWidth(mark.tool, mark.size, scale);
  ctx.save?.();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  if (mark.tool === "rectangle") {
    const trace = () => {
      ctx.beginPath();
      ctx.rect(mark.from.x, mark.from.y, mark.to.x - mark.from.x, mark.to.y - mark.from.y);
    };
    trace();
    ctx.strokeStyle = contrastEdgeColor(mark.color);
    ctx.lineWidth = lineWidth + Math.max(1.4, lineWidth * 0.28);
    ctx.stroke();
    trace();
    ctx.strokeStyle = mark.color;
    ctx.lineWidth = lineWidth;
    ctx.stroke();
  } else {
    const [left, right] = arrowBarbs(mark.from, mark.to, lineWidth);
    const trace = () => {
      ctx.beginPath();
      ctx.moveTo(mark.from.x, mark.from.y);
      ctx.lineTo(mark.to.x, mark.to.y);
      ctx.moveTo(left.x, left.y);
      ctx.lineTo(mark.to.x, mark.to.y);
      ctx.lineTo(right.x, right.y);
    };
    trace();
    ctx.strokeStyle = contrastEdgeColor(mark.color);
    ctx.lineWidth = lineWidth + Math.max(1.6, lineWidth * 0.32);
    ctx.stroke();
    trace();
    ctx.strokeStyle = mark.color;
    ctx.lineWidth = lineWidth;
    ctx.stroke();
  }
  ctx.restore?.();
}

function drawTextMark(
  ctx: CanvasRenderingContext2D,
  mark: Extract<MarkupMark, { tool: "text" }>,
  scale: MarkupScale,
): void {
  const fontSize = toolBaseWidth("text", mark.size, scale);
  const lines = mark.text.split("\n");
  const lineHeight = fontSize * 1.22;
  ctx.save?.();
  ctx.font = `600 ${fontSize}px ${MARKUP_FONT}`;
  ctx.textBaseline = "top";
  ctx.lineJoin = "round";
  ctx.miterLimit = 2;
  ctx.strokeStyle = contrastEdgeColor(mark.color);
  ctx.lineWidth = Math.max(3, fontSize * 0.18);
  ctx.fillStyle = mark.color;
  for (let i = 0; i < lines.length; i += 1) {
    const y = mark.at.y + i * lineHeight;
    ctx.strokeText?.(lines[i], mark.at.x, y);
    ctx.fillText(lines[i], mark.at.x, y);
  }
  ctx.restore?.();
}

function cumulativeArcLengths(points: readonly StrokeSample[]): number[] {
  const out = new Array<number>(points.length);
  out[0] = 0;
  for (let i = 1; i < points.length; i += 1) {
    out[i] = out[i - 1] + Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  }
  return out;
}

export function renderCompleteFreehand(
  ctx: CanvasRenderingContext2D,
  mark: Extract<MarkupMark, { points: StrokeSample[] }>,
  scale: MarkupScale,
  getDab: (color: string) => HTMLCanvasElement | null,
): void {
  const pts = mark.points;
  if (pts.length === 0) return;
  const baseWidth = toolBaseWidth(mark.tool, mark.size, scale);
  const arcs = cumulativeArcLengths(pts);
  const totalArc = arcs[arcs.length - 1];

  ctx.save?.();
  if (mark.tool === "eraser") {
    ctx.globalCompositeOperation = "destination-out";
    ctx.fillStyle = "#000000";
  } else {
    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = mark.color;
  }

  const dab = mark.tool === "brush" ? getDab(mark.color) : null;
  if (pts.length === 1) {
    const first = pts[0];
    if (mark.tool === "pen") {
      fillCircle(ctx, first.x, first.y, penRadius(baseWidth, first.pressure, 1));
    } else if (mark.tool === "marker") {
      drawChiselNib(ctx, first.x, first.y, markerWidth(baseWidth, first.pressure));
    } else if (mark.tool === "brush") {
      const { radius, dabAlpha } = brushDabMetrics(baseWidth, first.pressure, 1);
      ctx.globalAlpha = dabAlpha;
      if (dab) ctx.drawImage(dab, first.x - radius, first.y - radius, radius * 2, radius * 2);
      else fillCircle(ctx, first.x, first.y, radius);
    } else {
      fillCircle(ctx, first.x, first.y, eraserRadius(baseWidth, first.pressure));
    }
    ctx.restore?.();
    return;
  }

  if (mark.tool === "marker") {
    if (totalArc < 0.5) {
      drawChiselNib(ctx, pts[0].x, pts[0].y, markerWidth(baseWidth, pts[0].pressure));
    } else {
      renderCompleteMarker(ctx, pts, baseWidth);
    }
    ctx.restore?.();
    return;
  }

  let carry = 0;
  let lastMid: MarkupPoint = { x: pts[0].x, y: pts[0].y };
  const firstTaper = penTaperFactor(0, totalArc, totalArc, baseWidth);
  if (mark.tool === "pen") {
    fillCircle(ctx, pts[0].x, pts[0].y, penRadius(baseWidth, pts[0].pressure, firstTaper));
  } else if (mark.tool === "eraser") {
    fillCircle(ctx, pts[0].x, pts[0].y, eraserRadius(baseWidth, pts[0].pressure));
  }

  for (let i = 1; i < pts.length; i += 1) {
    const prev = pts[i - 1];
    const curr = pts[i];
    const isLast = i === pts.length - 1;
    const end: MarkupPoint = isLast
      ? { x: curr.x, y: curr.y }
      : { x: (prev.x + curr.x) / 2, y: (prev.y + curr.y) / 2 };
    const cp: MarkupPoint = { x: prev.x, y: prev.y };
    const t0 = penTaperFactor(arcs[i - 1], totalArc - arcs[i - 1], totalArc, baseWidth);
    const t1 = penTaperFactor(arcs[i], totalArc - arcs[i], totalArc, baseWidth);

    if (mark.tool === "pen") {
      drawPenSegment(
        ctx,
        lastMid,
        cp,
        end,
        penRadius(baseWidth, prev.pressure, t0),
        penRadius(baseWidth, curr.pressure, t1),
      );
    } else if (mark.tool === "brush") {
      carry = drawBrushSegment(
        ctx,
        lastMid,
        cp,
        end,
        prev.pressure,
        curr.pressure,
        t0,
        t1,
        baseWidth,
        dab,
        mark.color,
        carry,
      );
    } else {
      drawPenSegment(
        ctx,
        lastMid,
        cp,
        end,
        eraserRadius(baseWidth, prev.pressure),
        eraserRadius(baseWidth, curr.pressure),
      );
    }
    lastMid = end;
  }

  ctx.restore?.();
}

export function renderFreehandStep(
  ctx: CanvasRenderingContext2D,
  cursor: LiveStrokeCursor,
  scale: MarkupScale,
  getDab: (color: string) => HTMLCanvasElement | null,
  isFinal = false,
): void {
  const { mark } = cursor;
  const pts = mark.points;
  const baseWidth = toolBaseWidth(mark.tool, mark.size, scale);
  if (pts.length === 0) return;

  ctx.save?.();
  if (mark.tool === "eraser") {
    ctx.globalCompositeOperation = "destination-out";
    ctx.fillStyle = "#000000";
  } else {
    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = mark.color;
  }

  const entryLen = Math.max(16, baseWidth * 4.5);
  const entryAt = (arc: number) => Math.min(1, 0.16 + 0.84 * Math.pow(Math.min(1, arc / entryLen), 0.7));

  if (cursor.renderedIndex === 0) {
    const first = pts[0];
    if (mark.tool === "pen") {
      fillCircle(ctx, first.x, first.y, penRadius(baseWidth, first.pressure, pts.length === 1 && isFinal ? 1 : 0.22));
    } else if (mark.tool === "marker") {
      drawChiselNib(ctx, first.x, first.y, markerWidth(baseWidth, first.pressure));
    } else if (mark.tool === "brush") {
      const dab = getDab(mark.color);
      const { radius, dabAlpha } = brushDabMetrics(baseWidth, first.pressure, 0.45);
      ctx.globalAlpha = dabAlpha;
      if (dab) ctx.drawImage(dab, first.x - radius, first.y - radius, radius * 2, radius * 2);
      else fillCircle(ctx, first.x, first.y, radius);
    } else {
      fillCircle(ctx, first.x, first.y, eraserRadius(baseWidth, first.pressure));
    }
    cursor.lastMidpoint = { x: first.x, y: first.y };
    cursor.renderedIndex = 1;
  }

  const dab = mark.tool === "brush" ? getDab(mark.color) : null;
  while (cursor.renderedIndex < pts.length) {
    const i = cursor.renderedIndex;
    const prev = pts[i - 1];
    const curr = pts[i];
    const segDist = Math.hypot(curr.x - prev.x, curr.y - prev.y);
    const arcBefore = cursor.arcLength;
    const arcAfter = arcBefore + segDist;
    cursor.arcLength = arcAfter;

    const start = cursor.lastMidpoint ?? prev;
    const end: MarkupPoint = i === pts.length - 1 && isFinal
      ? { x: curr.x, y: curr.y }
      : { x: (prev.x + curr.x) / 2, y: (prev.y + curr.y) / 2 };
    const cp: MarkupPoint = { x: prev.x, y: prev.y };

    const t0 = entryAt(arcBefore);
    const t1 = isFinal && i === pts.length - 1 ? 0.14 : entryAt(arcAfter);

    if (mark.tool === "pen") {
      drawPenSegment(
        ctx,
        start,
        cp,
        end,
        penRadius(baseWidth, prev.pressure, t0),
        penRadius(baseWidth, curr.pressure, t1),
      );
    } else if (mark.tool === "marker") {
      drawMarkerSegment(
        ctx,
        start,
        cp,
        end,
        markerWidth(baseWidth, prev.pressure),
        markerWidth(baseWidth, curr.pressure),
        i > 1,
      );
    } else if (mark.tool === "brush") {
      cursor.brushCarry = drawBrushSegment(
        ctx,
        start,
        cp,
        end,
        prev.pressure,
        curr.pressure,
        t0,
        t1,
        baseWidth,
        dab,
        mark.color,
        cursor.brushCarry,
      );
    } else {
      drawPenSegment(
        ctx,
        start,
        cp,
        end,
        eraserRadius(baseWidth, prev.pressure),
        eraserRadius(baseWidth, curr.pressure),
      );
    }

    cursor.lastMidpoint = end;
    cursor.renderedIndex += 1;
  }

  if (isFinal && pts.length >= 2 && cursor.lastMidpoint) {
    const last = pts[pts.length - 1];
    const prev = pts[pts.length - 2];
    const remaining = Math.hypot(last.x - cursor.lastMidpoint.x, last.y - cursor.lastMidpoint.y);
    if (remaining > 0.05) {
      const start = cursor.lastMidpoint;
      if (mark.tool === "pen") {
        drawPenSegment(
          ctx,
          start,
          last,
          last,
          penRadius(baseWidth, prev.pressure, 1),
          penRadius(baseWidth, last.pressure, 0.14),
        );
      } else if (mark.tool === "marker") {
        drawMarkerSegment(
          ctx,
          start,
          last,
          last,
          markerWidth(baseWidth, prev.pressure),
          markerWidth(baseWidth, last.pressure),
          true,
        );
      } else if (mark.tool === "brush") {
        cursor.brushCarry = drawBrushSegment(
          ctx,
          start,
          last,
          last,
          prev.pressure,
          last.pressure,
          1,
          0.25,
          baseWidth,
          dab,
          mark.color,
          cursor.brushCarry,
        );
      } else {
        drawPenSegment(
          ctx,
          start,
          last,
          last,
          eraserRadius(baseWidth, prev.pressure),
          eraserRadius(baseWidth, last.pressure),
        );
      }
      cursor.lastMidpoint = { x: last.x, y: last.y };
    }
  }

  ctx.restore?.();
}

export function drawMark(
  ctx: CanvasRenderingContext2D,
  mark: MarkupMark,
  scale: MarkupScale,
  getDab: (color: string) => HTMLCanvasElement | null,
  scratchCanvas?: HTMLCanvasElement | null,
): void {
  if (mark.tool === "text") {
    drawTextMark(ctx, mark, scale);
    return;
  }
  if (!("points" in mark)) {
    drawShapeMark(ctx, mark, scale);
    return;
  }
  if (mark.tool === "marker" && scratchCanvas) {
    const scratchCtx = scratchCanvas.getContext("2d");
    if (scratchCtx) {
      scratchCtx.clearRect(0, 0, scratchCanvas.width, scratchCanvas.height);
      renderCompleteFreehand(scratchCtx, mark, scale, getDab);
      ctx.save?.();
      ctx.globalCompositeOperation = "source-over";
      ctx.globalAlpha = MARKER_OPACITY;
      ctx.drawImage(scratchCanvas, 0, 0);
      ctx.restore?.();
      return;
    }
  }
  ctx.save?.();
  if (mark.tool === "marker") ctx.globalAlpha = MARKER_OPACITY;
  renderCompleteFreehand(ctx, mark, scale, getDab);
  ctx.restore?.();
}

export function drawMarks(
  ctx: CanvasRenderingContext2D,
  marks: readonly MarkupMark[],
  scale: MarkupScale,
  scratchCanvas?: HTMLCanvasElement | null,
): void {
  let dabCache: DabCache | null = null;
  const getDab = (color: string) => {
    if (dabCache?.color === color) return dabCache.canvas;
    const canvas = createSoftDab(color);
    if (canvas) dabCache = { color, canvas };
    return canvas;
  };
  for (const mark of marks) {
    drawMark(ctx, mark, scale, getDab, scratchCanvas);
  }
}

export class MarkupCanvasEngine {
  private dabCache: DabCache | null = null;
  private scratchCanvas: HTMLCanvasElement | null = null;
  private pickCanvas: HTMLCanvasElement | null = null;
  private liveCursor: LiveStrokeCursor | null = null;

  private getDab = (color: string): HTMLCanvasElement | null => {
    if (this.dabCache?.color === color) return this.dabCache.canvas;
    const canvas = createSoftDab(color);
    if (canvas) this.dabCache = { color, canvas };
    return canvas;
  };

  private ensureScratch(width: number, height: number): HTMLCanvasElement | null {
    if (typeof document === "undefined") return null;
    if (!this.scratchCanvas) this.scratchCanvas = document.createElement("canvas");
    if (this.scratchCanvas.width !== width || this.scratchCanvas.height !== height) {
      this.scratchCanvas.width = width;
      this.scratchCanvas.height = height;
    }
    return this.scratchCanvas;
  }

  replayCommitted(canvas: HTMLCanvasElement, marks: readonly MarkupMark[], scale: MarkupScale): void {
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const hasMarker = marks.some((mark) => mark.tool === "marker");
    const scratch = hasMarker ? this.ensureScratch(canvas.width, canvas.height) : null;
    for (const mark of marks) {
      drawMark(ctx, mark, scale, this.getDab, scratch);
    }
  }

  beginFreehand(
    committed: HTMLCanvasElement,
    active: HTMLCanvasElement,
    mark: Extract<MarkupMark, { points: StrokeSample[] }>,
    scale: MarkupScale,
  ): void {
    this.liveCursor = { mark, renderedIndex: 0, arcLength: 0, brushCarry: 0, lastMidpoint: null };
    const target = mark.tool === "eraser" ? committed : active;
    const ctx = target.getContext("2d");
    if (!ctx) return;
    if (mark.tool !== "eraser") ctx.clearRect(0, 0, active.width, active.height);
    renderFreehandStep(ctx, this.liveCursor, scale, this.getDab, false);
  }

  stepFreehand(committed: HTMLCanvasElement, active: HTMLCanvasElement, scale: MarkupScale): void {
    if (!this.liveCursor) return;
    const target = this.liveCursor.mark.tool === "eraser" ? committed : active;
    const ctx = target.getContext("2d");
    if (!ctx) return;
    renderFreehandStep(ctx, this.liveCursor, scale, this.getDab, false);
  }

  finishFreehand(committed: HTMLCanvasElement, active: HTMLCanvasElement, scale: MarkupScale): void {
    const cursor = this.liveCursor;
    this.liveCursor = null;
    if (!cursor) return;
    if (cursor.mark.tool === "eraser") {
      const ctx = committed.getContext("2d");
      if (ctx) renderFreehandStep(ctx, cursor, scale, this.getDab, true);
      return;
    }
    const activeCtx = active.getContext("2d");
    if (activeCtx) {
      // Re-render pen, brush, and marker in one unified pass on pointerup so committed strokes match replay/export cleanly.
      if (cursor.mark.tool === "pen" || cursor.mark.tool === "brush" || cursor.mark.tool === "marker") {
        activeCtx.clearRect(0, 0, active.width, active.height);
        renderCompleteFreehand(activeCtx, cursor.mark, scale, this.getDab);
      } else {
        renderFreehandStep(activeCtx, cursor, scale, this.getDab, true);
      }
    }
    const committedCtx = committed.getContext("2d");
    if (committedCtx) {
      committedCtx.save?.();
      committedCtx.globalCompositeOperation = "source-over";
      committedCtx.globalAlpha = cursor.mark.tool === "marker" ? MARKER_OPACITY : 1;
      committedCtx.drawImage(active, 0, 0);
      committedCtx.restore?.();
    }
    activeCtx?.clearRect(0, 0, active.width, active.height);
  }

  cancelLive(
    committed: HTMLCanvasElement,
    active: HTMLCanvasElement,
    marks: readonly MarkupMark[],
    scale: MarkupScale,
  ): void {
    const wasEraser = this.liveCursor?.mark.tool === "eraser";
    this.liveCursor = null;
    active.getContext("2d")?.clearRect(0, 0, active.width, active.height);
    if (wasEraser) this.replayCommitted(committed, marks, scale);
  }

  paintLiveShape(
    active: HTMLCanvasElement,
    mark: Extract<MarkupMark, { tool: "arrow" | "rectangle" }>,
    scale: MarkupScale,
  ): void {
    const ctx = active.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, active.width, active.height);
    drawShapeMark(ctx, mark, scale);
  }

  commitMark(committed: HTMLCanvasElement, active: HTMLCanvasElement, mark: MarkupMark, scale: MarkupScale): void {
    active.getContext("2d")?.clearRect(0, 0, active.width, active.height);
    const ctx = committed.getContext("2d");
    if (!ctx) return;
    const scratch = mark.tool === "marker" ? this.ensureScratch(committed.width, committed.height) : null;
    drawMark(ctx, mark, scale, this.getDab, scratch);
  }

  pickColorAt(image: HTMLImageElement, committed: HTMLCanvasElement | null, x: number, y: number): string | null {
    if (typeof document === "undefined" || image.naturalWidth <= 0 || image.naturalHeight <= 0) return null;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const px = Math.min(image.naturalWidth - 1, Math.max(0, Math.floor(x)));
    const py = Math.min(image.naturalHeight - 1, Math.max(0, Math.floor(y)));
    if (!this.pickCanvas) {
      this.pickCanvas = document.createElement("canvas");
      this.pickCanvas.width = 1;
      this.pickCanvas.height = 1;
    }
    const ctx = this.pickCanvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.clearRect(0, 0, 1, 1);
    ctx.drawImage(image, px, py, 1, 1, 0, 0, 1, 1);
    if (committed && committed.width > 0 && committed.height > 0) {
      ctx.drawImage(committed, px, py, 1, 1, 0, 0, 1, 1);
    }
    const data = ctx.getImageData(0, 0, 1, 1).data;
    return rgbToHex(data[0], data[1], data[2]);
  }

  dispose(): void {
    this.liveCursor = null;
    if (this.scratchCanvas) {
      this.scratchCanvas.width = 0;
      this.scratchCanvas.height = 0;
      this.scratchCanvas = null;
    }
    if (this.dabCache) {
      this.dabCache.canvas.width = 0;
      this.dabCache.canvas.height = 0;
      this.dabCache = null;
    }
    this.pickCanvas = null;
  }
}

export async function renderMarkedCopy(
  image: HTMLImageElement,
  marks: readonly MarkupMark[],
  type: "image/jpeg" | "image/png",
  scale: MarkupScale,
): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("This window cannot draw on images.");
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);

  // Render marks onto an isolated layer so eraser marks never cut transparent holes through the base picture.
  const hasEraser = marks.some((mark) => mark.tool === "eraser");
  const hasMarker = marks.some((mark) => mark.tool === "marker");
  const scratch = hasMarker ? document.createElement("canvas") : null;
  let layer: HTMLCanvasElement | null = null;
  try {
    if (scratch) {
      scratch.width = canvas.width;
      scratch.height = canvas.height;
    }

    if (hasEraser) {
      layer = document.createElement("canvas");
      layer.width = canvas.width;
      layer.height = canvas.height;
      const layerCtx = layer.getContext("2d");
      if (layerCtx) {
        drawMarks(layerCtx, marks, scale, scratch);
        ctx.drawImage(layer, 0, 0);
      }
    } else {
      drawMarks(ctx, marks, scale, scratch);
    }

    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, 0.92));
    if (!blob) throw new Error("The image is too large to draw on.");
    return blob;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
    if (scratch) {
      scratch.width = 0;
      scratch.height = 0;
    }
    if (layer) {
      layer.width = 0;
      layer.height = 0;
    }
  }
}
