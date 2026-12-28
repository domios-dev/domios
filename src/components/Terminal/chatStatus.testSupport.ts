import { act } from "react";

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
