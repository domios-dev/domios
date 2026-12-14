import { isBackendLogGap, useChatHistoryGaps } from "./useChatHistoryGaps";
import { mergeAccountNoticeRows } from "./accountNoticeRows";
import { useContextCompaction } from "./useContextCompaction";
import { projectCompactionRows } from "./contextCompactionModel";
import { useLatestCallback } from "../../hooks/useLatestCallback";
import { type MutableRefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useHeldState } from "../../hooks/useHeldState";
import {
  lastSessionResetIndex,
  captureSendEchoBoundary,
  projectContextEpochs,
  projectTranscript,
  reduceToolEvents,
  stabilizeTimelineItems,
  timestampMs,
  transcriptBackfillCursor,
  transcriptCommittedEnd,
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
import { CHAT_PAGE_SIZE, CHAT_READING_SIZE, conversationEntries, earlierMessageLabel, newerMessageLabel, revealEarlierMessages, revealNewerMessages } from "./chatPagingModel";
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
import { setTranscriptAnchor } from "./transcriptStore";
import { CHAT_INITIAL_HISTORY_SCAN_BYTES, searchOlderChatHistory, type OlderChatPage } from "./chatHistorySearch";
import { useVisibleChatTools } from "./useVisibleChatTools";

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
  historyReady = true,
  localAttempt,
  anchorKey,
  followTailRef,
  loadOlderPage,
  loadHistoryPage,
  queueSendsBehindTurn = false,
  hostRows,
  transcriptOrder,
  liveToolsScope = null,
  mountedRangeKeysRef,
}: {
  tabId: string;
  cwd?: string | null;
  queueSendsBehindTurn?: boolean;
  hostRows?:readonly NormalizedChatMessage[];
  transcriptOrder?: TranscriptOrder;
  liveToolsScope?: string | null;
  mountedRangeKeysRef?: MutableRefObject<MountedEnrichRange | null>;
  agentSessionId?: string | null;
  windowKey: string;
  transcript: TranscriptState;
  attachedAuthority?: TranscriptAuthority | null;
  attachmentGeneration?: number;
  historyReady?: boolean;
  localAttempt?: DeliverySend["localAttempt"];
  anchorKey: string | null;
  followTailRef: MutableRefObject<boolean>;
  loadOlderPage: (beforeOffset: number, maxBytes: number, signal: AbortSignal) => Promise<OlderChatPage | null>;
  loadHistoryPage?: (message: NormalizedChatMessage, signal: AbortSignal) => Promise<NormalizedChatMessage[] | null>;
}) {
  const { sends, hydration, dismissalRevision, hostStatuses } = useChatSendSnapshot(tabId);
  useChatSendDismissals(tabId);
  const [backfillLoading, setBackfillLoading] = useHeldState(false);
  const pagingLifetimeRef = useRef<AbortController | null>(null);
  const backfillInFlightRef = useRef<AbortSignal | null>(null);
  const [pendingReveal, setPendingReveal] = useHeldState<AbortSignal | null>(null);
  const [readingSize, setReadingSize] = useState({ key: windowKey, size: CHAT_PAGE_SIZE });
  const windowSize = readingSize.key === windowKey ? readingSize.size : CHAT_PAGE_SIZE;
  const setWindowSize = (size: number) => setReadingSize({ key: windowKey, size });
  const initialFillRef = useRef(false);
  // Attach steps rerun the reset below; a repeated reset must not render the chat again.
  const [backfillNotice, setBackfillNotice] = useHeldState<"exhausted" | "stalled_cursor" | null>(null);

  useLayoutEffect(() => {
    setBackfillLoading(false);
    setBackfillNotice(null);
    setPendingReveal(null);
    initialFillRef.current = false;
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
  const liveSends = useMemo(() => {
    const queued = queuedDeliveryIds(sends, queueSendsBehindTurn, deliveryMemory.current, undefined, hostStatuses);
    return deliveryProjectionSends(sends, resetCutoffMs, queued, deliveryMemory.current.deliveredAt, hostStatuses);
  }, [sends, resetCutoffMs, queueSendsBehindTurn, windowKey, hostStatuses]);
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
  useLayoutEffect(() => {
    if (hydration !== "ready") return;
    recordChatSendEchoes(tabId, projection.echoes);
  }, [hydration, projection, tabId]);

  // Both layers reuse prior objects for unchanged messages so MessageBubble
  // memo keeps skipping untouched bubbles on every streamed chunk.
  const enrichmentCacheRef = useRef<EnrichmentCache>(createEnrichmentCache());
  const [historyEnrichRevision, setHistoryEnrichRevision] = useState(0);
  // Built only when an older page arrives, never on the stream path.
  const transcriptIds = useLatestCallback(() => new Set(allMessages.map(row => row.id)), [windowKey]);
  const gaps = useChatHistoryGaps(windowKey, loadHistoryPage, cwd, transcriptIds);
  const visibleMessages = useVisibleChatTools(allMessages, liveToolsScope);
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
    }
    return ids;
  }, [liveSends]);
  const mountedRange = mountedRangeKeysRef?.current?.key === windowKey ? mountedRangeKeysRef.current : null;
  const persistedAnchor = mountedRange == null && !followTailRef.current
    ? initialChatScrollAnchor(getPersistedChatScrollState(windowKey)).anchor
    : null;
  const followTailNow = followTailRef.current;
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
          reduceToolEvents(rawSlice, cwd, liveToolsScope !== null),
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
          projection.echoes,
          deliveryMemory.current,
          projection.outside,
        );
        const base = stableDeliveryEntries(
          chatWindowRows(enrichment.entries),
          liveSends,
          projection.echoes,
          deliveryMemory.current,
          sliceOutside,
        );
        const withGaps = gaps.project(base);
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
    projection.echoes,
    projection.outside,
    gaps.project,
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

  useEffect(() => {
    const deferred = bounded.projection.deferredIndices;
    if (deferred.length === 0) return;
    let remaining = deferred.slice();
    let cancel: (() => void) | null = null;
    const step = () => {
      cancel = null;
      const result = enrichNextHistoryBatch(
        reducedTimeline,
        enrichmentCacheRef.current,
        remaining,
        CHAT_HISTORY_ENRICH_BATCH,
        windowRange.start,
      );
      remaining = remaining.slice(0, result.remainingCount);
      if (result.affectsVisibleWindow || result.splitOccurred) {
        setHistoryEnrichRevision((prev) => prev + 1);
        return;
      }
      if (remaining.length > 0) {
        cancel = scheduleIdleWork(step);
      }
    };
    cancel = scheduleIdleWork(step);
    return () => {
      cancel?.();
    };
  }, [reducedTimeline, bounded.projection.deferredIndices, windowRange.start]);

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
  const hasUnprojectedNewer = bounded.unprojectedNewerCount > 0;
  const hiddenMessageCount = windowRange.start;
  const newerMessageCount = windowProjection.newerCount;
  const hasHiddenOlder = hiddenMessageCount > 0 || hasUnprojectedOlder;
  const hasNewerMessages = newerMessageCount > 0 || hasUnprojectedNewer;
  const backfillCursor = transcriptBackfillCursor(transcript);
  const canReadServer = backfillCursor != null && backfillCursor > 0;
  const canBackfillOlder = canReadServer || leadingGap != null;
  const olderMessageLabel = earlierMessageLabel(hiddenMessageCount, canBackfillOlder || hasUnprojectedOlder);
  const newerLabel = newerMessageLabel(newerMessageCount, hasUnprojectedNewer);

  const revealOlder = useLatestCallback(() => {
    const next = revealEarlierMessages(
      allTimelineItems,
      loadedAnchorKey,
      windowSize,
      startAnchorKey,
      bounded.unprojectedNewerCount,
    );
    const nextStart = Math.max(0, windowRange.start - next.count);
    const first = allTimelineItems[nextStart];
    committedStartRef.current = next.anchor == null && first
      ? chatWindowAnchorIdentity(allTimelineItems, timelineItemKey(first))
      : null;
    setWindowSize(next.size);
    updateWindowAnchor(next.anchor);
  }, [allTimelineItems, bounded.unprojectedNewerCount, loadedAnchorKey, startAnchorKey, windowRange.start, windowSize, updateWindowAnchor]);

  const loadOlder = useLatestCallback(async (initial = false) => {
    if (backfillInFlightRef.current) return;
    const needsRead = hiddenMessageCount < CHAT_PAGE_SIZE && !hasUnprojectedOlder && canBackfillOlder;
    const signal = pagingLifetimeRef.current?.signal;
    if (needsRead && !signal) return;
    if (!initial) followTailRef.current = false;
    setBackfillNotice(null);
    if (!needsRead || !signal) {
      if (!initial) revealOlder();
      return;
    }
    const first = allTimelineItems[windowRange.start];
    const firstKey = first ? timelineItemKey(first) : null;
    if (!initial) {
      setWindowSize(windowRange.end - windowRange.start);
      if (loadedAnchorKey == null && firstKey != null) {
        committedStartRef.current = chatWindowAnchorIdentity(allTimelineItems, firstKey);
      }
    }
    backfillInFlightRef.current = signal;
    setBackfillLoading(true);
    try {
      if (!canReadServer && leadingGap) {
        await gaps.load(leadingGap, signal);
        if (!signal.aborted && !initial) setPendingReveal(signal);
        return;
      }
      let cursor = backfillCursor!;
      let result: Awaited<ReturnType<typeof searchOlderChatHistory>>;
      do {
        result = await searchOlderChatHistory(cursor, async (before, maxBytes) => {
          if (signal.aborted) return null;
          const page = await loadOlderPage(before, maxBytes, signal);
          if (signal.aborted) return null;
          if (page) cursor = page.cursor;
          return page;
        }, initial ? CHAT_INITIAL_HISTORY_SCAN_BYTES : undefined, page => {
        if (!page.messages) return page.rows >= CHAT_PAGE_SIZE;
        const entries = conversationEntries(page.messages, undefined, cwd);
        return firstKey == null ? entries.length >= CHAT_PAGE_SIZE
          : entries.findIndex(entry => entry.msg.id === firstKey) >= CHAT_PAGE_SIZE;
        });
      } while (!initial && result.kind === "stop" && result.reason === "limit");
      if (signal.aborted) return;
      if (!initial && (result.kind === "reveal" || result.kind === "stop")) setPendingReveal(signal);
      if (result.kind === "error") setBackfillNotice(result.reason);
      else if (result.kind === "stop" && result.reason === "exhausted") setBackfillNotice("exhausted");
    } catch {
      if (!signal.aborted) setBackfillNotice("stalled_cursor");
    } finally {
      if (backfillInFlightRef.current === signal) {
        backfillInFlightRef.current = null;
        setBackfillLoading(false);
      }
    }
  }, [allTimelineItems, backfillCursor, canBackfillOlder, followTailRef, hasUnprojectedOlder, hiddenMessageCount,
    canReadServer, cwd, gaps.load, leadingGap, loadOlderPage, revealOlder, updateWindowAnchor, windowRange]);

  useLayoutEffect(() => {
    if (!pendingReveal || pendingReveal.aborted) return;
    setPendingReveal(null);
    revealOlder();
  }, [allTimelineItems, pendingReveal, revealOlder]);

  useEffect(() => {
    if (!historyReady || initialFillRef.current || transcript.authority == null || backfillInFlightRef.current) return;
    if (allTimelineItems.length + bounded.unprojectedOlderCount >= CHAT_PAGE_SIZE || !canBackfillOlder) return;
    // A backend-log page is a plugin call: only the top sentinel asks, once if the view is short.
    if (!canReadServer && leadingGap && isBackendLogGap(leadingGap)) return;
    initialFillRef.current = true;
    void loadOlder(true);
  }, [allTimelineItems.length, attachmentGeneration, bounded.unprojectedOlderCount, canBackfillOlder, canReadServer, historyReady, leadingGap, loadOlder,
    transcript.authority, windowKey]);

  // A detached reader resting on the frozen bottom edge of a deep-history page gets the newer rows below it.
  const revealNewer = useLatestCallback(() => {
    if (followTailRef.current) return false;
    const next = revealNewerMessages(allTimelineItems, loadedAnchorKey, windowSize, bounded.unprojectedNewerCount);
    if (!next) return false;
    const nextRange = chatWindowRange(allTimelineItems, next.anchor, next.size);
    const first = allTimelineItems[nextRange.start];
    committedStartRef.current = next.anchor == null && first
      ? chatWindowAnchorIdentity(allTimelineItems, timelineItemKey(first))
      : null;
    setWindowSize(next.size);
    updateWindowAnchor(next.anchor);
    return true;
  }, [allTimelineItems, bounded.unprojectedNewerCount, followTailRef, loadedAnchorKey, updateWindowAnchor, windowSize]);

  const showLatest = useLatestCallback(() => {
    followTailRef.current = true;
    committedStartRef.current = null;
    setWindowSize(CHAT_PAGE_SIZE);
    updateWindowAnchor(null);
  }, [followTailRef, updateWindowAnchor]);

  const prepareMessage = useLatestCallback((messageId: string) => {
    const anchor = chatMessageAnchor(allTimelineItems, messageId);
    if (anchor) {
      if (loadedAnchorKey === anchor) return false;
      const index = allTimelineItems.findIndex((item) => timelineItemKey(item) === anchor);
      if (index < 0 || (index >= windowRange.start && index < windowRange.end)) return false;
      followTailRef.current = false;
      if (bounded.unprojectedNewerCount === 0 && allTimelineItems.length - index <= CHAT_READING_SIZE) {
        committedStartRef.current = chatWindowAnchorIdentity(allTimelineItems, anchor);
        setWindowSize(Math.max(windowSize, allTimelineItems.length - index));
        updateWindowAnchor(null);
        return true;
      }
      committedStartRef.current = null;
      updateWindowAnchor(anchor);
      return true;
    }
    const rawIndex = findRawAnchorIndex(visibleMessages, messageId, null);
    if (rawIndex < 0) return false;
    const rawTarget = visibleMessages[rawIndex];
    const rawAnchor = rawTarget.sourceMessageId ?? rawTarget.id;
    if (loadedAnchorKey === rawAnchor) return false;
    followTailRef.current = false;
    committedStartRef.current = null;
    anchorIdentityRef.current = { sourceId: rawAnchor, correlationId: rawTarget.correlationId };
    updateWindowAnchor(rawAnchor);
    return true;
  }, [allTimelineItems, bounded.unprojectedNewerCount, loadedAnchorKey, followTailRef, updateWindowAnchor, visibleMessages, windowRange.end, windowRange.start, windowSize]);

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

  // The send key is captured here, once, when the composer accepts the send.
  const addOptimistic = useLatestCallback((content: string, sendId?: string, target?: DeliverySend["target"]) => {
    const sentAtMs = Date.now();
    const id = sendId ?? `opt-${sentAtMs}-${Math.floor(Math.random() * 1e6)}`;
    // The bubble's own id doubles as its send-correlation token.
    addChatSend(tabId, { id, content, sentAtMs, correlationId: id, localAttempt, target,
      echoBoundary: captureSendEchoBoundary(transcript.authority ?? attachedAuthority, transcriptSourceRows(transcript), transcriptCommittedEnd(transcript)) });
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
    compactionFailure: compaction.failure ? `Compaction history could not be saved: ${compaction.failure}` : undefined,
    allMessages,
    documentAttachmentNames,
    backfillLoading,
    backfillNotice,
    canBackfillOlder,
    committedRows,
    enrichedMessages,
    hiddenMessageCount,
    hasHiddenOlder,
    evictedOlder: transcript.evictedOlder,
    olderMessageLabel,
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

const EMPTY_DISMISSALS: readonly ChatSendDismissalMarker[] = [];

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
