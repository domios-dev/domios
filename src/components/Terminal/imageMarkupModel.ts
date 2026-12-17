import { clamp, type ViewportTransform } from "@codeterm/canvas-camera";

export type BrushTool = "pen" | "marker" | "brush";
export type DrawingTool = BrushTool | "eraser" | "arrow" | "rectangle" | "text";
export type MarkupTool = DrawingTool | "eyedropper";

export interface MarkupPoint {
  x: number;
  y: number;
}

export interface StrokeSample extends MarkupPoint {
  pressure: number;
  t: number;
}

export interface RawPointerSample extends MarkupPoint {
  pressure: number;
  pointerType: string;
  t: number;
}

export type MarkupMark =
  | { tool: BrushTool | "eraser"; color: string; size: number; points: StrokeSample[] }
  | { tool: "arrow" | "rectangle"; color: string; size: number; from: MarkupPoint; to: MarkupPoint }
  | { tool: "text"; color: string; size: number; at: MarkupPoint; text: string };

export interface MarkupScale {
  unit: number;
  stroke: number;
  font: number;
}

export interface FitInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export type HistoryEntry =
  | { kind: "mark"; mark: MarkupMark }
  | { kind: "clear" };

export interface MarkupHistory {
  entries: readonly HistoryEntry[];
  cursor: number;
}

export interface PalmGuardState {
  activePenPointerId: number | null;
  lastPenEventMs: number;
}

export interface StrokeSampler {
  samples: StrokeSample[];
  lastRaw: RawPointerSample | null;
  smoothedX: number;
  smoothedY: number;
  smoothedPressure: number;
  smoothedVelocity: number;
  scaleUnit: number;
}

export interface PaletteSwatch {
  name: string;
  hex: string;
}

export const MARKUP_PALETTE_ITEMS: readonly PaletteSwatch[] = [
  { name: "Signal Red", hex: "#ff3b30" },
  { name: "Amber", hex: "#ff9500" },
  { name: "Highlighter Yellow", hex: "#ffd60a" },
  { name: "Emerald", hex: "#30d158" },
  { name: "Cobalt", hex: "#0a84ff" },
  { name: "Violet", hex: "#bf5af2" },
  { name: "White", hex: "#ffffff" },
  { name: "Ink", hex: "#111418" },
];

export const MARKUP_PALETTE: readonly string[] = MARKUP_PALETTE_ITEMS.map((item) => item.hex);
export const QUICK_MARKUP_PALETTE: readonly PaletteSwatch[] = MARKUP_PALETTE_ITEMS.slice(0, 5);

export const DEFAULT_TOOL_SIZES: Readonly<Record<DrawingTool, number>> = {
  pen: 4,
  marker: 22,
  brush: 14,
  eraser: 18,
  arrow: 4,
  rectangle: 4,
  text: 22,
};

export const DEFAULT_MARKUP_COLOR = MARKUP_PALETTE[0];
export const MARKUP_COLOR = DEFAULT_MARKUP_COLOR;
export const MARKUP_FONT = "system-ui, sans-serif";
export const MARKER_OPACITY = 0.38;
export const MARKER_CHISEL_ANGLE = -1.18;
export const MIN_MARKUP_SIZE = 1;
export const MAX_MARKUP_SIZE = 64;
export const DEFAULT_MARKUP_SIZE = DEFAULT_TOOL_SIZES.pen;
export const MAX_RECENT_COLORS = 6;
export const PEN_PALM_GRACE_MS = 600;
export const MIN_ZOOM_SCALE = 0.08;
export const MAX_ZOOM_SCALE = 8;

const SIZE_STOPS = [1, 2, 3, 4, 5, 6, 8, 10, 12, 14, 16, 18, 22, 26, 30, 36, 44, 52, 64] as const;

export const DESKTOP_FIT_INSETS: FitInsets = { top: 16, right: 16, bottom: 16, left: 16 };
export const PHONE_FIT_INSETS: FitInsets = { top: 12, right: 8, bottom: 12, left: 8 };

export function isBrushTool(tool: MarkupTool): tool is BrushTool {
  return tool === "pen" || tool === "marker" || tool === "brush";
}

