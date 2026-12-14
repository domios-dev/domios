import { useEffect } from "react";
import { daemonTransportForPeer } from "../../lib/daemonBootstrap";
import { nativeBridge } from "../../lib/nativeBridge";
import { parseCompositeTabId } from "../../lib/remoteTabTransport";
import { TERMINAL_VIEWER_RECONNECTED_EVENT } from "../../lib/terminalViewerEvents";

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

export interface TabWatchPorts {
  inFront(): boolean;
  /** Opens the watch; `ended` reports that the connection was lost. */
  open(ended: () => void): () => void;
  /** Calls back whenever the window or the connection may have changed. */
  onSignal(check: () => void): () => void;
}

/** Holds one watch open for exactly as long as the window is in front. */
export function holdTabWatch(ports: TabWatchPorts): () => void {
  let held: { stop?: () => void } | null = null;
  const release = () => {
    const previous = held;
    held = null;
    previous?.stop?.();
  };
  const check = () => {
    if (!ports.inFront()) { release(); return; }
    if (held) return;
    const current: { stop?: () => void } = {};
    held = current;
    current.stop = ports.open(() => { if (held === current) held = null; });
  };
  const leave = ports.onSignal(check);
  check();
  return () => { leave(); release(); };
}

function browserPorts(tabId: string): TabWatchPorts {
  const remote = parseCompositeTabId(tabId);
  const path = `/api/tabs/${encodeURIComponent(remote?.remoteTabId ?? tabId)}/watch`;
  let nativeFocused = nativeBridge.windowFocus ? document.hasFocus() : null;
  return {
    inFront: () => windowInFront({
      visible: document.visibilityState !== "hidden",
      focused: document.hasFocus(),
      focusInFrame: document.activeElement instanceof HTMLIFrameElement,
      nativeFocused,
    }),
    open: (ended) => daemonTransportForPeer(remote?.peerId).subscribe(path, () => {}, { onEnd: ended }),
    onSignal(check) {
      const onFocus = () => { if (nativeFocused !== null) nativeFocused = true; check(); };
      const leaveNative = nativeBridge.windowFocus?.((focused) => { nativeFocused = focused; check(); });
      window.addEventListener("focus", onFocus);
      window.addEventListener("blur", check);
      window.addEventListener(TERMINAL_VIEWER_RECONNECTED_EVENT, check);
      document.addEventListener("visibilitychange", check);
      return () => {
        leaveNative?.();
        window.removeEventListener("focus", onFocus);
        window.removeEventListener("blur", check);
        window.removeEventListener(TERMINAL_VIEWER_RECONNECTED_EVENT, check);
        document.removeEventListener("visibilitychange", check);
      };
    },
  };
}

/** Tells the tab's daemon that a person really has this tab in front, so its questions need no push. */
export function useTabWatch(tabId: string, shown: boolean): void {
  useEffect(() => (shown ? holdTabWatch(browserPorts(tabId)) : undefined), [tabId, shown]);
}
