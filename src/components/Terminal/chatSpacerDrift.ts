import { chatVisibleAnchorIndex } from "./chatAnchorModel";

/** `top` frames the whole row; `contentTop` is the message body, which a day separator above it never shifts. */
export interface ChatShiftAnchor {
  id: string;
  top: number;
  contentTop?: number;
  height?: number;
}

export interface ChatShiftContext {
  pinned: boolean;
}

export function shouldAbsorbChatShift({ pinned }: ChatShiftContext): boolean {
  return !pinned;
}

/** Drift added to the top spacer so the anchor keeps its content offset; the spacer never shrinks below zero. */
export function chatSpacerDriftAfterShift(drift: number, _base: number, shift: number): number {
  if (!Number.isFinite(shift) || shift === 0) return drift;
  return drift - shift;
}

export function chatSpacerHeight(base: number, drift: number): number {
  return Math.max(0, base + drift);
}

export function chatSpacerTranslation(base: number, drift: number): number {
  return Math.min(0, base + drift);
}

export function chatLayoutViewportTop(scrollTop: number, origin: number, translation: number): number {
  return scrollTop - origin - translation;
}

/** Removing the drift moves everything below the spacer, so an idle viewport scrolls by the same amount to stay put. */
export function chatSpacerFold(_base: number, drift: number, scrollTop = Infinity): { drift: number; scrollBy: number } {
  const removed = Math.min(drift, Math.max(0, scrollTop));
  return { drift: drift - removed, scrollBy: removed === 0 ? 0 : -removed };
}

export function chatSpacerAfterLayout({ base, drift, shift, absorb, currentOffset, foldAt, gestureOwned = false }: {
  base: number; drift: number; shift: number; absorb: boolean; currentOffset?: number; foldAt?: number; gestureOwned?: boolean;
}): { drift: number; scrollBy: number } {
  const next = absorb && currentOffset != null && Number.isFinite(currentOffset)
    ? (Number.isFinite(shift) ? currentOffset - shift - base : currentOffset - base)
    : chatSpacerDriftAfterShift(drift, base, absorb && Number.isFinite(shift) ? shift : 0);
  const canFold = foldAt != null && (!gestureOwned || (base === 0 && next > 0 && next <= foldAt));
  return canFold ? chatSpacerFold(base, next, foldAt) : { drift: next, scrollBy: 0 };
}

function shiftTop(row: ChatShiftAnchor): number {
  return row.contentTop ?? row.top;
}

export function chatAnchorShift(anchor: ChatShiftAnchor | null, measured: ChatShiftAnchor | null | undefined): number {
  return anchor == null || measured == null ? 0 : shiftTop(measured) - shiftTop(anchor);
}

export function matchChatShiftAnchor(anchors: readonly ChatShiftAnchor[], rows: readonly ChatShiftAnchor[], viewportTop = Infinity) {
  let resized: { index: number; shift: number } | null = null;
  for (const anchor of anchors) {
    const index = rows.findIndex(row => row.id === anchor.id);
    if (index < 0) continue;
    const row = rows[index];
    const match = { index, shift: chatAnchorShift(anchor, row) };
    if (anchor.top >= viewportTop || anchor.height == null || row.height == null || Math.abs(anchor.height - row.height) <= 0.5) return match;
    resized ??= match;
  }
  return resized;
}

/** The first row that still reaches into the viewport; content above it is what may shift the view. */
export function chatShiftAnchorAt(rows: readonly ChatShiftAnchor[], heights: readonly number[], scrollTop: number): ChatShiftAnchor | null {
  return rows[chatVisibleAnchorIndex(rows.map((row, index) => ({ ...row, height: heights[index] })), scrollTop)] ?? null;
}

export function chatShiftAnchorsForViewport(
  rows: readonly ChatShiftAnchor[], heights: readonly number[], scrollTop: number, viewportHeight: number,
): ChatShiftAnchor[] {
  return rows.filter((row, index) => row.top < scrollTop + viewportHeight && row.top + heights[index] > scrollTop);
}
