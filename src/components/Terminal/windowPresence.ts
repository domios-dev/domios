import { useEffect } from "react";
import { daemonTransportForPeer } from "../../lib/daemonBootstrap";
import { nativeBridge } from "../../lib/nativeBridge";
import { parseCompositeTabId } from "../../lib/remoteTabTransport";
import { TERMINAL_VIEWER_RECONNECTED_EVENT } from "../../lib/terminalViewerEvents";
import { uid } from "../../lib/uid";
import type { SurfaceWindowMode } from "../Apps/surfaceWindowModel";

export interface WindowSignals {
  visible: boolean;
  focused: boolean;
  /** The caret sits in an embedded page, whose own loss of focus this window never hears about. */
  focusInFrame: boolean;
  /** The desktop window's own state; null in a browser. */
  nativeFocused: boolean | null;
}

/** When a browser cannot prove the window is still in front, the person counts as gone: a spare push beats silence. */
export function windowInFront(signals: WindowSignals): boolean {
  if (!signals.visible || !signals.focused || signals.nativeFocused === false) return false;
  return signals.nativeFocused === true || !signals.focusInFrame;
}

/** Whether a person can read this tab right now; a floating or docked tab under another view counts as covered. */
export function tabInView(tab: {
  inPortal: boolean;
  mode: SurfaceWindowMode;
  isActiveTab: boolean;
  hasDockSlot: boolean;
  workspaceViewActive: boolean;
  workspaceCanvasVisible: boolean;
  covered: boolean;
}): boolean {
  if (tab.inPortal) return true;
  if (!tab.workspaceViewActive || tab.covered) return false;
  if (tab.mode === "docked") return tab.hasDockSlot;
  return tab.mode === "floating" || (tab.isActiveTab && !tab.workspaceCanvasVisible);
}

/** Without a key, pointer or touch for this long nobody is assumed to look. */
export const IDLE_MS = 60_000;
/** The daemon forgets a window 30 seconds after its last report, so two may get lost. */
export const REPEAT_MS = 10_000;

export interface PresencePorts {
  now(): number;
  after(ms: number, run: () => void): () => void;
  inFront(): boolean;
  /** Tells one machine, null being this one, which of its tabs the window shows; none when the person left. */
  send(peerId: string | null, sequence: number, tabIds: string[]): Promise<unknown>;
}

/** A machine that does not answer is asked less and less often, at most this rarely. */
const SILENT_MS = 300_000;

