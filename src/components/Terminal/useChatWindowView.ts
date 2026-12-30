import { isDeferredHistoryGap, useChatHistoryGaps, type ArchivedGapSlice } from "./useChatHistoryGaps";
import { mergeAccountNoticeRows } from "./accountNoticeRows";
import { useContextCompaction } from "./useContextCompaction";
import { projectCompactionRows } from "./contextCompactionModel";
import { useLatestCallback } from "../../hooks/useLatestCallback";
import { type MutableRefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useChatHeldState } from "../../hooks/useChatHeldState";
import { bindChatStateWindow, ChatStateWriter, recordChatLogicalState, recordChatStateWrite } from "../../lib/chatStateJournal";
import { t } from "../../i18n";
import {
  assignArchivedPendingSends,
  lastSessionResetIndex,
  captureSendEchoBoundary,
  keepShownRowIds,
  pendingSendPosition,
  projectContextEpochs,
  projectTranscript,
  reconcileArchivedSends,
  reduceToolEvents,
  sendRow,
  stabilizeTimelineItems,
  timestampMs,
  SOURCE_END,
  transcriptBackfillCursor,
  transcriptCommittedEnd,
  transcriptHole,
  transcriptOffsetKind,
  transcriptRows,
  transcriptSourceRows,
  type NormalizedChatMessage,
  type SendEcho,
  type TimelineItem,
  type TranscriptState,
  type TranscriptAuthority,
  type TranscriptOrder,
} from "@codeterm/chat-core";
import { createEnrichmentCache, type EnrichmentCache } from "./chatEnrichment";
import {
  CHAT_HISTORY_ENRICH_BATCH,
  enrichNextHistoryBatch,
  enrichTimelineViewportFirst,
  priorityViewportRange,
  scheduleIdleWork,
  sameViewportEnrichKeys,
  viewportNeedsProjection,
  type MountedEnrichRange,
  type ProjectedViewport,
  type ViewportEnrichKeys,
} from "./chatViewportEnrichment";
import { getPersistedChatScrollState } from "./chatViewport";
import { initialChatScrollAnchor } from "./chatScrollMemory";
import { chatWindowRows } from "./chatWindowRowsModel";
import { CHAT_INITIAL_FILL_SIZE, CHAT_PAGE_SIZE, CHAT_READING_SIZE, conversationEntries, earlierMessageLabel, historyProgressLabel, newerMessageLabel,
  revealEarlierMessages, revealNewerMessages, rowsBesideHole, timelineSourceIds } from "./chatPagingModel";
import {
  addChatSend,
  readChatSendDismissalMarkers,
  recordChatSendEchoes,
  requestChatSendDismissalMarkers,
  updateChatSendContent,
  useChatSendSnapshot,
} from "./chatSendStore";
import {
  chatSendDismissalIdentity,
  chatSendDismissalMatchedRowKeys,
  type ChatSendDismissalMarker,
} from "./chatSendDurableModel";
import {
  chatWindowAnchorIdentity,
  chatMessageAnchor,
  chatWindowProjection,
  chatWindowRange,
  resolveChatWindowAnchors,
  timelineItemKey,
  type ChatWindowAnchorIdentity,
} from "./chatWindow";
import { findRawAnchorIndex, projectBoundedChatWindow } from "./chatTailWindowModel";
import { deliveryProjectionSends, sendForRow, visibleDeliveryRows, type DeliverySend } from "./chatDeliveryModel";
import { createDeliveryProjectionMemory, outsideSliceSendIds, queuedDeliveryIds, stableDeliveryEntries, type DeliveryProjectionMemory } from "./chatDeliveryProjection";
import { useChatSendDismissals } from "./useChatSendDismissals";
import { cancelChatStartPaintTiming, paintChatStartTiming } from "./chatStartTiming";
import { chatScrollDiagnostic } from "./chatScrollDiagnostic";
import { releaseTranscriptReading, setTranscriptAnchor, trimTranscriptReading } from "./transcriptStore";
import { CHAT_HISTORY_PAGE_BYTES, INITIAL_FILL_BYTES, INITIAL_FILL_PAGES, NEWER_STEP_PAGES, readChatHistoryPage, readOlderChatStep, type OlderChatPage } from "./chatHistorySearch";
import { useVisibleChatTools } from "./useVisibleChatTools";
import { ChoiceTranscriptInputs } from "./choiceTranscriptInputs";

type ViewOverflowState = "overflows" | "short" | "unknown";

function measureViewOverflow(scrollRef?: MutableRefObject<HTMLDivElement | null>): ViewOverflowState {
  const el = scrollRef?.current;
  if (!el || el.clientHeight <= 0) return "unknown";
  return el.scrollHeight > el.clientHeight + 1 ? "overflows" : "short";
}

/** Viewport projection over the committed transcript and the tab's sends: window anchor
 *  and enriched rows. It reads both stores and never keeps a copy of either. */