export function isFreehandTool(tool: MarkupTool): tool is BrushTool | "eraser" {
  return isBrushTool(tool) || tool === "eraser";
}

export function isShapeTool(tool: MarkupTool): tool is "arrow" | "rectangle" {
  return tool === "arrow" || tool === "rectangle";
}

export function markupScale(width: number, height: number): MarkupScale {
  const longest = Math.max(width, height);
  return {
    unit: Math.max(0.65, longest / 1200),
    stroke: Math.max(3, longest / 320),
    font: Math.max(16, longest / 45),
  };
}

export function clampMarkupSize(size: number): number {
  if (!Number.isFinite(size)) return DEFAULT_MARKUP_SIZE;
  return clamp(Math.round(size), MIN_MARKUP_SIZE, MAX_MARKUP_SIZE);
}

export function stepMarkupSize(current: number, direction: -1 | 1, coarse = false): number {
  let value = clampMarkupSize(current);
  const repeats = coarse ? 3 : 1;
  for (let step = 0; step < repeats; step += 1) {
    if (direction > 0) {
      let next = MAX_MARKUP_SIZE;
      for (const stop of SIZE_STOPS) {
        if (stop > value) {
          next = stop;
          break;
        }
      }
      value = next;
    } else {
      let next = MIN_MARKUP_SIZE;
      for (let i = SIZE_STOPS.length - 1; i >= 0; i -= 1) {
        if (SIZE_STOPS[i] < value) {
          next = SIZE_STOPS[i];
          break;
        }
      }
      value = next;
    }
  }
  return value;
}

export function toolBaseWidth(tool: DrawingTool, size: number, scale: MarkupScale): number {
  const s = clampMarkupSize(size);
  switch (tool) {
    case "pen":
      return Math.max(1.5, s * 1.15 * scale.unit);
    case "marker":
      return Math.max(6, s * 1.15 * scale.unit);
    case "brush":
      return Math.max(4, s * 1.45 * scale.unit);
    case "eraser":
      return Math.max(4, s * 1.3 * scale.unit);
    case "arrow":
      return Math.max(2, s * 0.95 * scale.unit);
    case "rectangle":
      return Math.max(2, s * 0.9 * scale.unit);
    case "text":
      return Math.max(14, s * 1.15 * scale.unit);
  }
}

export function penRadius(baseWidth: number, pressure: number, taper = 1): number {
  const p = clamp(pressure, 0.05, 1);
  return Math.max(0.35, (baseWidth / 2) * (0.22 + 1.38 * Math.pow(p, 0.85)) * clamp(taper, 0.08, 1));
}

export function penTaperFactor(arcFromStart: number, arcFromEnd: number, totalArc: number, baseWidth: number): number {
  if (totalArc < 1) return 1;
  const entryLen = Math.min(totalArc * 0.35, Math.max(16, baseWidth * 4.5));
  const exitLen = Math.min(totalArc * 0.45, Math.max(24, baseWidth * 6.5));
  const entry = entryLen > 0 ? clamp(0.16 + 0.84 * Math.pow(clamp(arcFromStart / entryLen, 0, 1), 0.7), 0.16, 1) : 1;
  const exit = exitLen > 0 ? clamp(0.1 + 0.9 * Math.pow(clamp(arcFromEnd / exitLen, 0, 1), 0.75), 0.1, 1) : 1;
  return Math.min(entry, exit);
}

export function markerWidth(baseWidth: number, pressure: number): number {
  const p = clamp(pressure, 0.05, 1);
  return Math.max(4, baseWidth * (0.9 + 0.2 * p));
}

export function brushDabMetrics(
  baseWidth: number,
  pressure: number,
  taper = 1,
): { radius: number; opacity: number; dabAlpha: number } {
  const p = clamp(pressure, 0.05, 1);
  const t = clamp(taper, 0.2, 1);
  const radius = Math.max(1.2, (baseWidth / 2) * (0.28 + 1.55 * Math.pow(p, 0.88)) * (0.55 + 0.45 * t));
  const opacity = clamp((0.12 + 0.82 * Math.pow(p, 1.3)) * (0.35 + 0.65 * t), 0.06, 0.94);
  // Compensates for ~5 overlapping dabs at 0.18*r spacing so cumulative stroke opacity matches target.
  const dabAlpha = clamp(1 - Math.pow(1 - opacity, 0.2), 0.02, 0.6);
  return { radius, opacity, dabAlpha };
}

