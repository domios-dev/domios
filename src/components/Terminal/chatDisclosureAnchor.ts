export type ChatDisclosureIntent = "expand" | "collapse";

export interface ChatDisclosureBeforeGeometry {
  intent: ChatDisclosureIntent;
  toggleContentTop: number;
  rowTop: number;
  rowContentTop?: number;
  rowHeight: number;
  toggleNearBottom: boolean;
}

export interface ChatDisclosureAfterGeometry {
  toggleContentTop: number | null;
  rowTop: number | null;
  rowContentTop?: number;
  rowHeight: number | null;
}

export interface PendingChatDisclosure extends ChatDisclosureBeforeGeometry {
  toggleEl: HTMLElement;
  rowEl: HTMLElement;
  rowId: string | null;
  scrollTop: number;
  applied: boolean;
  expiryFrame: number | null;
}

const POPUP_HASPOPUP = new Set(["menu", "dialog", "listbox", "grid", "tree"]);

/** Computes the content-coordinate shift to compensate for a user disclosure toggle.
 *  Expanding anchors the row start so growth opens downward; collapsing anchors the activated toggle control. */
export function chatDisclosureAnchorShift(
  before: ChatDisclosureBeforeGeometry,
  after: ChatDisclosureAfterGeometry,
): number | null {
  const beforeRowAnchor = before.rowContentTop ?? before.rowTop;
  const afterRowAnchor = after.rowContentTop ?? after.rowTop;
  if (before.intent === "expand") {
    if (afterRowAnchor == null) return null;
    return afterRowAnchor - beforeRowAnchor;
  }
  if (after.toggleContentTop != null) {
    return after.toggleContentTop - before.toggleContentTop;
  }
  if (after.rowTop != null && after.rowHeight != null) {
    if (before.toggleNearBottom) {
      return (after.rowTop + after.rowHeight) - (before.rowTop + before.rowHeight);
    }
    return (afterRowAnchor ?? after.rowTop) - beforeRowAnchor;
  }
  return null;
}

export function findChatDisclosureToggle(
  scroller: HTMLElement,
  target: EventTarget | null,
): { toggleEl: HTMLElement; intent: ChatDisclosureIntent; rowEl: HTMLElement } | null {
  if (!target) return null;
  const view = scroller.ownerDocument.defaultView;
  const ElementCtor = view?.Element ?? Element;
  const NodeCtor = view?.Node ?? Node;
  const element = target instanceof ElementCtor
    ? target
    : target instanceof NodeCtor
      ? target.parentElement
      : null;
  if (!element || !scroller.contains(element)) return null;
  const toggleEl = element.closest<HTMLElement>("[aria-expanded], summary");
  if (!toggleEl || !scroller.contains(toggleEl)) return null;
  const hasPopup = toggleEl.getAttribute("aria-haspopup");
  if (hasPopup && POPUP_HASPOPUP.has(hasPopup)) return null;
  const popupAncestor = toggleEl.closest<HTMLElement>('[role="menu"], [role="dialog"]');
  if (popupAncestor && scroller.contains(popupAncestor)) return null;

  let intent: ChatDisclosureIntent | null = null;
  if (toggleEl.hasAttribute("aria-expanded")) {
    const expanded = toggleEl.getAttribute("aria-expanded");
    if (expanded === "true") intent = "collapse";
    else if (expanded === "false") intent = "expand";
  } else if (toggleEl.tagName === "SUMMARY") {
    const details = toggleEl.parentElement;
    if (details && details.tagName === "DETAILS") {
      intent = (details as HTMLDetailsElement).open ? "collapse" : "expand";
    }
  }
  if (!intent) return null;

  const rowEl = toggleEl.closest<HTMLElement>("[data-chat-window-row]")
    ?? toggleEl.closest<HTMLElement>("[data-message-id]");
  if (!rowEl || !scroller.contains(rowEl)) return null;
  return { toggleEl, intent, rowEl };
}

export function hasChatDisclosureChanged(pending: PendingChatDisclosure): boolean {
  if (!pending.rowEl.isConnected) return false;
  const heightNow = pending.rowEl.getBoundingClientRect().height;
  if (Math.abs(heightNow - pending.rowHeight) <= 0.5) return false;
  if (!pending.toggleEl.isConnected) return true;
  if (pending.toggleEl.hasAttribute("aria-expanded")) {
    const expanded = pending.toggleEl.getAttribute("aria-expanded");
    return (pending.intent === "expand" && expanded === "true")
      || (pending.intent === "collapse" && expanded === "false");
  }
  if (pending.toggleEl.tagName === "SUMMARY") {
    const details = pending.toggleEl.parentElement;
    if (details && details.tagName === "DETAILS") {
      const open = (details as HTMLDetailsElement).open;
      return (pending.intent === "expand" && open) || (pending.intent === "collapse" && !open);
    }
  }
  return true;
}