export function useChatWindowView({
  tabId,
  cwd,
  agentSessionId = null,
  windowKey,
  transcript,
  attachedAuthority = null,
  attachmentGeneration = 0,
  historyRevision = 0,
  historyReady = true,
  localAttempt,
  anchorKey,
  followTailRef,
  scrollRef,
  loadOlderPage,
  loadHistoryPage,
  queueSendsBehindTurn = false,
  activeTurnFlowId = null,
  turnRunning = queueSendsBehindTurn,
  hostRows,
  transcriptOrder,
  liveToolsScope = null,
  mountedRangeKeysRef,
}: {
  tabId: string;
  cwd?: string | null;
  queueSendsBehindTurn?: boolean;
  activeTurnFlowId?: string | null;
  turnRunning?: boolean;
  hostRows?:readonly NormalizedChatMessage[];
  transcriptOrder?: TranscriptOrder;
  liveToolsScope?: string | null;
  mountedRangeKeysRef?: MutableRefObject<MountedEnrichRange | null>;
  agentSessionId?: string | null;
  windowKey: string;
  transcript: TranscriptState;
  attachedAuthority?: TranscriptAuthority | null;
  attachmentGeneration?: number;
  historyRevision?: number;
  historyReady?: boolean;
  localAttempt?: DeliverySend["localAttempt"];
  anchorKey: string | null;
  followTailRef: MutableRefObject<boolean>;
  scrollRef?: MutableRefObject<HTMLDivElement | null>;
  loadOlderPage: (beforeOffset: number, maxBytes: number, signal: AbortSignal) => Promise<OlderChatPage | null>;
  loadHistoryPage?: (message: NormalizedChatMessage, signal: AbortSignal) => Promise<NormalizedChatMessage[] | null>;
}) {
  const { sends, hydration, dismissalRevision, hostStatuses } = useChatSendSnapshot(tabId);
  bindChatStateWindow(windowKey, tabId);
  useChatSendDismissals(tabId);
  const [backfillLoading, setBackfillLoading] = useChatHeldState(false, ChatStateWriter.Fill);
  const [initialFillActive, setInitialFillActive] = useChatHeldState(false, ChatStateWriter.Fill);
  const [initialFillExhausted, setInitialFillExhausted] = useChatHeldState(false, ChatStateWriter.Fill);
  const initialFillActiveRef = useRef(false);
  const [initialFillTick, setInitialFillTick] = useState(0);
  const pagingLifetimeRef = useRef<AbortController | null>(null);
  const backfillInFlightRef = useRef<AbortSignal | null>(null);
  const [pendingReveal, setPendingReveal] = useChatHeldState<AbortSignal | null>(null, ChatStateWriter.Reveal);
  const [readingSize, setReadingSize] = useState({ key: windowKey, size: CHAT_PAGE_SIZE });
  const windowSize = readingSize.key === windowKey ? readingSize.size : CHAT_PAGE_SIZE;
  const setWindowSize = (size: number) => setReadingSize(previous => {
    const changed = previous.key !== windowKey || previous.size !== size;
    recordChatStateWrite(tabId, ChatStateWriter.WindowSize, changed, size);
    return changed ? { key: windowKey, size } : previous;
  });
  const initialFillRef = useRef({ started: false, pages: 0, bytes: 0 });
  // Attach steps rerun the reset below; a repeated reset must not render the chat again.
  const [backfillNotice, setBackfillNotice] = useChatHeldState<"exhausted" | "lost" | "limit" | "resting" | "interrupted" | "stalled_cursor" | null>(null, ChatStateWriter.Fill);
  const [pendingNewer, setPendingNewer] = useChatHeldState<AbortSignal | null>(null, ChatStateWriter.Reveal);
  const [newerInterrupted, setNewerInterrupted] = useChatHeldState(false, ChatStateWriter.Reveal);

  useLayoutEffect(() => {
    initialFillActiveRef.current = false;
    setInitialFillActive(false);
    setInitialFillExhausted(false);
    setBackfillLoading(false);
    setBackfillNotice(null);
    setPendingReveal(null);
    setPendingNewer(null);
    setNewerInterrupted(false);
    initialFillRef.current = { started: false, pages: 0, bytes: 0 };
    if (!historyReady) return;
    const lifetime = new AbortController();
    pagingLifetimeRef.current = lifetime;
    return () => {
      lifetime.abort();
      pagingLifetimeRef.current = null;
      backfillInFlightRef.current = null;
    };
  }, [attachmentGeneration, historyReady, windowKey]);

  const updateWindowAnchor = useLatestCallback((next: string | null) => {
    setTranscriptAnchor(windowKey, next);
  }, [windowKey]);

  const committedRows = useMemo(() => transcriptRows(transcript, transcriptOrder), [transcript, transcriptOrder]);
  const compaction = useContextCompaction(tabId, agentSessionId ?? transcript.authority?.sourceSessionId ?? null, committedRows);
  const resetCutoffMs = useMemo(() => {
    const index = lastSessionResetIndex(committedRows);
    return index >= 0 ? timestampMs(committedRows[index]?.timestamp) : null;
  }, [committedRows]);
  const deliveryMemory = useRef<DeliveryProjectionMemory>(createDeliveryProjectionMemory(windowKey));
  if (deliveryMemory.current.key !== windowKey) deliveryMemory.current = createDeliveryProjectionMemory(windowKey);
  const prevLiveSendsRef = useRef<{
    windowKey: string;
    sends: typeof sends;
    resetCutoffMs: number | null;
    hostStatuses: typeof hostStatuses;
    queuedKey: string;
    deliveredAtKey: string;
    activeTurnFlowId: string | null;
    turnRunning: boolean;
    result: ReturnType<typeof deliveryProjectionSends>;
  } | null>(null);
  const liveSends = useMemo(() => {
    const queued = queuedDeliveryIds(sends, queueSendsBehindTurn, deliveryMemory.current, undefined, hostStatuses, committedRows);
    const queuedKey = queued.size === 0 ? "" : [...queued].sort().join("\0");
    const deliveredAt = deliveryMemory.current.deliveredAt;
    const deliveredAtKey = deliveredAt.size === 0 ? "" : [...deliveredAt.entries()].map(([k, v]) => `${k}=${v}`).sort().join("\0");
    const prev = prevLiveSendsRef.current;
    if (
      prev
      && prev.windowKey === windowKey
      && prev.sends === sends
      && prev.resetCutoffMs === resetCutoffMs
      && prev.hostStatuses === hostStatuses
      && prev.queuedKey === queuedKey
      && prev.deliveredAtKey === deliveredAtKey
      && prev.activeTurnFlowId === activeTurnFlowId && prev.turnRunning === turnRunning
    ) {
      return prev.result;
    }
    const sourceSessionId = transcript.authority?.sourceSessionId;
    const currentTurn = turnRunning && sourceSessionId && activeTurnFlowId ? { sourceSessionId, toolFlowId: activeTurnFlowId } : null;
    const result = deliveryProjectionSends(sends, resetCutoffMs, queued, deliveredAt, hostStatuses, currentTurn);
    prevLiveSendsRef.current = { windowKey, sends, resetCutoffMs, hostStatuses, queuedKey, deliveredAtKey, activeTurnFlowId, turnRunning, result };
    return result;
  }, [sends, resetCutoffMs, queueSendsBehindTurn, turnRunning, activeTurnFlowId, transcript.authority, windowKey, hostStatuses, committedRows]);
  const projection = useMemo(() => projectTranscript(transcript, liveSends, transcriptOrder), [transcript, liveSends, transcriptOrder]);
  const compactDismissals = useMemo(() => hydration === "ready"
    ? readChatSendDismissalMarkers(tabId, projection.rows)
    : EMPTY_DISMISSALS, [dismissalRevision, hydration, projection.rows, tabId]);
  useEffect(() => {
    if (hydration === "ready") requestChatSendDismissalMarkers(tabId, projection.rows);
  }, [hydration, projection.rows, tabId]);
  const allMessages = useMemo(() => {
    const visible = hydration === "ready"
      ? visibleDeliveryRows(projection.rows, sends, projection.echoes)
      : projection.rows;
    const rows=projectContextEpochs(projectCompactionRows(hydration === "ready"
      ? hideCompactedDismissals(visible, sends, projection.echoes, compactDismissals)
      : visible, compaction.history));
    return hostRows?.length ? mergeAccountNoticeRows(rows,hostRows):rows;
  }, [compactDismissals, hydration, projection, sends, compaction.history,hostRows]);
  const choiceSelector = useRef(new ChoiceTranscriptInputs());
  useMemo(() => {
    choiceSelector.current.project(allMessages, transcript, [compactDismissals, hydration, sends, liveSends, compaction.history, hostRows]);
  }, [allMessages, transcript, compactDismissals, hydration, sends, liveSends, compaction.history, hostRows]);

  // Both layers reuse prior objects for unchanged messages so MessageBubble
  // memo keeps skipping untouched bubbles on every streamed chunk.
  const enrichmentCacheRef = useRef<EnrichmentCache>(createEnrichmentCache());
  const [historyEnrichRevision, setHistoryEnrichRevision] = useState(0);
  // Built only when an older page arrives, never on the stream path.
  const transcriptIds = useLatestCallback(() => new Set(allMessages.map(row => row.id)), [windowKey]);
  const gaps = useChatHistoryGaps(JSON.stringify([windowKey, historyRevision]), loadHistoryPage, cwd, transcriptIds);
  const archivedEchoes = useMemo(() => (
    gaps.loadedRows.length > 0 && liveSends.length > 0
      ? reconcileArchivedSends(liveSends, gaps.loadedRows, projection.echoes)
      : EMPTY_ECHOES
  ), [gaps.loadedRows, liveSends, projection.echoes]);
  const allEchoes = useMemo(() => {
    if (archivedEchoes.size === 0) return projection.echoes;
    const merged = new Map(projection.echoes);
    for (const [id, echo] of archivedEchoes) if (!merged.has(id)) merged.set(id, echo);
    return merged;
  }, [archivedEchoes, projection.echoes]);
  const archivedDismissals = useMemo(() => hydration === "ready" && gaps.loadedRows.length > 0
    ? readChatSendDismissalMarkers(tabId, gaps.loadedRows)
    : EMPTY_DISMISSALS, [dismissalRevision, gaps.loadedRows, hydration, tabId]);
  useEffect(() => {
    if (hydration === "ready" && gaps.loadedRows.length > 0) requestChatSendDismissalMarkers(tabId, gaps.loadedRows);
  }, [gaps.loadedRows, hydration, tabId]);
  const hiddenArchivedIds = useMemo(() => {
    if (hydration !== "ready" || gaps.loadedRows.length === 0) return undefined;
    if (!sends.some((send) => send.dismissed) && archivedDismissals.length === 0) return undefined;
    const visible = hideCompactedDismissals(
      visibleDeliveryRows(gaps.loadedRows, sends, allEchoes),
      sends,
      allEchoes,
      archivedDismissals,
    );
    if (visible.length === gaps.loadedRows.length) return undefined;
    const kept = new Set(visible.map((row) => row.id));
    return new Set(gaps.loadedRows.filter((row) => !kept.has(row.id)).map((row) => row.id));
  }, [allEchoes, archivedDismissals, gaps.loadedRows, hydration, sends]);
  useLayoutEffect(() => {
    if (hydration !== "ready") return;
    recordChatSendEchoes(tabId, allEchoes);
  }, [allEchoes, hydration, tabId]);
  const placeArchivedPending = useMemo(() => {
    if (projection.outside.size === 0 || liveSends.length === 0) return undefined;
    const unresolved = liveSends.filter((send) =>
      projection.outside.has(send.id) && !allEchoes.has(send.id) && !send.dismissed
      && (send.delivered !== true || send.unconfirmed === true),
    );
    if (unresolved.length === 0) return undefined;
    return (slices: readonly ArchivedGapSlice[], baseEntries: readonly ReturnType<typeof conversationEntries>[number][]) => {
      const placedByGap = new Map<string, ReturnType<typeof conversationEntries>>();
      const sliceInputs = slices.map((slice) => ({
        key: slice.key,
        rows: slice.entries.map((item) => item.msg),
      }));
      const assignments = assignArchivedPendingSends(
        unresolved,
        sliceInputs,
        projection.outside,
        allEchoes,
        baseEntries.map((item) => item.msg),
      );
      if (assignments.size === 0) return placedByGap;
      for (const slice of slices) {
        const slicePlacements = assignments.get(slice.key);
        if (!slicePlacements?.length) continue;
        const sendEntries = conversationEntries(slicePlacements.map((p) => sendRow(p.send)), undefined, cwd);
        const entryById = new Map(sendEntries.map((entry) => [entry.msg.id, entry]));
        const byVisit = new Map<string, { start: number; end: number; sends: typeof slicePlacements }>();
        for (const placement of slicePlacements) {
          if (!entryById.has(placement.send.id)) continue;
          const vKey = `${placement.visitStart}:${placement.visitEnd}`;
          const group = byVisit.get(vKey) ?? { start: placement.visitStart, end: placement.visitEnd, sends: [] };
          group.sends.push(placement);
          byVisit.set(vKey, group);
        }
        const visits = [...byVisit.values()].sort((a, b) => a.start - b.start);
        const result: ReturnType<typeof conversationEntries> = [];
        let cursor = 0;
        for (const visit of visits) {
          if (visit.start > cursor) result.push(...slice.entries.slice(cursor, visit.start));
          const visitEntries = slice.entries.slice(visit.start, visit.end);
          const visitRows = visitEntries.map((item) => item.msg);
          const ordered = visit.sends
            .map((p) => p.send)
            .sort((a, b) => (a.flowAtMs ?? a.sentAtMs) - (b.flowAtMs ?? b.sentAtMs));
          for (const send of ordered) {
            const entry = entryById.get(send.id)!;
            const pos = pendingSendPosition(visitRows, send);
            visitRows.splice(pos, 0, entry.msg);
            visitEntries.splice(pos, 0, entry);
          }
          result.push(...visitEntries);
          cursor = visit.end;
        }
        if (cursor < slice.entries.length) result.push(...slice.entries.slice(cursor));
        placedByGap.set(slice.key, result);
      }
      return placedByGap;
    };
  }, [allEchoes, cwd, liveSends, projection.outside]);
  // Far from the tail, the newer pages in between are back on disk: the window shows only the rows on the reader's side.
  const hole = transcriptHole(transcript);
  const followTailNow = followTailRef.current;
  const renderedFollowTailRef = useRef(followTailNow);
  renderedFollowTailRef.current = followTailNow;
  const readableMessages = useMemo(() => hole ? rowsBesideHole(allMessages, hole, followTailNow) : allMessages,
    [allMessages, followTailNow, hole]);
  const visibleMessages = useVisibleChatTools(readableMessages, liveToolsScope);
  const reducedTimelineRef = useRef<TimelineItem[] | undefined>(undefined);
  const committedProjectionRef = useRef<(ProjectedViewport & { windowKey: string }) | null>(null);
  const [viewportProjection, setViewportProjection] = useState<{
    revision: number; keys: ViewportEnrichKeys | null; basis: ProjectedViewport | null;
  }>({ revision: 0, keys: null, basis: null });
  const committedStartRef = useRef<ChatWindowAnchorIdentity | null>(null);
  const anchorIdentityRef = useRef<ChatWindowAnchorIdentity | null>(null);
  const startWindowKeyRef = useRef(windowKey);
  if (startWindowKeyRef.current !== windowKey) {
    startWindowKeyRef.current = windowKey;
    committedStartRef.current = null;
    anchorIdentityRef.current = null;
    reducedTimelineRef.current = undefined;
  }
  const priorityMessageIds = useMemo(() => {
    const ids = new Set<string>();
    for (const send of liveSends) {
      ids.add(send.id);
      if (send.correlationId) ids.add(send.correlationId);
      if (send.runtimeSourceItemId) ids.add(send.runtimeSourceItemId);
      const observed = allEchoes.get(send.id);
      if (observed?.rowId) ids.add(observed.rowId);
      const record = send.matchedRow?.source.record;
      if (record?.kind === "structured") ids.add(record.item_id);
    }
    return ids;
  }, [liveSends, allEchoes]);
  const mountedRange = mountedRangeKeysRef?.current?.key === windowKey ? mountedRangeKeysRef.current : null;
  const persistedAnchor = mountedRange == null && !followTailRef.current
    ? initialChatScrollAnchor(getPersistedChatScrollState(windowKey)).anchor
    : null;
  const requestedEndKey = followTailNow ? null : (anchorKey ?? anchorIdentityRef.current?.sourceId ?? null);
  const requestedStartKey = followTailNow ? null : (committedStartRef.current?.sourceId ?? null);
  const mountedStartKey = mountedRange?.startKey ?? persistedAnchor?.key ?? null;
  const mountedEndKey = mountedRange?.endKey ?? null;
  const mountedAtTail = Boolean(mountedRange?.atTail);
  const includeTail = followTailNow || mountedAtTail;
  // Viewport reads move the mounted range often; the projection reads its keys live and re-runs for a move only
  // when that move reaches a row the committed projection left deferred. One request per keys and projection.
  const viewportKeys: ViewportEnrichKeys = { startKey: mountedStartKey, endKey: mountedEndKey, atTail: mountedAtTail };
  const committedProjection = committedProjectionRef.current?.windowKey === windowKey ? committedProjectionRef.current : null;
  const projectionRequested = viewportProjection.basis === committedProjection
    && viewportProjection.keys != null && sameViewportEnrichKeys(viewportProjection.keys, viewportKeys);
  if (!projectionRequested && viewportNeedsProjection(committedProjection, viewportKeys, (items) => priorityViewportRange(items, {
    anchorKey: requestedEndKey, startAnchorKey: requestedStartKey, mountedStartKey, mountedEndKey, includeTail, windowSize,
  }))) {
    setViewportProjection({ revision: viewportProjection.revision + 1, keys: viewportKeys, basis: committedProjection });
  }
  const bounded = useMemo(() => {
    const result = projectBoundedChatWindow({
      messages: visibleMessages,
      windowSize,
      followTail: followTailNow,
      anchorKey,
      startIdentity: committedStartRef.current,
      endIdentity: anchorIdentityRef.current,
      projectSlice: (rawSlice, includesLeadingGap, sliceStart, sliceEnd) => {
        const reduced = stabilizeTimelineItems(
          reducedTimelineRef.current,
          keepShownRowIds(reducedTimelineRef.current, reduceToolEvents(rawSlice, cwd, liveToolsScope !== null)),
        );
        const priority = priorityViewportRange(reduced, {
          anchorKey: requestedEndKey,
          startAnchorKey: requestedStartKey,
          mountedStartKey,
          mountedEndKey,
          includeTail,
          windowSize,
        });
        const enrichment = enrichTimelineViewportFirst(
          reduced,
          enrichmentCacheRef.current,
          { start: priority.start, end: priority.end },
          priorityMessageIds,
        );
        const sliceOutside = outsideSliceSendIds(
          visibleMessages,
          sliceStart,
          sliceEnd,
          liveSends,
          allEchoes,
          deliveryMemory.current,
          projection.outside,
        );
        const base = stableDeliveryEntries(
          chatWindowRows(enrichment.entries),
          liveSends,
          allEchoes,
          deliveryMemory.current,
          sliceOutside,
        );
        const withGaps = gaps.project(base, hiddenArchivedIds, placeArchivedPending);
        const gap = includesLeadingGap && withGaps[0]?.msg.timelineMarker?.kind === "history_gap"
          ? withGaps[0].msg
          : null;
        return {
          entries: gap ? withGaps.slice(1) : withGaps,
          leadingGap: gap,
          reduced,
          deferredIndices: enrichment.deferredIndices,
          baseEntries: base,
        };
      },
    });
    reducedTimelineRef.current = result.projection.reduced;
    return { ...result, viewportKeys };
  }, [
    visibleMessages,
    windowSize,
    followTailNow,
    anchorKey,
    requestedEndKey,
    requestedStartKey,
    viewportProjection.revision,
    cwd,
    liveToolsScope,
    priorityMessageIds,
    historyEnrichRevision,
    liveSends,
    allEchoes,
    projection.outside,
    gaps.project,
    hiddenArchivedIds,
    placeArchivedPending,
    windowKey,
  ]);
  useLayoutEffect(() => {
    committedProjectionRef.current = { windowKey, keys: bounded.viewportKeys, items: bounded.projection.reduced,
      deferredIndices: bounded.projection.deferredIndices };
  }, [bounded, windowKey]);
  const reducedTimeline = bounded.projection.reduced;
  const baseEntries = bounded.projection.baseEntries;
  const documentAttachmentNames = useMemo(() => new Map(
    baseEntries.flatMap(({ msg }) => msg.attachmentNames ? [[msg.sourceMessageId ?? msg.id, msg.attachmentNames] as const] : []),
  ), [baseEntries]);
  const leadingGap = bounded.leadingGap;
  const allEntries = bounded.projection.entries;
  const timelineRef = useRef<TimelineItem[] | undefined>(undefined);
  const allTimelineItems = useMemo(() => {
    const stabilized = stabilizeTimelineItems(timelineRef.current, allEntries.map(entry => entry.item));
    timelineRef.current = stabilized;
    return stabilized;
  }, [allEntries]);

  // Keeps the top of a detached tail-reaching reading window fixed so arrivals render immediately
  // without evicting rows above the reader; deep-history pages still use an explicit end anchor.
  const { endAnchorKey: loadedAnchorKey, startAnchorKey } = resolveChatWindowAnchors({
    items: allTimelineItems,
    anchorKey,
    followTail: followTailRef.current,
    startIdentity: committedStartRef.current,
    endIdentity: anchorIdentityRef.current,
  });
  const anchorIdentity = useMemo(
    () => chatWindowAnchorIdentity(allTimelineItems, loadedAnchorKey),
    [allTimelineItems, loadedAnchorKey],
  );
  anchorIdentityRef.current = anchorIdentity;

  const windowRange = useMemo(
    () => chatWindowRange(allTimelineItems, loadedAnchorKey, windowSize, startAnchorKey),
    [allTimelineItems, loadedAnchorKey, startAnchorKey, windowSize],
  );

  const idleEnrichRef = useRef<{
    reducedTimeline: typeof reducedTimeline;
    remaining: number[];
    windowStart: number;
  }>({ reducedTimeline, remaining: [], windowStart: windowRange.start });
  const cancelIdleEnrichRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    const deferred = bounded.projection.deferredIndices;
    idleEnrichRef.current = {
      reducedTimeline,
      remaining: deferred.slice(),
      windowStart: windowRange.start,
    };
    if (deferred.length === 0) {
      cancelIdleEnrichRef.current?.();
      cancelIdleEnrichRef.current = null;
      return;
    }
    if (cancelIdleEnrichRef.current !== null) return;
    const step = () => {
      cancelIdleEnrichRef.current = null;
      const current = idleEnrichRef.current;
      if (current.remaining.length === 0) return;
      const result = enrichNextHistoryBatch(
        current.reducedTimeline,
        enrichmentCacheRef.current,
        current.remaining,
        CHAT_HISTORY_ENRICH_BATCH,
        current.windowStart,
      );
      current.remaining = current.remaining.slice(0, result.remainingCount);
      if (result.affectsVisibleWindow || result.splitOccurred) {
        setHistoryEnrichRevision((prev) => prev + 1);
        return;
      }
      if (current.remaining.length > 0) {
        cancelIdleEnrichRef.current = scheduleIdleWork(step);
      }
    };
    cancelIdleEnrichRef.current = scheduleIdleWork(step);
  }, [reducedTimeline, bounded.projection.deferredIndices, windowRange.start]);
  useEffect(() => () => {
    cancelIdleEnrichRef.current?.();
    cancelIdleEnrichRef.current = null;
  }, []);

  useLayoutEffect(() => {
    const first = allTimelineItems[windowRange.start];
    if (followTailRef.current) {
      committedStartRef.current = first ? chatWindowAnchorIdentity(allTimelineItems, timelineItemKey(first)) : null;
      return;
    }
    if (loadedAnchorKey == null) {
      const resolvedStart = startAnchorKey ?? (first ? timelineItemKey(first) : null);
      committedStartRef.current = resolvedStart ? chatWindowAnchorIdentity(allTimelineItems, resolvedStart) : null;
    }
  }, [allTimelineItems, followTailRef, loadedAnchorKey, startAnchorKey, windowRange.start]);

  const windowProjection = useMemo(
    () => chatWindowProjection(allTimelineItems, loadedAnchorKey, windowSize, startAnchorKey),
    [allTimelineItems, loadedAnchorKey, startAnchorKey, windowSize],
  );
  const diagnosticTail = allTimelineItems.length > 0 ? timelineItemKey(allTimelineItems[allTimelineItems.length - 1]) : null;
  useLayoutEffect(() => {
    chatScrollDiagnostic(windowKey, "window", { anchorKey, loadedAnchorKey, newerCount: windowProjection.newerCount,
      followTail: followTailRef.current, tail: diagnosticTail });
  }, [anchorKey, loadedAnchorKey, windowProjection.newerCount, diagnosticTail, followTailRef, windowKey]);
  const enrichedMessages = useMemo(() => {
    const byId = new Map(allEntries.map(entry => [entry.msg.id, entry]));
    return windowProjection.items.map(item => byId.get(timelineItemKey(item))!);
  }, [allEntries, windowProjection]);

  useLayoutEffect(() => {
    if (enrichedMessages.length === 0) return;
    paintChatStartTiming(tabId);
  });

  useLayoutEffect(() => () => cancelChatStartPaintTiming(tabId), [tabId]);

  const hasUnprojectedOlder = bounded.unprojectedOlderCount > 0;
  const hiddenMessageCount = windowRange.start;
  const newerMessageCount = windowProjection.newerCount;
  const hasHiddenOlder = hiddenMessageCount > 0 || hasUnprojectedOlder;
  const unloadedNewerCount = bounded.unprojectedNewerCount + (hole ? 1 : 0);
  const hasNewerMessages = newerMessageCount > 0 || unloadedNewerCount > 0;
  useLayoutEffect(() => {
    recordChatLogicalState(tabId, followTailRef.current, hasNewerMessages, hole != null);
  });
  const backfillCursor = transcriptBackfillCursor(transcript);
  const canReadServer = backfillCursor != null && backfillCursor > 0;
  const canBackfillOlder = canReadServer || leadingGap != null;
  const olderMessageLabel = backfillNotice === "limit" ? t("Nothing to show in this part. Keep looking")
    : backfillNotice === "interrupted" || backfillNotice === "stalled_cursor" ? t("Earlier messages did not load. Try again, or go to the newest message and scroll up from there")
    : earlierMessageLabel(hiddenMessageCount, canBackfillOlder || hasUnprojectedOlder);
  const olderProgressLabel = historyProgressLabel(
    !initialFillActive && transcriptOffsetKind(transcript) === "bytes" && backfillCursor !== SOURCE_END ? backfillCursor : null,
    !backfillLoading && pendingReveal != null);
  const newerLabel = hole && newerInterrupted ? t("The next messages did not load. Go to the newest")
    : newerMessageLabel(newerMessageCount, unloadedNewerCount > 0);

  // Keeps the memory of a long read around the rows on screen; the side the reader left goes back to disk.
  const trimAround = (anchor: string | null, size: number, side: "newer" | "older") => {
    const range = chatWindowRange(allTimelineItems, anchor, size, anchor == null ? committedStartRef.current?.sourceId : null);
    trimTranscriptReading(windowKey, timelineSourceIds(allTimelineItems.slice(range.start, range.end)), side);
  };

  const revealOlder = useLatestCallback(() => {
    const next = revealEarlierMessages(
      allTimelineItems,
      loadedAnchorKey,
      windowSize,
      startAnchorKey,
      unloadedNewerCount,
    );
    const nextStart = Math.max(0, windowRange.start - next.count);
    const first = allTimelineItems[nextStart];
    committedStartRef.current = next.anchor == null && first
      ? chatWindowAnchorIdentity(allTimelineItems, timelineItemKey(first))
      : null;
    setWindowSize(next.size);
    updateWindowAnchor(next.anchor);
    trimAround(next.anchor, next.size, "newer");
  }, [allTimelineItems, unloadedNewerCount, loadedAnchorKey, startAnchorKey, windowRange.start, windowSize, updateWindowAnchor]);

  /** Rows between the top of the window and the first row on screen; a reader this far down no longer waits for older ones. */
  const readerAway = useLatestCallback(() => {
    if (followTailRef.current) return true;
    const mounted = mountedRangeKeysRef?.current;
    if (mounted?.key !== windowKey || mounted.startKey == null) return false;
    const at = allTimelineItems.findIndex(item => timelineSourceIds([item]).has(mounted.startKey!));
    return at - windowRange.start > CHAT_PAGE_SIZE;
  }, [allTimelineItems, followTailRef, mountedRangeKeysRef, windowKey, windowRange.start]);

  const initialFillBudget = () => {
    const fill = initialFillRef.current;
    return {
      pages: Math.max(0, INITIAL_FILL_PAGES - fill.pages),
      bytes: Math.max(0, INITIAL_FILL_BYTES - fill.bytes),
      exhausted: fill.pages >= INITIAL_FILL_PAGES || fill.bytes >= INITIAL_FILL_BYTES,
    };
  };

  /** One step older, or false when there is nothing to start. A `fill` only completes the viewport behind a reader
   *  who still follows the newest message, bounded by the 8 MB initial-fill budget. */
  const loadOlder = useLatestCallback((fill = false): Promise<void> | false => {
    const signal = pagingLifetimeRef.current?.signal;
    const loaded = allTimelineItems.length + bounded.unprojectedOlderCount;
    if (!signal || backfillInFlightRef.current) return false;
    const overflow = fill ? measureViewOverflow(scrollRef) : "unknown";
    if (fill) {
      if (overflow === "overflows") return false;
      if (!canReadServer && leadingGap && isDeferredHistoryGap(leadingGap)) return false;
      if (overflow === "short") {
        if (hiddenMessageCount > 0 && windowSize < CHAT_READING_SIZE) {
          setWindowSize(Math.min(CHAT_READING_SIZE, windowSize + CHAT_PAGE_SIZE));
          return Promise.resolve();
        }
        if (initialFillBudget().exhausted) {
          setInitialFillExhausted(true);
          return false;
        }
      } else if (initialFillRef.current.started || loaded >= CHAT_INITIAL_FILL_SIZE) {
        return false;
      }
    } else {
      followTailRef.current = false;
    }
    if (hiddenMessageCount < CHAT_PAGE_SIZE && !hasUnprojectedOlder && canBackfillOlder) {
      if (fill) initialFillRef.current.started = true;
      return readOlder(signal, fill, loaded, overflow);
    }
    if (fill) return false;
    setPendingReveal(signal);
    return Promise.resolve();
  }, [allTimelineItems, bounded.unprojectedOlderCount, canBackfillOlder, canReadServer, followTailRef, hasUnprojectedOlder, hiddenMessageCount, leadingGap, scrollRef, windowSize]);

  const readOlder = async (signal: AbortSignal, fill: boolean, loaded: number, overflow: ViewOverflowState) => {
    setBackfillNotice(null);
    const first = allTimelineItems[windowRange.start];
    const firstKey = first ? timelineItemKey(first) : null;
    if (!fill) {
      setWindowSize(windowRange.end - windowRange.start);
      if (loadedAnchorKey == null && firstKey != null) {
        committedStartRef.current = chatWindowAnchorIdentity(allTimelineItems, firstKey);
      }
    } else {
      initialFillActiveRef.current = true;
      setInitialFillActive(true);
    }
    backfillInFlightRef.current = signal;
    setBackfillLoading(true);
    let continueShortFill = false;
    try {
      if (!canReadServer && leadingGap) {
        // When a re-entered visit carries an inline gap right below the archived-epoch gap, finish the current visit first.
        const firstEntry = allTimelineItems[0];
        const targetGap = firstEntry?.kind === "message" && firstEntry.message.timelineMarker?.kind === "history_gap"
          ? firstEntry.message : leadingGap;
        const count = await gaps.load(targetGap, signal);
        if (signal.aborted) return;
        if (fill) {
          initialFillRef.current.pages += 1;
          if (initialFillBudget().exhausted) setInitialFillExhausted(true);
        }
        if (count === 0) setBackfillNotice("limit");
        else if (!fill) setPendingReveal(signal);
        else if (overflow === "short" && !initialFillBudget().exhausted) continueShortFill = true;
        return;
      }
      let gained = 0;
      let shown = false;
      let stepPages = 0;
      let stepBytes = 0;
      let top = visibleMessages[0];
      const budget = initialFillBudget();
      const end = await readOlderChatStep({
        before: backfillCursor!,
        wanted: !fill ? CHAT_PAGE_SIZE - hiddenMessageCount
          : overflow === "short" ? 1
            : Math.max(1, CHAT_INITIAL_FILL_SIZE - loaded),
        ...(fill ? { maxPages: budget.pages, maxBytes: budget.bytes } : {}),
        loadPage: before => readChatHistoryPage(signal, requestSignal => loadOlderPage(before, CHAT_HISTORY_PAGE_BYTES, requestSignal)),
        // Counted with the message below it, so a run of commands over many pages is one row, as it is shown.
        onPage: page => {
          if (signal.aborted) return gained;
          stepPages += 1;
          stepBytes += page.consumedBytes;
          const below = top ? [top] : [];
          gained += page.messages ? Math.max(0, conversationEntries([...page.messages, ...below], undefined, cwd).length - below.length) : page.rows;
          // Rows that only joined the group at the top are no new row, but they are there to see.
          shown ||= gained > 0 || conversationEntries(page.messages ?? [], undefined, cwd).length > 0;
          top = page.messages?.[0] ?? top;
          if (!fill && (shown || hiddenMessageCount > 0)) setPendingReveal(signal);
          return gained;
        },
        readerAway: fill ? undefined : readerAway,
      });
      if (signal.aborted) return;
      if (fill) {
        initialFillRef.current.pages += stepPages;
        initialFillRef.current.bytes += stepBytes;
        if (initialFillBudget().exhausted) setInitialFillExhausted(true);
      }
      if (end === "stalled") setBackfillNotice("stalled_cursor");
      else if (end === "dropped") setBackfillNotice("interrupted");
      else if (end === "beginning") setBackfillNotice(leadingGap ? null : "exhausted");
      else if (end === "lost") setBackfillNotice("lost");
      else if (end !== "enough" && !(fill && end === "paused" && shown)) setBackfillNotice(shown ? "resting" : "limit");
      else if (fill && overflow === "short" && end === "enough" && !initialFillBudget().exhausted) continueShortFill = true;
    } catch {
      if (!signal.aborted) setBackfillNotice("interrupted");
    } finally {
      if (backfillInFlightRef.current === signal) {
        backfillInFlightRef.current = null;
        if (continueShortFill && !signal.aborted) {
          setInitialFillTick(tick => tick + 1);
        } else {
          initialFillActiveRef.current = false;
          setInitialFillActive(false);
          setBackfillLoading(false);
        }
      }
    }
  };

  /** Puts the rows a step has read above the reader, unless they have moved on. */
  const revealReadRows = useLatestCallback(() => {
    setPendingReveal(null);
    if (readerAway()) {
      if (backfillNotice !== "interrupted" && backfillNotice !== "stalled_cursor") setBackfillNotice("resting");
    } else revealOlder();
  }, [windowKey]);

  /** The reader's own scrolling upward lets a step that ended at its limit go on. */
  const resumeOlder = useLatestCallback(() => {
    if (backfillNotice === "limit" || backfillNotice === "resting") setBackfillNotice(null);
  }, [backfillNotice]);

  useLayoutEffect(() => {
    if (backfillInFlightRef.current) return;
    const finishFill = () => {
      if (!initialFillActiveRef.current) return;
      initialFillActiveRef.current = false;
      setInitialFillActive(false);
      setBackfillLoading(false);
    };
    if (!historyReady || transcript.authority == null || !canBackfillOlder
      || backfillNotice === "interrupted" || backfillNotice === "stalled_cursor"
      || (!canReadServer && leadingGap && isDeferredHistoryGap(leadingGap))) {
      finishFill();
      return;
    }
    const overflow = measureViewOverflow(scrollRef);
    if (overflow === "overflows") {
      finishFill();
      return;
    }
    if (overflow === "short") {
      if (initialFillBudget().exhausted || backfillNotice != null) {
        finishFill();
        return;
      }
      if (loadOlder(true) === false) finishFill();
      return;
    }
    if (initialFillRef.current.started || allTimelineItems.length + bounded.unprojectedOlderCount >= CHAT_INITIAL_FILL_SIZE) {
      finishFill();
      return;
    }
    if (loadOlder(true) === false) finishFill();
  }, [allTimelineItems.length, attachmentGeneration, backfillLoading, backfillNotice, bounded.unprojectedOlderCount, canBackfillOlder, canReadServer, hiddenMessageCount, historyReady, initialFillTick, leadingGap, loadOlder,
    scrollRef, transcript.authority, windowKey, windowSize]);

  /** Brings back the pages right below the reader, bounded like a step into older history. */
  const loadNewer = useLatestCallback(async () => {
    const signal = pagingLifetimeRef.current?.signal;
    if (!hole || !signal || backfillInFlightRef.current) return;
    backfillInFlightRef.current = signal;
    setBackfillLoading(true);
    try {
      let rows = 0;
      for (const end of hole.pageEnds.slice(0, NEWER_STEP_PAGES)) {
        const page = await loadOlderPage(end, CHAT_HISTORY_PAGE_BYTES, signal);
        if (signal.aborted) return;
        setNewerInterrupted(!page);
        if (!page) return;
        rows += page.rows;
        if (rows >= CHAT_PAGE_SIZE) break;
      }
      setPendingNewer(signal);
    } catch {
      if (!signal.aborted) setNewerInterrupted(true);
    } finally {
      if (backfillInFlightRef.current === signal) {
        backfillInFlightRef.current = null;
        setBackfillLoading(false);
      }
    }
  }, [hole, loadOlderPage]);

  // A detached reader resting on the frozen bottom edge of a deep-history page gets the newer rows below it.
  const revealNewer = useLatestCallback(() => {
    if (followTailRef.current) return false;
    const next = revealNewerMessages(allTimelineItems, loadedAnchorKey, windowSize, unloadedNewerCount);
    if (!next) {
      if (!hole || backfillInFlightRef.current) return false;
      void loadNewer();
      return true;
    }
    const nextRange = chatWindowRange(allTimelineItems, next.anchor, next.size);
    const first = allTimelineItems[nextRange.start];
    committedStartRef.current = next.anchor == null && first
      ? chatWindowAnchorIdentity(allTimelineItems, timelineItemKey(first))
      : null;
    setWindowSize(next.size);
    updateWindowAnchor(next.anchor);
    trimAround(next.anchor, next.size, "older");
    return true;
  }, [allTimelineItems, followTailRef, hole, loadNewer, loadedAnchorKey, unloadedNewerCount, updateWindowAnchor, windowSize]);

  useLayoutEffect(() => {
    if (!pendingNewer || pendingNewer.aborted) return;
    setPendingNewer(null);
    revealNewer();
  }, [allTimelineItems, pendingNewer, revealNewer]);

  const showLatest = useLatestCallback(() => {
    const returningToTail = !renderedFollowTailRef.current;
    followTailRef.current = true;
    committedStartRef.current = null;
    if (returningToTail) {
      recordChatStateWrite(tabId, ChatStateWriter.WindowSize, true, CHAT_PAGE_SIZE);
      setReadingSize({ key: windowKey, size: CHAT_PAGE_SIZE });
    } else setWindowSize(CHAT_PAGE_SIZE);
    updateWindowAnchor(null);
    setNewerInterrupted(false);
    // Pages whose place is no longer known would keep the next read from starting above the newest rows.
    releaseTranscriptReading(windowKey, backfillNotice === "interrupted");
    if (backfillNotice === "interrupted") setBackfillNotice(null);
  }, [backfillNotice, followTailRef, updateWindowAnchor, windowKey]);

  const prepareMessage = useLatestCallback((messageId: string) => {
    const anchor = chatMessageAnchor(allTimelineItems, messageId);
    if (anchor) {
      if (loadedAnchorKey === anchor) return false;
      const index = allTimelineItems.findIndex((item) => timelineItemKey(item) === anchor);
      if (index < 0 || (index >= windowRange.start && index < windowRange.end)) return false;
      followTailRef.current = false;
      if (unloadedNewerCount === 0 && allTimelineItems.length - index <= CHAT_READING_SIZE) {
        committedStartRef.current = chatWindowAnchorIdentity(allTimelineItems, anchor);
        setWindowSize(Math.max(windowSize, allTimelineItems.length - index));
        updateWindowAnchor(null);
        return true;
      }
      committedStartRef.current = null;
      updateWindowAnchor(anchor);
      return true;
    }
    const rawTarget = visibleMessages[findRawAnchorIndex(visibleMessages, messageId, null)]
      ?? (hole ? allMessages[findRawAnchorIndex(allMessages, messageId, null)] : undefined);
    if (!rawTarget) return false;
    // A message below the hole sits by the tail, so the reader leaves the older pages for it.
    if (hole?.below.has(rawTarget.id)) releaseTranscriptReading(windowKey);
    const rawAnchor = rawTarget.sourceMessageId ?? rawTarget.id;
    if (loadedAnchorKey === rawAnchor) return false;
    followTailRef.current = false;
    committedStartRef.current = null;
    anchorIdentityRef.current = { sourceId: rawAnchor, correlationId: rawTarget.correlationId };
    updateWindowAnchor(rawAnchor);
    return true;
  }, [allMessages, allTimelineItems, unloadedNewerCount, hole, loadedAnchorKey, followTailRef, updateWindowAnchor, visibleMessages, windowKey, windowRange.end, windowRange.start, windowSize]);

  useLayoutEffect(() => {
    if (anchorKey == null || loadedAnchorKey === anchorKey) return;
    if (loadedAnchorKey == null) showLatest();
    else updateWindowAnchor(loadedAnchorKey);
  }, [anchorKey, loadedAnchorKey, showLatest, updateWindowAnchor]);

  const setHistoryReading = useLatestCallback((reading: boolean) => {
    if (!reading) {
      showLatest();
      return;
    }
    followTailRef.current = false;
    if (anchorKey != null) return;
    const first = allTimelineItems[windowRange.start];
    committedStartRef.current = first ? chatWindowAnchorIdentity(allTimelineItems, timelineItemKey(first)) : null;
  }, [allTimelineItems, anchorKey, followTailRef, showLatest, windowRange.start]);

  const captureEchoBoundary = useLatestCallback(() =>
    captureSendEchoBoundary(transcript.authority ?? attachedAuthority, transcriptSourceRows(transcript), transcriptCommittedEnd(transcript)),
  [tabId]);

  // The send key is captured here, once, when the composer accepts the send.
  const addOptimistic = useLatestCallback((content: string, sendId?: string, target?: DeliverySend["target"]) => {
    const sentAtMs = Date.now();
    const id = sendId ?? `opt-${sentAtMs}-${Math.floor(Math.random() * 1e6)}`;
    // The bubble's own id doubles as its send-correlation token.
    addChatSend(tabId, { id, content, sentAtMs, correlationId: id, localAttempt, target, echoBoundary: captureEchoBoundary() });
    return id;
  }, [tabId]);

  const updateOptimistic = useLatestCallback((id: string, content: string) => {
    updateChatSendContent(tabId, id, content);
  }, [tabId]);

  const loadHistoryGap = useLatestCallback(async (message: NormalizedChatMessage, automatic: boolean) => {
    const signal = pagingLifetimeRef.current?.signal;
    if (!signal) return;
    if (!automatic) followTailRef.current = false;
    const count = await gaps.load(message, signal);
    if (!signal.aborted && count > 0) setWindowSize(Math.min(CHAT_READING_SIZE, windowSize + count));
  }, [followTailRef, gaps.load, windowSize]);

  return {
    addOptimistic,
    captureEchoBoundary,
    compactionFailure: compaction.failure ? `Compaction history could not be saved: ${compaction.failure}` : undefined,
    allMessages,
    documentAttachmentNames,
    // A step lasts until its rows are shown, so the next one is decided from where they are.
    backfillLoading: backfillLoading || pendingReveal != null,
    initialFillExhausted,
    backfillNotice,
    olderResting: backfillNotice === "limit" || backfillNotice === "resting" || backfillNotice === "interrupted" || backfillNotice === "stalled_cursor",
    olderRowsRead: pendingReveal,
    revealReadRows,
    resumeOlder,
    canBackfillOlder,
    committedRows,
    enrichedMessages,
    hiddenMessageCount,
    hasHiddenOlder,
    evictedOlder: transcript.evictedOlder,
    olderMessageLabel,
    olderProgressLabel,
    historyGapLabel: gaps.label,
    historyGapScope: historyReady ? JSON.stringify([windowKey, attachmentGeneration]) : undefined,
    loadHistoryGap,
    newerMessageCount,
    hasNewerMessages,
    newerMessageLabel: newerLabel,
    loadOlder,
    setHistoryReading,
    showLatest,
    revealNewer,
    prepareMessage,
    updateOptimistic,
  };
}

