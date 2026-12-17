import { useSyncExternalStore } from "react";

export type GlobalHotkeyKind = "ok" | "disabled" | "conflict" | "unsupported" | "error";

export interface GlobalHotkeyState {
  status: GlobalHotkeyKind;
  shortcut: string;
  message: string | null;
}

const DEFAULT_STATE: GlobalHotkeyState = {
  status: "disabled",
  shortcut: "",
  message: null,
};

let current: GlobalHotkeyState = DEFAULT_STATE;
const listeners = new Set<() => void>();

export function getGlobalHotkeyState(): GlobalHotkeyState {
  return current;
}

export function setGlobalHotkeyState(next: GlobalHotkeyState): void {
  if (
    current.status === next.status
    && current.shortcut === next.shortcut
    && current.message === next.message
  ) {
    return;
  }
  current = next;
  for (const listener of listeners) listener();
}

export function subscribeGlobalHotkeyState(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useGlobalHotkeyState(): GlobalHotkeyState {
  return useSyncExternalStore(subscribeGlobalHotkeyState, getGlobalHotkeyState, getGlobalHotkeyState);
}

export function globalHotkeyNoticeForState(state: GlobalHotkeyState): { tone: "warning" | "muted"; message: string } | null {
  if (!state.message) return null;
  if (state.status === "conflict" || state.status === "error") {
    return { tone: "warning", message: state.message };
  }
  if (state.status === "unsupported") {
    return { tone: "muted", message: state.message };
  }
  return null;
}
