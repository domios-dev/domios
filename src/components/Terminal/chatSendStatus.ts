import { useEffect } from "react";
import { invoke, listen, type UnlistenFn } from "../../lib/bridge";
import { peerEventRail } from "../../lib/peerEventRail";
import { onRemoteTabEventSignal } from "../../lib/remoteTabEvents";
import { parseCompositeTabId } from "../../lib/remoteTabTransport";
import { onRemoteTransportState } from "../../lib/remoteTabTransportState";
import {
  isRemoteMessageAttachmentRefusal,
  remoteChatFailure,
  remoteChatState,
  remoteMessageAttachmentError,
} from "../../lib/remoteChatState";
import { onRemotePeerOnline, remoteChatPeer, setRemoteChatFailure } from "../../lib/remoteChatStatus";
import { beginChatSendDeletion, chatSendReconcileGeneration, chatSendTabHydrationState, currentChatSendNowMs, endChatSendDeletion, ensureChatSendTabHydrated,
  failChatSendRequest, markChatSendInitialReconcileComplete, observeChatSendDismissal, observeDeliveryStatus,
  reconcileChatSendAdmission, reconcileDeliveryStatuses, readChatSends, recordChatSendAdmissionFailure, recordRemoteChatSendFailure,
  persistLocalChatSendDismissal, tabsWithUnsettledChatSendsForPeer, type ChatSendDismissal } from "./chatSendStore";
import { authoredCause } from "../../lib/describeError";
import { formatPrewriteAuthRefusal, isProvenPrewriteAuthRefusal } from "./prewriteAuthRefusal";
import {
  formatProvenZeroWriteRefusal,
  isProvenZeroWriteRefusal,
  isTransientZeroWriteRefusal,
  rawProvenZeroWriteRefusal,
} from "./chatZeroWriteRefusal";
export {
  formatProvenZeroWriteRefusal,
  isProvenZeroWriteRefusal,
  isTransientZeroWriteRefusal,
  rawProvenZeroWriteRefusal,
};
import { needsTokenOutcomeQuery, type AdmissionEvidence, type DeliverySend, type DurableTokenOutcome } from "./chatDeliveryModel";
import { EVENT_STREAM_READY } from "../../lib/eventStreamReady";
import { onResync } from "../../lib/resync";
import { nextHostReadSeq, observeComposerQueue, observeComposerQueueCancelled, observeComposerQueueEdit, readHostChatSendStatuses } from "./chatSendStore";
import { EMPTY_QUEUE, type ComposerSendQueue, type QueuedSendAction, type QueuedSendOutcome } from "./composerQueueModel";

const activeAdmissions = new Set<string>();
const preparingAdmissions = new Set<string>();
const ADMISSION_DEADLINE_MS = 60_000;
const admissionKey = (tabId: string, token: string) => JSON.stringify([tabId, token]);
const ownsAdmission = (tabId: string, token: string) => {
  const key = admissionKey(tabId, token);
  return activeAdmissions.has(key) || preparingAdmissions.has(key);
};

/** Owns a bubble from its creation until its send request starts: preparation has written nothing, so no
    reconcile may judge its admission meanwhile. Returns the release; the request start also releases it. */
export function holdChatSendAdmission(tabId: string, token: string): () => void {
  const key = admissionKey(tabId, token);
  preparingAdmissions.add(key);
  return () => { preparingAdmissions.delete(key); };
}
type ReconciliationRun = { phase: "hydrating" | "reading"; dirty: boolean; promise: Promise<ChatSendStatus[]> };
const reconciliationRuns = new Map<string, ReconciliationRun>();

type WireChatSendStatus = import("../../../gen/ChatSendStatus").ChatSendStatus;
type SystemSendView = Pick<NonNullable<WireChatSendStatus["system_send"]>, "content" | "sent_at_ms">
  & Partial<NonNullable<WireChatSendStatus["system_send"]>> & { runtime_source_item_id?: string; placement?: import("@codeterm/chat-core").ChatSend["placement"] };
export type ChatSendStatus = Omit<WireChatSendStatus, "system_send"> & { system_send?: SystemSendView };

/** Remote peers stamp receipts with their raw tab id; composite tabs key their ledger by `mesh:<peer>/<tab>`. */
export function normalizeChatSendStatusTab<T extends Pick<ChatSendStatus, "tab_id">>(tabId: string, status: T): T | null {
  if (status.tab_id === tabId) return status;
  const remote = parseCompositeTabId(tabId);
  if (remote && status.tab_id === remote.remoteTabId) return { ...status, tab_id: remote.ordinaryTabId };
  return null;
}

