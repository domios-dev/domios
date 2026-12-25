import { useEffect } from "react";
import { invoke, listen, type UnlistenFn } from "../../lib/bridge";
import { peerEventRail } from "../../lib/peerEventRail";
import { parseCompositeTabId } from "../../lib/remoteTabTransport";
import {
  isRemoteMessageAttachmentRefusal,
  remoteChatFailure,
  remoteChatState,
  remoteMessageAttachmentError,
} from "../../lib/remoteChatState";
import { remoteChatPeer, setRemoteChatFailure } from "../../lib/remoteChatStatus";
import { beginChatSendDeletion, chatSendTabHydrationState, endChatSendDeletion, ensureChatSendTabHydrated,
  failChatSendRequest, flushChatSendPersistence, observeChatSendDismissal, observeDeliveryStatus,
  reconcileChatSendAdmission, reconcileDeliveryStatuses, readChatSends, recordChatSendAdmissionFailure, recordRemoteChatSendFailure,
  setChatSendRemoteAuthority, syncChatSendTabFromRepository, persistLocalChatSendDismissal, type ChatSendDismissal } from "./chatSendStore";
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
import { isRemotePeerWaitFailure, needsAdmissionEvidence, type AdmissionEvidence, type RemotePeerWaitState } from "./chatDeliveryModel";
import { hasEarlierRemoteQueueBarrier, REMOTE_CHAT_CHANGED_ERROR, remoteFlushLockName, resolveWebLocks, type RemoteWaitAuthority, type WebLockManager } from "./remoteSendWaitModel";
import { EVENT_STREAM_READY } from "../../lib/eventStreamReady";
import { onResync } from "../../lib/resync";
import { observeComposerQueue, observeComposerQueueEdit, readHostChatSendStatuses } from "./chatSendStore";
import { EMPTY_QUEUE, type ComposerSendQueue, type QueuedSendAction, type QueuedSendOutcome } from "./composerQueueModel";

const activeAdmissions = new Set<string>();
const preparingAdmissions = new Set<string>();
const activeRemoteFlushes = new Map<string, number>();
const ADMISSION_DEADLINE_MS = 60_000;
const admissionKey = (tabId: string, token: string) => JSON.stringify([tabId, token]);
const ownsAdmission = (tabId: string, token: string) => {
  const key = admissionKey(tabId, token);
  return activeAdmissions.has(key) || preparingAdmissions.has(key);
};

export function isChatSendAdmissionOwned(tabId: string, token?: string): boolean {
  return Boolean(token && ownsAdmission(tabId, token));
}

export function setRemoteSendFlushActive(tabId: string, active: boolean): void {
  const count = activeRemoteFlushes.get(tabId) ?? 0;
  if (active) activeRemoteFlushes.set(tabId, count + 1);
  else if (count <= 1) activeRemoteFlushes.delete(tabId);
  else activeRemoteFlushes.set(tabId, count - 1);
}

export function isRemoteSendFlushActive(tabId: string): boolean {
  return (activeRemoteFlushes.get(tabId) ?? 0) > 0;
}

export function hasPendingRemoteSend(
  tabId: string,
  beforeSendId?: string,
  currentAuthority?: RemoteWaitAuthority | null,
): boolean {
  return parseCompositeTabId(tabId) !== null
    && ((beforeSendId === undefined && activeRemoteFlushes.has(tabId))
      || hasEarlierRemoteQueueBarrier(
        readChatSends(tabId),
        beforeSendId,
        send => isChatSendAdmissionOwned(tabId, send.correlationId),
        currentAuthority,
      ));
}

export function parkRemoteWaitingSend(
  tabId: string,
  correlationId: string,
  state: RemotePeerWaitState,
  authority?: RemoteWaitAuthority | null,
): void {
  preparingAdmissions.delete(admissionKey(tabId, correlationId));
  recordRemoteChatSendFailure(tabId, correlationId, { state, raw: state, at: Date.now(), neverWritten: true }, authority);
}

export function waitStateForRemoteSend(
  tabId: string,
  remoteWaitState?: RemotePeerWaitState | null,
  beforeSendId?: string,
  currentAuthority?: RemoteWaitAuthority | null,
): RemotePeerWaitState | null {
  return remoteWaitState ?? (hasPendingRemoteSend(tabId, beforeSendId, currentAuthority) ? "reconnecting" : null);
}

export type RemoteOrderedSendResult =
  | { kind: "sent"; status: import("../../../gen/ChatSendResult").ChatSendResult }
  | { kind: "parked" }
  | { kind: "blocked_media" };

class RemoteMediaBlockedError extends Error {}

