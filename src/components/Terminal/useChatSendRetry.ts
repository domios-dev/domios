import { useEffect, useReducer, useRef } from "react";
import { invoke } from "../../lib/bridge";
import { readRemoteChatStatus } from "../../lib/remoteChatStatus";
import { parseCompositeTabId } from "../../lib/remoteTabTransport";
import type { ExpectedChatRecipient } from "../../lib/types";
import { useLatestCallback } from "../../hooks/useLatestCallback";
import { autoResendDelayMs, resolveAutoResendTarget } from "./chatAutoResendModel";
import { canAutoResend, isWaitingForRemotePeer, type ChatSendTarget, type DeliverySend } from "./chatDeliveryModel";
import { prepareChatDelivery } from "./chatDeliveryPreparation";
import { holdChatSendAdmission, isChatSendAdmissionOwned, sendTrackedChatMessage, setRemoteSendFlushActive, type ChatSendStatus } from "./chatSendStatus";
import {
  beginChatSendRetry,
  failChatSendRequest,
  flushChatSendPersistence,
  readChatSends,
  restoreRemoteWaitingSend,
  setChatSendDraft,
  settleRemoteWaitChatChanged,
  syncChatSendTabFromRepository,
  updateChatSendContent,
  type ChatSendHydrationState,
} from "./chatSendStore";
import {
  classifyRemoteWaitAuthority,
  hasWaitingMedia,
  nextRemoteFlushAction,
  REMOTE_CHAT_CHANGED_ERROR,
  remoteFlushLockName,
  resolveWebLocks,
  type RemoteWaitAuthority,
  type WebLockManager,
} from "./remoteSendWaitModel";

export type AutoResendScheduler = (action: () => void, delayMs: number) => () => void;

const browserScheduler: AutoResendScheduler = (action, delayMs) => {
  const timer = setTimeout(action, delayMs);
  return () => clearTimeout(timer);
};

interface UseChatSendRetryOptions {
  tabId: string;
  sends: readonly DeliverySend[];
  hydration: ChatSendHydrationState;
  autoResendEnabled: boolean;
  remoteFlushReady?: boolean;
  remotePeerOnline?: boolean;
  remoteAuthority?: RemoteWaitAuthority | null;
  webLocks?: WebLockManager | null;
  currentRecipient?: ExpectedChatRecipient;
  lastStopAt?: number;
  recoveryBlocksSend: () => boolean;
  captureEchoBoundary: () => DeliverySend["echoBoundary"];
  expandDeliveryTasks: Parameters<typeof prepareChatDelivery>[2];
  observeChatSendStatus: (status: ChatSendStatus) => void;
  schedule?: AutoResendScheduler;
  now?: () => number;
}

