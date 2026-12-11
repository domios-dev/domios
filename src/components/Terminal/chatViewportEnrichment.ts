import type { NormalizedChatMessage as ChatMessage, TimelineItem } from "@codeterm/chat-core";
import { enrichSingleUserItem, type EnrichedChatEntry, type EnrichmentCache } from "./chatEnrichment";

/** Visible viewport slice enriched synchronously on first render (matches CHAT_MOUNT_TARGET + buffer). */
export const CHAT_VIEWPORT_ENRICH_WINDOW = 48;

/** Bounded chunk size for incremental off-screen history enrichment during idle frames. */
export const CHAT_HISTORY_ENRICH_BATCH = 24;

export interface ViewportEnrichRange {
  start: number;
  end: number;
}

export interface MountedEnrichRange {
  key: string;
  startKey: string | null;
  endKey: string | null;
  atTail: boolean;
}

/** The mounted range as the projection reads it: where the mounted rows start and end, and whether they reach the tail. */
export interface ViewportEnrichKeys {
  startKey: string | null;
  endKey: string | null;
  atTail: boolean;
}

export interface ProjectedViewport {
  keys: ViewportEnrichKeys;
  items: readonly TimelineItem[];
  deferredIndices: readonly number[];
}

export function sameViewportEnrichKeys(left: ViewportEnrichKeys, right: ViewportEnrichKeys): boolean {
  return left.startKey === right.startKey && left.endKey === right.endKey && left.atTail === right.atTail;
}

/** Whether the mounted range moved off the one the last projection was built for onto a row it left deferred.
 *  Any other move shows only rows that projection already enriched, so it needs no new projection. */
export function viewportNeedsProjection(
  last: ProjectedViewport | null,
  latest: ViewportEnrichKeys,
  priority: (items: readonly TimelineItem[]) => ViewportEnrichRange,
): boolean {
  if (last == null || sameViewportEnrichKeys(last.keys, latest) || last.deferredIndices.length === 0) return false;
  const range = priority(last.items);
  return last.deferredIndices.some((index) => index >= range.start && index < range.end);
}

export interface ViewportEnrichmentResult {
  entries: EnrichedChatEntry[];
  deferredIndices: number[];
  pendingCount: number;
  enrichedCount: number;
}

export interface HistoryEnrichBatchResult {
  enriched: number;
  remainingCount: number;
  affectsVisibleWindow: boolean;
  splitOccurred: boolean;
}

function itemMessage(item: TimelineItem): ChatMessage {
  return item.kind === "message" ? item.message : item.event.message;
}

function matchesAnchor(item: TimelineItem, anchorKey: string): boolean {
  const message = itemMessage(item);
  return message.id === anchorKey
    || message.sourceMessageId === anchorKey
    || (message.segments != null && `${message.id}-segment-0` === anchorKey);
}

/** User rows whose enriched render can collapse to nothing (empty system/CLI notices, hidden
 *  checklist notices, empty segment payloads, or compaction-summary user rows) are enriched
 *  synchronously instead of emitting a `parsePending` skeleton that later vanishes. */
function mayRenderEmptyUserRow(message: ChatMessage): boolean {
  if (message.isCompactSummary === true) return true;
  if (message.inboundKind === "system" || (message.inboundKind as string | undefined) === "cli") return true;
  if (message.fromContext === "checklist") return true;
  const hasAttachments = Boolean(message.attachments?.length);
  if (message.segments) {
    if (message.segments.length === 0 && !hasAttachments) return true;
    let hasVisibleContent = hasAttachments;
    for (const segment of message.segments) {
      if (segment.type === "frame" || segment.type === "unknown_frame") {
        const from = segment.type === "frame" ? segment.from : segment.attrs.from;
        if (from === "system" || from === "cli") return true;
        hasVisibleContent = true;
      } else if (segment.type === "attachment") {
        hasVisibleContent = true;
      } else if (segment.type === "text" && segment.text.trim()) {
        hasVisibleContent = true;
      } else if (segment.type === "paste" && segment.body.trim()) {
        hasVisibleContent = true;
      }
    }
    return !hasVisibleContent;
  }
  return !message.content.trim() && !hasAttachments;
}

/** Computes the timeline slice covering the mounted/visible viewport so mounted rows are always
 *  enriched synchronously instead of only the tail slice. */
export function priorityViewportRange(
  items: readonly TimelineItem[],
  options: {
    anchorKey?: string | null;
    startAnchorKey?: string | null;
    mountedRange?: ViewportEnrichRange | null;
    mountedStartKey?: string | null;
    mountedEndKey?: string | null;
    includeTail?: boolean;
    windowSize: number;
    viewportSize?: number;
  },
): ViewportEnrichRange {
  const len = items.length;
  if (len === 0) return { start: 0, end: 0 };
  const span = Math.max(1, options.viewportSize ?? CHAT_VIEWPORT_ENRICH_WINDOW);
  const tailStart = Math.max(0, len - span);
  const withTail = (range: ViewportEnrichRange): ViewportEnrichRange => (
    options.includeTail ? { start: Math.min(range.start, tailStart), end: len } : range
  );

  if (options.mountedRange != null) {
    const start = Math.max(0, Math.min(len, options.mountedRange.start));
    const end = Math.max(start, Math.min(len, options.mountedRange.end));
    if (end > start) return withTail({ start, end });
  }

  if (options.mountedStartKey != null || options.mountedEndKey != null) {
    const mountedStart = options.mountedStartKey != null
      ? items.findIndex((item) => matchesAnchor(item, options.mountedStartKey!))
      : -1;
    let mountedEnd = -1;
    if (options.mountedEndKey != null) {
      for (let index = len - 1; index >= 0; index -= 1) {
        if (matchesAnchor(items[index], options.mountedEndKey)) {
          mountedEnd = index + 1;
          break;
        }
      }
    }
    if (mountedStart >= 0 && mountedEnd > mountedStart) {
      return withTail({ start: mountedStart, end: mountedEnd });
    }
    if (mountedEnd > 0) {
      return withTail({ start: Math.max(0, mountedEnd - span), end: mountedEnd });
    }
    if (mountedStart >= 0) {
      return withTail({ start: mountedStart, end: Math.min(len, mountedStart + span) });
    }
  }

  if (options.anchorKey != null) {
    for (let index = len - 1; index >= 0; index -= 1) {
      if (matchesAnchor(items[index], options.anchorKey)) {
        const end = index + 1;
        return { start: Math.max(0, end - span), end };
      }
    }
  }
  if (options.startAnchorKey != null) {
    const startIndex = items.findIndex((item) => matchesAnchor(item, options.startAnchorKey!));
    if (startIndex >= 0) {
      return withTail({ start: startIndex, end: Math.min(len, startIndex + span) });
    }
  }
  return { start: tailStart, end: len };
}

