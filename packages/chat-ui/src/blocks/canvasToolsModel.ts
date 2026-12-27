import { t, tp, type DsCanvasEdit } from "@codeterm/chat-core";
import type { ViewportBox } from "@codeterm/canvas-camera";
import type { PlacedCanvasItem } from "./canvasBlockModel";

export type CanvasTool = "select" | "hand";

const CANVAS_TOOL_STORAGE_KEY = "domios.canvas.tool";

export function loadCanvasTool(): CanvasTool {
  try {
    const stored = typeof localStorage !== "undefined" ? localStorage.getItem(CANVAS_TOOL_STORAGE_KEY) : null;
    if (stored === "hand" || stored === "select") return stored;
  } catch {
    // Ignore storage restriction in sandboxed or private frames.
  }
  return "select";
}

export function saveCanvasTool(tool: CanvasTool): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(CANVAS_TOOL_STORAGE_KEY, tool);
    }
  } catch {
    // Ignore storage restriction in sandboxed or private frames.
  }
}

export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "");
}

export interface CanvasToolTooltips {
  select: string;
  hand: string;
  note: string;
  zoomOut: string;
  zoomReset: string;
  zoomIn: string;
  fit: string;
}

export function canvasToolTooltips(mac: boolean = isMacPlatform()): CanvasToolTooltips {
  const mod = mac ? "⌘" : "Ctrl+";
  const shift = mac ? "⇧" : "Shift+";
  return {
    select: t("Select · V"),
    hand: t("Hand · H, or hold Space"),
    note: t("Add note · N"),
    zoomOut: t("Zoom out · {mod}−", { mod }),
    zoomReset: t("Reset to 100% · {shift}0", { shift }),
    zoomIn: t("Zoom in · {mod}=", { mod }),
    fit: t("Fit all · {shift}1", { shift }),
  };
}

function parseCssColor(raw: string | undefined): [number, number, number] | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const hex = trimmed.match(/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
  if (hex) {
    const value = hex[1];
    if (value.length === 3) {
      return [
        parseInt(value[0] + value[0], 16),
        parseInt(value[1] + value[1], 16),
        parseInt(value[2] + value[2], 16),
      ];
    }
    return [
      parseInt(value.slice(0, 2), 16),
      parseInt(value.slice(2, 4), 16),
      parseInt(value.slice(4, 6), 16),
    ];
  }
  const rgb = trimmed.match(/^rgba?\(\s*([0-9.]+)[\s,]+([0-9.]+)[\s,]+([0-9.]+)/i);
  if (rgb) {
    return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  }
  return null;
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const channel = (c: number) => {
    const v = Math.max(0, Math.min(255, c)) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatioRgb(a: [number, number, number], b: [number, number, number]): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Uses `--ct-accent` on the 16% accent tint when contrast >= 3:1, else falls back to `--ct-fg`. */
export function activeToolIconColor(theme: { bg?: string; accent?: string }): "var(--ct-accent)" | "var(--ct-fg)" {
  const bg = parseCssColor(theme.bg);
  const accent = parseCssColor(theme.accent);
  if (!bg || !accent) return "var(--ct-accent)";
  const tinted: [number, number, number] = [
    bg[0] * 0.84 + accent[0] * 0.16,
    bg[1] * 0.84 + accent[1] * 0.16,
    bg[2] * 0.84 + accent[2] * 0.16,
  ];
  return contrastRatioRgb(accent, tinted) < 3 ? "var(--ct-fg)" : "var(--ct-accent)";
}

/** Items whose bounding box touches or overlaps the marquee rectangle. */
export function marqueeHitIds(items: readonly PlacedCanvasItem[], rect: ViewportBox): string[] {
  const mLeft = Math.min(rect.x, rect.x + rect.width);
  const mRight = Math.max(rect.x, rect.x + rect.width);
  const mTop = Math.min(rect.y, rect.y + rect.height);
  const mBottom = Math.max(rect.y, rect.y + rect.height);
  return items
    .filter((placed) => {
      const left = placed.x;
      const right = placed.x + placed.w;
      const top = placed.y;
      const bottom = placed.y + placed.h;
      return !(right < mLeft || left > mRight || bottom < mTop || top > mBottom);
    })
    .map((placed) => placed.item.id);
}

export function selectionUnionBox(items: readonly PlacedCanvasItem[], selectedIds: ReadonlySet<string>): ViewportBox | null {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const placed of items) {
    if (!selectedIds.has(placed.item.id)) continue;
    left = Math.min(left, placed.x);
    top = Math.min(top, placed.y);
    right = Math.max(right, placed.x + placed.w);
    bottom = Math.max(bottom, placed.y + placed.h);
  }
  if (!Number.isFinite(left)) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export function selectionLiveMessage(count: number): string {
  if (count <= 0) return "";
  return tp("{count} item selected", "{count} items selected", count, { count });
}

export interface OwnerFrameUndoStep {
  edits: readonly Extract<DsCanvasEdit, { kind: "frame" }>[];
}

export const MAX_OWNER_UNDO_STEPS = 50;

export function pushOwnerUndo(
  stack: readonly OwnerFrameUndoStep[],
  step: OwnerFrameUndoStep,
  limit = MAX_OWNER_UNDO_STEPS,
): OwnerFrameUndoStep[] {
  if (step.edits.length === 0) return [...stack];
  const next = [...stack, step];
  return next.length > limit ? next.slice(next.length - limit) : next;
}

/** Pops the latest owner move/resize batch, filtering out items deleted since the edit. */
export function popOwnerUndo(
  stack: readonly OwnerFrameUndoStep[],
  liveItemIds: ReadonlySet<string>,
): { nextStack: OwnerFrameUndoStep[]; edits: Extract<DsCanvasEdit, { kind: "frame" }>[] } {
  const next = [...stack];
  while (next.length > 0) {
    const top = next.pop()!;
    const valid = top.edits.filter((edit) => liveItemIds.has(edit.id));
    if (valid.length > 0) {
      return { nextStack: next, edits: valid };
    }
  }
  return { nextStack: [], edits: [] };
}

export function nextRovingIndex(current: number, key: string, count: number): number | null {
  if (count <= 0) return null;
  if (key === "ArrowRight") return (current + 1 + count) % count;
  if (key === "ArrowLeft") return (current - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}