export function measureChatDisclosureAfter(
  scroller: HTMLElement,
  pending: PendingChatDisclosure,
): ChatDisclosureAfterGeometry {
  const origin = scroller.getBoundingClientRect().top - scroller.scrollTop;
  const toggleContentTop = pending.toggleEl.isConnected
    ? pending.toggleEl.getBoundingClientRect().top - origin
    : null;
  const rowConnected = pending.rowEl.isConnected;
  const rowRect = rowConnected ? pending.rowEl.getBoundingClientRect() : null;
  const bodyEl = rowConnected
    ? (pending.rowEl.matches("[data-message-id]")
        ? pending.rowEl
        : pending.rowEl.querySelector<HTMLElement>("[data-message-id]"))
    : null;
  return {
    toggleContentTop,
    rowTop: rowRect ? rowRect.top - origin : null,
    rowContentTop: bodyEl ? bodyEl.getBoundingClientRect().top - origin : undefined,
    rowHeight: rowRect ? rowRect.height : null,
  };
}

type DisclosureReconciler = (pending: PendingChatDisclosure) => boolean;

interface DisclosureHost {
  scrollHandler: DisclosureReconciler | null;
  windowHandler: DisclosureReconciler | null;
  pending: PendingChatDisclosure | null;
  onClickCapture: (event: MouseEvent) => void;
}

const disclosureHosts = new WeakMap<HTMLElement, DisclosureHost>();

function cancelExpiry(scroller: HTMLElement, pending: PendingChatDisclosure | null): void {
  if (pending?.expiryFrame == null) return;
  const view = scroller.ownerDocument.defaultView;
  view?.cancelAnimationFrame?.(pending.expiryFrame);
  pending.expiryFrame = null;
}

export function clearPendingChatDisclosure(scroller: HTMLElement | null): void {
  if (!scroller) return;
  const host = disclosureHosts.get(scroller);
  if (!host?.pending) return;
  cancelExpiry(scroller, host.pending);
  host.pending = null;
}

export function reconcilePendingChatDisclosure(scroller: HTMLElement | null): boolean {
  if (!scroller) return false;
  const host = disclosureHosts.get(scroller);
  const pending = host?.pending;
  if (!host || !pending || pending.applied || !hasChatDisclosureChanged(pending)) return false;
  pending.applied = true;
  const handler = host.scrollHandler ?? host.windowHandler;
  return handler ? handler(pending) : false;
}

function capturePendingDisclosure(scroller: HTMLElement, event: MouseEvent): void {
  const host = disclosureHosts.get(scroller);
  if (!host) return;
  clearPendingChatDisclosure(scroller);
  if (scroller.clientHeight === 0) return;
  const found = findChatDisclosureToggle(scroller, event.target);
  if (!found) return;
  const { toggleEl, intent, rowEl } = found;
  const scrollTop = scroller.scrollTop;
  const origin = scroller.getBoundingClientRect().top - scrollTop;
  const toggleRect = toggleEl.getBoundingClientRect();
  const rowRect = rowEl.getBoundingClientRect();
  const bodyEl = rowEl.matches("[data-message-id]") ? rowEl : rowEl.querySelector<HTMLElement>("[data-message-id]");
  const toggleContentTop = toggleRect.top - origin;
  const rowTop = rowRect.top - origin;
  const pending: PendingChatDisclosure = {
    intent,
    toggleEl,
    rowEl,
    rowId: rowEl.dataset.chatWindowRow ?? rowEl.dataset.messageId ?? null,
    toggleContentTop,
    rowTop,
    rowContentTop: bodyEl ? bodyEl.getBoundingClientRect().top - origin : undefined,
    rowHeight: rowRect.height,
    scrollTop,
    toggleNearBottom: toggleContentTop > rowTop + rowRect.height / 2,
    applied: false,
    expiryFrame: null,
  };
  host.pending = pending;
  queueMicrotask(() => {
    if (host.pending !== pending) return;
    reconcilePendingChatDisclosure(scroller);
  });
  const view = scroller.ownerDocument.defaultView;
  if (view?.requestAnimationFrame) {
    pending.expiryFrame = view.requestAnimationFrame(() => {
      if (host.pending !== pending) return;
      reconcilePendingChatDisclosure(scroller);
      pending.expiryFrame = view.requestAnimationFrame(() => {
        if (host.pending === pending) {
          pending.expiryFrame = null;
          host.pending = null;
        }
      });
    });
  }
}

export function registerChatDisclosureHost(
  scroller: HTMLElement,
  role: "scroll" | "window",
  onReconcile: DisclosureReconciler,
): () => void {
  let host = disclosureHosts.get(scroller);
  if (!host) {
    const onClickCapture = (event: MouseEvent) => capturePendingDisclosure(scroller, event);
    host = { scrollHandler: null, windowHandler: null, pending: null, onClickCapture };
    disclosureHosts.set(scroller, host);
    scroller.dataset.chatScrollManaged = "true";
    scroller.addEventListener("click", onClickCapture, true);
  }
  if (role === "scroll") host.scrollHandler = onReconcile;
  else host.windowHandler = onReconcile;
  return () => {
    const current = disclosureHosts.get(scroller);
    if (!current) return;
    if (role === "scroll" && current.scrollHandler === onReconcile) current.scrollHandler = null;
    if (role === "window" && current.windowHandler === onReconcile) current.windowHandler = null;
    if (!current.scrollHandler && !current.windowHandler) {
      clearPendingChatDisclosure(scroller);
      scroller.removeEventListener("click", current.onClickCapture, true);
      delete scroller.dataset.chatScrollManaged;
      disclosureHosts.delete(scroller);
    }
  };
}