/** One window's word on the tabs a person has in front of them. */
export function createWindowPresence(ports: PresencePorts) {
  const shown = new Map<string, number>();
  const told = new Map<string | null, string>();
  let lastInput = ports.now();
  let sequence = 0;
  let cancelTimer: (() => void) | null = null;
  let queued = false;
  let closed = false;
  const silent = new Map<string | null, { misses: number; until: number }>();

  const attended = () => !closed && shown.size > 0 && ports.now() - lastInput < IDLE_MS && ports.inFront();
  const deliver = (peerId: string | null, tabIds: string[]) => {
    if (ports.now() < (silent.get(peerId)?.until ?? 0)) return;
    sequence += 1;
    ports.send(peerId, sequence, tabIds).then(
      () => { silent.delete(peerId); },
      () => {
        const misses = (silent.get(peerId)?.misses ?? 0) + 1;
        // The first miss costs nothing: one lost report is expected now and then.
        const wait = misses > 1 ? Math.min(REPEAT_MS * 2 ** (misses - 1), SILENT_MS) : 0;
        silent.set(peerId, { misses, until: ports.now() + wait });
      },
    );
  };

  const publish = (repeat: boolean) => {
    if (!shown.size && !told.size) return;
    const groups = new Map<string | null, string[]>([...told.keys()].map((peerId) => [peerId, []]));
    if (attended()) {
      for (const tabId of [...shown.keys()].sort()) {
        const remote = parseCompositeTabId(tabId);
        const peerId = remote?.peerId ?? null;
        groups.set(peerId, [...groups.get(peerId) ?? [], remote?.remoteTabId ?? tabId]);
      }
    }
    for (const [peerId, tabIds] of groups) {
      const key = JSON.stringify(tabIds);
      if (!repeat && told.get(peerId) === key) continue;
      if (tabIds.length) told.set(peerId, key);
      else told.delete(peerId);
      deliver(peerId, tabIds);
    }
    if (!told.size) {
      cancelTimer?.();
      cancelTimer = null;
    } else if (!cancelTimer) {
      const idleIn = lastInput + IDLE_MS - ports.now();
      cancelTimer = ports.after(Math.min(REPEAT_MS, idleIn), () => { cancelTimer = null; publish(true); });
    }
  };
  // A layout change unmounts and mounts a tab at once; only where it ends up counts.
  const changed = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => { queued = false; publish(false); });
  };

  return {
    show(tabId: string): () => void {
      shown.set(tabId, (shown.get(tabId) ?? 0) + 1);
      changed();
      return () => {
        const windows = (shown.get(tabId) ?? 1) - 1;
        if (windows > 0) shown.set(tabId, windows);
        else shown.delete(tabId);
        changed();
      };
    },
    input(recheckFront = true) {
      // Every move of the pointer ends here, so only idle return or explicit recheck asks the window.
      const wasIdle = ports.now() - lastInput >= IDLE_MS;
      lastInput = ports.now();
      if (closed || !shown.size) return;
      if (wasIdle || (!told.size && recheckFront)) publish(false);
    },
    windowChanged: () => publish(false),
    /** The page goes away or comes back from the browser's cache. */
    pageClosed(value: boolean) {
      closed = value;
      publish(false);
    },
    /** The daemon may have restarted and forgotten this window. */
    reconnected() {
      silent.clear();
      publish(true);
    },
  };
}

const COVER_SELECTOR = '[aria-modal="true"]:not([data-shows-tab])';
const COVER_ATTRIBUTES = ["aria-modal", "data-shows-tab", "hidden", "style", "class"];
const ANCESTOR_ATTRIBUTES = ["hidden", "style", "class"];

function isCoverElement(element: Element): boolean {
  return element.isConnected
    && element.getAttribute("aria-modal") === "true"
    && !element.hasAttribute("data-shows-tab")
    && element.getClientRects().length > 0;
}

/** A dialog lies over the tabs. Settings is one too, but the only tab in view then is the one inside it. */
export function tabsCovered(root: ParentNode): boolean {
  return [...root.querySelectorAll(COVER_SELECTOR)]
    .some((element) => element.getClientRects().length > 0);
}

/** Caches a covering dialog and watches it so inputs while covered do not re-query the DOM. */
export function createCoverTracker(
  root: ParentNode,
  onUncover: () => void,
  options?: {
    MutationObserver?: typeof MutationObserver;
    ResizeObserver?: typeof ResizeObserver;
  },
) {
  let activeCover: Element | null = null;
  let activeParent: Node | null = null;
  let mutationObserver: MutationObserver | null = null;
  let resizeObserver: ResizeObserver | null = null;

  const detach = () => {
    mutationObserver?.disconnect();
    mutationObserver = null;
    resizeObserver?.disconnect();
    resizeObserver = null;
    activeCover = null;
    activeParent = null;
  };

  const recheckCover = () => {
    if (!activeCover) return;
    if (isCoverElement(activeCover)) {
      if (activeCover.parentNode !== activeParent) watch(activeCover);
      return;
    }
    detach();
    onUncover();
  };

  const watch = (cover: Element) => {
    detach();
    const MO = options?.MutationObserver ?? (typeof MutationObserver !== "undefined" ? MutationObserver : undefined);
    if (!MO) return;
    activeCover = cover;
    activeParent = cover.parentNode;
    mutationObserver = new MO(recheckCover);
    mutationObserver.observe(cover, { attributes: true, attributeFilter: COVER_ATTRIBUTES });
    for (let ancestor = cover.parentNode; ancestor; ancestor = ancestor.parentNode) {
      const isElement = ancestor.nodeType === 1;
      mutationObserver.observe(
        ancestor,
        isElement ? { childList: true, attributes: true, attributeFilter: ANCESTOR_ATTRIBUTES } : { childList: true },
      );
      if (ancestor === root) break;
    }
    const RO = options?.ResizeObserver ?? (typeof ResizeObserver !== "undefined" ? ResizeObserver : undefined);
    if (RO) {
      resizeObserver = new RO((entries) => {
        if (!activeCover) return;
        for (const entry of entries) {
          if (entry.contentRect.width === 0 && entry.contentRect.height === 0) {
            recheckCover();
            return;
          }
        }
      });
      resizeObserver.observe(cover);
    }
  };

  return {
    isCovered(): boolean {
      if (activeCover) {
        if (activeCover.isConnected
          && activeCover.getAttribute("aria-modal") === "true"
          && !activeCover.hasAttribute("data-shows-tab")) {
          return true;
        }
        detach();
      }
      for (const element of root.querySelectorAll(COVER_SELECTOR)) {
        if (element.getClientRects().length > 0) {
          watch(element);
          return true;
        }
      }
      return false;
    },
    dispose: detach,
  };
}