export function eraserRadius(baseWidth: number, pressure: number): number {
  const p = clamp(pressure, 0.05, 1);
  return Math.max(1.5, (baseWidth / 2) * (0.65 + 0.55 * p));
}

export function normalizeHexColor(input: string): string | null {
  const trimmed = input.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(trimmed)) return trimmed;
  if (/^#[0-9a-f]{3}$/.test(trimmed)) {
    return `#${trimmed[1]}${trimmed[1]}${trimmed[2]}${trimmed[2]}${trimmed[3]}${trimmed[3]}`;
  }
  return null;
}

export function rgbToHex(r: number, g: number, b: number): string {
  const hex = (channel: number) => clamp(Math.round(channel), 0, 255).toString(16).padStart(2, "0");
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

export function hexToHsv(hex: string): { h: number; s: number; v: number } {
  const normalized = normalizeHexColor(hex) ?? DEFAULT_MARKUP_COLOR;
  const r = Number.parseInt(normalized.slice(1, 3), 16) / 255;
  const g = Number.parseInt(normalized.slice(3, 5), 16) / 255;
  const b = Number.parseInt(normalized.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d > 0) {
    if (max === r) h = 60 * (((g - b) / d) % 6);
    else if (max === g) h = 60 * ((b - r) / d + 2);
    else h = 60 * ((r - g) / d + 4);
  }
  if (h < 0) h += 360;
  return { h, s: max === 0 ? 0 : d / max, v: max };
}

export function hsvToHex(h: number, s: number, v: number): string {
  const hue = ((h % 360) + 360) % 360;
  const sat = clamp(s, 0, 1);
  const val = clamp(v, 0, 1);
  const c = val * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = val - c;
  let r = 0;
  let g = 0;
  let b = 0;
  if (hue < 60) [r, g, b] = [c, x, 0];
  else if (hue < 120) [r, g, b] = [x, c, 0];
  else if (hue < 180) [r, g, b] = [0, c, x];
  else if (hue < 240) [r, g, b] = [0, x, c];
  else if (hue < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return rgbToHex((r + m) * 255, (g + m) * 255, (b + m) * 255);
}

export function isLightColor(hex: string): boolean {
  const normalized = normalizeHexColor(hex);
  if (!normalized) return false;
  const r = Number.parseInt(normalized.slice(1, 3), 16);
  const g = Number.parseInt(normalized.slice(3, 5), 16);
  const b = Number.parseInt(normalized.slice(5, 7), 16);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 >= 0.55;
}

export function contrastEdgeColor(hex: string): string {
  return isLightColor(hex) ? "rgba(13, 17, 23, 0.88)" : "rgba(255, 255, 255, 0.92)";
}

export function dockQuickColors(activeColor: string, recentColors: readonly string[]): PaletteSwatch[] {
  const byHex = new Map(MARKUP_PALETTE_ITEMS.map((item) => [item.hex, item.name]));
  const result: PaletteSwatch[] = [];
  const seen = new Set<string>();
  const add = (hex: string) => {
    const clean = normalizeHexColor(hex);
    if (!clean || seen.has(clean) || result.length >= 5) return;
    seen.add(clean);
    result.push({ hex: clean, name: byHex.get(clean) ?? clean.toUpperCase() });
  };
  for (const item of QUICK_MARKUP_PALETTE) {
    if (result.length >= 5) break;
    add(item.hex);
  }
  const active = normalizeHexColor(activeColor);
  if (active && !seen.has(active)) {
    result[4] = { hex: active, name: byHex.get(active) ?? active.toUpperCase() };
    seen.add(active);
  }
  for (const recent of recentColors) {
    const clean = normalizeHexColor(recent);
    if (clean && !seen.has(clean) && result.length < 5) add(clean);
  }
  return result;
}

export function recordRecentColor(
  recent: readonly string[],
  color: string,
  palette: readonly string[] = MARKUP_PALETTE,
  max = MAX_RECENT_COLORS,
): string[] {
  const normalized = normalizeHexColor(color);
  if (!normalized) return [...recent];
  const paletteSet = new Set(palette.map((c) => normalizeHexColor(c) ?? c.toLowerCase()));
  if (paletteSet.has(normalized)) return [...recent];
  const next = [normalized];
  for (const item of recent) {
    const clean = normalizeHexColor(item);
    if (clean && clean !== normalized && !paletteSet.has(clean)) next.push(clean);
    if (next.length >= max) break;
  }
  return next;
}

export function isPenEraserEvent(event: { pointerType: string; buttons?: number; button?: number }): boolean {
  return event.pointerType === "pen" && (((event.buttons ?? 0) & 32) !== 0 || event.button === 5);
}

export function createPalmGuard(): PalmGuardState {
  return { activePenPointerId: null, lastPenEventMs: -Infinity };
}

export function notePenActivity(
  state: PalmGuardState,
  pointerId: number,
  phase: "down" | "move" | "up" | "leave",
  nowMs: number,
): PalmGuardState {
  if (phase === "down") {
    return { activePenPointerId: pointerId, lastPenEventMs: nowMs };
  }
  if (phase === "move") {
    return { activePenPointerId: state.activePenPointerId, lastPenEventMs: nowMs };
  }
  return {
    activePenPointerId: state.activePenPointerId === pointerId ? null : state.activePenPointerId,
    lastPenEventMs: nowMs,
  };
}

export function shouldIgnorePalmTouch(state: PalmGuardState, pointerType: string, nowMs: number): boolean {
  if (pointerType !== "touch") return false;
  if (state.activePenPointerId !== null) return true;
  return nowMs - state.lastPenEventMs < PEN_PALM_GRACE_MS;
}

export function velocitySimulatedPressure(velocity: number): number {
  const v = Math.max(0, velocity);
  return clamp(0.76 - 0.52 * (1 - Math.exp(-v * 0.85)), 0.22, 0.76);
}

export function createStrokeSampler(scaleUnit: number): StrokeSampler {
  return {
    samples: [],
    lastRaw: null,
    smoothedX: 0,
    smoothedY: 0,
    smoothedPressure: 0.5,
    smoothedVelocity: 0,
    scaleUnit: Math.max(0.5, scaleUnit),
  };
}

export function pushStrokeSample(sampler: StrokeSampler, raw: RawPointerSample): StrokeSample | null {
  const isPen = raw.pointerType === "pen";
  if (!sampler.lastRaw) {
    const initialPressure = isPen
      ? (raw.pressure > 0 ? clamp(raw.pressure, 0.05, 1) : 0.5)
      : 0.55;
    sampler.lastRaw = raw;
    sampler.smoothedX = raw.x;
    sampler.smoothedY = raw.y;
    sampler.smoothedPressure = initialPressure;
    sampler.smoothedVelocity = 0;
    const first: StrokeSample = { x: raw.x, y: raw.y, pressure: initialPressure, t: raw.t };
    sampler.samples.push(first);
    return first;
  }

  const prev = sampler.lastRaw;
  const dx = raw.x - prev.x;
  const dy = raw.y - prev.y;
  const dist = Math.hypot(dx, dy);
  const dt = Math.max(4, raw.t - prev.t);
  const logicalSpeed = (dist / sampler.scaleUnit) / dt;
  sampler.smoothedVelocity += (logicalSpeed - sampler.smoothedVelocity) * 0.28;

  const targetPressure = isPen
    ? (raw.pressure > 0 ? clamp(raw.pressure, 0.05, 1) : sampler.smoothedPressure)
    : velocitySimulatedPressure(sampler.smoothedVelocity);
  const pressureAlpha = isPen ? 0.42 : 0.25;
  sampler.smoothedPressure += (targetPressure - sampler.smoothedPressure) * pressureAlpha;

  const posAlpha = clamp(0.52 + sampler.smoothedVelocity * 0.18, 0.52, 0.86);
  sampler.smoothedX += (raw.x - sampler.smoothedX) * posAlpha;
  sampler.smoothedY += (raw.y - sampler.smoothedY) * posAlpha;
  sampler.lastRaw = raw;

  const lastEmitted = sampler.samples[sampler.samples.length - 1];
  const minStep = 0.45 * sampler.scaleUnit;
  const moved = Math.hypot(sampler.smoothedX - lastEmitted.x, sampler.smoothedY - lastEmitted.y);
  const pressureDelta = Math.abs(sampler.smoothedPressure - lastEmitted.pressure);
  if (moved < minStep && pressureDelta < 0.14) return null;

  const next: StrokeSample = {
    x: sampler.smoothedX,
    y: sampler.smoothedY,
    pressure: sampler.smoothedPressure,
    t: raw.t,
  };
  sampler.samples.push(next);
  return next;
}

export function finishStrokeSampler(sampler: StrokeSampler): StrokeSample | null {
  if (!sampler.lastRaw || sampler.samples.length === 0) return null;
  const last = sampler.samples[sampler.samples.length - 1];
  const moved = Math.hypot(sampler.lastRaw.x - last.x, sampler.lastRaw.y - last.y);
  if (moved < 0.25) return null;
  const tail: StrokeSample = {
    x: sampler.lastRaw.x,
    y: sampler.lastRaw.y,
    pressure: sampler.smoothedPressure,
    t: sampler.lastRaw.t,
  };
  sampler.samples.push(tail);
  return tail;
}

export function createHistory(): MarkupHistory {
  return { entries: [], cursor: 0 };
}

export function visibleMarks(history: MarkupHistory): MarkupMark[] {
  let start = 0;
  for (let i = history.cursor - 1; i >= 0; i -= 1) {
    if (history.entries[i].kind === "clear") {
      start = i + 1;
      break;
    }
  }
  const result: MarkupMark[] = [];
  for (let i = start; i < history.cursor; i += 1) {
    const entry = history.entries[i];
    if (entry.kind === "mark") result.push(entry.mark);
  }
  return result;
}

export function pushMark(history: MarkupHistory, mark: MarkupMark): MarkupHistory {
  const entries = [...history.entries.slice(0, history.cursor), { kind: "mark" as const, mark }];
  return { entries, cursor: entries.length };
}

export function clearHistory(history: MarkupHistory): MarkupHistory {
  if (visibleMarks(history).length === 0) return history;
  const entries = [...history.entries.slice(0, history.cursor), { kind: "clear" as const }];
  return { entries, cursor: entries.length };
}

export function undoHistory(history: MarkupHistory): MarkupHistory {
  if (history.cursor <= 0) return history;
  return { entries: history.entries, cursor: history.cursor - 1 };
}

export function redoHistory(history: MarkupHistory): MarkupHistory {
  if (history.cursor >= history.entries.length) return history;
  return { entries: history.entries, cursor: history.cursor + 1 };
}

export function canUndo(history: MarkupHistory): boolean {
  return history.cursor > 0;
}

export function canRedo(history: MarkupHistory): boolean {
  return history.cursor < history.entries.length;
}

export function hasUnsavedMarks(history: MarkupHistory): boolean {
  return visibleMarks(history).length > 0;
}

export function imagePoint(
  client: MarkupPoint,
  box: { left: number; top: number; width: number; height: number },
  size: { width: number; height: number },
): MarkupPoint {
  const along = (offset: number, shown: number, full: number) =>
    Math.min(full, Math.max(0, shown > 0 ? (offset * full) / shown : 0));
  return {
    x: along(client.x - box.left, box.width, size.width),
    y: along(client.y - box.top, box.height, size.height),
  };
}

export function clientToImagePoint(
  client: MarkupPoint,
  stageRect: { left: number; top: number },
  transform: ViewportTransform,
  imageSize: { width: number; height: number },
  clampToBounds = true,
): MarkupPoint {
  const scale = transform.scale > 0 ? transform.scale : 1;
  const rawX = (client.x - stageRect.left - transform.x) / scale;
  const rawY = (client.y - stageRect.top - transform.y) / scale;
  if (!clampToBounds) return { x: rawX, y: rawY };
  return {
    x: clamp(rawX, 0, imageSize.width),
    y: clamp(rawY, 0, imageSize.height),
  };
}

export function fitImageTransform(
  imageSize: { width: number; height: number },
  stage: { width: number; height: number },
  insets: FitInsets = DESKTOP_FIT_INSETS,
): ViewportTransform {
  if (stage.width <= 0 || stage.height <= 0 || imageSize.width <= 0 || imageSize.height <= 0) {
    return { x: 0, y: 0, scale: 1 };
  }
  const availW = Math.max(32, stage.width - insets.left - insets.right);
  const availH = Math.max(32, stage.height - insets.top - insets.bottom);
  const scale = clamp(Math.min(availW / imageSize.width, availH / imageSize.height), MIN_ZOOM_SCALE, MAX_ZOOM_SCALE);
  const cx = insets.left + availW / 2;
  const cy = insets.top + availH / 2;
  return {
    x: cx - (imageSize.width * scale) / 2,
    y: cy - (imageSize.height * scale) / 2,
    scale,
  };
}

export function naturalImageTransform(
  imageSize: { width: number; height: number },
  stage: { width: number; height: number },
): ViewportTransform {
  return {
    x: (stage.width - imageSize.width) / 2,
    y: (stage.height - imageSize.height) / 2,
    scale: 1,
  };
}

export function zoomTransformAtPoint(
  transform: ViewportTransform,
  focal: MarkupPoint,
  factor: number,
  minScale = MIN_ZOOM_SCALE,
  maxScale = MAX_ZOOM_SCALE,
): ViewportTransform {
  const nextScale = clamp(transform.scale * factor, minScale, maxScale);
  const ratio = nextScale / transform.scale;
  return {
    scale: nextScale,
    x: focal.x - (focal.x - transform.x) * ratio,
    y: focal.y - (focal.y - transform.y) * ratio,
  };
}

export function startMark(
  tool: Exclude<DrawingTool, "text">,
  at: StrokeSample,
  color = DEFAULT_MARKUP_COLOR,
  size = DEFAULT_TOOL_SIZES[tool],
): MarkupMark {
  if (isFreehandTool(tool)) {
    return { tool, color, size, points: [at] };
  }
  return { tool, color, size, from: { x: at.x, y: at.y }, to: { x: at.x, y: at.y } };
}

export function extendMark(mark: MarkupMark, to: StrokeSample): void {
  if ("points" in mark) {
    mark.points.push(to);
  } else if ("to" in mark) {
    mark.to = { x: to.x, y: to.y };
  }
}

export function constrainShapePoint(from: MarkupPoint, to: MarkupPoint, tool: "arrow" | "rectangle"): MarkupPoint {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  if (tool === "rectangle") {
    const side = Math.max(Math.abs(dx), Math.abs(dy));
    return { x: from.x + Math.sign(dx || 1) * side, y: from.y + Math.sign(dy || 1) * side };
  }
  const len = Math.hypot(dx, dy);
  const snapped = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
  return { x: from.x + len * Math.cos(snapped), y: from.y + len * Math.sin(snapped) };
}

export function isDrawn(mark: MarkupMark, scale: MarkupScale): boolean {
  if ("points" in mark) return mark.points.length > 0;
  if (mark.tool === "text") return mark.text.trim().length > 0;
  return Math.hypot(mark.to.x - mark.from.x, mark.to.y - mark.from.y) >= scale.stroke * 1.5;
}

export function arrowBarbs(from: MarkupPoint, to: MarkupPoint, lineWidth: number): [MarkupPoint, MarkupPoint] {
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  const length = Math.min(Math.max(12, lineWidth * 4.5), Math.hypot(to.x - from.x, to.y - from.y) * 0.55);
  const barb = (turn: number) => ({
    x: to.x - length * Math.cos(angle + turn),
    y: to.y - length * Math.sin(angle + turn),
  });
  return [barb(Math.PI / 6), barb(-Math.PI / 6)];
}

export function markedCopyType(src: string): "image/jpeg" | "image/png" {
  return src.startsWith("data:image/jpeg") ? "image/jpeg" : "image/png";
}

export function markedCopyName(pathOrLabel: string, type: "image/jpeg" | "image/png"): string {
  const stem = (pathOrLabel.split(/[\\/]/).pop() ?? "")
    .replace(/\.[^.]*$/, "")
    .replace(/^[a-f\d]{32}-/i, "")
    .replace(/-marked$/, "");
  return `${stem || "image"}-marked.${type === "image/jpeg" ? "jpg" : "png"}`;
}
