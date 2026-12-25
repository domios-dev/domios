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
  failChatSendRequest, observeChatSendDismissal, observeDeliveryStatus,
  reconcileChatSendAdmission, reconcileDeliveryStatuses, readChatSends, recordChatSendAdmissionFailure, recordRemoteChatSendFailure,
  persistLocalChatSendDismissal, type ChatSendDismissal } from "./chatSendStore";
import { authoredCause, describeError, parseMissingFolderFailure } from "../../lib/describeError";
import { t } from "../../i18n";
import { formatPrewriteAuthRefusal, isProvenPrewriteAuthRefusal } from "./prewriteAuthRefusal";
import { needsAdmissionEvidence, type AdmissionEvidence } from "./chatDeliveryModel";
import { EVENT_STREAM_READY } from "../../lib/eventStreamReady";
import { onResync } from "../../lib/resync";
import { observeComposerQueue, observeComposerQueueEdit, readHostChatSendStatuses } from "./chatSendStore";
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

function refusalBodyText(error: unknown): string {
  const object = error && typeof error === "object" ? error as { body?: unknown; message?: unknown } : null;
  if (typeof object?.body === "string") return object.body;
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : "";
}

/** Explicit `DeliveryError` / `SendRejection` codes proven to fail before any admission, queue, hold, or write. */
const PROVEN_ZERO_WRITE_REFUSAL_CODES = new Set([
  "tab_busy_refused",
  "concierge_read_only",
  "reserved_client_token",
  "plan_limit_locked",
  "payload_too_large",
  "pty_unavailable",
  "tab_not_reachable_on_peer",
]);

/** Delivery states compatible with a pre-write refusal (`DeliveryError::to_json()` uses `"pending"` or `"refused"`). */
const ZERO_WRITE_DELIVERY_STATES = new Set(["refused", "pending"]);

/** True only when the server explicitly proved zero bytes were written AND nothing was held, queued, or parked. */
export function isProvenZeroWriteRefusal(error: unknown): boolean {
  const raw = refusalBodyText(error);
  if (!raw || raw.includes("admission_unknown:")) return false;
  const start = raw.indexOf("{");
  if (start < 0) return false;
  try {
    const parsed = JSON.parse(raw.slice(start)) as {
      ok?: unknown;
      admission?: unknown;
      safe_to_resend?: unknown;
      held?: unknown;
      queued?: unknown;
      send_id?: unknown;
      outbox_id?: unknown;
      delivery?: unknown;
      status?: unknown;
      error?: {
        code?: unknown;
        bytes_written?: unknown;
        delivery_state?: unknown;
        detail?: unknown;
      };
    };
    if (parsed.ok !== false) return false;
    if (parsed.admission === "unknown" || parsed.safe_to_resend === false) return false;
    if (parsed.held === true || parsed.queued === true) return false;
    if (parsed.send_id != null || parsed.outbox_id != null) return false;
    if (parsed.delivery === "pending" || parsed.status === "queued") return false;
    const err = parsed.error;
    if (!err || typeof err !== "object" || err.bytes_written !== false) return false;
    if (typeof err.code !== "string" || !PROVEN_ZERO_WRITE_REFUSAL_CODES.has(err.code)) return false;
    if (err.delivery_state != null && (typeof err.delivery_state !== "string" || !ZERO_WRITE_DELIVERY_STATES.has(err.delivery_state))) {
      return false;
    }
    if (typeof err.detail === "string" && /duplicate reservation|admission_unknown:/i.test(err.detail)) return false;
    return true;
  } catch {
    return false;
  }
}

const TRANSIENT_ZERO_WRITE_REFUSAL_CODES = new Set([
  "tab_busy_refused",
  "pty_unavailable",
]);

/** True only when a proven zero-write refusal has a transient code safe for automatic resend. */
export function isTransientZeroWriteRefusal(error: unknown): boolean {
  if (!isProvenZeroWriteRefusal(error)) return false;
  const raw = refusalBodyText(error);
  if (isProvenPrewriteAuthRefusal(raw) || parseMissingFolderFailure(error)) return false;
  if (raw.includes("runtime_rejected_before_write:") || raw.includes("expired_not_delivered:")) return false;
  const start = raw.indexOf("{");
  if (start < 0) return false;
  try {
    const parsed = JSON.parse(raw.slice(start)) as { error?: { code?: unknown } };
    return typeof parsed.error?.code === "string" && TRANSIENT_ZERO_WRITE_REFUSAL_CODES.has(parsed.error.code);
  } catch {
    return false;
  }
}

export function rawProvenZeroWriteRefusal(error: unknown): string {
  const raw = refusalBodyText(error).trim();
  for (const marker of ["runtime_rejected_before_write:", "runtime_preflight_before_write:", "expired_not_delivered:"]) {
    if (raw.includes(marker)) return raw.slice(raw.indexOf(marker));
  }
  return raw || "zero_write_refusal";
}

export function formatProvenZeroWriteRefusal(error: unknown): string {
  if (parseMissingFolderFailure(error)) return t("Not sent — the folder of this chat is gone.");
  const raw = refusalBodyText(error);
  for (const marker of ["runtime_rejected_before_write:", "runtime_preflight_before_write:", "expired_not_delivered:"]) {
    if (raw.includes(marker)) return raw.slice(raw.indexOf(marker));
  }
  const described = describeError(error, { operation: "sending this message" });
  if (described.title && !described.genericFallback) {
    return t("Not sent — {detail}", { detail: described.title });
  }
  return t("Not sent.");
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