type WindowPresence = ReturnType<typeof createWindowPresence>;
let current: WindowPresence | null = null;

function windowPresence(): WindowPresence {
  if (current) return current;
  const id = uid();
  let nativeFocused = nativeBridge.windowFocus ? document.hasFocus() : null;
  let presence: WindowPresence | null = null;
  const coverTracker = createCoverTracker(document, () => presence?.windowChanged());
  presence = createWindowPresence({
    now: () => Date.now(),
    after: (ms, run) => {
      const timer = window.setTimeout(run, ms);
      return () => window.clearTimeout(timer);
    },
    inFront: () => windowInFront({
      visible: document.visibilityState !== "hidden",
      focused: document.hasFocus(),
      focusInFrame: document.activeElement instanceof HTMLIFrameElement,
      nativeFocused,
    }) && !coverTracker.isCovered(),
    // A lost report needs no retry: the next one replaces it, and silence counts as gone.
    send: (peerId, sequence, tabs) => daemonTransportForPeer(peerId ?? undefined)
      // The goodbye of a closing page has to outlive the page.
      .json("POST", "/api/presence", { window: id, sequence, tabs }, { timeoutMs: REPEAT_MS, keepalive: !tabs.length }),
  });
  current = presence;
  const pointer = { x: -1, y: -1 };
  const onInput = (event: Event) => {
    if (!event.isTrusted) return;
    const isPointerMove = event.type === "pointermove";
    if (isPointerMove) {
      // Browsers repeat the last position when the page moves under a resting pointer.
      const { screenX: x, screenY: y } = event as PointerEvent;
      if (x === pointer.x && y === pointer.y) return;
      Object.assign(pointer, { x, y });
    }
    presence.input(!isPointerMove);
  };
  for (const type of ["keydown", "pointerdown", "pointermove", "wheel", "touchstart"]) {
    window.addEventListener(type, onInput, { capture: true, passive: true });
  }
  nativeBridge.windowFocus?.((focused) => {
    nativeFocused = focused;
    if (focused) presence.input();
    presence.windowChanged();
  });
  window.addEventListener("focus", () => {
    if (nativeFocused !== null) nativeFocused = true;
    presence.input();
    presence.windowChanged();
  });
  window.addEventListener("blur", presence.windowChanged);
  document.addEventListener("visibilitychange", presence.windowChanged);
  // A dialog takes the focus when it opens and gives it back when it closes.
  document.addEventListener("focusin", presence.windowChanged);
  window.addEventListener("pagehide", () => presence.pageClosed(true));
  window.addEventListener("pageshow", () => presence.pageClosed(false));
  window.addEventListener(TERMINAL_VIEWER_RECONNECTED_EVENT, presence.reconnected);
  return presence;
}

/** Tells the tab's daemon that a person really has this tab in front, so its questions need no push. */
export function useTabInView(tabId: string, inView: boolean): void {
  useEffect(() => (inView ? windowPresence().show(tabId) : undefined), [tabId, inView]);
}
