import { useEffect, useRef } from "react";
import { invoke } from "../../lib/bridge";
import type { ExpectedChatRecipient } from "../../lib/types";
import { useLatestCallback } from "../../hooks/useLatestCallback";
import { autoResendDelayMs, resolveAutoResendTarget } from "./chatAutoResendModel";
import { canAutoResend, type ChatSendTarget, type DeliverySend } from "./chatDeliveryModel";
import { prepareChatDelivery } from "./chatDeliveryPreparation";
import { holdChatSendAdmission, sendTrackedChatMessage, type ChatSendStatus } from "./chatSendStatus";
import {
  beginChatSendRetry,
  failChatSendRequest,
  readChatSends,
  setChatSendDraft,
  updateChatSendContent,
  type ChatSendHydrationState,
} from "./chatSendStore";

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
  currentRecipient?: ExpectedChatRecipient;
  recoveryBlocksSend: () => boolean;
  captureEchoBoundary: () => DeliverySend["echoBoundary"];
  expandDeliveryTasks: Parameters<typeof prepareChatDelivery>[2];
  observeChatSendStatus: (status: ChatSendStatus) => void;
  schedule?: AutoResendScheduler;
}

/** Owns both manual Retry and bounded automatic resend for proven zero-write failures on one bubble. */
export function useChatSendRetry({
  tabId,
  sends,
  hydration,
  autoResendEnabled,
  currentRecipient,
  recoveryBlocksSend,
  captureEchoBoundary,
  expandDeliveryTasks,
  observeChatSendStatus,
  schedule = browserScheduler,
}: UseChatSendRetryOptions): (id: string) => Promise<void> {
  const pendingTimersRef = useRef(new Map<string, { key: string; cancel: () => void }>());
  const inFlightRef = useRef(new Set<string>());
  const latestRecipientRef = useRef(currentRecipient);
  latestRecipientRef.current = currentRecipient;
  const latestEnabledRef = useRef(autoResendEnabled);
  latestEnabledRef.current = autoResendEnabled;

  const runRetry = useLatestCallback(async (
    id: string,
    options?: { automatic?: boolean; target?: ChatSendTarget },
  ) => {
    if (recoveryBlocksSend() || inFlightRef.current.has(id)) return;
    const send = beginChatSendRetry(tabId, id, {
      echoBoundary: captureEchoBoundary(),
      automatic: options?.automatic,
      ...(options && "target" in options ? { target: options.target } : {}),
    });
    if (!send) return;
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
      return;
    }
    try {
      if (!recoveryBlocksSend()) observeChatSendStatus(await sendTrackedChatMessage(tabId, token, content, send.target));
      else failChatSendRequest(tabId, id, new Error("Recovered chat is read-only"));
    } catch {
      void invoke<ChatSendStatus[]>("chat_send_status", { tabId })
        .then((statuses) => statuses.forEach(observeChatSendStatus)).catch(() => {});
    } finally {
      releaseAdmission();
      inFlightRef.current.delete(id);
    }
  }, [tabId]);

  useEffect(() => {
    const timers = pendingTimersRef.current;
    if (!autoResendEnabled || hydration !== "ready") {
      for (const entry of timers.values()) entry.cancel();
      timers.clear();
      return;
    }
    const eligibleIds = new Set<string>();
    for (const send of sends) {
      if (inFlightRef.current.has(send.id) || !canAutoResend(send, currentRecipient)) continue;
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
        const latest = readChatSends(tabId).find((item) => item.id === send.id);
        if (!latest || !canAutoResend(latest, recipient)) return;
        const freshTarget = resolveAutoResendTarget(latest, recipient);
        if (!freshTarget.allowed) return;
        void runRetry(send.id, { automatic: true, target: freshTarget.target });
      }, delay);
      timers.set(send.id, { key: attemptKey, cancel });
    }
    for (const [id, entry] of timers) {
      if (!eligibleIds.has(id)) {
        entry.cancel();
        timers.delete(id);
      }
    }
  }, [tabId, sends, hydration, autoResendEnabled, currentRecipient, runRetry, schedule]);

  useEffect(() => () => {
    for (const entry of pendingTimersRef.current.values()) entry.cancel();
    pendingTimersRef.current.clear();
  }, [tabId]);

  return useLatestCallback((id: string) => runRetry(id), [runRetry]);
}
