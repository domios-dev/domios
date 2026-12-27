import type { DsCanvas, DsCanvasItem, DsCanvasItemKind, DsCanvasRegion } from "@codeterm/chat-core";
import type { ViewportBox } from "@codeterm/canvas-camera";
import { t } from "@codeterm/chat-core";

/** Live sandboxed frames one canvas keeps at once. */
export const CANVAS_LIVE_FRAME_BUDGET = 4;
export const CANVAS_INLINE_HEIGHT = 320;
export const CANVAS_INLINE_PADDING = 16;
export const CANVAS_DEFAULT_SIZE: Record<DsCanvasItemKind, { w: number; h: number }> = {
  image: { w: 480, h: 320 },
  html: { w: 480, h: 360 },
  page: { w: 640, h: 480 },
  document: { w: 480, h: 400 },
  note: { w: 320, h: 180 },
  audio: { w: 420, h: 110 },
  video: { w: 520, h: 340 },
  model3d: { w: 480, h: 360 },
  compare: { w: 520, h: 360 },
};
const FLOW_GAP = 40;
const FLOW_ROW_WIDTH = 1600;

export interface PlacedCanvasItem { item: DsCanvasItem; index: number; x: number; y: number; w: number; h: number }
export interface CanvasLayout { items: PlacedCanvasItem[]; regions: DsCanvasRegion[]; bounds: ViewportBox }
/** `key` names the view or item a target stands for, so the pager can follow it across reloads. */
export interface CanvasPagerTarget { key: string; label: string; bounds: ViewportBox }
export interface CanvasPagerPosition { key: string; index: number }

export const isLiveFrameItem = (item: DsCanvasItem) => item.kind === "html" || item.kind === "page";
const NOTE_LABEL_CHARS = 40;