/** Shows the rows a step has read, at once or when the scroll gesture that is moving the view ends. */
export function useOlderRowsReveal({ olderRowsRead, revealReadRows }:
  Pick<ReturnType<typeof useChatWindowView>, "olderRowsRead" | "revealReadRows">, userScrolling: boolean) {
  useLayoutEffect(() => {
    if (olderRowsRead && !userScrolling) revealReadRows();
  }, [olderRowsRead, revealReadRows, userScrolling]);
}

const EMPTY_DISMISSALS: readonly ChatSendDismissalMarker[] = [];
const EMPTY_ECHOES: ReadonlyMap<string, SendEcho> = new Map();

function hideCompactedDismissals(
  rows: NormalizedChatMessage[],
  sends: readonly DeliverySend[],
  echoes: ReadonlyMap<string, SendEcho>,
  markers: readonly ChatSendDismissalMarker[],
): NormalizedChatMessage[] {
  if (markers.length === 0) return rows;
  const withEchoes = sends.map((send) => ({ ...send, echo: send.echo ?? echoes.get(send.id) }));
  const ids = new Set(markers.map((marker) => marker.sendId));
  const correlations = new Set(markers.flatMap((marker) => marker.correlationId ? [marker.correlationId] : []));
  const matchedRows = new Set(markers.flatMap((marker) => marker.matchedRowKey ? [marker.matchedRowKey] : []));
  const echoKeys = new Set(markers.flatMap((marker) => marker.echoKey ? [marker.echoKey] : []));
  return rows.filter((row) => {
    if (sendForRow(withEchoes, row)) return true;
    const identity = chatSendDismissalIdentity(row);
    if (!identity) return true;
    if (ids.has(identity.id) || (identity.correlationId && correlations.has(identity.correlationId))) return false;
    if (chatSendDismissalMatchedRowKeys(identity).some((key) => matchedRows.has(key))) return false;
    return !identity.echoKey || !echoKeys.has(identity.echoKey);
  });
}
