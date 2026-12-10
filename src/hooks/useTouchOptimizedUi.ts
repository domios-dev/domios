import { useSyncExternalStore } from "react";
import { IS_WEB } from "../lib/webApi";

export function shouldUseTouchOptimizedUi(isWeb: boolean, pointerCoarse: boolean, hoverNone: boolean): boolean {
  return isWeb && (pointerCoarse || hoverNone);
}

function detectTouchOptimizedUi(): boolean {
  // Touch controls follow input capabilities, not viewport width.
  if (!IS_WEB || typeof window === "undefined") return false;
  return shouldUseTouchOptimizedUi(
    IS_WEB,
    window.matchMedia("(pointer: coarse)").matches,
    window.matchMedia("(hover: none)").matches,
  );
}

// One media-query and resize subscription shared by every consumer, instead of three listeners per mounted control.
const subscribers = new Set<() => void>();
let current = false;
let stopWatching: (() => void) | null = null;

function update() {
  const next = detectTouchOptimizedUi();
  if (next === current) return;
  current = next;
  for (const notify of subscribers) notify();
}

function startWatching(): () => void {
  const queries = [window.matchMedia("(pointer: coarse)"), window.matchMedia("(hover: none)")];
  for (const query of queries) query.addEventListener("change", update);
  window.addEventListener("resize", update);
  return () => {
    for (const query of queries) query.removeEventListener("change", update);
    window.removeEventListener("resize", update);
  };
}

function subscribe(notify: () => void): () => void {
  subscribers.add(notify);
  if (!stopWatching && typeof window !== "undefined") {
    current = detectTouchOptimizedUi();
    stopWatching = startWatching();
  }
  return () => {
    subscribers.delete(notify);
    if (subscribers.size === 0) { stopWatching?.(); stopWatching = null; }
  };
}

const snapshot = () => (stopWatching ? current : detectTouchOptimizedUi());

export function useTouchOptimizedUi(): boolean {
  return useSyncExternalStore(subscribe, snapshot, () => false);
}
