import { useSyncExternalStore } from "react";

const listeners = new Set<() => void>();
let nowMs = Date.now();
let timer: ReturnType<typeof setInterval> | null = null;
let boundDocument: Document | null = null;

function isHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

function tick(): void {
  nowMs = Date.now();
  for (const listener of listeners) listener();
}

function stopTimer(): void {
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
}

function startTimerIfNeeded(): void {
  if (timer !== null || listeners.size === 0 || isHidden()) return;
  timer = setInterval(tick, 1000);
}

function onVisibilityChange(): void {
  if (isHidden()) {
    stopTimer();
    return;
  }
  tick();
  startTimerIfNeeded();
}

function attachVisibility(): void {
  if (typeof document === "undefined" || typeof document.addEventListener !== "function") return;
  if (boundDocument === document) return;
  if (boundDocument) boundDocument.removeEventListener("visibilitychange", onVisibilityChange);
  boundDocument = document;
  document.addEventListener("visibilitychange", onVisibilityChange);
}

function detachVisibilityIfIdle(): void {
  if (listeners.size > 0 || !boundDocument) return;
  boundDocument.removeEventListener("visibilitychange", onVisibilityChange);
  boundDocument = null;
}

function subscribe(listener: () => void): () => void {
  const wasEmpty = listeners.size === 0;
  listeners.add(listener);
  if (wasEmpty) nowMs = Date.now();
  attachVisibility();
  startTimerIfNeeded();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      stopTimer();
      detachVisibilityIfIdle();
    }
  };
}

const NOOP_SUBSCRIBE = () => () => {};
const getSnapshot = () => nowMs;
const getStaticSnapshot = () => Date.now();

/** Shared 1-second clock across all live timers: one interval while visible, zero while hidden. */
export function useVisibleSecondClock(active: boolean): number {
  return useSyncExternalStore(
    active ? subscribe : NOOP_SUBSCRIBE,
    active ? getSnapshot : getStaticSnapshot,
    getStaticSnapshot,
  );
}
