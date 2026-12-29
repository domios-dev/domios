export const CHAT_DISCLOSURE_READY = "ct-chat-disclosure-ready";
export const CHAT_DISCLOSURE_REMOVED = "ct-chat-disclosure-removed";
export const CHAT_DISCLOSURE_REVEAL = "ct-chat-disclosure-reveal";
export const CHAT_IMAGE_REVEAL = "ct-chat-image-reveal";

export function signalChatDisclosure(disclosure: HTMLDetailsElement, event: string): void {
  const EventType = disclosure.ownerDocument.defaultView?.Event ?? Event;
  disclosure.dispatchEvent(new EventType(event));
}

/** A managed disclosure acknowledges its mounted body from its layout effect. */
export function revealChatDisclosures(element: HTMLElement, onReady: (available: boolean) => void = () => {}): () => void {
  const image = element.closest<HTMLElement>("[data-chat-image-index]");
  if (image) {
    const EventType = image.ownerDocument.defaultView?.Event ?? Event;
    image.dispatchEvent(new EventType(CHAT_IMAGE_REVEAL, { bubbles: true }));
  }
  const disclosures = new Set<HTMLDetailsElement>();
  let ancestor: HTMLElement | null = element;
  while (ancestor) {
    if (ancestor.tagName === "DETAILS" && ancestor.hasAttribute("data-chat-disclosure")) disclosures.add(ancestor as HTMLDetailsElement);
    ancestor = ancestor.parentElement;
  }
  const own = element.querySelector<HTMLDetailsElement>("details[data-chat-disclosure]");
  if (own) disclosures.add(own);
  const pending = new Set([...disclosures].filter(disclosure => disclosure.hasAttribute("data-chat-disclosure-managed")
    && (!disclosure.open || disclosure.dataset.chatDisclosureReady !== "true")));
  let finished = false;
  let opening = true;
  const cleanup = () => {
    for (const disclosure of disclosures) {
      disclosure.removeEventListener(CHAT_DISCLOSURE_READY, ready);
      disclosure.removeEventListener(CHAT_DISCLOSURE_REMOVED, removed);
    }
  };
  const finish = (available: boolean) => {
    if (finished) return;
    finished = true;
    cleanup();
    onReady(available);
  };
  const ready = (event: Event) => {
    pending.delete(event.currentTarget as HTMLDetailsElement);
    if (!opening && pending.size === 0) finish(true);
  };
  const removed = () => finish(false);
  for (const disclosure of pending) {
    disclosure.addEventListener(CHAT_DISCLOSURE_READY, ready);
    disclosure.addEventListener(CHAT_DISCLOSURE_REMOVED, removed);
  }
  for (const disclosure of disclosures) {
    if (disclosure.open) continue;
    if (disclosure.hasAttribute("data-chat-disclosure-managed")) {
      signalChatDisclosure(disclosure, CHAT_DISCLOSURE_REVEAL);
      continue;
    }
    disclosure.open = true;
    signalChatDisclosure(disclosure, "toggle");
  }
  opening = false;
  if (pending.size === 0) finish(true);
  return () => { finished = true; cleanup(); };
}
