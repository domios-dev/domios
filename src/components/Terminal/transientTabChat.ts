import { createContext, useEffect, useRef } from "react";
import { invoke } from "../../lib/bridge";
import type { Tab } from "../../lib/types";
import type { ChatSendTarget } from "./chatDeliveryModel";
import { sendTrackedChatMessage, type ChatSendStatus } from "./chatSendStatus";
import { readChatSends } from "./chatSendStore";
import { composerSendPolicy } from "./chatSetupModel";
import type { ChatWindowRowSource } from "./chatWindowRowsModel";

export interface TransientChatRequest {
  id: string;
  prompt: string;
}

export interface TransientChatMount {
  host: HTMLElement;
  request: TransientChatRequest;
}

export const TransientTabChatContext = createContext<TransientChatRequest | null>(null);

export function useTransientChatSend(
  request: TransientChatRequest | null,
  ready: boolean,
  tab: Tab | undefined,
  addOptimistic: (content: string, id: string, target: ChatSendTarget) => string,
  observeStatus: (status: ChatSendStatus) => void,
) {
  const sent = useRef<string | null>(null);
  const requestId = request?.id;
  const prompt = request?.prompt;
  const tabId = tab?.id;
  const policy = composerSendPolicy(tab);
  const providerId = policy.recipient?.provider_id;
  const bindingNonce = policy.recipient?.binding_nonce;
  const sessionId = policy.recipient?.session_id;
  const allowed = policy.allowed;
  useEffect(() => {
    if (requestId === undefined || prompt === undefined || !ready || !tabId || !allowed || sent.current === requestId) return;
    if (readChatSends(tabId).some(send => send.correlationId === requestId)) return;
    sent.current = requestId;
    const expectedRecipient = providerId ? { provider_id: providerId, binding_nonce: bindingNonce ?? null, session_id: sessionId ?? null } : undefined;
    const target = { expectedRecipient };
    const id = addOptimistic(prompt, requestId, target);
    void sendTrackedChatMessage(tabId, id, prompt, target).then(observeStatus).catch(() => {
      void invoke<ChatSendStatus[]>("chat_send_status", { tabId })
        .then(statuses => statuses.forEach(observeStatus)).catch(() => {});
    });
  }, [requestId, prompt, ready, tabId, allowed, providerId, bindingNonce, sessionId, addOptimistic, observeStatus]);
}

export function transientChatRows<T extends ChatWindowRowSource>(rows: T[], request: TransientChatRequest | null): T[] {
  if (!request) return rows;
  const start = rows.findIndex(({ msg }) => msg.id === request.id || msg.correlationId === request.id);
  return start < 0 ? [] : rows.slice(start);
}
