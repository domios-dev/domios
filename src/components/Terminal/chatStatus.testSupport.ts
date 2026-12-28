import { act } from "react";
import { addChatSend, __setChatSendRepositoryForTest, ensureChatSendTabHydrated, observeDeliveryStatus } from "./chatSendStore";
import type { ChatSendRepositoryPort } from "./chatSendRepository";

export async function heldSendBeforeDegrade(tabId: string, repository: ChatSendRepositoryPort) {
  __setChatSendRepositoryForTest(repository);
  await ensureChatSendTabHydrated(tabId);
  const held = { tab_id: tabId, send_id: "held-tx", correlationId: "held-send", state: "held" as const, sequence: 1,
    ledger_id: "ledger", retained_from: 1, error: null, pending_reason: "held_active_turn" };
  await act(async () => {
    addChatSend(tabId, { id: "held-send", correlationId: "held-send", content: "йо", sentAtMs: Date.now() });
    observeDeliveryStatus(held);
  });
  return held;
}

export function deliveryMarker(bubble: Element | null) {
  return (bubble?.closest('[data-chat-window-row]') ?? bubble)?.querySelector<HTMLButtonElement>('button[aria-label^="Message actions"]');
}

export async function openDeliveryActions(bubble: Element) {
  const trigger = deliveryMarker(bubble);
  if (!trigger?.getAttribute("aria-label")) throw new Error("The message marker is not an accessible button");
  if (trigger.getAttribute("aria-expanded") !== "true") await act(async () => trigger.click());
  if (!document.querySelector('[role="menu"][aria-label="Message actions"]')) throw new Error("The message marker did not expose its recovery and actions");
  return trigger;
}

export async function openChatStatus(host: Element): Promise<Element> {
  const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Chat status"], button[aria-label^="Chat status needs your attention"]');
  if (!trigger || trigger.getAttribute("aria-disabled") === "true") return host;
  if (trigger.getAttribute("aria-expanded") !== "true") await act(async () => trigger.click());
  const id = trigger.getAttribute("aria-controls");
  const panel = id ? trigger.ownerDocument.getElementById(id) : null;
  if (!panel) throw new Error("The chat status opener did not expose its own dialog");
  return panel;
}
