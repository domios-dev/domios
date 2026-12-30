import { useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from "react";
import type { NormalizedChatMessage, TranscriptOrder } from "@codeterm/chat-core";
import { useLatestCallback } from "../../hooks/useLatestCallback";
import { t } from "../../i18n";
import type { RuntimeHistoryState } from "../../lib/agentRuntimeState";
import type { TabActivity } from "../../lib/tabActivity";
import type { ChatAttachmentState, ChatUnavailableReason } from "./chatSessionAuthority";
import type { DeliverySend } from "./chatDeliveryModel";
import { observeDeliveryStatus } from "./chatSendStore";
import { normalizeChatSendStatusTab, useChatSendStatusSubscription, type ChatSendStatus } from "./chatSendStatus";
import type { ChatSessionDiagnosticSink } from "./chatSessionDiagnostics";
import { tailSignatureOf } from "./chatSessionDiagnostics";
import type { SwitchHandoffState } from "./useProviderSwitchHold";
import type { MountedEnrichRange } from "./chatViewportEnrichment";
import { useHostChatReader } from "./useHostChatReader";
import { useHostChatWindowView } from "./useHostChatWindowView";
import { useChatActivationReconcile } from "./useChatActivationReconcile";

export { TEST_CHAT_REPLY_EVENT, installCodeTermTestChatHandle, isCodeTermFrontendTestMode, listenForTestChatReplies,
  resetTestChatClockForCodeTerm, testChatReplyPayload, type ChatEventCommit, type TestChatHandle, type TestChatReplyDetail } from "./chatTestBridge";
export { paintTailSignature, tailSignatureOf, type ChatSessionDiagnosticEvent, type ChatSessionDiagnosticSink } from "./chatSessionDiagnostics";

interface ChatSessionOptions {
  tabId: string;
  cwd?: string | null;
  agentSessionId: string | null;
  sessionBindingNonce: string | null | undefined;
  onError?: (message: string) => void;
  active?: boolean;
  retainAttachment?: boolean;
  pauseAttachment?: boolean;
  diagnosticSink?: ChatSessionDiagnosticSink;
  localAttempt?: DeliverySend["localAttempt"];
  followTailRef?: MutableRefObject<boolean>;
  mountedRangeKeysRef?: MutableRefObject<MountedEnrichRange | null>;
  live?: boolean;
  scrollRef?: MutableRefObject<HTMLDivElement | null>;
  allowUnboundAuthority?: boolean;
  history?: RuntimeHistoryState;
  queueSendsBehindTurn?: boolean;
  activeTurnFlowId?: string | null;
  hostRows?: readonly NormalizedChatMessage[];
  transcriptOrder?: TranscriptOrder;
  showLiveTools?: boolean;
  activityKind?: TabActivity["kind"];
  switchHandoff?: SwitchHandoffState | null;
}

export function useChatSession(options: ChatSessionOptions) {
  const { tabId, agentSessionId, sessionBindingNonce, active = true, live = true, pauseAttachment = false } = options;
  const ownFollowTail = useRef(true), followTailRef = options.followTailRef ?? ownFollowTail;
  const { scope, state, session } = useHostChatReader({ tabId, sessionId: agentSessionId, nonce: sessionBindingNonce,
    active, retain: options.retainAttachment, paused: pauseAttachment, live });
  const [notice, setNotice] = useState<{ scope: string; message: string | null }>({ scope, message: null });
  const setError = useLatestCallback((message: string | null) => setNotice(previous => previous.scope === scope && previous.message === message ? previous : { scope, message }), [scope]);
  const reportError = useLatestCallback((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    setError(message); options.onError?.(message);
  }, [scope]);
  const retry = useLatestCallback(() => {
    setError(null);
    const reader = session.current();
    if (reader) void reader.attach();
    else session.open();
  }, [session, scope]);
  const reconcile = useLatestCallback(() => {
    const reader = session.current();
    if (reader && (reader.snapshot().phase === "attached" || reader.snapshot().phase === "failed")) void reader.attach();
  }, [session]);
  useChatActivationReconcile(active && !pauseAttachment, reconcile);
  useEffect(() => {
    if (state.phase === "failed") reportError(t("Could not load {title}", { title: t("Conversation") }));
    else if (state.phase === "attached") setError(null);
  }, [state.phase, state.generation, setError, reportError]);
  const observeChatSendStatus = useLatestCallback((status: ChatSendStatus) => {
    const normalized = normalizeChatSendStatusTab(tabId, status);
    if (normalized) observeDeliveryStatus(normalized);
  }, [tabId]);
  useChatSendStatusSubscription(tabId, observeChatSendStatus);
  const view = useHostChatWindowView({ tabId, scope, state, session, cwd: options.cwd, followTailRef,
    mountedRangeKeysRef: options.mountedRangeKeysRef, localAttempt: options.localAttempt, onError: reportError });
  const attachmentState: ChatAttachmentState = state.phase === "attached" ? "attached" : state.phase === "failed" ? "failed"
    : state.phase === "attaching" || state.phase === "resync" ? "attaching" : "idle";
  useLayoutEffect(() => {
    options.diagnosticSink?.({ edge: "state_commit", tabId, sourceSessionId: agentSessionId,
      sessionBindingNonce: sessionBindingNonce ?? null, messageIds: view.allMessages.map(message => message.id), tailSignature: tailSignatureOf(view.allMessages) });
  }, [view.allMessages, options.diagnosticSink, tabId, agentSessionId, sessionBindingNonce]);
  return {
    ...view, attachmentState, epoch: state.epoch, snapshotReady: state.phase === "attached",
    hasHeldWindow: state.epoch != null && state.rows.length > 0,
    loading: state.phase !== "attached" && state.phase !== "failed", recovering: state.phase === "attaching" && state.rows.length > 0,
    holdingSwitchWindow: false, transcriptUnavailable: null as ChatUnavailableReason | null,
    error: notice.scope === scope ? notice.message : null, retry, observeChatSendStatus,
    setError,
  };
}
