/** Search and keyboard navigation reveal native disclosures before measuring the target. */
function open(disclosure: HTMLDetailsElement): void {
  if (disclosure.open) return;
  disclosure.open = true;
  const EventType = disclosure.ownerDocument.defaultView?.Event ?? Event;
  disclosure.dispatchEvent(new EventType("toggle"));
}

export function revealChatDisclosures(element: HTMLElement): void {
  let ancestor: HTMLElement | null = element;
  while (ancestor) {
    if (ancestor.tagName === "DETAILS" && ancestor.hasAttribute("data-chat-disclosure")) open(ancestor as HTMLDetailsElement);
    ancestor = ancestor.parentElement;
  }
  let own = element.querySelector<HTMLDetailsElement>("details[data-chat-disclosure]");
  while (own) {
    open(own);
    own = own.querySelector<HTMLDetailsElement>("details[data-chat-disclosure]");
  }
}
