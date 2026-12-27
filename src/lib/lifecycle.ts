import { IS_WEB } from "./webApi";
import { wakeWebEvents } from "./webEvents";
import { verifyStreamMuxes } from "./streamMux";
import { createHiddenWakeTracker, PEER_WAKE_EVENT } from "./peerWakeModel";

let mountedStop: (() => void) | null = null;
let sawHidden = false;
const emitPeerWake = () => {
  window.dispatchEvent(new Event(PEER_WAKE_EVENT));
};
const hiddenWakeTracker = createHiddenWakeTracker({ onWake: emitPeerWake });

function wakeConnection(): void {
  void verifyStreamMuxes();
  wakeWebEvents();
}

function onVisibilityChange(): void {
  const hidden = document.hidden;
  hiddenWakeTracker.onVisibilityChange(hidden);
  if (hidden) {
    sawHidden = true;
    return;
  }
  if (sawHidden) {
    sawHidden = false;
    wakeConnection();
  }
}

function onPageShow(e: Event): void {
  if ((e as PageTransitionEvent).persisted) {
    wakeConnection();
    emitPeerWake();
  }
}

function onOnline(): void {
  wakeConnection();
  emitPeerWake();
}

export function mountWebLifecycle(): () => void {
  if (!IS_WEB) return () => {};
  if (mountedStop) return mountedStop;

  sawHidden = document.hidden;
  hiddenWakeTracker.reset();
  if (sawHidden) hiddenWakeTracker.onVisibilityChange(true);
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("pageshow", onPageShow);
  window.addEventListener("online", onOnline);

  const stop = () => {
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("pageshow", onPageShow);
    window.removeEventListener("online", onOnline);
    hiddenWakeTracker.reset();
    mountedStop = null;
  };
  mountedStop = stop;
  return stop;
}
