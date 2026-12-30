import { DEV_BUILD } from "../../lib/devBuild";
import { chatResponsivenessTrace } from "./chatProjectionDiagnostics";
import { canRetryChatStart, isInterruptedChatRead, runChatStart } from "./chatStartFlight";
import {
  type MutableRefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { invoke, listen, type UnlistenFn } from "../../lib/bridge";
import { parseItemCountingCursor, SOURCE_END, transcriptBackfillCursor, transcriptOffsetKind } from "@codeterm/chat-core";
import type {
  NormalizedChatMessage as ChatMessage,
  TranscriptBatch,
  TranscriptOrder,
  TranscriptOutcome,
  TranscriptRange,
} from "@codeterm/chat-core";
import { onResync } from "../../lib/resync";
import { frontendBootDiagnostic } from "../../lib/frontendBootDiagnostic";
import { recordClientHealth } from "../../lib/clientJournal";
import { resyncRequiresTranscriptRecovery } from "../../lib/resyncModel";
import { runtimeHistorySettled, type RuntimeHistoryState } from "../../lib/agentRuntimeState";
import { CHAT_REATTACHED_EVENT } from "./chatReattach";
import {
  canAdoptTranscriptAuthority,
  chatStartBatchKind,
  hasHeldSnapshotBinding,
  hasMaterializedArchivedRows,
  knownWindowForAuthority,
  attachmentActivity,
  attachmentStateForSnapshot,
  needsTranscriptAttachment,
  rememberedKnownWindow,
  transcriptAuthorityMatches,
  type TranscriptAuthority,
  type ChatAttachmentState,
  type ChatBackfillResult,
  type ChatMsgEvent,
  type ChatStartResult,
  type ChatUnavailableReason,
} from "./chatSessionAuthority";
import { useChatAttachment } from "./chatAttachment";
import { createChatAttachFlight } from "./chatAttachFlight";
import { isByteResumeCursor, RESUME_TAIL_ROW_LIMIT, resumeChatCursor, type ChatResumeResult } from "./chatResume";
import { listenForTestChatReplies } from "./chatTestBridge";
import {
  tailSignatureOf,
  type ChatSessionDiagnosticEvent,
  type ChatSessionDiagnosticSink,
} from "./chatSessionDiagnostics";
import {
  carryPendingArchivedWindow,
  commitTranscriptBatch,
  commitTranscriptReplay,
  forgetTranscriptWindowCursor,
  readTranscriptWindow,
  readTranscriptMemo,
  retainedTranscriptMemo,
  rememberTranscriptWindow,
  markTranscriptSnapshotReady,
  reconcileArchivedWindow,
  reconcileTranscriptWindow,
  resetTranscriptWindow,
  resolveTranscriptAppends,
  forgetPendingEchoStamps,
  stampConfirmedTranscriptRow,
  transcriptWindowKey,
  useTranscriptWindow,
} from "./transcriptStore";
import { normalizeChatSendStatusTab, reconcileTrackedChatMessages, useChatSendStatusSubscription, type ChatSendStatus } from "./chatSendStatus";
import { observeDeliveryStatus, readChatSends } from "./chatSendStore";
import { chunkMayChangeTrackedSend } from "./chatSendReconcileTrigger";
import { useIdleHeldSendReconcile } from "./useIdleHeldSendReconcile";
import type { TabActivity } from "../../lib/tabActivity";
import { clearPersistedChatScrollState } from "./chatViewport";
import { adoptChatStartTiming, beginChatStartTiming, chatStartTimingEdge } from "./chatStartTiming";
import { isOpenInteractiveRow } from "./chatBodyVisibility";
import { useChatWindowView } from "./useChatWindowView";
import { useProviderSwitchHold, type SwitchHandoffState } from "./useProviderSwitchHold";
import type { MountedEnrichRange } from "./chatViewportEnrichment";
import { useChatActivationReconcile } from "./useChatActivationReconcile";
import { remoteChatPeer, setRemoteChatFailure } from "../../lib/remoteChatStatus";
import { remoteChatFailure } from "../../lib/remoteChatState";
import { parseCompositeTabId } from "../../lib/remoteTabTransport";
import { onRemoteTabEventSignal } from "../../lib/remoteTabEvents";
import { onRemoteTransportState, publishRemoteTransportState } from "../../lib/remoteTabTransportState";
import { peerEventRail } from "../../lib/peerEventRail";

export {
  TEST_CHAT_REPLY_EVENT,
  installCodeTermTestChatHandle,
  isCodeTermFrontendTestMode,
  listenForTestChatReplies,
  resetTestChatClockForCodeTerm,
  testChatReplyPayload,
  type ChatEventCommit,
  type TestChatHandle,
  type TestChatReplyDetail,
} from "./chatTestBridge";
export {
  paintTailSignature,
  tailSignatureOf,
  type ChatSessionDiagnosticEvent,
  type ChatSessionDiagnosticSink,
} from "./chatSessionDiagnostics";

/** Recovery is decided by reducer outcomes and observed authority, never by a
 *  deadline: these are the outcomes that require a fresh authoritative parse. */
function needsRecovery(outcome: TranscriptOutcome): boolean {
  return outcome === "recover_gap";
}

const MAX_PENDING_LIVE_EVENTS = 512;

function eventHasOpenInteractiveRow(event: ChatMsgEvent): boolean {
  return event.messages.some(isOpenInteractiveRow);
}

function canCoalesceUnrangedSingleRow(previous: ChatMsgEvent, next: ChatMsgEvent): boolean {
  return previous.tab_id === next.tab_id
    && previous.source_session_id === next.source_session_id
    && previous.session_binding_nonce === next.session_binding_nonce
    && previous.start_offset == null && previous.offset == null
    && next.start_offset == null && next.offset == null
    && !previous.appends?.length && !next.appends?.length
    && previous.messages.length === 1 && next.messages.length === 1
    && previous.messages[0].id === next.messages[0].id
    && !eventHasOpenInteractiveRow(previous);
}

function enqueuePendingLiveEvent(
  queue: ChatMsgEvent[],
  payload: ChatMsgEvent,
  coalesceUnrangedRow: boolean,
): boolean {
  if (coalesceUnrangedRow && queue.length > 0 && canCoalesceUnrangedSingleRow(queue[queue.length - 1], payload)) {
    queue[queue.length - 1] = payload;
    return false;
  }
  if (queue.length < MAX_PENDING_LIVE_EVENTS) {
    queue.push(payload);
    return false;
  }
  const evictIndex = queue.findIndex((queued) => !eventHasOpenInteractiveRow(queued));
  if (evictIndex >= 0) {
    queue.splice(evictIndex, 1);
    queue.push(payload);
  } else if (eventHasOpenInteractiveRow(payload)) {
    queue.push(payload);
  }
  return true;
}

function bindingKey(sessionId: string | null, nonce: string | null | undefined): string {
  return `${sessionId ?? ""}|${nonce ?? ""}`;
}

function batchRange(start: number | undefined, end: number | undefined, kind?: "bytes" | "items"): TranscriptRange | null {
  if (start == null || end == null || end <= 0) return null;
  return { start, end, unit: kind };
}

export function useChatSession({
  tabId,
  cwd,
  agentSessionId,
  sessionBindingNonce,
  onError,
  active = true,
  retainAttachment = false,
  pauseAttachment = false,
  diagnosticSink,
  allowUnboundAuthority = false,
  localAttempt,
  followTailRef: suppliedFollowTailRef,
  scrollRef,
  history,
  live = true,
  queueSendsBehindTurn = false, activeTurnFlowId = null,
  hostRows,
  transcriptOrder,
  showLiveTools = false,
  activityKind,
  mountedRangeKeysRef,
  switchHandoff,
}: {
  tabId: string;
  cwd?: string | null;
  agentSessionId: string | null;
  sessionBindingNonce: string | null | undefined;
  onError?: (msg: string) => void;
  /** Visibility starts the first attachment. Retained views keep it until unmount. */
  active?: boolean;
  retainAttachment?: boolean;
  pauseAttachment?: boolean;
  diagnosticSink?: ChatSessionDiagnosticSink;
  /** Plugin chatBackend tabs have tab-owned backing without a PTY session id. */
  allowUnboundAuthority?: boolean;
  localAttempt?: import("./chatDeliveryModel").DeliverySend["localAttempt"];
  followTailRef?: MutableRefObject<boolean>;
  scrollRef?: MutableRefObject<HTMLDivElement | null>;
  /** Runtime history replay state; its completion re-reads the transcript snapshot. */
  history?: RuntimeHistoryState;
  /** Rows keep committing to the store; a held view renders them when live again. */
  live?: boolean;
  queueSendsBehindTurn?: boolean; activeTurnFlowId?: string | null;
  hostRows?:readonly ChatMessage[];
  transcriptOrder?: TranscriptOrder;
  showLiveTools?: boolean;
  /** The tab's agent activity; a turn ending re-reads held system sends once. */
  activityKind?: TabActivity["kind"];
  mountedRangeKeysRef?: MutableRefObject<MountedEnrichRange | null>;
  switchHandoff?: SwitchHandoffState | null;
}) {
  const activatedRef = useRef(false);
  if (active) activatedRef.current = true;
  const retainWindow = active || (retainAttachment && activatedRef.current);
  const attachmentActive = retainWindow && !pauseAttachment;
  const windowKey = transcriptWindowKey(tabId, agentSessionId);
  carryPendingArchivedWindow(tabId, agentSessionId, sessionBindingNonce);
  const { transcript, anchorKey, snapshotBinding } = useTranscriptWindow(windowKey, live, retainWindow);
  const hasHeldWindow = (key: string, nonce: string | null | undefined) =>
    hasHeldSnapshotBinding(readTranscriptWindow(key).snapshotBinding, key, nonce);
  const [loading, setLoading] = useState(() => !hasHeldWindow(windowKey, sessionBindingNonce));
  const [error, setError] = useState<string | null>(null);
  const [listenerReady, setListenerReady] = useState(false);
  const [listenerGeneration, setListenerGeneration] = useState(0);
  const [attachmentState, setAttachmentState] = useState<ChatAttachmentState>("idle");
  const [transcriptUnavailable, setTranscriptUnavailable] =
    useState<ChatUnavailableReason | null>(null);
  const onErrorRef = useRef(onError);
  const diagnosticSinkRef = useRef(diagnosticSink);
  const activeRef = useRef(attachmentActive);
  const agentSessionIdRef = useRef(agentSessionId);
  const sessionBindingNonceRef = useRef(sessionBindingNonce);
  const allowUnboundAuthorityRef = useRef(allowUnboundAuthority);
  const attachmentStateRef = useRef(attachmentState);
  const windowKeyRef = useRef(windowKey);
  const requestedAuthorityRef = useRef<TranscriptAuthority | null>(null);
  const adoptedAuthorityRef = useRef<{
    sourceSessionId: string | null;
    sessionBindingNonce: string | null;
  }>({
    sourceSessionId: agentSessionId,
    sessionBindingNonce: sessionBindingNonce ?? null,
  });
  /** Bindings this hook has actually subscribed to. An event carrying one of
   *  them after the tab moved on is proof our own subscription went stale. */
  const adoptedBindingsRef = useRef(new Set<string>());
  /** A chat that never held a session is not recovering history, it is new. */
  const hadBoundSessionRef = useRef(agentSessionId != null);
  const internalFollowTailRef = useRef(true);
  const followTailRef = suppliedFollowTailRef ?? internalFollowTailRef;
  const recoveryQueuedRef = useRef(false);
  const resumeCursorRef = useRef<{ token: string; offset: number; authority: string } | null>(null);
  const resumeFlightRef = useRef<ReturnType<typeof createChatAttachFlight<void>> | null>(null);
  if (!resumeFlightRef.current) resumeFlightRef.current = createChatAttachFlight<void>();
  const resumeSequenceRef = useRef(0);
  const resumeLifetimeRef = useRef(0);
  const resumeAbortRef = useRef<AbortController | null>(null);
  const resumeUnsupportedAuthorityRef = useRef<string | null>(null);
  const coldRecoveryRef = useRef(false);
  const pendingLiveEventsRef = useRef<ChatMsgEvent[]>([]);
  const pendingLiveOverflowRef = useRef<TranscriptAuthority | null>(null);
  const snapshotOnNextLiveEventRef = useRef(false);
  const sendStatusInFlightRef = useRef(false);
  const sendStatusQueuedRef = useRef(false);
  const sendStatusRememberRef = useRef(false);

  onErrorRef.current = onError;
  diagnosticSinkRef.current = diagnosticSink;
  activeRef.current = attachmentActive;
  agentSessionIdRef.current = agentSessionId;
  sessionBindingNonceRef.current = sessionBindingNonce;
  allowUnboundAuthorityRef.current = allowUnboundAuthority;
  attachmentStateRef.current = attachmentState;
  windowKeyRef.current = windowKey;
  if (agentSessionId != null) hadBoundSessionRef.current = true;
  useEffect(() => () => forgetPendingEchoStamps(windowKey), [windowKey]);

  const emitDiagnostic = useCallback((event: ChatSessionDiagnosticEvent) => {
    diagnosticSinkRef.current?.(event);
  }, []);

  const observeSubscription = useCallback((
    edge: "owned" | "released",
    subscriptionId: string,
  ) => {
    emitDiagnostic({
      edge: edge === "owned" ? "subscription_owned" : "subscription_released",
      tabId,
      subscriptionId,
    });
  }, [emitDiagnostic, tabId]);

  const attachment = useChatAttachment(tabId, observeSubscription);
  const interruptedStartRecoveryRef = useRef(false);
  const pendingReconcileAttachRef = useRef(false);
  const liveEventFailedRecoveryRef = useRef(false);
  const abortedListenerRecoveryRef = useRef(false);
  const listenerStartingRef = useRef(false);
  const failedStartRef = useRef<string | null>(null);
  const wantedGenerationRef = useRef(0);
  const { begin: beginAttach, generation } = attachment;
  const attachmentRef = useRef(attachment);
  attachmentRef.current = attachment;

  const commitBatch = useCallback((
    kind: TranscriptBatch["kind"],
    authority: { sourceSessionId: string | null; sessionBindingNonce: string | null },
    range: TranscriptRange | null,
    rows: ChatMessage[],
  ) => commitTranscriptBatch(windowKeyRef.current, { kind, authority, range, rows }, !followTailRef.current), [followTailRef]);

  // Only the attach read may leave echo stamps pending: its snapshot is still on the way. Other reads stamp what is loaded.
  const runSendReconcile = useCallback(async (rememberAbsent: boolean) => {
    const presence = remoteChatPeer(parseCompositeTabId(tabId)?.peerId)?.presence;
    if (presence && presence !== "online") return;
    sendStatusRememberRef.current ||= rememberAbsent;
    if (sendStatusInFlightRef.current) {
      sendStatusQueuedRef.current = true;
      return;
    }
    sendStatusInFlightRef.current = true;
    try {
      do {
        sendStatusQueuedRef.current = false;
        const remember = sendStatusRememberRef.current;
        sendStatusRememberRef.current = false;
        const authority = bindingKey(agentSessionIdRef.current, sessionBindingNonceRef.current);
        const key = windowKeyRef.current;
        const statuses = await reconcileTrackedChatMessages(tabId);
        if (key === windowKeyRef.current && authority === bindingKey(agentSessionIdRef.current, sessionBindingNonceRef.current)) {
          for (const status of statuses) stampConfirmedTranscriptRow(key, status, remember);
        }
      } while (sendStatusQueuedRef.current);
    } catch {
      return;
    } finally {
      sendStatusInFlightRef.current = false;
    }
  }, [tabId]);
  const reconcileSendStatuses = useCallback(() => runSendReconcile(false), [runSendReconcile]);

  const requestAttach = useCallback((cause = "attachment") => {
    if (!canRetryChatStart(attachmentStateRef.current, cause)) return;
    if (cause !== "read_interrupted") interruptedStartRecoveryRef.current = false;
    if (cause !== "live_event_in_failed" && cause !== "read_interrupted") liveEventFailedRecoveryRef.current = false;
    wantedGenerationRef.current += 1;
    const requested = requestedAuthorityRef.current;
    // Overflow during an active same-authority attach raises wantedGeneration so
    // one follow-up attach runs when it ends, without launching a duplicate concurrently.
    if (cause === "resync:overflow" && attachmentStateRef.current === "attaching"
      && requested?.source_session_id === agentSessionIdRef.current
      && requested.session_binding_nonce === (sessionBindingNonceRef.current ?? null)) return;
    frontendBootDiagnostic("chat-scroll", { chat: { scope: tabId, edge: "cold_attach", at: performance.now(),
      state: { cause, state: attachmentStateRef.current, session: agentSessionIdRef.current, nonce: sessionBindingNonceRef.current } } });
    // Keep same-authority events buffered across ordinary attaches, but discard pre-overflow/pre-reconnect backlog on a fresh full resync.
    const currentSession = agentSessionIdRef.current;
    const currentNonce = sessionBindingNonceRef.current ?? null;
    if (cause === "resync:overflow" || cause === "resync:epoch_changed"
      || cause === "pending_recover_gap" || cause === "stream_reconnected") {
      pendingLiveEventsRef.current = [];
      pendingLiveOverflowRef.current = null;
    } else {
      pendingLiveEventsRef.current = pendingLiveEventsRef.current.filter((event) =>
        event.tab_id === tabId && canAdoptTranscriptAuthority(event, currentSession, currentNonce, allowUnboundAuthorityRef.current),
      );
      if (
        pendingLiveOverflowRef.current != null
        && !canAdoptTranscriptAuthority(pendingLiveOverflowRef.current, currentSession, currentNonce, allowUnboundAuthorityRef.current)
      ) {
        pendingLiveOverflowRef.current = null;
      }
    }
    snapshotOnNextLiveEventRef.current = false;
    const authority = readTranscriptWindow(windowKeyRef.current).transcript.authority;
    if (authority != null && (
      authority.sourceSessionId !== agentSessionIdRef.current
      || authority.sessionBindingNonce !== (sessionBindingNonceRef.current ?? null)
    )) {
      resetTranscriptWindow(windowKeyRef.current);
      clearPersistedChatScrollState(windowKeyRef.current);
    }
    setError(null);
    setTranscriptUnavailable(null);
    setLoading(!hasHeldWindow(windowKeyRef.current, sessionBindingNonceRef.current));
    attachmentStateRef.current = "attaching";
    setAttachmentState("attaching");
    requestedAuthorityRef.current = {
      source_session_id: agentSessionIdRef.current,
      session_binding_nonce: sessionBindingNonceRef.current ?? null,
    };
    resumeLifetimeRef.current += 1;
    resumeAbortRef.current?.abort();
    resumeAbortRef.current = null;
    resumeCursorRef.current = null;
    resumeFlightRef.current?.cancelPending();
    beginAttach();
    void runSendReconcile(true);
  }, [beginAttach, runSendReconcile, tabId]);

  const markAttached = useCallback(() => {
    interruptedStartRecoveryRef.current = false;
    pendingReconcileAttachRef.current = false;
    liveEventFailedRecoveryRef.current = false;
    markTranscriptSnapshotReady(windowKeyRef.current, sessionBindingNonceRef.current);
    adoptChatStartTiming(tabId);
    attachmentStateRef.current = "attached";
    if (parseCompositeTabId(tabId)) {
      setRemoteChatFailure(tabId);
      publishRemoteTransportState(tabId, "chat", "available");
    }
    setAttachmentState("attached");
    setError(null);
    setTranscriptUnavailable(null);
    setLoading(false);
  }, [tabId]);

  const rememberCursor = useCallback((payload: Pick<ChatMsgEvent, "cursor" | "offset" | "source_session_id" | "session_binding_nonce"> & { file_length?: number },
    outcome: TranscriptOutcome) => {
    if (payload.cursor == null || payload.offset == null
      || !["adopted", "rotated", "ignored_empty"].includes(outcome)) return;
    if (isByteResumeCursor(payload.cursor)) {
      const authority = bindingKey(payload.source_session_id, payload.session_binding_nonce);
      const previous = resumeCursorRef.current;
      if (previous?.authority === authority && previous.offset > payload.offset) return;
      resumeCursorRef.current = { token: payload.cursor, offset: payload.offset, authority };
      const known = rememberedKnownWindow(payload, readTranscriptMemo(windowKeyRef.current), "bytes");
      if (known) rememberTranscriptWindow(windowKeyRef.current, known);
      return;
    }
    if (parseItemCountingCursor(payload.cursor) != null) {
      const known = rememberedKnownWindow(payload, readTranscriptMemo(windowKeyRef.current), "items");
      if (known) rememberTranscriptWindow(windowKeyRef.current, known);
    }
  }, []);

  const replayLiveEvents = useCallback((events: readonly ChatMsgEvent[]): boolean => {
    const own = events.filter((payload) => payload.tab_id === tabId);
    if (own.length === 0) return false;
    const snapshotFirst = snapshotOnNextLiveEventRef.current;
    snapshotOnNextLiveEventRef.current = false;
    const outcomes = commitTranscriptReplay(
      windowKeyRef.current,
      own.map((payload) => ({
        authority: {
          sourceSessionId: payload.source_session_id,
          sessionBindingNonce: payload.session_binding_nonce,
        },
        range: batchRange(payload.start_offset, payload.offset, payload.offset_kind),
        cursor: payload.cursor,
        messages: payload.messages,
        appends: payload.appends,
      })),
      { snapshotFirst, reading: !followTailRef.current },
    );
    let recover = false;
    for (let index = 0; index < own.length; index++) {
      rememberCursor(own[index], outcomes[index].cursorOutcome);
      if (needsRecovery(outcomes[index].outcome)) recover = true;
    }
    return recover;
  }, [followTailRef, rememberCursor, tabId]);

  const commitLiveEvent = useCallback((payload: ChatMsgEvent): TranscriptOutcome => {
    if (payload.tab_id !== tabId) return "ignored_empty";
    const authority = {
      sourceSessionId: payload.source_session_id,
      sessionBindingNonce: payload.session_binding_nonce,
    };
    // Appends resolve against the rows committed now, so queued events extend what precedes them.
    const appended = payload.appends?.length
      ? resolveTranscriptAppends(windowKeyRef.current, authority, payload.appends) : null;
    const batch: TranscriptBatch = {
      kind: "delta",
      authority,
      range: batchRange(payload.start_offset, payload.offset, payload.offset_kind),
      itemCursor: parseItemCountingCursor(payload.cursor),
      rows: appended ? [...payload.messages, ...appended.rows] : payload.messages,
    };
    const snapshot = snapshotOnNextLiveEventRef.current;
    snapshotOnNextLiveEventRef.current = false;
    const outcome = snapshot
      ? reconcileTranscriptWindow(windowKeyRef.current, { ...batch, kind: "snapshot" })
      : commitTranscriptBatch(windowKeyRef.current, batch, !followTailRef.current);
    rememberCursor(payload, outcome);
    // A row whose base this window does not hold can only be restored by a full row.
    return appended?.verdicts.includes("mismatch") ? "recover_gap" : outcome;
  }, [commitBatch, rememberCursor, tabId]);

  const requestRecoveryAttach = useCallback((cold = false, cause = "retry") => {
    coldRecoveryRef.current ||= cold;
    if (recoveryQueuedRef.current) return;
    recoveryQueuedRef.current = true;
    queueMicrotask(() => {
      recoveryQueuedRef.current = false;
      if (!activeRef.current) return;
      const cursor = resumeCursorRef.current;
      const authority = bindingKey(agentSessionIdRef.current, sessionBindingNonceRef.current);
      const forceCold = coldRecoveryRef.current;
      coldRecoveryRef.current = false;
      frontendBootDiagnostic("chat-scroll", { chat: { scope: tabId, edge: "recovery_requested", at: performance.now(),
        state: { cause, forceCold, state: attachmentStateRef.current, cursor: cursor?.token ?? null, authority } } });
      if (forceCold || attachmentStateRef.current !== "attached" || cursor == null || cursor.authority !== authority
        || resumeUnsupportedAuthorityRef.current === authority) {
        resumeCursorRef.current = null;
        if (forceCold) forgetTranscriptWindowCursor(windowKeyRef.current);
        requestAttach(cause);
        return;
      }
      const lifetime = resumeLifetimeRef.current;
      const isCurrent = () => activeRef.current && resumeLifetimeRef.current === lifetime
        && bindingKey(agentSessionIdRef.current, sessionBindingNonceRef.current) === authority;
      const sequence = ++resumeSequenceRef.current;
      void resumeFlightRef.current!.run(`${lifetime}:${sequence}`, async () => {
        const currentCursor = resumeCursorRef.current;
        if (!isCurrent() || currentCursor?.authority !== authority) return;
        const controller = new AbortController();
        resumeAbortRef.current = controller;
        let resumeUnsupported = false;
        try {
        const outcome = await resumeChatCursor(currentCursor.token,
          async token => {
            const result = await invoke<ChatResumeResult>("chat_resume", { tabId, cursor: token, signal: controller.signal });
            if (result.kind === "unsupported") resumeUnsupported = true;
            frontendBootDiagnostic("chat-scroll", { chat: { scope: tabId, edge: "resume_result", at: performance.now(),
              state: { kind: result.kind, ...("reason" in result ? { reason: result.reason } : {}),
                ...("source_kind" in result ? { sourceKind: result.source_kind } : {}) } } });
            return result;
          },
          delta => {
            if (!canAdoptTranscriptAuthority(delta, agentSessionIdRef.current, sessionBindingNonceRef.current ?? null)) {
              throw new Error("Chat resume authority mismatch");
            }
            return !needsRecovery(commitLiveEvent({ ...delta, tab_id: tabId, offset_kind: "bytes" }));
          },
          isCurrent,
          { maxRows: followTailRef.current ? RESUME_TAIL_ROW_LIMIT : undefined },
        );
        if (outcome === "attach" && isCurrent()) {
          resumeCursorRef.current = null;
          if (resumeUnsupported) resumeUnsupportedAuthorityRef.current = authority;
          else if (followTailRef.current) forgetTranscriptWindowCursor(windowKeyRef.current);
          requestAttach("resume_fallback");
        }
        } finally {
          if (resumeAbortRef.current === controller) resumeAbortRef.current = null;
        }
      }).catch((error: unknown) => {
        // A lost carrier interrupts this read; the stream reconnect requests recovery again.
        if (isCurrent() && !isInterruptedChatRead(error)) setError(error instanceof Error ? error.message : String(error));
      });
    });
  }, [commitLiveEvent, requestAttach, tabId]);

  const observeChatSendStatus = useCallback((status: ChatSendStatus) => {
    const normalized = normalizeChatSendStatusTab(tabId, status);
    if (!normalized) return;
    observeDeliveryStatus(normalized);
    stampConfirmedTranscriptRow(windowKeyRef.current, normalized, true);
    void reconcileSendStatuses();
  }, [reconcileSendStatuses, tabId]);

  useChatSendStatusSubscription(tabId, observeChatSendStatus, reconcileSendStatuses);
  useIdleHeldSendReconcile(tabId, activityKind, reconcileSendStatuses);

  const isCurrentOlderRead = useCallback((generationAtRequest: number, signal: AbortSignal) =>
    !signal.aborted && activeRef.current && attachmentStateRef.current === "attached"
    && windowKeyRef.current === windowKey && sessionBindingNonceRef.current === sessionBindingNonce
    && attachmentRef.current.isCurrent(generationAtRequest), [sessionBindingNonce, windowKey]);

  const loadOlderPage = useCallback(async (beforeOffset: number, maxBytes: number, signal: AbortSignal) => {
    const generationAtRequest = attachmentRef.current.generation;
    if (!isCurrentOlderRead(generationAtRequest, signal)) return null;
    const requestedAt = performance.now();
    try {
      const offsetKind = transcriptOffsetKind(readTranscriptWindow(windowKeyRef.current).transcript);
      const res = await invoke<ChatBackfillResult>("chat_backfill", { tabId, beforeOffset, offsetKind, maxBytes, signal });
      if (
        !isCurrentOlderRead(generationAtRequest, signal)
        || !canAdoptTranscriptAuthority(
          res,
          agentSessionIdRef.current,
          sessionBindingNonceRef.current ?? null,
          allowUnboundAuthorityRef.current,
        )
      ) {
        return null;
      }
      if (res.start_offset < 0 || res.start_offset >= beforeOffset) {
        return { cursor: res.start_offset, consumedBytes: 0, rows: 0 };
      }
      // The window let go of its stored pages during the read, so this page no longer joins it.
      if (beforeOffset !== SOURCE_END
        && transcriptBackfillCursor(readTranscriptWindow(windowKeyRef.current).transcript) === SOURCE_END) return null;
      const page = res.messages ?? [];
      const receivedAt = performance.now();
      const outcome = commitBatch(
        "backfill",
        {
          sourceSessionId: res.source_session_id,
          sessionBindingNonce: res.session_binding_nonce,
        },
        { start: res.start_offset, end: res.end_offset, unit: res.offset_kind },
        page,
      );
      frontendBootDiagnostic("chat-scroll", { chat: { scope: tabId, edge: "backfill_merged", at: performance.now(),
        state: { beforeOffset, rows: page.length, requestMs: receivedAt - requestedAt, mergeMs: performance.now() - receivedAt, outcome } } });
      const rawSpan = Math.min(beforeOffset, res.end_offset) - res.start_offset;
      return outcome === "adopted" ? {
        cursor: res.start_offset,
        consumedBytes: offsetKind === "items" ? 0
          : page.length > 0 ? Math.min(rawSpan, maxBytes) : rawSpan,
        rows: page.length,
        messages: page,
        olderLost: res.older_lost,
      } : null;
    } catch (e) {
      if (isCurrentOlderRead(generationAtRequest, signal)) onErrorRef.current?.(e instanceof Error ? e.message : String(e));
      return null;
    }
  }, [commitBatch, isCurrentOlderRead, tabId]);

  const [historyRevision, setHistoryRevision] = useState(0);
  const loadHistoryPage = useCallback(async (message: ChatMessage, signal: AbortSignal) => {
    const marker = message.timelineMarker;
    if (marker?.kind !== "history_gap") return null;
    const generationAtRequest = attachmentRef.current.generation;
    if (!isCurrentOlderRead(generationAtRequest, signal)) return null;
    try {
      const res = await invoke<{ messages?: ChatMessage[]; reset_required?: boolean }>("chat_history_page", {
        tabId, source: marker.source, sessionId: marker.session_id, beforeOffset: marker.before_offset, cursor: marker.cursor, signal,
      });
      if (!isCurrentOlderRead(generationAtRequest, signal)) return null;
      if (res.reset_required) {
        resetTranscriptWindow(windowKeyRef.current, true);
        setHistoryRevision(revision => revision + 1);
        requestRecoveryAttach(true, "history_source_changed");
        return null;
      }
      return res.messages ?? [];
    } catch (e) {
      if (!isCurrentOlderRead(generationAtRequest, signal)) return null;
      throw e;
    }
  }, [isCurrentOlderRead, requestRecoveryAttach, tabId]);

  const historyRef = useRef(history);
  const historySettled = runtimeHistorySettled(historyRef.current, history);
  const historyLoading = history === "loading";
  const snapshotReady = snapshotBinding === `${windowKey}|${sessionBindingNonce ?? ""}`;
  useLayoutEffect(() => {
    historyRef.current = history;
    if (!attachmentActive || !historySettled) return;
    if (transcriptOffsetKind(readTranscriptWindow(windowKey).transcript) !== "bytes") {
      forgetTranscriptWindowCursor(windowKey);
    }
    requestAttach("history_settled");
  }, [attachmentActive, history, historySettled, requestAttach, windowKey]);

  const view = useChatWindowView({
    hostRows,
    transcriptOrder,
    liveToolsScope: showLiveTools ? `${windowKey}|${sessionBindingNonce ?? ""}` : null, turnRunning: activityKind != null ? activityKind === "working" : queueSendsBehindTurn,
    mountedRangeKeysRef,
    cwd,
    queueSendsBehindTurn, activeTurnFlowId,
    localAttempt,
    tabId,
    agentSessionId,
    windowKey,
    transcript,
    attachedAuthority: snapshotReady
      ? { sourceSessionId: agentSessionId, sessionBindingNonce: sessionBindingNonce ?? null } : null,
    attachmentGeneration: generation,
    historyRevision,
    historyReady: attachmentActive && snapshotReady && attachmentState === "attached" && !historyLoading && !historySettled,
    anchorKey,
    followTailRef,
    scrollRef,
    loadOlderPage,
    loadHistoryPage,
  });
  const { committedRows } = view;
  const switchHold = useProviderSwitchHold({ tabId, agentSessionId, windowKey, sessionBindingNonce, switchHandoff,
    resetToken: historyRevision, committedRows, allMessages: view.allMessages, enrichedMessages: view.enrichedMessages,
    snapshotReady, windowAuthority: transcript.authority, attachmentState });

  useEffect(() => {
    if (!attachmentActive) {
      pendingReconcileAttachRef.current = false;
      pendingLiveEventsRef.current = [];
      pendingLiveOverflowRef.current = null;
      adoptedBindingsRef.current.clear();
      setListenerReady(false);
      setLoading(false);
      setTranscriptUnavailable(null);
      attachmentStateRef.current = "idle";
      setAttachmentState("idle");
      return;
    }
    let cancelled = false;
    let unlisten: UnlistenFn | null = null;
    let unlistenTest: (() => void) | null = null;
    const eventName = `tab-chat-msg-${tabId}`;
    const remote = parseCompositeTabId(tabId);
    const stopRemoteSignals = remote ? onRemoteTabEventSignal(eventName, signal => {
      if (signal === "resync") requestRecoveryAttach(false, "stream_reconnected");
    }) : undefined;
    const stopRemoteTransport = remote ? onRemoteTransportState(change => {
      if (change.ordinaryTabId === tabId && change.channel === "chat" && change.availability === "available"
        && attachmentStateRef.current === "failed") {
        requestRecoveryAttach(false, "stream_reconnected");
      }
    }) : undefined;
    const stopPeerRail = remote ? peerEventRail.observe(remote.peerId, event => {
      if (event.type !== "reconcile") return;
      if (attachmentStateRef.current === "failed") requestRecoveryAttach(false, "stream_reconnected");
      else if (attachmentStateRef.current === "attaching") pendingReconcileAttachRef.current = true;
    }) : undefined;
    const listenerStartedAt = performance.now();
    listenerStartingRef.current = true;
    setLoading(!hasHeldWindow(windowKeyRef.current, sessionBindingNonceRef.current));
    (async () => {
      try {
        unlisten = await listen<ChatMsgEvent>(
          eventName,
          (ev) => {
            if (cancelled) return;
            const traceAuthority = { tab: ev.payload.tab_id, session: ev.payload.source_session_id, nonce: ev.payload.session_binding_nonce,
              epoch: (ev.payload as ChatMsgEvent & { diagnostic_epoch?: number }).diagnostic_epoch, generation: listenerGeneration };
            const traceRows = DEV_BUILD && ev.payload.appends?.length
              ? [...ev.payload.messages, ...resolveTranscriptAppends(windowKeyRef.current, {
                sourceSessionId: ev.payload.source_session_id, sessionBindingNonce: ev.payload.session_binding_nonce,
              }, ev.payload.appends, true).rows]
              : ev.payload.messages;
            if (DEV_BUILD) {
              const current = ev.payload.tab_id === tabId && ev.payload.source_session_id === agentSessionIdRef.current
                && ev.payload.session_binding_nonce === (sessionBindingNonceRef.current ?? null);
              const live = (ev.payload as ChatMsgEvent & { diagnostic_live?: { kind?: string; turn?: string } }).diagnostic_live;
              chatResponsivenessTrace.arrival(traceAuthority, traceRows, current ? live : undefined);
            }
            const diagnosticBase = {
              tabId,
              sourceSessionId: ev.payload.source_session_id,
              sessionBindingNonce: ev.payload.session_binding_nonce,
              messageIds: [...ev.payload.messages, ...(ev.payload.appends ?? [])].map((message) => message.id),
              tailSignature: tailSignatureOf(ev.payload.messages),
            };
            emitDiagnostic({ edge: "event_arrival", ...diagnosticBase });
            const addressedToThisTab = ev.payload.tab_id === tabId;
            if (
              !addressedToThisTab
              || !canAdoptTranscriptAuthority(
                ev.payload,
                agentSessionIdRef.current,
                sessionBindingNonceRef.current ?? null,
                allowUnboundAuthorityRef.current,
              )
            ) {
              emitDiagnostic({ edge: "authority_drop", ...diagnosticBase });
              // Another tab's delta says nothing about this tab's subscription,
              // even when it carries a binding this tab once adopted.
              if (!addressedToThisTab) return;
              const ownStream = adoptedBindingsRef.current.has(bindingKey(
                ev.payload.source_session_id,
                ev.payload.session_binding_nonce,
              ));
              if (ownStream && attachmentStateRef.current === "attached") requestRecoveryAttach(false, "authority_drop");
              return;
            }
            if (DEV_BUILD) chatResponsivenessTrace.observe("authority_adopt", traceAuthority, traceRows);
            emitDiagnostic({ edge: "authority_adopt", ...diagnosticBase });
            adoptedAuthorityRef.current = {
              sourceSessionId: ev.payload.source_session_id,
              sessionBindingNonce: ev.payload.session_binding_nonce,
            };
            if (attachmentStateRef.current === "idle" || attachmentStateRef.current === "attaching" || attachmentStateRef.current === "failed") {
              if (enqueuePendingLiveEvent(pendingLiveEventsRef.current, ev.payload, attachmentStateRef.current === "attaching")) {
                pendingLiveOverflowRef.current = {
                  source_session_id: ev.payload.source_session_id,
                  session_binding_nonce: ev.payload.session_binding_nonce,
                };
                wantedGenerationRef.current += 1;
              }
              // Never mark a failed/disconnected chat attached from a live event before a fresh snapshot lands.
              if (attachmentStateRef.current === "failed" && !liveEventFailedRecoveryRef.current) {
                liveEventFailedRecoveryRef.current = true;
                requestRecoveryAttach(true, "live_event_in_failed");
              }
              return;
            }
            if (needsRecovery(commitLiveEvent(ev.payload))) requestRecoveryAttach(true, "recover_gap");
            if (chunkMayChangeTrackedSend(ev.payload.messages, readChatSends(tabId))) void reconcileSendStatuses();
            emitDiagnostic({ edge: "state_enqueued", ...diagnosticBase });
            if (attachmentStateRef.current !== "attached") markAttached();
          },
        );
        if (cancelled) {
          unlisten();
          return;
        }
        listenerStartingRef.current = false;
        abortedListenerRecoveryRef.current = false;
        const elapsedMs = Math.round(performance.now() - listenerStartedAt);
        if (elapsedMs >= 2_000) recordClientHealth({ event: "chat-connect-slow", tabId, elapsedMs, listenerMs: elapsedMs });
        emitDiagnostic({ edge: "listener_owned", tabId });
        unlistenTest = listenForTestChatReplies(tabId, commitLiveEvent);
        requestAttach("listener_owned");
        setListenerReady(true);
      } catch (e) {
        if (cancelled) return;
        listenerStartingRef.current = false;
        if (e instanceof DOMException && e.name === "AbortError" && !abortedListenerRecoveryRef.current) {
          abortedListenerRecoveryRef.current = true;
          attachmentStateRef.current = "idle";
          setAttachmentState("idle");
          setError(null);
          setLoading(false);
          setListenerGeneration(previous => previous + 1);
          return;
        }
        abortedListenerRecoveryRef.current = false;
        const msg = e instanceof Error ? e.message : String(e);
        attachmentStateRef.current = "failed";
        setAttachmentState("failed");
        setError(msg);
        setLoading(false);
        if (parseCompositeTabId(tabId)) setRemoteChatFailure(tabId, remoteChatFailure(e));
        else onErrorRef.current?.(msg);
      }
    })();
    return () => {
      cancelled = true;
      listenerStartingRef.current = false;
      pendingReconcileAttachRef.current = false;
      stopRemoteSignals?.();
      stopRemoteTransport?.();
      stopPeerRail?.();
      unlisten?.();
      if (unlisten) emitDiagnostic({ edge: "listener_released", tabId });
      unlistenTest?.();
      setListenerReady(false);
      attachmentRef.current.release();
      resumeLifetimeRef.current += 1;
      resumeAbortRef.current?.abort();
      resumeAbortRef.current = null;
      resumeCursorRef.current = null;
      resumeFlightRef.current?.cancelPending();
      pendingLiveEventsRef.current = [];
      pendingLiveOverflowRef.current = null;
      adoptedBindingsRef.current.clear();
      attachmentStateRef.current = "idle";
      requestedAuthorityRef.current = null;
    };
  }, [
    attachmentActive,
    listenerGeneration,
    commitLiveEvent,
    emitDiagnostic,
    markAttached,
    rememberCursor,
    requestRecoveryAttach,
    reconcileSendStatuses,
    requestAttach,
    tabId,
  ]);

  useEffect(() => {
    if (switchHold.deferAttach || !needsTranscriptAttachment(
      requestedAuthorityRef.current, agentSessionId, sessionBindingNonce, attachmentActive, listenerReady,
    )) return;
    const adopted = adoptedAuthorityRef.current;
    if (adopted.sourceSessionId !== agentSessionId
      || adopted.sessionBindingNonce !== (sessionBindingNonce ?? null)) {
      attachmentRef.current.adopt(null);
    }
    requestAttach("authority_changed");
  }, [attachmentActive, agentSessionId, listenerReady, requestAttach, sessionBindingNonce, switchHold.deferAttach]);

  useEffect(() => {
    if (!attachmentActive || !listenerReady) return;
    const owner = attachmentRef.current;
    const generationAtRequest = generation;
    const wantedAtRequest = wantedGenerationRef.current;
    const requestedSessionId = agentSessionIdRef.current;
    const requestedSessionBindingNonce = sessionBindingNonceRef.current ?? null;
    const requestedSubscriptionId = owner.requestedSubscriptionId();
    if (failedStartRef.current === requestedSubscriptionId) return;
    const controller = new AbortController();
    let cancelled = false;
    (async () => {
      try {
        if (!owner.isCurrent(generationAtRequest)) return;
        emitDiagnostic({
          edge: "snapshot_request",
          tabId,
          sourceSessionId: requestedSessionId,
          sessionBindingNonce: requestedSessionBindingNonce,
        });
        const timing = beginChatStartTiming(tabId);
        const res = await runChatStart(tabId, requestedSubscriptionId, signal => invoke<ChatStartResult>("chat_start", {
            tabId, agentSessionId: requestedSessionId, subscriptionId: requestedSubscriptionId,
            knownWindow: knownWindowForAuthority(retainedTranscriptMemo(windowKeyRef.current),
              requestedSessionId, requestedSessionBindingNonce),
            ...(followTailRef.current ? {} : { followTail: false }),
            signal,
          }).then(result => {
            if (signal.aborted) owner.discardForeign(result.subscription_id);
            return result;
          }), controller.signal);
        chatStartTimingEdge(timing, "response", res);
        if (cancelled || !owner.isCurrent(generationAtRequest)) {
          owner.discardForeign(res.subscription_id);
          return;
        }
        const tabAuthorityUnchanged =
          agentSessionIdRef.current === requestedSessionId
          && (sessionBindingNonceRef.current ?? null) === requestedSessionBindingNonce;
        const canAdoptSnapshot =
          tabAuthorityUnchanged
          && canAdoptTranscriptAuthority(
            res,
            requestedSessionId,
            requestedSessionBindingNonce,
            allowUnboundAuthorityRef.current,
          );
        if (!canAdoptSnapshot) {
          owner.discardForeign(res.subscription_id);
          emitDiagnostic({
            edge: "authority_drop",
            tabId,
            sourceSessionId: res.source_session_id,
            sessionBindingNonce: res.session_binding_nonce,
            messageIds: (res.messages ?? []).map((message) => message.id),
            tailSignature: tailSignatureOf(res.messages ?? []),
          });
          if (requestedSessionId == null && !allowUnboundAuthorityRef.current) {
            if (tabAuthorityUnchanged && res.pending === true && chatStartBatchKind(res.kind) === "snapshot"
              && transcriptAuthorityMatches(res, requestedSessionId, requestedSessionBindingNonce)
              && hasMaterializedArchivedRows(res.archived_messages)) {
              reconcileArchivedWindow(windowKeyRef.current, { sourceSessionId: res.source_session_id, sessionBindingNonce: res.session_binding_nonce }, res.archived_messages);
            }
            owner.adopt(null);
            attachmentStateRef.current = "awaiting_session";
            setAttachmentState("awaiting_session");
            setLoading(false);
            setError(null);
            return;
          }
          // The tab never moved, so nothing will re-ask on its behalf; settle
          // into failed so the notice is shown beside kept rows and retry works.
          if (tabAuthorityUnchanged) {
            failedStartRef.current = requestedSubscriptionId;
            attachmentStateRef.current = "failed";
            setAttachmentState("failed");
            setTranscriptUnavailable("authority_mismatch");
            setLoading(false);
          }
          return;
        }
        owner.adopt(res.subscription_id ?? null);
        adoptedBindingsRef.current.add(
          bindingKey(res.source_session_id, res.session_binding_nonce),
        );
        adoptedAuthorityRef.current = {
          sourceSessionId: res.source_session_id,
          sessionBindingNonce: res.session_binding_nonce,
        };
        emitDiagnostic({
          edge: "snapshot_arrival",
          tabId,
          sourceSessionId: res.source_session_id,
          sessionBindingNonce: res.session_binding_nonce,
          messageIds: (res.messages ?? []).map((message) => message.id),
          subscriptionId: res.subscription_id ?? null,
          tailSignature: tailSignatureOf(res.messages ?? []),
          cursor: res.cursor ?? null,
          offset: res.offset ?? null,
          startOffset: res.start_offset ?? null,
        });
        setError(null);
        setLoading(false);
        const snapshotState = attachmentStateForSnapshot(res);
        attachmentStateRef.current = snapshotState;
        setAttachmentState(snapshotState);
        const overflowAuthority = pendingLiveOverflowRef.current;
        pendingLiveOverflowRef.current = null;
        const pendingOverflowed = (overflowAuthority != null
          && canAdoptTranscriptAuthority(overflowAuthority, res.source_session_id, res.session_binding_nonce, allowUnboundAuthorityRef.current))
          || wantedGenerationRef.current > wantedAtRequest;
        if (snapshotState === "awaiting_store") {
          // The store has no transcript yet; the first live event completes the
          // attach. Nothing here waits on elapsed time.
          if (res.source_missing === true) setTranscriptUnavailable("no_transcript_source");
          if (chatStartBatchKind(res.kind) === "snapshot" && hasMaterializedArchivedRows(res.archived_messages)) {
            reconcileArchivedWindow(windowKeyRef.current, { sourceSessionId: res.source_session_id, sessionBindingNonce: res.session_binding_nonce }, res.archived_messages);
          }
          snapshotOnNextLiveEventRef.current = true;
          const pending = pendingLiveEventsRef.current.splice(0).filter((event) =>
            event.tab_id === tabId && canAdoptTranscriptAuthority(event, res.source_session_id, res.session_binding_nonce, allowUnboundAuthorityRef.current),
          );
          let recoverPending = pendingOverflowed;
          if (pending.length > 0) {
            if (replayLiveEvents(pending)) recoverPending = true;
            markAttached();
          }
          if (recoverPending) requestRecoveryAttach(true, "pending_recover_gap");
          return;
        }
        snapshotOnNextLiveEventRef.current = false;
        const snapshotRange = batchRange(res.start_offset, res.offset, res.offset_kind);
        const batchKind = chatStartBatchKind(res.kind);
        let recover = pendingOverflowed;
        if (batchKind != null && (snapshotRange != null || (res.messages?.length ?? 0) > 0
          || (res.archived_messages?.length ?? 0) > 0)) {
          const snapshotOutcome = reconcileTranscriptWindow(
          windowKeyRef.current,
          {
            kind: batchKind,
            authority: {
              sourceSessionId: res.source_session_id,
              sessionBindingNonce: res.session_binding_nonce,
            },
            range: snapshotRange,
            itemCursor: parseItemCountingCursor(res.cursor),
            rows: res.messages ?? [],
          },
          );
          if (batchKind === "snapshot" && (res.archived_messages?.length ?? 0) > 0) {
            reconcileArchivedWindow(windowKeyRef.current, { sourceSessionId: res.source_session_id, sessionBindingNonce: res.session_binding_nonce }, res.archived_messages);
          }
          rememberCursor(res, snapshotOutcome);
          recover ||= needsRecovery(snapshotOutcome);
        } else {
          rememberCursor(res, "ignored_empty");
        }
        const pending = pendingLiveEventsRef.current.splice(0).filter((event) =>
          event.tab_id === tabId && canAdoptTranscriptAuthority(event, res.source_session_id, res.session_binding_nonce, allowUnboundAuthorityRef.current),
        );
        if (replayLiveEvents(pending)) recover = true;
        markAttached();
        if (parseCompositeTabId(tabId)
          || pending.some(event => chunkMayChangeTrackedSend(event.messages, readChatSends(tabId)))) void reconcileSendStatuses();
        if (recover) requestRecoveryAttach(true, "pending_recover_gap");
      } catch (e) {
        if (cancelled || !owner.isCurrent(generationAtRequest)) return;
        if (isInterruptedChatRead(e) && !interruptedStartRecoveryRef.current) {
          interruptedStartRecoveryRef.current = true;
          pendingReconcileAttachRef.current = false;
          requestedAuthorityRef.current = null;
          requestAttach("read_interrupted");
          return;
        }
        interruptedStartRecoveryRef.current = false;
        if (pendingReconcileAttachRef.current) {
          pendingReconcileAttachRef.current = false;
          requestedAuthorityRef.current = null;
          requestAttach("stream_reconnected");
          return;
        }
        failedStartRef.current = requestedSubscriptionId;
        const msg = e instanceof Error ? e.message : String(e);
        attachmentStateRef.current = "failed";
        setAttachmentState("failed");
        setError(msg);
        setLoading(false);
        if (parseCompositeTabId(tabId)) setRemoteChatFailure(tabId, remoteChatFailure(e));
        else onErrorRef.current?.(msg);
      }
    })();
    return () => {
      cancelled = true;
      listenerStartingRef.current = false;
      pendingReconcileAttachRef.current = false;
      controller.abort();
    };
  }, [
    attachmentActive,
    commitBatch,
    commitLiveEvent,
    emitDiagnostic,
    generation,
    listenerReady,
    markAttached,
    reconcileSendStatuses,
    rememberCursor,
    replayLiveEvents,
    requestAttach,
    requestRecoveryAttach,
    tabId,
  ]);

  const retry = useCallback(() => {
    if (!listenerReady) setListenerGeneration(previous => previous + 1);
    else requestRecoveryAttach();
  }, [listenerReady, requestRecoveryAttach]);

  const isRemoteTab = parseCompositeTabId(tabId) !== null;
  const reconcileActivation = useCallback((cause: string) => {
    if (!listenerReady) {
      if (["failed", "idle"].includes(attachmentStateRef.current) && !listenerStartingRef.current) {
        setListenerGeneration(previous => previous + 1);
      }
      return;
    }
    // A remote tab's own relay-stream signals supersede in-flight attaches directly via onRemoteTabEventSignal;
    // a local SSE reconnect must not abort an unrelated remote attach that is already in flight.
    if (isRemoteTab && cause === "stream_reconnected" && attachmentStateRef.current === "attaching") return;
    if (attachmentStateRef.current !== "awaiting_session") requestRecoveryAttach(false, cause);
  }, [isRemoteTab, listenerReady, requestRecoveryAttach]);
  useChatActivationReconcile(active, reconcileActivation);

  useEffect(() => {
    if (!attachmentActive) return;
    return onResync(reason => {
      if (resyncRequiresTranscriptRecovery(reason, attachmentStateRef.current === "failed")) {
        requestRecoveryAttach(reason === "epoch_changed", `resync:${reason}`);
      }
    });
  }, [attachmentActive, requestRecoveryAttach]);

  useEffect(() => {
    const handleReattached = (event: Event) => {
      const detail = (event as CustomEvent<{ tabId?: string }>).detail;
      if (detail?.tabId === tabId) retry();
    };
    window.addEventListener(CHAT_REATTACHED_EVENT, handleReattached);
    return () => window.removeEventListener(CHAT_REATTACHED_EVENT, handleReattached);
  }, [tabId, retry]);

  useEffect(() => {
    if (error?.includes("chat_send_raw")) setError(null);
  }, [error]);

  useLayoutEffect(() => {
    if (transcript.segments.length === 0) return;
    if (DEV_BUILD) chatResponsivenessTrace.observe("layout_commit", { tab: tabId,
      session: transcript.authority?.sourceSessionId ?? null, nonce: transcript.authority?.sessionBindingNonce ?? null, generation: listenerGeneration }, committedRows);
    emitDiagnostic({
      edge: "state_commit",
      tabId,
      sourceSessionId: adoptedAuthorityRef.current.sourceSessionId,
      sessionBindingNonce: adoptedAuthorityRef.current.sessionBindingNonce,
      messageIds: committedRows.map((message) => message.id),
      tailSignature: tailSignatureOf(committedRows),
    });
  }, [committedRows, emitDiagnostic, listenerGeneration, tabId, transcript]);

  return {
    ...attachmentActivity(attachmentState, loading, hadBoundSessionRef.current, agentSessionId != null),
    error: error ?? view.compactionFailure ?? null,
    attachmentState,
    snapshotReady,
    /** Set = the wait is over and it failed; the view reports it rather than
     *  spinning. Cleared by a fresh attach or an observed delta, never by time. */
    transcriptUnavailable,
    retry,
    setError,
    committedRows,
    allMessages: switchHold.allMessages,
    documentAttachmentNames: view.documentAttachmentNames,
    enrichedMessages: switchHold.enrichedMessages,
    holdingSwitchWindow: switchHold.holdingSwitchWindow,
    displaySessionKey: switchHold.displaySessionKey,
    hiddenMessageCount: view.hiddenMessageCount,
    hasHiddenOlder: view.hasHiddenOlder,
    evictedOlder: view.evictedOlder,
    olderMessageLabel: view.olderMessageLabel,
    olderProgressLabel: view.olderProgressLabel,
    historyGapLabel: view.historyGapLabel,
    historyGapScope: view.historyGapScope,
    newerMessageCount: view.newerMessageCount,
    hasNewerMessages: view.hasNewerMessages,
    newerMessageLabel: view.newerMessageLabel,
    canBackfillOlder: view.canBackfillOlder || historyLoading,
    backfillLoading: view.backfillLoading || historyLoading,
    initialFillExhausted: view.initialFillExhausted,
    backfillNotice: view.backfillNotice,
    olderResting: view.olderResting,
    olderRowsRead: view.olderRowsRead,
    revealReadRows: view.revealReadRows,
    resumeOlder: view.resumeOlder,
    loadOlder: view.loadOlder,
    loadHistoryGap: view.loadHistoryGap,
    showLatest: view.showLatest,
    revealNewer: view.revealNewer,
    prepareMessage: view.prepareMessage,
    setHistoryReading: view.setHistoryReading,
    addOptimistic: view.addOptimistic,
    captureEchoBoundary: view.captureEchoBoundary,
    updateOptimistic: view.updateOptimistic,
    observeChatSendStatus,
  };
}

