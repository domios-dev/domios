import { useSyncExternalStore } from "react";
import {
  createInitialPtyPromptState,
  recordManualViewSwitch,
  type PtyPromptMachineState,
  type PtyPromptView,
} from "./ptyStartupPromptState";

const EMPTY_STATE: PtyPromptMachineState = createInitialPtyPromptState();

const states = new Map<string, PtyPromptMachineState>();
const listenersByTab = new Map<string, Set<() => void>>();

function notify(tabId: string) {
  const listeners = listenersByTab.get(tabId);
  if (!listeners) return;
  for (const listener of listeners) listener();
}

export function getPtyStartupPromptState(tabId: string): PtyPromptMachineState {
  return states.get(tabId) ?? EMPTY_STATE;
}

export function setPtyStartupPromptState(tabId: string, next: PtyPromptMachineState): void {
  const prev = states.get(tabId);
  if (prev === next) return;
  if (next.phase === "inactive" && !next.receipt && !next.terminalStripPinned && next.launchKey === null) {
    if (!prev) return;
    states.delete(tabId);
  } else {
    states.set(tabId, next);
  }
  notify(tabId);
}

export function recordPtyPromptManualViewSwitch(tabId: string, view: PtyPromptView): void {
  const prev = states.get(tabId);
  if (!prev || prev.phase === "inactive") return;
  setPtyStartupPromptState(tabId, recordManualViewSwitch(prev, view));
}

export function clearPtyStartupPromptState(tabId: string): void {
  if (!states.delete(tabId)) return;
  notify(tabId);
}

export function subscribePtyStartupPrompt(tabId: string, listener: () => void): () => void {
  let set = listenersByTab.get(tabId);
  if (!set) {
    set = new Set();
    listenersByTab.set(tabId, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) listenersByTab.delete(tabId);
  };
}

export function usePtyStartupPromptState(tabId: string | null | undefined): PtyPromptMachineState {
  return useSyncExternalStore(
    (listener) => (tabId ? subscribePtyStartupPrompt(tabId, listener) : () => {}),
    () => (tabId ? getPtyStartupPromptState(tabId) : EMPTY_STATE),
    () => EMPTY_STATE,
  );
}
