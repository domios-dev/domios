import type { HostFocusOptions, HostTranscriptRow, NormalizedChatMessage, TimelineItem } from "@codeterm/chat-core";

/** Visible timeline rows protected above and below the mounted slice so folded tool runs never fall outside retention. */
export const VISIBLE_FOCUS_MARGIN_ROWS = 100;

export interface ChatFocusRow {
  readonly msg: Pick<NormalizedChatMessage, "id" | "sourceMessageId">;
  readonly item?: TimelineItem;
}

export interface ResolvedHostFocus extends HostFocusOptions {
  readonly first: string;
  readonly last: string;
}

function foldedMembers(item: TimelineItem | undefined) {
  if (item?.kind !== "tool") return undefined;
  const { event } = item;
  return event.toolRun?.members ?? event.stream?.members ?? event.editRun ?? event.commandBatch;
}

function entryMatchesKey(entry: ChatFocusRow, key: string): boolean {
  if (entry.msg.sourceMessageId === key || entry.msg.id === key) return true;
  if (entry.item?.kind !== "tool") return false;
  const { event } = entry.item;
  if (event.message.sourceMessageId === key || event.message.id === key) return true;
  return foldedMembers(entry.item)?.some(
    (member) => member.message.sourceMessageId === key || member.message.id === key,
  ) ?? false;
}

function entrySourceBounds(
  entry: ChatFocusRow,
  index: ReadonlyMap<string, number>,
): { min: number; max: number } | null {
  let min = Infinity;
  let max = -1;
  const record = (id: string | undefined) => {
    if (id == null) return;
    const at = index.get(id);
    if (at == null) return;
    if (at < min) min = at;
    if (at > max) max = at;
  };
  record(entry.msg.sourceMessageId ?? entry.msg.id);
  record(entry.msg.id);
  if (entry.item?.kind === "tool") {
    const { event } = entry.item;
    record(event.message.sourceMessageId ?? event.message.id);
    const members = foldedMembers(entry.item);
    if (members) {
      for (const member of members) record(member.message.sourceMessageId ?? member.message.id);
    }
    const entries = event.toolRun?.entries ?? event.stream?.entries;
    if (entries) {
      for (const sub of entries) {
        if (sub.kind === "thought") record(sub.id);
      }
    }
  }
  return max >= 0 ? { min, max } : null;
}

function rangeSourceBounds(
  entries: readonly ChatFocusRow[],
  start: number,
  end: number,
  index: ReadonlyMap<string, number>,
): { min: number; max: number } | null {
  let min = Infinity;
  let max = -1;
  for (let i = start; i < end; i++) {
    const bounds = entrySourceBounds(entries[i], index);
    if (!bounds) continue;
    if (bounds.min < min) min = bounds.min;
    if (bounds.max > max) max = bounds.max;
  }
  return max >= 0 ? { min, max } : null;
}

function nearestLoadedSourceBounds(
  entries: readonly ChatFocusRow[],
  from: number,
  to: number,
  index: ReadonlyMap<string, number>,
): { min: number; max: number } | null {
  for (let i = from - 1; i >= 0; i--) {
    const bounds = entrySourceBounds(entries[i], index);
    if (bounds) return bounds;
  }
  for (let i = to; i < entries.length; i++) {
    const bounds = entrySourceBounds(entries[i], index);
    if (bounds) return bounds;
  }
  return null;
}

export function resolveHostFocusRange({
  entries,
  rows,
  index,
  startKey,
  endKey,
  atTail,
  visibleMargin = VISIBLE_FOCUS_MARGIN_ROWS,
}: {
  entries: readonly ChatFocusRow[];
  rows: readonly Pick<HostTranscriptRow, "id">[];
  index: ReadonlyMap<string, number>;
  startKey: string | null;
  endKey: string | null;
  atTail: boolean;
  visibleMargin?: number;
}): ResolvedHostFocus | null {
  if (rows.length === 0 || entries.length === 0) return null;
  let visStart = startKey == null ? -1 : entries.findIndex((entry) => entryMatchesKey(entry, startKey));
  let visEnd = -1;
  if (endKey != null) {
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entryMatchesKey(entries[i], endKey)) {
        visEnd = i + 1;
        break;
      }
    }
  }
  if (visStart < 0 && visEnd < 0) {
    const directStart = startKey != null ? index.get(startKey) : undefined;
    const directEnd = endKey != null ? index.get(endKey) : undefined;
    if (directStart != null || directEnd != null) {
      const start = Math.min(directStart ?? directEnd!, directEnd ?? directStart!);
      const end = Math.max(directStart ?? directEnd!, directEnd ?? directStart!);
      return { first: rows[start].id, last: rows[end].id };
    }
    if (!atTail) return null;
    visStart = entries.length - 1;
    visEnd = entries.length;
  } else if (visStart < 0) {
    visStart = Math.max(0, visEnd - 1);
  } else if (visEnd <= visStart) {
    visEnd = Math.min(entries.length, visStart + 1);
  }

  const focusBounds = rangeSourceBounds(entries, visStart, visEnd, index)
    ?? nearestLoadedSourceBounds(entries, visStart, visEnd, index);
  if (!focusBounds) return null;

  const hasLoadedAfterMounted = visEnd < entries.length && rangeSourceBounds(entries, visEnd, entries.length, index) != null;
  const focusMin = focusBounds.min;
  const focusMax = atTail || !hasLoadedAfterMounted ? rows.length - 1 : focusBounds.max;

  const marginStart = Math.max(0, visStart - visibleMargin);
  const marginEnd = Math.min(entries.length, visEnd + visibleMargin);
  const aboveBounds = marginStart < visStart ? rangeSourceBounds(entries, marginStart, visStart, index) : null;
  const belowBounds = visEnd < marginEnd ? rangeSourceBounds(entries, visEnd, marginEnd, index) : null;
  const keepMin = aboveBounds ? Math.min(focusMin, aboveBounds.min) : focusMin;
  const keepMax = marginEnd >= entries.length
    ? rows.length - 1
    : belowBounds ? Math.max(focusMax, belowBounds.max) : focusMax;

  return {
    first: rows[focusMin].id,
    last: rows[focusMax].id,
    ...(keepMin < focusMin ? { keepFirst: rows[keepMin].id } : {}),
    ...(keepMax > focusMax ? { keepLast: rows[keepMax].id } : {}),
  };
}
