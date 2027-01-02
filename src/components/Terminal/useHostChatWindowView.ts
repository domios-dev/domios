import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { HOST_LOADED_ROW_LIMIT, HOST_MAX_LOADED_ROWS, keepShownRowIds, reduceToolEvents, stabilizeTimelineItems, type HostListState, type HostTranscriptReader, type NormalizedChatMessage, type TimelineItem } from "@codeterm/chat-core";
import { useLatestCallback } from "../../hooks/useLatestCallback";
import { bindChatStateWindow, recordChatLogicalState } from "../../lib/chatStateJournal";
import { t } from "../../i18n";
import { createEnrichmentCache } from "./chatEnrichment";
import { chatWindowRows } from "./chatWindowRowsModel";
import { enrichNextHistoryBatch, enrichTimelineViewportFirst, priorityViewportRange, scheduleIdleWork, type MountedEnrichRange } from "./chatViewportEnrichment";
import { addChatSend, updateChatSendContent, useChatSendSnapshot } from "./chatSendStore";
import { HostDeliveryProjection, type ReceiptScope } from "./hostDeliveryRows";
import { hostReceiptSegments, type DeliverySend } from "./chatDeliveryModel";
import { useChatSendDismissals } from "./useChatSendDismissals";
import type { HostChatSessionReader } from "./useHostChatReader";
import { ChoiceTranscriptInputs } from "./choiceTranscriptInputs";
import { HostMessagePresentation } from "./hostMessagePresentation";
import { resolveHostFocusRange } from "./chatHostFocus";

type HistoryNotice = "exhausted" | "lost" | "limit" | "resting" | "interrupted" | "stalled_cursor" | null;

function attachmentNames(send: DeliverySend | undefined): NormalizedChatMessage["attachmentNames"] {
  const names = Object.values(send?.draft?.capsules ?? {}).flatMap(capsule => capsule.path && capsule.displayName
    ? [[capsule.path, capsule.displayName] as const] : []);
  return names.length ? Object.fromEntries(names) : undefined;
}