/** Owns both manual Retry and bounded automatic resend for proven zero-write failures on one bubble. */
export function useChatSendRetry({
  tabId,
  sends,
  hydration,
  autoResendEnabled,
  remoteFlushReady = false,
  remotePeerOnline,
  remoteAuthority = null,
  webLocks,
  currentRecipient,
  lastStopAt,
  recoveryBlocksSend,
  captureEchoBoundary,
  expandDeliveryTasks,
  observeChatSendStatus,
  schedule = browserScheduler,
  now = Date.now,
}: UseChatSendRetryOptions): (id: string) => Promise<void> {
  const pendingTimersRef = useRef(new Map<string, { key: string; cancel: () => void }>());
  const inFlightRef = useRef(new Set<string>());
  const activeTabIdRef = useRef(tabId);
  activeTabIdRef.current = tabId;
  const mountedRef = useRef(true);
  const [settledSeq, bumpSettled] = useReducer((count: number) => count + 1, 0);
  const latestRecipientRef = useRef(currentRecipient);
  latestRecipientRef.current = currentRecipient;
  const latestEnabledRef = useRef(autoResendEnabled);
  latestEnabledRef.current = autoResendEnabled;
  const latestRemoteFlushReadyRef = useRef(remoteFlushReady);
  latestRemoteFlushReadyRef.current = remoteFlushReady;
  const effectiveRemotePeerOnline = remotePeerOnline ?? remoteFlushReady;
  const latestRemotePeerOnlineRef = useRef(effectiveRemotePeerOnline);
  latestRemotePeerOnlineRef.current = effectiveRemotePeerOnline;
  const latestAuthorityRef = useRef(remoteAuthority);
  latestAuthorityRef.current = remoteAuthority;
  const flushActiveRef = useRef(false);
  const flushDirtyRef = useRef(false);
  const latestLastStopAtRef = useRef(lastStopAt);
  latestLastStopAtRef.current = lastStopAt;

  const runRetry = useLatestCallback(async (
    id: string,
    options?: { automatic?: boolean; remoteFlush?: boolean; target?: ChatSendTarget; remoteAuthority?: RemoteWaitAuthority; currentRecipient?: ExpectedChatRecipient; lastStopAt?: number; retriedAtMs?: number },
  ): Promise<"sent" | "failed" | "skipped"> => {
    if (recoveryBlocksSend() || inFlightRef.current.has(id)) return "skipped";
    if (options?.remoteFlush) {
      const waiting = readChatSends(tabId).find((item) => item.id === id);
      if (!waiting || !isWaitingForRemotePeer(waiting) || hasWaitingMedia(waiting)) return "skipped";
      const peerId = parseCompositeTabId(tabId)?.peerId;
      let content = waiting.content;
      try {
        content = await prepareChatDelivery(tabId, waiting, expandDeliveryTasks);
        updateChatSendContent(tabId, id, content);
      } catch (error) {
        failChatSendRequest(tabId, id, error);
        await flushChatSendPersistence(tabId);
        bumpSettled();
        return "failed";
      }
      const auth = latestAuthorityRef.current;
      const verdict = classifyRemoteWaitAuthority(waiting.remoteAuthority, auth);
      if (verdict === "conversation_changed" && latestRemotePeerOnlineRef.current) {
        settleRemoteWaitChatChanged(tabId, id);
        await flushChatSendPersistence(tabId);
        bumpSettled();
        return "skipped";
      }
      if (!mountedRef.current || activeTabIdRef.current !== tabId || !latestRemoteFlushReadyRef.current
        || recoveryBlocksSend() || (peerId && readRemoteChatStatus(tabId, peerId).state)
        || verdict !== "match" || !auth?.providerId || !auth.bindingNonce) {
        return "skipped";
      }
      const target: ChatSendTarget = {
        expectedRecipient: {
          provider_id: auth.providerId,
          session_id: auth.sessionId,
          binding_nonce: auth.bindingNonce,
        },
      };
      const priorRemoteFailure = waiting.remoteFailure;
      const send = beginChatSendRetry(tabId, id, {
        echoBoundary: captureEchoBoundary(),
        preserveToken: true,
        target,
        expectedRemoteAuthority: auth,
        retriedAtMs: options.retriedAtMs,
      });
      if (!send) return "skipped";
      inFlightRef.current.add(id);
      const token = send.correlationId ?? send.id;
      const releaseAdmission = holdChatSendAdmission(tabId, token);
      try {
        await flushChatSendPersistence(tabId);
        const postAuth = latestAuthorityRef.current;
        const postVerdict = classifyRemoteWaitAuthority(send.remoteAuthority, postAuth);
        if (!mountedRef.current || activeTabIdRef.current !== tabId || !latestRemoteFlushReadyRef.current
          || recoveryBlocksSend() || (peerId && readRemoteChatStatus(tabId, peerId).state)
          || postVerdict !== "match" || !postAuth?.providerId || !postAuth.bindingNonce) {
          if (postVerdict === "conversation_changed" && latestRemotePeerOnlineRef.current) {
            failChatSendRequest(tabId, id, REMOTE_CHAT_CHANGED_ERROR, { autoResendable: false });
          } else if (priorRemoteFailure) {
            restoreRemoteWaitingSend(tabId, id, priorRemoteFailure, send.remoteAuthority);
          }
          return "skipped";
        }
        const status = await sendTrackedChatMessage(tabId, token, content, send.target);
        inFlightRef.current.delete(id);
        observeChatSendStatus(status);
        return "sent";
      } catch {
        inFlightRef.current.delete(id);
        return "failed";
      } finally {
        releaseAdmission();
        inFlightRef.current.delete(id);
        await flushChatSendPersistence(tabId);
        bumpSettled();
      }
    }
    const prior = !options?.automatic
      ? readChatSends(tabId).find((item) => item.id === id)
      : undefined;
    const retargetChanged = prior?.requestError === REMOTE_CHAT_CHANGED_ERROR;
    const retryTarget = options && "target" in options
      ? options.target
      : retargetChanged
        ? (latestRecipientRef.current ? { expectedRecipient: latestRecipientRef.current } : undefined)
        : undefined;
    const retryAuthority = options && "remoteAuthority" in options
      ? options.remoteAuthority
      : retargetChanged
        ? (latestAuthorityRef.current ?? undefined)
        : undefined;
    const send = beginChatSendRetry(tabId, id, {
      echoBoundary: captureEchoBoundary(),
      automatic: options?.automatic,
      ...(options?.retriedAtMs !== undefined ? { retriedAtMs: options.retriedAtMs } : {}),
      ...(options && "currentRecipient" in options ? { currentRecipient: options.currentRecipient } : {}),
      ...(options && "lastStopAt" in options ? { lastStopAt: options.lastStopAt } : {}),
      ...(retargetChanged || (options && "target" in options) ? { target: retryTarget } : {}),
      ...(retargetChanged || (options && "remoteAuthority" in options) ? { remoteAuthority: retryAuthority } : {}),
    });
    if (!send) return "skipped";
    inFlightRef.current.add(id);
    const token = send.correlationId ?? send.id;
    const releaseAdmission = holdChatSendAdmission(tabId, token);
    const voiceRetry = Boolean(send.draft?.recordedVoiceAttachments.length);
    if (voiceRetry && send.draft) setChatSendDraft(tabId, id, { ...send.draft, voiceTranscribing: true });
    let content = send.content;
    try {
      content = await prepareChatDelivery(tabId, send, expandDeliveryTasks);
      if (voiceRetry && send.draft) setChatSendDraft(tabId, id, { ...send.draft, voiceTranscribing: false });
      updateChatSendContent(tabId, id, content);
    } catch (error) {
      releaseAdmission();
      inFlightRef.current.delete(id);
      if (voiceRetry && send.draft) setChatSendDraft(tabId, id, { ...send.draft, voiceTranscribing: false });
      failChatSendRequest(tabId, id, error);
      bumpSettled();
      return "failed";
    }
    try {
      if (!recoveryBlocksSend()) {
        const status = await sendTrackedChatMessage(tabId, token, content, send.target);
        inFlightRef.current.delete(id);
        observeChatSendStatus(status);
        return "sent";
      } else {
        inFlightRef.current.delete(id);
        failChatSendRequest(tabId, id, new Error("Recovered chat is read-only"));
        return "failed";
      }
    } catch {
      inFlightRef.current.delete(id);
      if (!parseCompositeTabId(tabId)) {
        void invoke<ChatSendStatus[]>("chat_send_status", { tabId })
          .then((statuses) => statuses.forEach(observeChatSendStatus)).catch(() => {});
      }
      return "failed";
    } finally {
      releaseAdmission();
      inFlightRef.current.delete(id);
      bumpSettled();
    }
  }, [tabId]);

  const flushWaitingRemoteSends = useLatestCallback(async () => {
    if (flushActiveRef.current) {
      flushDirtyRef.current = true;
      return;
    }
    flushActiveRef.current = true;
    setRemoteSendFlushActive(tabId, true);
    const locks = resolveWebLocks(webLocks);
    const run = async () => {
      const peerId = parseCompositeTabId(tabId)?.peerId;
      do {
        flushDirtyRef.current = false;
        if (locks) await syncChatSendTabFromRepository(tabId);
        while (mountedRef.current && activeTabIdRef.current === tabId) {
          const action = nextRemoteFlushAction(readChatSends(tabId), {
            currentAuthority: latestAuthorityRef.current,
            hasWebLock: Boolean(locks),
            isClaimed: (send) => inFlightRef.current.has(send.id) || isChatSendAdmissionOwned(tabId, send.correlationId),
          });
          if (action.kind === "idle" || action.kind === "barrier") break;
          if (action.kind === "settle_changed") {
            if (!latestRemotePeerOnlineRef.current) break;
            settleRemoteWaitChatChanged(tabId, action.send.id);
            await flushChatSendPersistence(tabId);
            continue;
          }
          if (!latestRemoteFlushReadyRef.current || recoveryBlocksSend()) break;
          if (peerId && readRemoteChatStatus(tabId, peerId).state) break;
          const outcome = await runRetry(action.send.id, { remoteFlush: true, retriedAtMs: now() });
          if (outcome !== "sent") break;
        }
      } while (flushDirtyRef.current && mountedRef.current && activeTabIdRef.current === tabId);
    };
    try {
      await (locks ? locks.request(remoteFlushLockName(tabId), run) : run());
    } finally {
      flushActiveRef.current = false;
      setRemoteSendFlushActive(tabId, false);
    }
  }, [tabId, webLocks]);

  useEffect(() => {
    if (hydration !== "ready" || (!remoteFlushReady && !effectiveRemotePeerOnline)) return;
    if (!sends.some(isWaitingForRemotePeer)) return;
    void flushWaitingRemoteSends();
  }, [tabId, sends, hydration, remoteFlushReady, effectiveRemotePeerOnline, remoteAuthority, currentRecipient, flushWaitingRemoteSends, settledSeq]);

  useEffect(() => {
    const timers = pendingTimersRef.current;
    if (!autoResendEnabled || hydration !== "ready") {
      for (const entry of timers.values()) entry.cancel();
      timers.clear();
      return;
    }
    const eligibleIds = new Set<string>();
    const currentNowMs = now();
    for (const send of sends) {
      if (inFlightRef.current.has(send.id) || !canAutoResend(send, {
        currentRecipient, nowMs: currentNowMs, sends, lastStopAt,
      })) continue;
      const resolved = resolveAutoResendTarget(send, currentRecipient);
      if (!resolved.allowed) continue;
      eligibleIds.add(send.id);
      const attemptKey = `${send.status?.send_id ?? send.correlationId ?? ""}:${send.autoResendCount ?? 0}`;
      const existing = timers.get(send.id);
      if (existing?.key === attemptKey) continue;
      existing?.cancel();
      const delay = autoResendDelayMs(send.autoResendCount ?? 0);
      const cancel = schedule(() => {
        timers.delete(send.id);
        if (!latestEnabledRef.current) return;
        const recipient = latestRecipientRef.current;
        const stopAt = latestLastStopAtRef.current;
        const fireNowMs = now();
        const currentSends = readChatSends(tabId);
        const latest = currentSends.find((item) => item.id === send.id);
        if (!latest || !canAutoResend(latest, {
          currentRecipient: recipient, nowMs: fireNowMs, sends: currentSends, lastStopAt: stopAt,
        })) return;
        const freshTarget = resolveAutoResendTarget(latest, recipient);
        if (!freshTarget.allowed) return;
        void runRetry(send.id, {
          automatic: true, target: freshTarget.target, currentRecipient: recipient, lastStopAt: stopAt, retriedAtMs: fireNowMs,
        });
      }, delay);
      timers.set(send.id, { key: attemptKey, cancel });
    }
    for (const [id, entry] of timers) {
      if (!eligibleIds.has(id)) {
        entry.cancel();
        timers.delete(id);
      }
    }
  }, [tabId, sends, hydration, autoResendEnabled, currentRecipient, lastStopAt, runRetry, schedule, now, settledSeq]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => () => {
    for (const entry of pendingTimersRef.current.values()) entry.cancel();
    pendingTimersRef.current.clear();
  }, [tabId]);

  return useLatestCallback(async (id: string) => { await runRetry(id); }, [runRetry]);
}
