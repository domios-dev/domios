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
  send(peerId: string | null, sequence: number, tabIds: string[]): void;
}

/** One window's word on the tabs a person has in front of them. */
export function createWindowPresence(ports: PresencePorts) {
  const shown = new Map<string, number>();
  const told = new Map<string | null, string>();
  let lastInput = ports.now();
  let sequence = 0;
  let cancelTimer: (() => void) | null = null;
  let queued = false;

  const attended = () => ports.inFront() && ports.now() - lastInput < IDLE_MS;

  const publish = (repeat: boolean) => {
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
      sequence += 1;
      ports.send(peerId, sequence, tabIds);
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
    input() {
      const away = !attended();
      lastInput = ports.now();
      if (away) publish(false);
    },
    windowChanged: () => publish(false),
    /** The daemon may have restarted and forgotten this window. */
    reconnected: () => publish(true),
  };
}

type WindowPresence = ReturnType<typeof createWindowPresence>;
let current: WindowPresence | null = null;

function windowPresence(): WindowPresence {
  if (current) return current;
  const id = uid();
  let nativeFocused = nativeBridge.windowFocus ? document.hasFocus() : null;
  const presence = createWindowPresence({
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
    }),
    // A lost report needs no retry: the next one replaces it, and silence counts as gone.
    send: (peerId, sequence, tabs) => {
      void daemonTransportForPeer(peerId ?? undefined)
        .json("POST", "/api/presence", { window: id, sequence, tabs }, { timeoutMs: REPEAT_MS })
        .catch(() => {});
    },
  });
  current = presence;
  const pointer = { x: -1, y: -1 };
  const onInput = (event: Event) => {
    if (!event.isTrusted) return;
    if (event.type === "pointermove") {
      // Browsers repeat the last position when the page moves under a resting pointer.
      const { screenX: x, screenY: y } = event as PointerEvent;
      if (x === pointer.x && y === pointer.y) return;
      Object.assign(pointer, { x, y });
    }
    presence.input();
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
  window.addEventListener(TERMINAL_VIEWER_RECONNECTED_EVENT, presence.reconnected);
  return presence;
}

/** Tells the tab's daemon that a person really has this tab in front, so its questions need no push. */
export function useTabInView(tabId: string, inView: boolean): void {
  useEffect(() => (inView ? windowPresence().show(tabId) : undefined), [tabId, inView]);
}