/** A note is named by its first line of text, without Markdown marks. */
export function noteLabel(markdown: string): string {
  const line = markdown.split("\n").map((text) => text.replace(/^\s*(?:#{1,6}\s+|[-*+>]\s+|\d+[.)]\s+)*/, "").replace(/[*_`~]/g, "").trim()).find(Boolean);
  if (!line) return t("Note");
  return line.length > NOTE_LABEL_CHARS ? `${line.slice(0, NOTE_LABEL_CHARS - 1).trimEnd()}…` : line;
}

export const canvasItemLabel = (item: DsCanvasItem) => {
  if (item.title) return item.title;
  if ("label" in item && item.label) return item.label;
  if ("src" in item) return item.src.split(/[\\/]/).pop() || item.src;
  if (item.kind === "compare") return item.after.split(/[\\/]/).pop() || t("Compare");
  if (item.kind === "html") return t("HTML");
  return noteLabel(item.markdown);
};

function union(boxes: ViewportBox[]): ViewportBox {
  if (boxes.length === 0) return { x: 0, y: 0, width: 800, height: 600 };
  const left = Math.min(...boxes.map((box) => box.x)), top = Math.min(...boxes.map((box) => box.y));
  const right = Math.max(...boxes.map((box) => box.x + box.width)), bottom = Math.max(...boxes.map((box) => box.y + box.height));
  return { x: left, y: top, width: right - left, height: bottom - top };
}
export const placedBox = (placed: PlacedCanvasItem): ViewportBox => ({ x: placed.x, y: placed.y, width: placed.w, height: placed.h });

// A region header ends about 30px below the frame top; an item's author chip starts 20px above the item.
const REGION_ITEM_CLEARANCE = 52;

/** Grows a region frame upward when an item's author chip would land on the region header. */
function clearRegionHeaders(regions: readonly DsCanvasRegion[], items: readonly PlacedCanvasItem[]): DsCanvasRegion[] {
  return regions.map((region) => {
    const crowding = items.filter((placed) => placed.item.author?.label
      && placed.x < region.x + region.w && placed.x + placed.w > region.x
      && placed.y >= region.y && placed.y < region.y + REGION_ITEM_CLEARANCE);
    if (crowding.length === 0) return region;
    const top = Math.min(...crowding.map((placed) => placed.y)) - REGION_ITEM_CLEARANCE;
    return { ...region, y: top, h: region.h + region.y - top };
  });
}

/** Items with both x and y keep them; the rest flow in wrapped rows below the placed ones. */
export function layoutCanvas(canvas: DsCanvas): CanvasLayout {
  const sized = canvas.items.map((item, index) => ({ item, index, w: item.w ?? CANVAS_DEFAULT_SIZE[item.kind].w, h: item.h ?? CANVAS_DEFAULT_SIZE[item.kind].h }));
  const fixed = sized.filter(({ item }) => item.x !== undefined && item.y !== undefined).map((entry) => ({ ...entry, x: entry.item.x!, y: entry.item.y! }));
  const fixedBounds = fixed.length ? union(fixed.map(placedBox)) : null;
  const flowLeft = fixedBounds?.x ?? 0;
  let x = flowLeft, y = fixedBounds ? fixedBounds.y + fixedBounds.height + FLOW_GAP : 0, rowHeight = 0;
  const flowed = sized.filter(({ item }) => item.x === undefined || item.y === undefined).map((entry) => {
    if (x > flowLeft && x - flowLeft + entry.w > FLOW_ROW_WIDTH) { x = flowLeft; y += rowHeight + FLOW_GAP; rowHeight = 0; }
    const placed = { ...entry, x, y };
    x += entry.w + FLOW_GAP;
    rowHeight = Math.max(rowHeight, entry.h);
    return placed;
  });
  const items = [...fixed, ...flowed].sort((a, b) => a.index - b.index);
  const regions = clearRegionHeaders(canvas.regions ?? [], items);
  const regionBoxes: ViewportBox[] = regions.map((region) => ({
    x: region.x,
    y: region.y,
    width: region.w,
    height: region.h,
  }));
  return { items, regions, bounds: union([...items.map(placedBox), ...regionBoxes]) };
}

/** A view name such as `side_by-side` reads as "Side by side"; written titles keep their case. */
export function sentenceCase(name: string): string {
  const words = name.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim() || name;
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** True when a region's display label already names its owning agent as a standalone token. */
export function regionLabelNamesOwner(name: string, ownerLabel?: string): boolean {
  const owner = ownerLabel?.trim();
  const label = name.trim();
  if (!owner || !label) return false;
  if (label.toLowerCase() === owner.toLowerCase()) return true;
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(owner)}(?![\\p{L}\\p{N}])`, "iu");
  return pattern.test(label);
}

/** The pager steps through named views (plus regions), or regions, or items when none are named. */
export function canvasPagerTargets(canvas: DsCanvas, layout: CanvasLayout): CanvasPagerTarget[] {
  const regionTargets: CanvasPagerTarget[] = layout.regions.map((region) => {
    const owner = region.owner_label?.trim();
    return {
      key: `region:${region.id}`,
      label: owner && !regionLabelNamesOwner(region.name, owner) ? `${region.name} · ${owner}` : region.name,
      bounds: { x: region.x, y: region.y, width: region.w, height: region.h },
    };
  });
  if (canvas.views.length) {
    const viewTargets = canvas.views.map((view) => ({
      key: `view:${view.name}`,
      label: sentenceCase(view.name),
      bounds: { x: view.x, y: view.y, width: view.w, height: view.h },
    }));
    return [...viewTargets, ...regionTargets];
  }
  if (regionTargets.length) return regionTargets;
  return layout.items.map((placed) => ({ key: `item:${placed.item.id}`, label: canvasItemLabel(placed.item), bounds: placedBox(placed) }));
}

/** The pager's target after the targets changed: the same view or item while it exists, else the nearest index. */
export function reconcilePager(targets: readonly CanvasPagerTarget[], position: CanvasPagerPosition | null): number | null {
  if (position === null || targets.length === 0) return null;
  const same = targets.findIndex((target) => target.key === position.key);
  return same >= 0 ? same : Math.min(position.index, targets.length - 1);
}

/** `null` is the whole canvas; stepping past either end returns to it. */
export function stepCanvasPager(active: number | null, count: number, direction: number): number | null {
  if (count <= 0) return null;
  if (active === null) return direction > 0 ? 0 : count - 1;
  const next = active + Math.sign(direction);
  return next < 0 || next >= count ? null : next;
}

export function canvasPagerLabel(active: number | null, count: number): string {
  return active === null ? t("All") : `${active + 1} / ${count}`;
}

/** The selected frame stays live first, then visible frames in item order, up to the budget. */
export function chooseLiveFrames(frames: readonly { id: string; visible: boolean }[], selected: string | null, budget = CANVAS_LIVE_FRAME_BUDGET): Set<string> {
  const live = new Set<string>();
  if (selected !== null && frames.some((frame) => frame.id === selected)) live.add(selected);
  for (const frame of frames) {
    if (live.size >= budget) break;
    if (frame.visible) live.add(frame.id);
  }
  return live;
}

/** Scale and offset that fit the whole canvas, centred, inside the padding of a static preview box. */
export function fitPreview(bounds: ViewportBox, width: number, height: number, padding = CANVAS_INLINE_PADDING): { scale: number; x: number; y: number } {
  const innerWidth = width - 2 * padding, innerHeight = height - 2 * padding;
  if (innerWidth <= 0 || innerHeight <= 0) return { scale: 0, x: 0, y: 0 };
  const scale = Math.min(innerWidth / bounds.width, innerHeight / bounds.height, 1);
  return { scale, x: (width - bounds.width * scale) / 2 - bounds.x * scale, y: (height - bounds.height * scale) / 2 - bounds.y * scale };
}

/** The pager index and rectangle of a named view, or `null` when the canvas names no such view. */
export function canvasViewTarget(canvas: DsCanvas, name: string | undefined): { index: number; bounds: ViewportBox } | null {
  const index = name === undefined ? -1 : canvas.views.findIndex((view) => view.name === name);
  if (index < 0) return null;
  const view = canvas.views[index];
  return { index, bounds: { x: view.x, y: view.y, width: view.w, height: view.h } };
}

export const CANVAS_MIN_ITEM = { w: 120, h: 80 };
export const CANVAS_DRAG_THRESHOLD = 4;
export const CANVAS_NUDGE = { step: 1, shift: 10 };
export const CANVAS_NOTE_SIZE = { w: 320, h: 180 };
const NOTE_STACK_OFFSET = 24;

/** A bottom-right resize by a world delta; images keep their aspect ratio, everything keeps the minimum size. */
export function resizeFrame(start: { w: number; h: number }, dx: number, dy: number, keepAspect: boolean): { w: number; h: number } {
  const w = Math.max(CANVAS_MIN_ITEM.w, start.w + dx);
  const h = Math.max(CANVAS_MIN_ITEM.h, start.h + dy);
  if (!keepAspect || start.w <= 0 || start.h <= 0) return { w: Math.round(w), h: Math.round(h) };
  const ratio = start.w / start.h;
  let width = Math.abs(dx) >= Math.abs(dy) ? w : h * ratio;
  if (width / ratio < CANVAS_MIN_ITEM.h) width = CANVAS_MIN_ITEM.h * ratio;
  width = Math.max(width, CANVAS_MIN_ITEM.w);
  return { w: Math.round(width), h: Math.round(width / ratio) };
}

/** Where a new note goes: centred on the view, stepped by 24px while a note already sits exactly there. */
export function noteSpot(center: { x: number; y: number }, placed: readonly PlacedCanvasItem[]): { x: number; y: number } {
  let x = Math.round(center.x - CANVAS_NOTE_SIZE.w / 2), y = Math.round(center.y - CANVAS_NOTE_SIZE.h / 2);
  while (placed.some((entry) => entry.item.kind === "note" && entry.x === x && entry.y === y)) { x += NOTE_STACK_OFFSET; y += NOTE_STACK_OFFSET; }
  return { x, y };
}
