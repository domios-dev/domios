import { chatVisibleAnchorIndex } from "./chatAnchorModel";

/** `top` frames the whole row; `contentTop` is the message body, which a day separator above it never shifts. */
export interface ChatShiftAnchor {
  id: string;
  top: number;
  contentTop?: number;
  height?: number;
  sourceKey?: string;
  sourceOrdinal?: string;
  unsent?: boolean;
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

export interface ChatPendingFold {
  beforeTop: number;
  writtenTop: number;
  foldDelta: number;
  reverted: number;
}

export type ChatFoldCheck =
  | { kind: "accepted" }
  | { kind: "retry"; target: number; step: number }
  | { kind: "absorb"; driftDelta: number; step: number };

/** Compares the real post-fold scrollTop against the written target without assuming whether the engine aborted its scroll curve. */
export function checkChatFoldProgress(
  pending: ChatPendingFold,
  actualTop: number,
  maxRetries = 1,
): ChatFoldCheck {
  if (pending.foldDelta <= 0) return { kind: "accepted" };
  const lost = pending.writtenTop - actualTop;
  if (actualTop <= pending.beforeTop + 2 && lost >= pending.foldDelta * 0.8) {
    const step = actualTop - pending.beforeTop;
    if (pending.reverted < maxRetries) {
      return { kind: "retry", target: Math.max(0, actualTop + pending.foldDelta), step };
    }
    return { kind: "absorb", driftDelta: -pending.foldDelta, step };
  }
  return { kind: "accepted" };
}

export function chatSpacerAfterLayout({ base, drift, shift, absorb, currentOffset, foldAt, gestureOwned = false, upward = false, lowWaterFoldAt, lowWaterForce = false, holdScrollTop = false }: {
  base: number; drift: number; shift: number; absorb: boolean; currentOffset?: number; foldAt?: number;
  gestureOwned?: boolean; upward?: boolean; lowWaterFoldAt?: number; lowWaterForce?: boolean; holdScrollTop?: boolean;
}): { drift: number; scrollBy: number } {
  const next = absorb && currentOffset != null && Number.isFinite(currentOffset)
    ? (Number.isFinite(shift) ? currentOffset - shift - base : currentOffset - base)
    : chatSpacerDriftAfterShift(drift, base, absorb && Number.isFinite(shift) ? shift : 0);
  if (foldAt == null) return { drift: next, scrollBy: 0 };
  if (gestureOwned && holdScrollTop) return { drift: next, scrollBy: 0 };
  if (base === 0 && foldAt <= 0 && next > 0) return { drift: 0, scrollBy: 0 };
  if (base === 0 && foldAt <= 0 && next < 0 && upward) return chatSpacerFold(base, next, 0);
  if (
    gestureOwned
    && lowWaterFoldAt != null
    && next < 0
    && (upward || foldAt <= 0)
    && foldAt < lowWaterFoldAt
    && (foldAt <= 0 || lowWaterForce || -next >= lowWaterFoldAt)
  ) {
    return chatSpacerFold(base, next, foldAt);
  }
  if (gestureOwned && (base !== 0 || next <= 0)) return { drift: next, scrollBy: 0 };
  if (gestureOwned && next > foldAt) {
    // Keep an upward native step available to reach the start after a partial fold.
    return upward ? chatSpacerFold(base, next, Math.max(0, foldAt - 1)) : { drift: next, scrollBy: 0 };
  }
  return chatSpacerFold(base, next, foldAt);
}

function shiftTop(row: ChatShiftAnchor): number {
  return row.contentTop ?? row.top;
}

export function chatAnchorShift(anchor: ChatShiftAnchor | null, measured: ChatShiftAnchor | null | undefined): number {
  return anchor == null || measured == null ? 0 : shiftTop(measured) - shiftTop(anchor);
}

export function matchChatShiftAnchor(anchors: readonly ChatShiftAnchor[], rows: readonly ChatShiftAnchor[], viewportTop = Infinity) {
  let resized: { index: number; shift: number } | null = null;
  let fallback: { index: number; shift: number } | null = null;
  const byId = new Map(rows.map((row, index) => [row.id, index]));
  for (const anchor of anchors) {
    const index = byId.get(anchor.id) ?? (anchor.sourceKey == null || anchor.sourceOrdinal == null ? -1
      : rows.findIndex(row => row.sourceKey === anchor.sourceKey && row.sourceOrdinal === anchor.sourceOrdinal));
    if (index < 0) continue;
    const row = rows[index];
    const match = { index, shift: chatAnchorShift(anchor, row) };
    if (anchor.unsent || row.unsent) {
      fallback ??= match;
      continue;
    }
    if (anchor.top >= viewportTop || anchor.height == null || row.height == null || Math.abs(anchor.height - row.height) <= 0.5) return match;
    resized ??= match;
  }
  return resized ?? fallback;
}

/** The first row that still reaches into the viewport; content above it is what may shift the view. */
export function chatShiftAnchorAt(rows: readonly ChatShiftAnchor[], heights: readonly number[], scrollTop: number): ChatShiftAnchor | null {
  return rows[chatVisibleAnchorIndex(rows.map((row, index) => ({ ...row, height: heights[index] })), scrollTop)] ?? null;
}

/** Prefers the first visible row starting inside the viewport so height changes in a straddling row above never skew restores. */
export function chatStableShiftAnchorAt(
  rows: readonly ChatShiftAnchor[],
  heights: readonly number[],
  scrollTop: number,
  viewportHeight: number,
): ChatShiftAnchor | null {
  if (viewportHeight > 0) {
    const bottom = scrollTop + viewportHeight;
    let unsentVisible: ChatShiftAnchor | null = null;
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      if (heights[index] > 0 && row.top >= scrollTop && row.top < bottom) {
        if (!row.unsent) return row;
        unsentVisible ??= row;
      }
    }
    const first = chatShiftAnchorAt(rows, heights, scrollTop);
    if (first && !first.unsent) return first;
    if (unsentVisible) return unsentVisible;
    return first;
  }
  return chatShiftAnchorAt(rows, heights, scrollTop);
}

export function chatShiftAnchorsForViewport(
  rows: readonly ChatShiftAnchor[], heights: readonly number[], scrollTop: number, viewportHeight: number,
): ChatShiftAnchor[] {
  return rows.filter((row, index) => row.top < scrollTop + viewportHeight && row.top + heights[index] > scrollTop);
}