export function useChatSendStatusSubscription(
  tabId: string | null,
  observeStatus = observeDeliveryStatus,
  reconcile?: () => void,
): void {
  useEffect(() => {
    if (!tabId) return;
    const refresh = reconcile ?? (() => { void reconcileTrackedChatMessages(tabId).catch(() => {}); });
    const remote = parseCompositeTabId(tabId);
    if (remote) {
      let cancelled = false;
      let releaseLocal: UnlistenFn | undefined;
      const stopRail = peerEventRail.observe(remote.peerId, event => {
        if (event.type === "reconcile"
          || ((event.type === "chat-send-status" || event.type === "chat-send-queue-changed")
            && (event.data.tab_id === remote.remoteTabId || event.data.tab_id === tabId))) refresh();
      });
      const stopTransport = onRemoteTransportState(change => {
        if (change.ordinaryTabId === tabId && change.channel === "chat" && change.availability === "available") refresh();
      });
      const stopSignals = onRemoteTabEventSignal(`tab-chat-msg-${tabId}`, signal => {
        if (signal === "resync" || signal === "ready") refresh();
      });
      const stopPeerOnline = onRemotePeerOnline(remote.peerId, refresh);
      // Home-owned cloud-wake transitions (for example expired_not_delivered) emit directly for the composite tab.
      void listen<ChatSendStatus>("chat-send-status", ({ payload }) => {
        if (!cancelled && payload.tab_id === tabId) void observeStatus(payload);
      }).then(release => {
        if (cancelled) release();
        else releaseLocal = release;
      }).catch(() => {});
      const stopResync = onResync(refresh);
      refresh();
      return () => {
        cancelled = true;
        releaseLocal?.();
        stopRail();
        stopTransport();
        stopSignals();
        stopPeerOnline();
        stopResync();
      };
    }
    let cancelled = false;
    const releases: UnlistenFn[] = [];
    const collect = (release: UnlistenFn) => {
      if (cancelled) release();
      else releases.push(release);
    };
    const statusListener = listen<ChatSendStatus>("chat-send-status", ({ payload }) => {
      if (!cancelled && payload.tab_id === tabId) void observeStatus(payload);
    }).then(collect);
    const queueListener = listen<{ tab_id: string }>("chat-send-queue-changed", ({ payload }) => {
      if (!cancelled && payload.tab_id === tabId) refresh();
    }).then(collect);
    window.addEventListener(EVENT_STREAM_READY, refresh);
    // A lagged stream stays open and announces the lost events as a resync instead of a reconnect.
    const stopResync = onResync(refresh);
    void Promise.allSettled([statusListener, queueListener]).then(results => {
      if (!cancelled) refresh();
      const failure = results.find(result => result.status === "rejected");
      if (failure?.status === "rejected") console.warn("[chat-send] status subscription failed", failure.reason);
    }).catch((error: unknown) => {
      console.warn("[chat-send] status subscription failed", error);
    });
    return () => {
      cancelled = true;
      for (const release of releases) release();
      window.removeEventListener(EVENT_STREAM_READY, refresh);
      stopResync();
    };
  }, [tabId, observeStatus, reconcile]);
}

export function reconcileTrackedChatMessages(tabId: string): Promise<ChatSendStatus[]> {
  const existing = reconciliationRuns.get(tabId);
  if (existing) {
    if (existing.phase === "reading") existing.dirty = true;
    return existing.promise;
  }
  const run: ReconciliationRun = { phase: "hydrating", dirty: false, promise: Promise.resolve([]) };
  const task = (async () => {
    let statuses: ChatSendStatus[] = [];
    do {
      run.phase = "hydrating";
      run.dirty = false;
      const generation = chatSendReconcileGeneration(tabId);
      await ensureChatSendTabHydrated(tabId);
      if (chatSendTabHydrationState(tabId) !== "ready") {
        if (!run.dirty) markChatSendInitialReconcileComplete(tabId, generation);
        return [];
      }
      run.phase = "reading";
      try {
        statuses = await reconcileReadyChatMessages(tabId);
      } catch (error) {
        if (!run.dirty) markChatSendInitialReconcileComplete(tabId, generation);
        throw error;
      }
      if (!run.dirty) markChatSendInitialReconcileComplete(tabId, generation);
    } while (run.dirty);
    return statuses;
  })().finally(() => {
    if (reconciliationRuns.get(tabId) === run) reconciliationRuns.delete(tabId);
  });
  run.promise = task;
  reconciliationRuns.set(tabId, run);
  return task;
}

export function reconcilePeerChatSends(peerId: string): void {
  for (const tabId of tabsWithUnsettledChatSendsForPeer(peerId)) {
    void reconcileTrackedChatMessages(tabId).catch(() => {});
  }
}

