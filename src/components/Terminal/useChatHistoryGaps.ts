import { useCallback, useMemo, useRef, useState } from "react";
import type { ChatTimelineMarker, NormalizedChatMessage } from "@codeterm/chat-core";
import { conversationEntries, CHAT_PAGE_SIZE, earlierMessageLabel } from "./chatPagingModel";
import { readChatHistoryPage } from "./chatHistorySearch";
import type { EnrichedChatEntry } from "./chatEnrichment";

export interface ArchivedGapSlice {
  key: string;
  entries: EnrichedChatEntry[];
  hasOlder: boolean;
}

interface GapPage {
  rows: NormalizedChatMessage[];
  entries: EnrichedChatEntry[];
  cwd?: string | null;
  revealed: number;
  next: NormalizedChatMessage | null;
}

const EMPTY_PAGES = new Map<string, GapPage>();
const EMPTY_ROWS: NormalizedChatMessage[] = [];
const NO_IDS: ReadonlySet<string> = new Set();

type GapMarker = Extract<ChatTimelineMarker, { kind: "history_gap" }>;

interface GapStep {
  rows: NormalizedChatMessage[];
  next: NormalizedChatMessage | null;
  consumed: number;
}

const ARCHIVED_VISIT_CURSOR = "archived_visit";
const isRemoteSnapshotCursor = (cursor?: string | null) => cursor?.startsWith("remote_snapshot:") === true;

type PageLoader = (message: NormalizedChatMessage, signal: AbortSignal) => Promise<NormalizedChatMessage[] | null>;

export function isDeferredHistoryGap(message: NormalizedChatMessage): boolean {
  const marker = message.timelineMarker;
  return marker?.kind === "history_gap"
    && (marker.source === "backend_log" || marker.cursor === ARCHIVED_VISIT_CURSOR
      || isRemoteSnapshotCursor(marker.cursor));
}

async function fetchStep(loadPage: PageLoader, gap: NormalizedChatMessage, signal: AbortSignal): Promise<GapStep> {
  const rows = await readChatHistoryPage(signal, requestSignal => loadPage(gap, requestSignal));
  if (rows == null) throw new Error("Earlier messages did not load");
  const next = rows.find(row => row.timelineMarker?.kind === "history_gap") ?? null;
  const before = gap.timelineMarker;
  const after = next?.timelineMarker;
  const consumed = before?.kind === "history_gap" && after?.kind === "history_gap" ? gapProgress(before, after) : 0;
  return { rows, next, consumed };
}

/** Bytes an older page consumed; throws when the next gap does not move past the previous one. */
export function gapProgress(before: GapMarker, after: GapMarker): number {
  const beforeRemote = isRemoteSnapshotCursor(before.cursor);
  const afterRemote = isRemoteSnapshotCursor(after.cursor);
  if (beforeRemote || afterRemote) {
    if (!beforeRemote || !afterRemote || before.session_id !== after.session_id) return 0;
    if (after.before_offset >= before.before_offset) throw new Error("Older history cursor did not advance");
    return 0;
  }
  if (after.source === "backend_log") {
    if (before.source === "backend_log" && after.cursor === before.cursor) throw new Error("Older history cursor did not advance");
    return 0;
  }
  if (before.cursor === ARCHIVED_VISIT_CURSOR && after.cursor === ARCHIVED_VISIT_CURSOR
    && (after.session_id !== before.session_id || (before.before_offset === 0 && after.before_offset > 0))) {
    return 0;
  }
  if (after.before_offset >= before.before_offset) throw new Error("Older history cursor did not advance");
  return before.before_offset - after.before_offset;
}

