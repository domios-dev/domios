import { useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from "react";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { useLatestCallback } from "../../hooks/useLatestCallback";
import { t } from "../../i18n";
import type { RuntimeHistoryState } from "../../lib/agentRuntimeState";
import type { TabActivity } from "../../lib/tabActivity";
import type { ChatAttachmentState, ChatUnavailableReason } from "./chatSessionAuthority";
import type { DeliverySend } from "./chatDeliveryModel";
import { observeDeliveryStatus, readChatSends } from "./chatSendStore";
import { normalizeChatSendStatusTab, useChatSendStatusSubscription, type ChatSendStatus } from "./chatSendStatus";
import type { ChatSessionDiagnosticSink } from "./chatSessionDiagnostics";
import { tailSignatureOf } from "./chatSessionDiagnostics";
import type { SwitchHandoffState } from "./useProviderSwitchHold";
import type { MountedEnrichRange } from "./chatViewportEnrichment";
import { useHostChatReader } from "./useHostChatReader";
import { useHostChatWindowView } from "./useHostChatWindowView";
import { useChatActivationReconcile } from "./useChatActivationReconcile";
import { useHostChatRecovery } from "./useHostChatRecovery";

export { TEST_CHAT_REPLY_EVENT, installCodeTermTestChatHandle, isCodeTermFrontendTestMode, listenForTestChatReplies,
  resetTestChatClockForCodeTerm, testChatReplyPayload, type ChatEventCommit, type TestChatHandle, type TestChatReplyDetail } from "./chatTestBridge";
export { paintTailSignature, tailSignatureOf, type ChatSessionDiagnosticEvent, type ChatSessionDiagnosticSink } from "./chatSessionDiagnostics";

interface ChatSessionOptions {
  tabId: string;
  cwd?: string | null;
  agentSessionId: string | null;
  sessionBindingNonce: string | null | undefined;
  receiptBindingNonce?: string | null;
  onError?: (message: string) => void;
  active?: boolean;
  retainAttachment?: boolean;
  pauseAttachment?: boolean;
  diagnosticSink?: ChatSessionDiagnosticSink;
  localAttempt?: DeliverySend["localAttempt"];
  followTailRef?: MutableRefObject<boolean>;
  mountedRangeKeysRef?: MutableRefObject<MountedEnrichRange | null>;
  live?: boolean;
  visible?: boolean;
  scrollRef?: MutableRefObject<HTMLDivElement | null>;
  allowUnboundAuthority?: boolean;
  history?: RuntimeHistoryState;
  queueSendsBehindTurn?: boolean;
  activeTurnFlowId?: string | null;
  hostRows?: readonly NormalizedChatMessage[];
  transcriptOrder?: "timestamp" | "source";
  showLiveTools?: boolean;
  activityKind?: TabActivity["kind"];
  switchHandoff?: SwitchHandoffState | null;
}

export function useChatSession(options: ChatSessionOptions) {
  const { tabId, agentSessionId, sessionBindingNonce, active = true, live = true, pauseAttachment = false } = options;
  const working = options.activityKind == null ? undefined : options.activityKind === "working";
  const receiptNonce = options.receiptBindingNonce ?? sessionBindingNonce;
  const ownFollowTail = useRef(true), followTailRef = options.followTailRef ?? ownFollowTail;
  const { scope, state, session, wanted } = useHostChatReader({ tabId, sessionId: agentSessionId, nonce: sessionBindingNonce,
    receiptNonce, working, active, retain: options.retainAttachment, paused: pauseAttachment, live,
    switching: options.switchHandoff?.active });
  const [notice, setNotice] = useState<{ scope: string; message: string | null }>({ scope, message: null });
  const setError = useLatestCallback((message: string | null) => setNotice(previous => previous.scope === scope && previous.message === message ? previous : { scope, message }), [scope]);
  const reportError = useLatestCallback((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    setError(message); options.onError?.(message);
  }, [scope]);
  const retry = useLatestCallback(() => {
    setError(null);
    const reader = session.current();
    if (reader) void reader.attach("retry");
    else session.open();
  }, [session, scope]);
  const reconcile = useLatestCallback((cause: string) => {
    if (cause === "stream_reconnected") return;
    const reader = session.current();
    if (reader) void reader.attach("activation");
  }, [session]);
  useChatActivationReconcile(active && !pauseAttachment, reconcile);
  useHostChatRecovery(tabId, session, wanted);
  const previousActivity = useRef(options.activityKind);
  useLayoutEffect(() => {
    const leftWorking = previousActivity.current === "working" && options.activityKind !== "working";
    previousActivity.current = options.activityKind;
    if (leftWorking) session.current()?.flush();
  }, [session, options.activityKind]);
  useEffect(() => {
    if (state.phase === "failed") reportError(state.failure?.detail || t("Could not load {title}", { title: t("Conversation") }));
    else if (state.phase === "attached" || state.phase === "pending") setError(null);
  }, [state.phase, state.generation, state.failure, setError, reportError]);
  const observeChatSendStatus = useLatestCallback((status: ChatSendStatus) => {
    const normalized = normalizeChatSendStatusTab(tabId, status);
    if (normalized) observeDeliveryStatus(normalized);
  }, [tabId]);
  useChatSendStatusSubscription(tabId, observeChatSendStatus);
  const projectedSends = readChatSends(tabId);
  const view = useHostChatWindowView({ tabId, scope, state, session, cwd: options.cwd, followTailRef,
    working,
    mountedRangeKeysRef: options.mountedRangeKeysRef, localAttempt: options.localAttempt, visible: options.visible ?? active, onError: reportError,
    binding: { sessionId: agentSessionId, nonce: receiptNonce } });
  useLayoutEffect(() => {
    const tailIds = state.phase === "attached"
      ? new Set(view.allMessages.slice(view.committedRows.length).map(row => row.id))
      : null;
    session.syncReceiptProjection(projectedSends, tailIds, { sessionId: agentSessionId, nonce: receiptNonce }, working);
  }, [session, projectedSends, state.phase, view.allMessages, view.committedRows.length, agentSessionId, receiptNonce, working]);
  const attachmentState: ChatAttachmentState = state.phase === "attached" ? "attached" : state.phase === "failed" ? "failed"
    : state.phase === "pending" ? (agentSessionId != null ? "awaiting_store" : "awaiting_session")
      : state.phase === "attaching" || state.phase === "resync" ? "attaching" : "idle";
  useLayoutEffect(() => {
    if (state.phase !== "attached") return;
    options.diagnosticSink?.({
      edge: "snapshot_arrival", tabId, sourceSessionId: agentSessionId, sessionBindingNonce: sessionBindingNonce ?? null,
      messageIds: state.rows.map(message => message.id), subscriptionId: null,
      tailSignature: tailSignatureOf(state.rows),
      cursor: state.epoch != null ? `${state.epoch}@${state.revision}` : null,
      offset: state.revision, startOffset: state.start,
    });
    // Record once per settled attach generation so subsequent live changes do not masquerade as re-attaches.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.phase, state.generation, options.diagnosticSink, tabId, agentSessionId, sessionBindingNonce]);
  useLayoutEffect(() => {
    options.diagnosticSink?.({ edge: "state_commit", tabId, sourceSessionId: agentSessionId,
      sessionBindingNonce: sessionBindingNonce ?? null, messageIds: view.allMessages.map(message => message.id), tailSignature: tailSignatureOf(view.allMessages) });
  }, [view.allMessages, options.diagnosticSink, tabId, agentSessionId, sessionBindingNonce]);
  return {
    ...view, attachmentState, epoch: state.epoch, snapshotReady: state.phase === "attached",
    hasHeldWindow: view.allMessages.length > 0 || Boolean(view.unresolvedHistory?.length),
    loading: state.phase !== "attached" && state.phase !== "failed" && state.phase !== "pending",
    recovering: (state.phase === "attaching" && state.rows.length > 0) || (state.phase === "pending" && agentSessionId != null),
    holdingSwitchWindow: Boolean(options.switchHandoff?.active) && state.phase !== "attached" && view.allMessages.length > 0,
    transcriptUnavailable: (state.phase === "failed" ? state.failure?.reason ?? null : null) as ChatUnavailableReason | null,
    error: notice.scope === scope ? notice.message : null, retry, observeChatSendStatus,
    setError,
  };
}
