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

function createHotkeyStore() {
  let current: GlobalHotkeyState = DEFAULT_STATE;
  const listeners = new Set<() => void>();
  const get = (): GlobalHotkeyState => current;
  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  return {
    get,
    subscribe,
    set(next: GlobalHotkeyState): void {
      if (
        current.status === next.status
        && current.shortcut === next.shortcut
        && current.message === next.message
      ) {
        return;
      }
      current = next;
      for (const listener of listeners) listener();
    },
    use: (): GlobalHotkeyState => useSyncExternalStore(subscribe, get, get),
  };
}

const screenshot = createHotkeyStore();
const recording = createHotkeyStore();

export const getGlobalHotkeyState = screenshot.get;
export const setGlobalHotkeyState = screenshot.set;
export const subscribeGlobalHotkeyState = screenshot.subscribe;
export const useGlobalHotkeyState = screenshot.use;
export const setRecordingHotkeyState = recording.set;
export const useRecordingHotkeyState = recording.use;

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
