import { reduceToolEvents, type NormalizedChatMessage, type TimelineItem } from "@codeterm/chat-core";
import { createEnrichmentCache, enrichTimelineItems, type EnrichmentCache } from "./chatEnrichment";
import { chatWindowRows } from "./chatWindowRowsModel";
import { chatWindowRange, timelineItemKey } from "./chatWindow";

export const CHAT_PAGE_SIZE = 100;
const CHAT_READING_SIZE = 300;

export function conversationEntries(messages: NormalizedChatMessage[], cache: EnrichmentCache = createEnrichmentCache(), cwd?: string | null, liveTools = false) {
  return chatWindowRows(enrichTimelineItems(reduceToolEvents(messages, cwd, liveTools), cache));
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