/** Enriches visible viewport user messages synchronously while deferring off-screen history to
 *  lightweight `parsePending` placeholders that never expose raw `<domios>` markup. */
export function enrichTimelineViewportFirst(
  visible: readonly TimelineItem[],
  cache: EnrichmentCache,
  priorityRange: ViewportEnrichRange,
  priorityMessageIds?: ReadonlySet<string>,
): ViewportEnrichmentResult {
  const out: EnrichedChatEntry[] = [];
  const deferredIndices: number[] = [];
  const emittedAt = new Map<string, number>();
  let enrichedCount = 0;

  const append = (entry: EnrichedChatEntry): void => {
    const at = emittedAt.get(entry.msg.id);
    if (at === undefined) {
      emittedAt.set(entry.msg.id, out.length);
      out.push(entry);
      return;
    }
    const previous = out[at];
    if (previous.msg === entry.msg || (previous.msg.parsePending === entry.msg.parsePending && previous.msg.content === entry.msg.content)) return;
    out[at] = entry;
  };

  for (let index = 0; index < visible.length; index += 1) {
    const item = visible[index];
    const m = itemMessage(item);
    if (m.type === "system" && m.systemSubtype === "provider_handoff") continue;
    if (m.type !== "user") {
      append(cache.getItem ? cache.getItem(item, m) : { msg: m, item, origin: undefined });
      continue;
    }
    const cached = cache.get(m);
    if (cached) {
      for (const entry of cached) append(entry);
      continue;
    }
    const isPriority = (index >= priorityRange.start && index < priorityRange.end)
      || Boolean(priorityMessageIds?.has(m.id) || (m.correlationId && priorityMessageIds?.has(m.correlationId)));
    if (isPriority || mayRenderEmptyUserRow(m)) {
      const entries = enrichSingleUserItem(m, item);
      cache.set(m, entries);
      enrichedCount += 1;
      for (const entry of entries) append(entry);
      continue;
    }
    deferredIndices.push(index);
    const deferredId = m.segments ? `${m.id}-segment-0` : m.id;
    const deferredMsg: ChatMessage = {
      ...m,
      id: deferredId,
      sourceMessageId: m.sourceMessageId ?? m.id,
      content: "",
      segments: undefined,
      parsePending: true,
    };
    append({ msg: deferredMsg, item: { kind: "message", message: deferredMsg }, origin: undefined });
  }

  return {
    entries: out,
    deferredIndices,
    pendingCount: deferredIndices.length,
    enrichedCount,
  };
}

/** Enriches the next bounded chunk of off-screen history closest to the viewport into `cache`. */
export function enrichNextHistoryBatch(
  visible: readonly TimelineItem[],
  cache: EnrichmentCache,
  deferredIndices: readonly number[],
  batchSize = CHAT_HISTORY_ENRICH_BATCH,
  visibleWindowStart = 0,
): HistoryEnrichBatchResult {
  const limit = Math.max(1, batchSize);
  let remainingCount = deferredIndices.length;
  let enriched = 0;
  let affectsVisibleWindow = false;
  let splitOccurred = false;

  while (remainingCount > 0 && enriched < limit) {
    remainingCount -= 1;
    const index = deferredIndices[remainingCount];
    const item = visible[index];
    if (!item) continue;
    const m = itemMessage(item);
    if (m.type !== "user" || cache.has(m)) continue;
    const entries = enrichSingleUserItem(m, item);
    cache.set(m, entries);
    enriched += 1;
    if (index >= visibleWindowStart) affectsVisibleWindow = true;
    if (entries.length !== 1) splitOccurred = true;
  }

  return { enriched, remainingCount, affectsVisibleWindow, splitOccurred };
}

/** Schedules non-urgent background work off the critical open/render frame without sleeps. */
export function scheduleIdleWork(callback: () => void): () => void {
  let cancelled = false;
  const run = () => {
    if (!cancelled) callback();
  };
  if (typeof window !== "undefined") {
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, options?: { timeout: number }) => number;
      cancelIdleCallback?: (handle: number) => void;
    };
    if (typeof win.requestIdleCallback === "function") {
      const handle = win.requestIdleCallback(run, { timeout: 250 });
      return () => {
        cancelled = true;
        win.cancelIdleCallback?.(handle);
      };
    }
    if (typeof win.requestAnimationFrame === "function") {
      const handle = win.requestAnimationFrame(run);
      return () => {
        cancelled = true;
        win.cancelAnimationFrame?.(handle);
      };
    }
  }
  queueMicrotask(run);
  return () => {
    cancelled = true;
  };
}