async function reconcileReadyChatMessages(tabId: string): Promise<ChatSendStatus[]> {
  const readSeq = nextHostReadSeq();
  const requested = readChatSends(tabId);
  const requestedHost = readHostChatSendStatuses(tabId);
  const statusesRead = invoke<ChatSendStatus[]>("chat_send_status", { tabId });
  const dismissalsRead = invoke<ChatSendDismissal[]>("chat_send_dismissals", { tabId }).catch(() => []);
  const queueRead = invoke<ComposerSendQueue>("chat_send_queue", { tabId }).catch(() => EMPTY_QUEUE);
  const [rawStatuses, dismissals, queue] = await Promise.all([
    statusesRead,
    dismissalsRead,
    queueRead,
  ]);
  if (parseCompositeTabId(tabId)) setRemoteChatFailure(tabId);
  const statuses = Array.isArray(rawStatuses)
    ? rawStatuses.flatMap((status) => {
        const normalized = normalizeChatSendStatusTab(tabId, status);
        return normalized ? [normalized] : [];
      })
    : [];
  if (Array.isArray(dismissals)) for (const receipt of dismissals) if (receipt.send?.id) observeChatSendDismissal(tabId, receipt);
  reconcileDeliveryStatuses(tabId, statuses, requested, requestedHost, readSeq);
  observeComposerQueue(tabId, Array.isArray(queue?.items) && Array.isArray(queue?.claimed) && Array.isArray(queue?.edits) ? queue : EMPTY_QUEUE, readSeq);
  const isYoungForeignPreparation = (send: DeliverySend, now: number): boolean =>
    Boolean(send.restored) && !send.status && !send.requestUncertain && !send.requestFailed
    && send.requestHadResponse === undefined && now - send.sentAtMs < ADMISSION_DEADLINE_MS;
  const unresolved = readChatSends(tabId).filter((send) =>
    needsTokenOutcomeQuery(send, Boolean(send.correlationId) && ownsAdmission(tabId, send.correlationId!), statuses));
  if (unresolved.length > 0) {
    const queryNow = currentChatSendNowMs();
    for (const send of unresolved) {
      if (!send.status && !isYoungForeignPreparation(send, queryNow)) {
        reconcileChatSendAdmission(tabId, send.correlationId!, "unknown");
      }
    }
    const tokens = [...new Set(unresolved.map((send) => send.correlationId!))];
    try {
      for (let start = 0; start < tokens.length; start += 64) {
        const batch = tokens.slice(start, start + 64);
        const evidence = await invoke<Array<{
          correlationId: string;
          evidence: AdmissionEvidence;
          outcome?: DurableTokenOutcome;
          matched_row?: ChatSendStatus["matched_row"];
        }>>("chat_send_admissions", { tabId, clientTokens: batch });
        if (Array.isArray(evidence)) for (const item of evidence) {
          const matched = unresolved.find((send) => send.correlationId === item.correlationId);
          if (matched && !ownsAdmission(tabId, item.correlationId)) {
            if (item.outcome === "not_known" && isYoungForeignPreparation(matched, currentChatSendNowMs())) continue;
            const proof = item.outcome ? { outcome: item.outcome, matched_row: item.matched_row } : undefined;
            reconcileChatSendAdmission(tabId, item.correlationId, item.evidence, proof);
          }
        }
      }
    } catch { /* Missing proof keeps unsettled records honest without fabricating outcomes. */ }
  }
  return statuses;
}

export async function refreshComposerSendQueue(tabId: string): Promise<ComposerSendQueue> {
  const readSeq = nextHostReadSeq();
  const queue = await invoke<ComposerSendQueue>("chat_send_queue", { tabId });
  const normalized = Array.isArray(queue?.items) && Array.isArray(queue?.claimed) && Array.isArray(queue?.edits)
    ? queue
    : EMPTY_QUEUE;
  observeComposerQueue(tabId, normalized, readSeq);
  return normalized;
}

export async function changeComposerSendQueue(tabId: string, action: QueuedSendAction): Promise<QueuedSendOutcome> {
  try {
    const outcome = await invoke<QueuedSendOutcome>("chat_send_queue_change", { tabId, action });
    if (outcome.outcome === "appended") observeComposerQueueEdit(tabId, outcome.edit);
    else if (outcome.outcome === "cancelled" && action.action === "cancel") observeComposerQueueCancelled(tabId, action);
    return outcome;
  } finally {
    void reconcileTrackedChatMessages(tabId).catch(() => {});
  }
}

