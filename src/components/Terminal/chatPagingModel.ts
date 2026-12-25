import { reduceToolEvents, type NormalizedChatMessage, type TimelineItem, type TranscriptHole, t, tp } from "@codeterm/chat-core";
import { createEnrichmentCache, enrichTimelineItems, type EnrichmentCache } from "./chatEnrichment";
import { chatWindowRows } from "./chatWindowRowsModel";
import { chatWindowRange, timelineItemKey } from "./chatWindow";

export const CHAT_PAGE_SIZE = 100;
/** Initial open stops once a screenful of rows is visible; scrolling up loads full pages. */
export const CHAT_INITIAL_FILL_SIZE = 20;
export const CHAT_READING_SIZE = 300;

export function conversationEntries(messages: NormalizedChatMessage[], cache: EnrichmentCache = createEnrichmentCache(), cwd?: string | null, liveTools = false) {
  return chatWindowRows(enrichTimelineItems(reduceToolEvents(messages, cwd, liveTools), cache));
}

export function earlierMessageLabel(loaded: number, canBackfill: boolean): string {
  const count = Math.min(CHAT_PAGE_SIZE, loaded);
  return (canBackfill && count < CHAT_PAGE_SIZE) || count === 0
    ? t("Load previous messages (up to {count})", { count: CHAT_PAGE_SIZE })
    : tp("Load previous {count} message", "Load previous {count} messages", count);
}

/** How much history is still unread, so a step through a huge file shows that it moves. */
export function historyProgressLabel(bytesLeft: number | null, waitingToReveal = false): string {
  if (waitingToReveal) return t("Earlier messages ready to show");
  const megabytes = Math.round((bytesLeft ?? 0) / (1024 * 1024));
  return megabytes > 0 ? t("Loading earlier messages, {megabytes} MB left", { megabytes }) : t("Loading earlier messages");
}

/** The rows on the reader's side of the pages that went back to disk. */
export function rowsBesideHole(
  rows: NormalizedChatMessage[],
  hole: Pick<TranscriptHole, "above" | "below">,
  atTail: boolean,
): NormalizedChatMessage[] {
  const holds = (ids: ReadonlySet<string>, row: NormalizedChatMessage) =>
    ids.has(row.id) || (row.sourceMessageId != null && ids.has(row.sourceMessageId));
  if (atTail) return rows.filter((row) => !holds(hole.above, row));
  let end = rows.length;
  while (end > 0 && !holds(hole.above, rows[end - 1])) end -= 1;
  return rows.slice(0, end).filter((row) => !holds(hole.below, row));
}

/** Source rows behind timeline items, every member of a folded row included. */
export function timelineSourceIds(items: readonly TimelineItem[]): Set<string> {
  const ids = new Set<string>();
  const add = (message: NormalizedChatMessage) => ids.add(message.sourceMessageId ?? message.id);
  for (const item of items) {
    if (item.kind === "message") {
      add(item.message);
      continue;
    }
    const { event } = item;
    add(event.message);
    for (const member of event.toolRun?.members ?? event.stream?.members ?? event.editRun ?? event.commandBatch ?? []) add(member.message);
  }
  return ids;
}

/** Changes when older rows arrive above the top row or join it as more members of its run. */
export function topRowVersion(item: TimelineItem | undefined): string | null {
  return item ? `${timelineItemKey(item)}:${timelineSourceIds([item]).size}` : null;
}

export function newerMessageLabel(loaded: number, hasUnprojectedNewer: boolean): string {
  if (hasUnprojectedNewer) return t("Show newer messages");
  if (loaded > 0) return tp("Show {count} new message", "Show {count} new messages", loaded);
  return t("Scroll to latest");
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
