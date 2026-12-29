import { act } from "react";

export async function openMessageMenu(scope: ParentNode): Promise<HTMLElement> {
  const trigger = scope.querySelector<HTMLButtonElement>("[data-message-menu-trigger]");
  if (!trigger) throw new Error("Message marker missing");
  if (trigger.getAttribute("aria-expanded") !== "true") await act(async () => trigger.click());
  const id = trigger.getAttribute("aria-controls");
  const menu = id ? document.getElementById(id) : null;
  if (!menu || menu.hidden || menu.getAttribute("role") !== "menu" || trigger.getAttribute("aria-expanded") !== "true") throw new Error("Message marker menu missing");
  return menu;
}

export async function closeMessageMenu(scope: ParentNode): Promise<void> {
  const trigger = scope.querySelector<HTMLButtonElement>('[data-message-menu-trigger][aria-expanded="true"]');
  if (trigger) await act(async () => trigger.click());
}

export async function openMessageReader(scope: ParentNode): Promise<HTMLButtonElement> {
  const trigger = scope.querySelector<HTMLButtonElement>("[data-message-menu-trigger]");
  const menu = await openMessageMenu(scope);
  const reader = menu.querySelector<HTMLButtonElement>('[data-testid="chat-reader-open"]');
  if (!reader || !trigger) throw new Error("Message reader action missing");
  await act(async () => reader.click());
  return trigger;
}
