import { useSyncExternalStore } from "react";
import { paneHiddenState, type PaneHiddenState } from "./placementMemoryModel";
import { workspaceAppWindowStore } from "./workspaceAppWindowStore";
import { t } from "../../i18n";

let keys: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

/** Docked surfaces the host is currently showing no pane for, as solved by the layout. */
export const noRoomPanesStore = {
  publish(next: ReadonlySet<string>): void {
    if (next.size === keys.size && [...next].every((key) => keys.has(key))) return;
    keys = next;
    for (const listener of listeners) listener();
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    const unsubscribe = workspaceAppWindowStore.subscribe(listener);
    return () => {
      listeners.delete(listener);
      unsubscribe();
    };
  },
};

export function usePaneHiddenState(key: string): PaneHiddenState | null {
  const read = (): PaneHiddenState | null => paneHiddenState(workspaceAppWindowStore.get(), key, keys);
  return useSyncExternalStore(noRoomPanesStore.subscribe, read, read);
}

/** The hidden state every running app row shows. */
export function usePaneHint(key: string): { state: PaneHiddenState | null; hint: string | undefined } {
  const state = usePaneHiddenState(key);
  return { state, hint: state === "hidden" ? t("Not on screen") : state ? t("Not on screen: no room") : undefined };
}