export function useHostChatWindowView({ tabId, scope, state, session, cwd, followTailRef, mountedRangeKeysRef, localAttempt, visible = true, onError, binding, working }: {
  tabId: string; scope: string; state: HostListState; session: HostChatSessionReader; cwd?: string | null;
  followTailRef: MutableRefObject<boolean>; mountedRangeKeysRef?: MutableRefObject<MountedEnrichRange | null>;
  localAttempt?: DeliverySend["localAttempt"]; onError?: (error: unknown) => void;
  visible?: boolean;
  binding?: ReceiptScope;
  working?: boolean;
}) {
  const { sends, reconciled } = useChatSendSnapshot(tabId);
  useChatSendDismissals(tabId);
  const delivery = useMemo(() => new HostDeliveryProjection(state.rows, sends), [tabId]);
  const projection = useMemo(() => delivery.project(state, sends, binding, working, reconciled), [delivery, state, sends, binding?.sessionId, binding?.nonce, working, reconciled]);
  const presentation = useMemo(() => new HostMessagePresentation(), [tabId]);
  const paintKeys = useMemo(() => presentation.project(projection, state.epoch), [presentation, projection, state.epoch]);
  const displayRows = useMemo(() => new WeakMap<object, { draft: DeliverySend["draft"]; message: NormalizedChatMessage }>(), [session]);
  const tailRows = useMemo(() => new WeakMap<DeliverySend, NormalizedChatMessage>(), [tabId]);
  const allMessages = useMemo(() => [...projection.rows.map(({ row, receipt }) => {
    const previous = displayRows.get(row);
    const sourceSessionId = row.sourceSessionId ?? (row.sourceRecord?.kind === "structured" ? row.sourceRecord.thread_id : binding?.sessionId) ?? undefined;
    if (previous && previous.draft === receipt?.draft && previous.message.sourceSessionId === sourceSessionId && previous.message.presentationKey === paintKeys.get(row.id)) return previous.message;
    const names = attachmentNames(receipt);
    const message = { ...row, sourceMessageId: row.id, sourceSessionId, presentationKey: paintKeys.get(row.id),
      ...(names ? { attachmentNames: names } : {}) } as NormalizedChatMessage;
    displayRows.set(row, { draft: receipt?.draft, message });
    return message;
  }), ...projection.tail.map((send): NormalizedChatMessage => {
    const presentationKey = paintKeys.get(send.status?.send_id ?? send.id), previous = tailRows.get(send);
    if (previous && previous.presentationKey === presentationKey) return previous;
    const message: NormalizedChatMessage = {
      id: send.status?.send_id ?? send.id, type: "user", content: send.content, segments: hostReceiptSegments(send), presentationKey,
      timestamp: String(send.retriedAtMs ?? send.sentAtMs), correlationId: send.correlationId, attachmentNames: attachmentNames(send),
    };
    tailRows.set(send, message); return message;
  })], [projection, displayRows, binding?.sessionId, paintKeys, tailRows]);
  const displaySessionKey = state.epoch != null ? JSON.stringify([tabId, state.epoch]) : JSON.stringify([scope, null]);
  bindChatStateWindow(displaySessionKey, tabId);
  const choices = useMemo(() => new ChoiceTranscriptInputs(), [session, state.epoch]);
  choices.projectRows(allMessages);
  const cache = useMemo(() => createEnrichmentCache(), [session, state.epoch]);
  const previous = useMemo<{ current: TimelineItem[] | undefined }>(() => ({ current: undefined }), [session, state.epoch]);
  const reduced = useMemo(() => {
    const next = stabilizeTimelineItems(
      previous.current,
      keepShownRowIds(previous.current, reduceToolEvents(allMessages, cwd, true)),
    );
    previous.current = next;
    return next;
  }, [allMessages, cwd, previous]);
  const [enrichmentRevision, setEnrichmentRevision] = useState(0);
  const mounted = mountedRangeKeysRef?.current?.key === displaySessionKey ? mountedRangeKeysRef.current : null;
  const entries = useMemo(() => {
    const priority = priorityViewportRange(reduced, { mountedStartKey: mounted?.startKey, mountedEndKey: mounted?.endKey,
      includeTail: followTailRef.current, windowSize: HOST_LOADED_ROW_LIMIT });
    return enrichTimelineViewportFirst(reduced, cache, priority);
  }, [reduced, cache, enrichmentRevision, mounted?.startKey, mounted?.endKey, followTailRef]);
  useEffect(() => {
    if (!entries.deferredIndices.length) return;
    return scheduleIdleWork(() => {
      if (enrichNextHistoryBatch(reduced, cache, entries.deferredIndices).enriched > 0) setEnrichmentRevision(value => value + 1);
    });
  }, [reduced, cache, entries]);
  const enrichedMessages = useMemo(() => chatWindowRows(entries.entries), [entries]);
  const documentAttachmentNames = useMemo(() => new Map(enrichedMessages.flatMap(({ msg }) =>
    msg.attachmentNames ? [[msg.sourceMessageId ?? msg.id, msg.attachmentNames] as const] : [])), [enrichedMessages]);
  const [notice, setNotice] = useState<{ scope: string; value: HistoryNotice }>({ scope, value: null });
  const stopped = useRef(false);
  const readInFlight = useRef<{ reader: HostTranscriptReader } | null>(null);
  const [reading, setReading] = useState<{ reader: HostTranscriptReader } | null>(null);
  useLayoutEffect(() => { stopped.current = false; readInFlight.current = null; }, [session]);
  const releaseRead = (token: { reader: HostTranscriptReader }) => {
    if (readInFlight.current !== token) return;
    readInFlight.current = null;
    setReading(previous => previous === token ? null : previous);
  };
  useLayoutEffect(() => {
    recordChatLogicalState(tabId, followTailRef.current, state.afterId != null, false);
    if (state.phase !== "attached") return;
    const reader = session.current();
    const range = mountedRangeKeysRef?.current;
    if (!reader || range?.key !== displaySessionKey) return;
    const resolved = resolveHostFocusRange({
      entries: enrichedMessages,
      rows: state.rows,
      index: state.index,
      startKey: range.startKey,
      endKey: range.endKey,
      atTail: range.atTail,
    });
    if (!resolved) return;
    const following = followTailRef.current;
    const latest = reader.latest();
    const currentFocus = latest.focus;
    if (
      !(following && latest.afterId != null)
      && currentFocus != null
      && currentFocus.first === resolved.first
      && currentFocus.last === resolved.last
      && currentFocus.following === following
      && currentFocus.keepFirst === resolved.keepFirst
      && currentFocus.keepLast === resolved.keepLast
    ) {
      return;
    }
    void reader.focus(resolved.first, resolved.last, following, {
      keepFirst: resolved.keepFirst,
      keepLast: resolved.keepLast,
    });
  });
  const showLatest = useLatestCallback(() => {
    followTailRef.current = true; stopped.current = false;
    const reader = session.current(), current = reader?.latest();
    if (reader && current?.phase === "attached" && current.afterId != null) void reader.tail();
  }, [session]);
  const loadOlder = useLatestCallback((automatic = false): boolean => {
    if (automatic && !visible) return false;
    const reader = session.current(), before = reader?.latest();
    if (!reader || before?.phase !== "attached" || before.older !== "available" || before.backfills.size > 0 || readInFlight.current?.reader === reader) return false;
    if (automatic && (stopped.current || before.rows.length >= HOST_MAX_LOADED_ROWS)) return false;
    if (!automatic) {
      followTailRef.current = false; stopped.current = false;
      reader.detach();
    }
    const token = { reader }; readInFlight.current = token; setReading(token);
    void reader.older().then(() => {
      const after = reader.latest();
      if (session.current() !== reader) return;
      if (after.phase === "attached" && after.older === "available") {
        if (after.rows[0]?.id === before.rows[0]?.id && after.start === before.start) {
          stopped.current = true; setNotice({ scope, value: "stalled_cursor" });
        } else if (after.rows.length >= HOST_MAX_LOADED_ROWS) {
          stopped.current = true; setNotice({ scope, value: "resting" });
        }
      }
    }).catch(error => { if (session.current() === reader) { stopped.current = true; setNotice({ scope, value: "interrupted" }); onError?.(error); } })
      .finally(() => releaseRead(token));
    return true;
  }, [session, scope, visible]);
  const revealNewer = useLatestCallback((): boolean => {
    const reader = session.current();
    if (!reader || readInFlight.current?.reader === reader || reader.latest().backfills.size > 0 || !reader.canReadNewer()) return false;
    const token = { reader }; readInFlight.current = token; setReading(token);
    void reader.newer().catch(error => { if (session.current() === reader) onError?.(error); }).finally(() => releaseRead(token));
    return true;
  }, [session]);
  const prepareMessage = useLatestCallback(async (id: string, epoch = state.epoch, signal?: AbortSignal): Promise<boolean> => {
    const reader = session.current();
    if (!reader || epoch == null) return false;
    const result = await reader.locate({ epoch, id }, signal);
    if (result === "history_unavailable") throw new Error("history_unavailable");
    return result === "found";
  }, [session, state.epoch]);
  const setHistoryReading = useLatestCallback((reading: boolean) => {
    if (!reading) { showLatest(); return; }
    followTailRef.current = false;
    session.current()?.detach();
  }, [session]);
  const addOptimistic = useLatestCallback((content: string, sendId?: string, target?: DeliverySend["target"]) => {
    const sentAtMs = Date.now(), id = sendId ?? `opt-${sentAtMs}-${Math.floor(Math.random() * 1e6)}`;
    addChatSend(tabId, { id, correlationId: id, content, sentAtMs, localAttempt, target });
    return id;
  }, [tabId, localAttempt]);
  const updateOptimistic = useLatestCallback((id: string, content: string) => updateChatSendContent(tabId, id, content), [tabId]);
  const backfillNotice: HistoryNotice = state.older === "lost" ? "lost" : state.older === "complete" ? "exhausted"
    : notice.scope === scope ? notice.value : null;
  return {
    allMessages, unresolvedHistory: projection.history, committedRows: state.rows as readonly NormalizedChatMessage[], enrichedMessages, documentAttachmentNames, displaySessionKey,
    addOptimistic, updateOptimistic,
    hasHiddenOlder: state.beforeId != null, hiddenMessageCount: 0, evictedOlder: state.beforeId != null,
    canBackfillOlder: state.older === "available", backfillLoading: session.current() != null
      && (state.backfills.size > 0 || (reading != null && reading.reader === session.current())),
    initialFillExhausted: state.older !== "available" || state.rows.length >= HOST_MAX_LOADED_ROWS,
    backfillNotice, olderResting: stopped.current, olderRowsRead: null,
    olderMessageLabel: t("Load previous messages (up to {count})", { count: 200 }), olderProgressLabel: t("Loading earlier messages"),
    hasNewerMessages: state.afterId != null, newerMessageCount: state.afterId == null ? 0 : 1, newerMessageLabel: t("Show newer messages"),
    loadOlder, showLatest, revealNewer, prepareMessage, setHistoryReading,
    resumeOlder: () => {
      if (!stopped.current) return false;
      stopped.current = false;
      setNotice({ scope, value: null });
      return true;
    },
    revealReadRows: () => {}, loadHistoryGap: async (_message: NormalizedChatMessage, _automatic: boolean) => {},
    historyGapLabel: (_message: NormalizedChatMessage): string | null => null, historyGapScope: displaySessionKey,
  };
}