/** Routes explicit remote sends through the same per-tab Web Lock + repository refresh + order check as the flusher. */
export async function executeRemoteOrderedSend(options: {
  tabId: string;
  sendId: string;
  content: string;
  target?: import("./chatDeliveryModel").ChatSendTarget;
  remoteAuthority?: RemoteWaitAuthority | null;
  hasMedia: boolean;
  webLocks?: WebLockManager | null;
}): Promise<RemoteOrderedSendResult> {
  const { tabId, sendId, content, target, remoteAuthority, hasMedia, webLocks } = options;
  const peer = parseCompositeTabId(tabId);
  if (!peer) {
    const status = await sendTrackedChatMessage(tabId, sendId, content, target);
    return { kind: "sent", status };
  }
  const locks = resolveWebLocks(webLocks);
  const run = async (): Promise<RemoteOrderedSendResult> => {
    await syncChatSendTabFromRepository(tabId);
    const barrier = hasEarlierRemoteQueueBarrier(
      readChatSends(tabId),
      sendId,
      send => isChatSendAdmissionOwned(tabId, send.correlationId),
      remoteAuthority,
    );
    const beforeRequest = remoteChatState(remoteChatPeer(peer.peerId)?.presence);
    const peerWaiting = beforeRequest != null
      && isRemotePeerWaitFailure({ state: beforeRequest, raw: beforeRequest, at: 0, neverWritten: true });
    if (barrier || peerWaiting) {
      if (hasMedia) return { kind: "blocked_media" };
      const waitState: RemotePeerWaitState = beforeRequest === "offline" || beforeRequest === "unreachable"
        ? beforeRequest : "reconnecting";
      parkRemoteWaitingSend(tabId, sendId, waitState, remoteAuthority);
      await flushChatSendPersistence(tabId);
      return { kind: "parked" };
    }
    if (!hasMedia) setChatSendRemoteAuthority(tabId, sendId, remoteAuthority);
    const token = readChatSends(tabId).find(send => send.id === sendId)?.correlationId ?? sendId;
    try {
      const status = await sendTrackedChatMessage(tabId, token, content, target, { allowRemoteWait: !hasMedia });
      return { kind: "sent", status };
    } catch (error) {
      if (error instanceof RemoteMediaBlockedError) return { kind: "blocked_media" };
      throw error;
    } finally {
      await flushChatSendPersistence(tabId);
    }
  };
  return locks ? locks.request(remoteFlushLockName(tabId), run) : run();
}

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
  & Partial<NonNullable<WireChatSendStatus["system_send"]>>;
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
          || (event.type === "chat-send-status"
            && (event.data.tab_id === remote.remoteTabId || event.data.tab_id === tabId))) refresh();
      });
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
      await ensureChatSendTabHydrated(tabId);
      if (chatSendTabHydrationState(tabId) !== "ready") return [];
      run.phase = "reading";
      statuses = await reconcileReadyChatMessages(tabId);
    } while (run.dirty);
    return statuses;
  })().finally(() => {
    if (reconciliationRuns.get(tabId) === run) reconciliationRuns.delete(tabId);
  });
  run.promise = task;
  reconciliationRuns.set(tabId, run);
  return task;
}

async function reconcileReadyChatMessages(tabId: string): Promise<ChatSendStatus[]> {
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
  const statuses = Array.isArray(rawStatuses)
    ? rawStatuses.flatMap((status) => {
        const normalized = normalizeChatSendStatusTab(tabId, status);
        return normalized ? [normalized] : [];
      })
    : [];
  if (Array.isArray(dismissals)) for (const receipt of dismissals) if (receipt.send?.id) observeChatSendDismissal(tabId, receipt);
  reconcileDeliveryStatuses(tabId, statuses, requested, requestedHost);
  observeComposerQueue(tabId, Array.isArray(queue?.items) && Array.isArray(queue?.claimed) && Array.isArray(queue?.edits) ? queue : EMPTY_QUEUE);
  const unresolved = readChatSends(tabId).filter((send) =>
    needsAdmissionEvidence(send, Boolean(send.correlationId) && ownsAdmission(tabId, send.correlationId!)));
  if (unresolved.length > 0) {
    for (const send of unresolved) reconcileChatSendAdmission(tabId, send.correlationId!, "unknown");
    try {
      const evidence = await invoke<Array<{ correlationId: string; evidence: AdmissionEvidence }>>(
        "chat_send_admissions", { tabId, clientTokens: unresolved.map((send) => send.correlationId) },
      );
      if (Array.isArray(evidence)) for (const item of evidence) {
        if (unresolved.some((send) => send.correlationId === item.correlationId)
          && !ownsAdmission(tabId, item.correlationId)) {
          reconcileChatSendAdmission(tabId, item.correlationId, item.evidence);
        }
      }
    } catch { /* Missing proof keeps the bubble uncertain. */ }
  }
  return statuses;
}

export async function changeComposerSendQueue(tabId: string, action: QueuedSendAction): Promise<QueuedSendOutcome> {
  try {
    const outcome = await invoke<QueuedSendOutcome>("chat_send_queue_change", { tabId, action });
    if (outcome.outcome === "appended") observeComposerQueueEdit(tabId, outcome.edit);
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
  options?: { allowRemoteWait?: boolean },
): Promise<import("../../../gen/ChatSendResult").ChatSendResult> {
  if (typeof tabId !== "string" || !tabId.trim() || tabId === "null" || tabId === "undefined") {
    throw new Error("Chat tab is not bound");
  }
  const peer = parseCompositeTabId(tabId);
  const presence = remoteChatPeer(peer?.peerId)?.presence;
  const beforeRequest = remoteChatState(presence);
  if (peer && beforeRequest) {
    const failure = { state: beforeRequest, raw: beforeRequest, at: Date.now(), neverWritten: true };
    if (options?.allowRemoteWait === false && isRemotePeerWaitFailure(failure)) throw new RemoteMediaBlockedError(beforeRequest);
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
      const failure = { ...parsedFailure, raw: parsedFailure.raw.slice(0, 4096), state };
      if (options?.allowRemoteWait === false && isRemotePeerWaitFailure(failure)) {
        setRemoteChatFailure(tabId, parsedFailure);
        throw new RemoteMediaBlockedError(state);
      }
      recordRemoteChatSendFailure(tabId, messageId, failure);
      setRemoteChatFailure(tabId, parsedFailure);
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
    if (!send.correlationId || send.status?.system_send || send.remoteFailure?.neverWritten || send.requestError === REMOTE_CHAT_CHANGED_ERROR || isRemoteMessageAttachmentRefusal(send.remoteFailure)) {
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
