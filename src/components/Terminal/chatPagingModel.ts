import { reduceToolEvents, type NormalizedChatMessage, type TimelineItem } from "@codeterm/chat-core";
import { createEnrichmentCache, enrichTimelineItems, type EnrichmentCache } from "./chatEnrichment";
import { chatWindowRows } from "./chatWindowRowsModel";
import { chatWindowRange, timelineItemKey } from "./chatWindow";

export const CHAT_PAGE_SIZE = 100;
export const CHAT_READING_SIZE = 300;

export function conversationEntries(messages: NormalizedChatMessage[], cache: EnrichmentCache = createEnrichmentCache(), cwd?: string | null, liveTools = false) {
  return chatWindowRows(enrichTimelineItems(reduceToolEvents(messages, cwd, liveTools), cache));
}

export function earlierMessageLabel(loaded: number, canBackfill: boolean): string {
  const count = Math.min(CHAT_PAGE_SIZE, loaded);
  return (canBackfill && count < CHAT_PAGE_SIZE) || count === 0
    ? `Load previous messages (up to ${CHAT_PAGE_SIZE})`
    : `Load previous ${count} ${count === 1 ? "message" : "messages"}`;
}

export function newerMessageLabel(loaded: number, hasUnprojectedNewer: boolean): string {
  if (hasUnprojectedNewer) return "Show newer messages";
  if (loaded > 0) return `Show ${loaded} ${loaded === 1 ? "new message" : "new messages"}`;
  return "Scroll to latest";
}

/** Extends a detached window over rows that arrived below it; its start holds until the reading cap. */
export function revealNewerMessages(
  items: readonly TimelineItem[],
  anchor: string | null,
  size: number,
  extraNewer = 0,
) {
  if (anchor == null) return null;
  const range = chatWindowRange(items, anchor, size);
  const count = Math.min(CHAT_PAGE_SIZE, items.length - range.end);
  if (count <= 0) return null;
  const end = range.end + count;
  return {
    anchor: end < items.length || extraNewer > 0 ? timelineItemKey(items[end - 1]) : null,
    size: Math.min(CHAT_READING_SIZE, range.end - range.start + count),
    count,
  };
}

export function revealEarlierMessages(
  items: readonly TimelineItem[],
  anchor: string | null,
  size: number,
  startAnchor: string | null = null,
  extraNewer = 0,
) {
  const range = chatWindowRange(items, anchor, size, startAnchor);
  const count = Math.min(CHAT_PAGE_SIZE, range.start);
  const previousSize = range.end - range.start;
  const nextSize = Math.min(CHAT_READING_SIZE, previousSize + count);
  const end = range.end - (previousSize + count - nextSize);
  return {
    anchor: end > 0 && (end < items.length || extraNewer > 0) ? timelineItemKey(items[end - 1]) : null,
    size: nextSize,
    count,
  };
}