export function useChatHistoryGaps(windowKey: string,
  loadPage?: PageLoader,
  cwd?: string | null,
  knownIds: () => ReadonlySet<string> = () => NO_IDS,
) {
  const [snapshot, setSnapshot] = useState({ key: windowKey, pages: new Map<string, GapPage>() });
  const pages = useMemo(() => {
    if (snapshot.key !== windowKey) return EMPTY_PAGES;
    if ([...snapshot.pages.values()].every(page => page.cwd === cwd)) return snapshot.pages;
    return new Map([...snapshot.pages].map(([id, page]) => [id, page.cwd === cwd
      ? page : { ...page, cwd, entries: conversationEntries(page.rows, undefined, cwd) }]));
  }, [snapshot, windowKey, cwd]);
  const loadedRows = useMemo(() => {
    if (pages.size === 0) return EMPTY_ROWS;
    const rows: NormalizedChatMessage[] = [];
    for (const page of pages.values()) rows.push(...page.rows);
    return rows;
  }, [pages]);
  const inFlight = useRef(new Map<string, AbortSignal>());
  const currentKey = useRef(windowKey);
  currentKey.current = windowKey;
  const label = useCallback((message: NormalizedChatMessage) => {
    const page = pages.get(message.id);
    if (page && (page.revealed < page.entries.length || page.next)) {
      return earlierMessageLabel(page.entries.length - page.revealed, page.next != null);
    }
  }, [pages]);
  const project = useCallback((
    entries: EnrichedChatEntry[],
    hiddenIds?: ReadonlySet<string>,
    placePending?: (slices: readonly ArchivedGapSlice[], baseEntries: readonly EnrichedChatEntry[]) => ReadonlyMap<string, EnrichedChatEntry[]>,
  ) => {
    if (pages.size === 0) return entries;
    const slices: ArchivedGapSlice[] = [];
    const baseEntries: EnrichedChatEntry[] = [];
    const filteredByGap = new Map<string, { entries: EnrichedChatEntry[]; hasOlder: boolean }>();
    for (const entry of entries) {
      const page = pages.get(entry.msg.id);
      if (!page) {
        baseEntries.push(entry);
        continue;
      }
      const hasOlder = page.revealed < page.entries.length || page.next != null;
      const visible = page.entries.slice(-page.revealed);
      const filtered = hiddenIds?.size ? visible.filter(item => !hiddenIds.has(item.msg.id)) : visible;
      filteredByGap.set(entry.msg.id, { entries: filtered, hasOlder });
      if (filtered.length > 0) slices.push({ key: entry.msg.id, entries: filtered, hasOlder });
    }
    if (filteredByGap.size === 0) return entries;
    const placedByGap = placePending && slices.length > 0 ? placePending(slices, baseEntries) : undefined;
    return entries.flatMap(entry => {
      const resolved = filteredByGap.get(entry.msg.id);
      if (!resolved) return [entry];
      const withPending = placedByGap?.get(entry.msg.id) ?? resolved.entries;
      return resolved.hasOlder ? [entry, ...withPending] : withPending;
    });
  }, [pages]);
  const load = async (message: NormalizedChatMessage, signal: AbortSignal): Promise<number> => {
    if (!loadPage || signal.aborted || inFlight.current.get(message.id) === signal) return 0;
    inFlight.current.set(message.id, signal);
    try {
      const previous = pages.get(message.id);
      let page: GapPage = previous ?? { rows: [], entries: [], revealed: 0, next: message };
      const startEntries = page.entries.length;
      const target = page.revealed + CHAT_PAGE_SIZE;
      let consumed = 0;
      let deferredRequests = 0;
      for (let request = 0; page.entries.length < target && page.next && request < 8 && consumed < 2 * 1024 * 1024; request++) {
        if (isDeferredHistoryGap(page.next)) {
          if (deferredRequests > 0 && page.entries.length > startEntries) break;
          deferredRequests++;
        }
        let step: GapStep;
        try {
          step = await fetchStep(loadPage, page.next, signal);
        } catch (error) {
          if (signal.aborted || currentKey.current !== windowKey) return 0;
          // Pages this load already fetched stay shown; only a failed first request surfaces.
          if (request === 0) throw error;
          break;
        }
        if (signal.aborted || currentKey.current !== windowKey) return 0;
        consumed += step.consumed;
        // A backend log may resend rows the live transcript or an earlier page already shows.
        const known = knownIds();
        const seen = new Set(page.rows.map(row => row.id));
        const fresh: NormalizedChatMessage[] = [];
        for (const row of step.rows) {
          if (row === step.next || known.has(row.id) || seen.has(row.id)) continue;
          seen.add(row.id);
          fresh.push(row);
        }
        const merged = [...fresh, ...page.rows];
        page = { rows: merged, cwd, entries: conversationEntries(merged, undefined, cwd), revealed: page.revealed, next: step.next };
      }
      if (signal.aborted || currentKey.current !== windowKey) return 0;
      const revealed = Math.min(target, page.entries.length);
      setSnapshot(current => ({ key: windowKey, pages: new Map(current.key === windowKey ? current.pages : [])
        .set(message.id, { ...page, revealed }) }));
      return revealed - page.revealed;
    } finally {
      if (inFlight.current.get(message.id) === signal) inFlight.current.delete(message.id);
    }
  };
  return { project, label, load, loadedRows };
}
