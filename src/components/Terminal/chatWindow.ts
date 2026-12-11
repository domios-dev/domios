import { chatRevealIndex } from "./chatAnchorModel";
import type { TimelineItem } from "@codeterm/chat-core";

/** Logical history projection; the mounted viewport is bounded independently. */
export const CHAT_WINDOW_SIZE = 220;
export const CHAT_WINDOW_STEP = 160;

export function timelineItemKey(item: TimelineItem): string {
  return item.kind === "message" ? item.message.id : item.event.message.id;
}

export function chatMessageAnchor(items: readonly TimelineItem[], sourceMessageId: string): string | null {
  const index = chatRevealIndex(items.map((candidate) => candidate.kind === "message" ? candidate.message : candidate.event.message), sourceMessageId);
  const item = items[index];
  return item ? timelineItemKey(item) : null;
}

export interface ChatWindowRange {
  start: number;
  end: number;
}

export interface ChatWindowProjection {
  items: TimelineItem[];
  newerCount: number;
}

export function chatWindowProjection(
  items: readonly TimelineItem[],
  anchorKey: string | null,
  size: number = CHAT_WINDOW_SIZE,
  startAnchorKey: string | null = null,
): ChatWindowProjection {
  const range = chatWindowRange(items, anchorKey, size, startAnchorKey);
  return { items: items.slice(range.start, range.end), newerCount: items.length - range.end };
}

/** Anchor `null` = follow the tail. An end anchor names the LAST visible item
 *  for deep-history windows slid past the reading cap; a start anchor pins the
 *  top of a detached tail-reaching window so arrivals render without shifting it. */
export function chatWindowRange(
  items: readonly TimelineItem[],
  anchorKey: string | null,
  size: number = CHAT_WINDOW_SIZE,
  startAnchorKey: string | null = null,
): ChatWindowRange {
  const len = items.length;
  if (anchorKey != null) {
    for (let i = len - 1; i >= 0; i -= 1) {
      if (timelineItemKey(items[i]) === anchorKey) {
        const end = i + 1;
        return { start: Math.max(0, end - size), end };
      }
    }
  }
  const tailStart = Math.max(0, len - size);
  if (startAnchorKey != null) {
    const startIndex = items.findIndex((item) => timelineItemKey(item) === startAnchorKey);
    if (startIndex >= 0) return { start: Math.min(startIndex, tailStart), end: len };
  }
  return { start: tailStart, end: len };
}

export interface ChatWindowAnchorIdentity {
  sourceId: string;
  correlationId?: string;
}

function itemMessage(item: TimelineItem) {
  return item.kind === "message" ? item.message : item.event.message;
}

export function chatWindowAnchorIdentity(
  items: readonly TimelineItem[],
  anchorKey: string | null,
): ChatWindowAnchorIdentity | null {
  if (anchorKey == null) return null;
  const item = items.find((candidate) => timelineItemKey(candidate) === anchorKey
    || itemMessage(candidate).collapsedSourceIds?.includes(anchorKey));
  if (!item) return null;
  const message = itemMessage(item);
  return { sourceId: message.sourceMessageId ?? message.id, correlationId: message.correlationId };
}

/** The current key of the anchor's source row after a range re-key or an
 *  optimistic-to-committed replacement; null when that row is gone. */
export function rekeyedChatWindowAnchor(
  items: readonly TimelineItem[],
  identity: ChatWindowAnchorIdentity,
): string | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const message = itemMessage(items[index]);
    if (
      (message.sourceMessageId ?? message.id) === identity.sourceId
      || message.collapsedSourceIds?.includes(identity.sourceId)
      || (identity.correlationId != null && message.correlationId === identity.correlationId)
    ) {
      return timelineItemKey(items[index]);
    }
  }
  return null;
}

/** Slide the window toward older items by up to `step`, returning the new
 *  anchor key (unchanged when nothing older is loaded locally). */
export function slideChatWindowOlder(
  items: readonly TimelineItem[],
  anchorKey: string | null,
  size: number = CHAT_WINDOW_SIZE,
  step: number = CHAT_WINDOW_STEP,
): string | null {
  const { start, end } = chatWindowRange(items, anchorKey, size);
  if (start <= 0) return anchorKey;
  const newEnd = Math.max(1, end - Math.min(step, start));
  return timelineItemKey(items[newEnd - 1]);
}

export function resolveChatWindowAnchors({
  items,
  anchorKey,
  followTail,
  startIdentity,
  endIdentity,
}: {
  items: readonly TimelineItem[];
  anchorKey: string | null;
  followTail: boolean;
  startIdentity: ChatWindowAnchorIdentity | null;
  endIdentity: ChatWindowAnchorIdentity | null;
}): { endAnchorKey: string | null; startAnchorKey: string | null } {
  if (followTail) return { endAnchorKey: null, startAnchorKey: null };
  if (anchorKey != null) {
    const endAnchorKey = items.some((item) => timelineItemKey(item) === anchorKey)
      ? anchorKey
      : (endIdentity && rekeyedChatWindowAnchor(items, endIdentity))
        ?? rekeyedChatWindowAnchor(items, { sourceId: anchorKey });
    return { endAnchorKey, startAnchorKey: null };
  }
  const startAnchorKey = startIdentity ? rekeyedChatWindowAnchor(items, startIdentity) : null;
  return { endAnchorKey: null, startAnchorKey };
}

export type OlderChatAction = { kind: "reveal"; anchorKey: string | null }
  | { kind: "backfill"; beforeOffset: number }
  | { kind: "stop"; reason: "exhausted" | "limit" }
  | { kind: "error"; reason: "stalled_cursor" }
  | { kind: "none" };

export interface OlderChatScan {
  previousCursor: number;
  pages: number;
  consumedBytes: number;
  byteBudget: number;
  rows: number;
}

export function olderChatAction(
  items: readonly TimelineItem[],
  anchorKey: string | null,
  anchorLoaded: boolean,
  cursor: number | null,
  inFlight: boolean,
  scan?: OlderChatScan,
): OlderChatAction {
  if (inFlight) return { kind: "none" };
  if (scan) {
    if (cursor == null || cursor < 0 || cursor >= scan.previousCursor) return { kind: "error", reason: "stalled_cursor" };
    if (scan.rows > 0) return { kind: "reveal", anchorKey: slideChatWindowOlder(items, anchorKey) };
    if (cursor === 0) return { kind: "stop", reason: "exhausted" };
    if (scan.pages >= 8 || scan.consumedBytes >= scan.byteBudget) return { kind: "stop", reason: "limit" };
    return { kind: "backfill", beforeOffset: cursor };
  }
  if (anchorLoaded && chatWindowRange(items, anchorKey).start > 0) {
    return { kind: "reveal", anchorKey: slideChatWindowOlder(items, anchorKey) };
  }
  return cursor != null && cursor > 0 ? { kind: "backfill", beforeOffset: cursor } : { kind: "none" };
}