export async function sendTrackedChatMessage(
  tabId: string,
  messageId: string,
  message: string,
  target?: import("./chatDeliveryModel").ChatSendTarget,
): Promise<import("../../../gen/ChatSendResult").ChatSendResult> {
  if (typeof tabId !== "string" || !tabId.trim() || tabId === "null" || tabId === "undefined") {
    throw new Error("Chat tab is not bound");
  }
  const peer = parseCompositeTabId(tabId);
  const presence = remoteChatPeer(peer?.peerId)?.presence;
  const beforeRequest = remoteChatState(presence);
  if (peer && beforeRequest) {
    const failure = { state: beforeRequest, raw: beforeRequest, at: Date.now(), neverWritten: true };
    recordRemoteChatSendFailure(tabId, messageId, failure);
    throw new Error(beforeRequest);
  }
  const key = admissionKey(tabId, messageId);
  activeAdmissions.add(key);
  preparingAdmissions.delete(key);
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const request = invoke<import("../../../gen/ChatSendResult").ChatSendResult>("chat_send_text", {
      tabId,
      text: message,
      clientToken: messageId,
      ...target,
    }).then(raw => {
      const status = normalizeChatSendStatusTab(tabId, raw);
      if (!status) throw new Error("Chat send receipt tab mismatch");
      observeDeliveryStatus(status);
      return status;
    });
    const status = await Promise.race([request, new Promise<never>((_resolve, reject) => {
      deadline = setTimeout(() => reject(new Error("admission_unknown: send request is still unconfirmed")), ADMISSION_DEADLINE_MS);
    })]);
    return status;
  } catch (error) {
    activeAdmissions.delete(key);
    const parsedFailure = remoteChatFailure(error);
    if (isRemoteMessageAttachmentRefusal(parsedFailure)) {
      failChatSendRequest(tabId, messageId, remoteMessageAttachmentError(parsedFailure));
    } else if (isProvenPrewriteAuthRefusal(error)) {
      failChatSendRequest(tabId, messageId, authoredCause(formatPrewriteAuthRefusal(error)));
    } else if (isProvenAdmissionRefusal(error)) {
      failChatSendRequest(tabId, messageId, error);
    } else if (!peer && isProvenZeroWriteRefusal(error)) {
      failChatSendRequest(tabId, messageId, rawProvenZeroWriteRefusal(error), {
        autoResendable: isTransientZeroWriteRefusal(error),
      });
    } else if (peer) {
      const state = remoteChatState(undefined, parsedFailure)!;
      recordRemoteChatSendFailure(tabId, messageId, { ...parsedFailure, raw: parsedFailure.raw.slice(0, 4096), state });
      if (state === "not-paired" || state === "signed-out" || state === "refused" || state === "too-old") {
        setRemoteChatFailure(tabId, parsedFailure);
      }
      if (!parsedFailure.neverWritten) void reconcileTrackedChatMessages(tabId).catch(() => {});
      throw error;
    } else {
      recordChatSendAdmissionFailure(tabId, messageId, hadDaemonResponse(error), error);
      void reconcileTrackedChatMessages(tabId).catch(() => {});
    }
    console.warn("[chat-send] optimistic send request failed", {
      tabId,
      messageId,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  } finally {
    clearTimeout(deadline);
    activeAdmissions.delete(key);
  }
}

// A deadline or abort ends the request without any daemon reply, exactly like a dropped connection.
function hadDaemonResponse(error: unknown): boolean {
  if (error instanceof TypeError) return false;
  const name = typeof error === "object" && error !== null ? (error as { name?: unknown }).name : undefined;
  return name !== "TimeoutError" && name !== "AbortError";
}

export function isProvenAdmissionRefusal(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("admission_unknown:")) return false;
  if (isProvenPrewriteAuthRefusal(message)) return true;
  return [
    "user correlation token exceeds metadata bound",
    "user send capacity: 32 unsettled admissions",
    "user admission sequence exhausted",
    "user token retention capacity reached",
    "user original exceeds 4 MiB storage bound",
    "The message recipient changed while preparing the message.",
    "Context compaction must use the runtime compact control action",
    "chat_backend_inbound_plain_text_required_before_admission",
    "Image was not sent:",
    "Attachment was not sent:",
  ].some((refusal) => message.includes(refusal));
}

export async function deleteTrackedChatMessage(tabId: string, id: string): Promise<void> {
  const send = beginChatSendDeletion(tabId, id);
  if (!send) return;
  try {
    if (!send.correlationId || send.status?.system_send || send.remoteFailure?.neverWritten || isRemoteMessageAttachmentRefusal(send.remoteFailure)) {
      await persistLocalChatSendDismissal(tabId, send);
      return;
    }
    const receipt = await invoke<ChatSendDismissal>("chat_send_delete", {
      tabId, dismissal: { send_id: send.status?.send_id ?? send.id, send: {
        id: send.id, correlationId: send.correlationId, content: send.content,
        sentAtMs: send.sentAtMs, echo: send.echo ?? null,
      } },
    });
    observeChatSendDismissal(tabId, receipt);
  } finally {
    endChatSendDeletion(tabId, id);
  }
}
