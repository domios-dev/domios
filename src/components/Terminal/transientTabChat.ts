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
  displayText: string;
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
  useEffect(() => {
    if (!request || !ready || !tab || sent.current === request.id) return;
    if (readChatSends(tab.id).some(send => send.correlationId === request.id)) return;
    const policy = composerSendPolicy(tab);
    if (!policy.allowed) return;
    sent.current = request.id;
    const target = { expectedRecipient: policy.recipient };
    const id = addOptimistic(request.prompt, request.id, target);
    void sendTrackedChatMessage(tab.id, id, request.prompt, target).then(observeStatus).catch(() => {
      void invoke<ChatSendStatus[]>("chat_send_status", { tabId: tab.id })
        .then(statuses => statuses.forEach(observeStatus)).catch(() => {});
    });
  }, [request, ready, tab, addOptimistic, observeStatus]);
}

export function transientChatRows<T extends ChatWindowRowSource>(rows: T[], request: TransientChatRequest | null): T[] {
  if (!request) return rows;
  const start = rows.findIndex(({ msg }) => msg.id === request.id || msg.correlationId === request.id);
  if (start < 0) return [];
  const [first, ...later] = rows.slice(start);
  return [{ ...first, msg: { ...first.msg, content: request.displayText, segments: undefined } }, ...later];
}
