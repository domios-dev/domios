import { useCallback, useContext, useMemo } from "react";
import { useSyncExternalStoreWithSelector } from "use-sync-external-store/shim/with-selector";
import type { ExtendedState } from "./tree";
import { MuxStateStoreContext } from "./context";
import { collectChangedTabIdsSince } from "./stateRevisions";

export type MuxStateStore = {
  subscribe: (listener: () => void) => () => void;
  subscribeTab?: (tabId: string, listener: () => void) => () => void;
  subscribeFocusedTab?: (listener: () => void) => () => void;
  getState: () => ExtendedState;
  notify: () => void;
};

export function createMuxStateStore(getState: () => ExtendedState): MuxStateStore {
  const listeners = new Set<() => void>();
  const tabListeners = new Map<string, Set<() => void>>();
  const focusedTabListeners = new Set<() => void>();
  let lastState: ExtendedState | null = null;
  let lastFocusedTabId: string | null | undefined = undefined;
  let hasNotified = false;

  return {
    getState,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    subscribeTab(tabId, listener) {
      let set = tabListeners.get(tabId);
      if (!set) {
        set = new Set();
        tabListeners.set(tabId, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
        if (set?.size === 0) tabListeners.delete(tabId);
      };
    },
    subscribeFocusedTab(listener) {
      focusedTabListeners.add(listener);
      return () => focusedTabListeners.delete(listener);
    },
    notify() {
      const state = getState();
      const changedTabIds = collectChangedTabIdsSince(lastState, state);
      lastState = state;

      for (const listener of listeners) listener();

      if (changedTabIds !== null) {
        for (const tabId of changedTabIds) {
          const set = tabListeners.get(tabId);
          if (!set) continue;
          for (const listener of set) listener();
        }
      } else {
        for (const set of tabListeners.values()) {
          for (const listener of set) listener();
        }
      }

      const focusedTabId = state?.focused_tab_id ?? null;
      if (!hasNotified || focusedTabId !== lastFocusedTabId) {
        hasNotified = true;
        lastFocusedTabId = focusedTabId;
        for (const listener of focusedTabListeners) listener();
      }
    },
  };
}

export function useMuxStateStore(): MuxStateStore {
  const store = useContext(MuxStateStoreContext);
  if (!store) throw new Error("useMuxStateStore must be used within MultiplexerProvider");
  return store;
}

export function useMuxState(): ExtendedState {
  const store = useMuxStateStore();
  return useSyncExternalStoreWithSelector(
    store.subscribe,
    store.getState,
    store.getState,
    (s) => s,
    (a, b) => a === b,
  );
}

export function useMuxSelector<T>(
  selector: (state: ExtendedState) => T,
  isEqual?: (a: T, b: T) => boolean,
  scope?: { tabId?: string | null },
): T {
  const store = useMuxStateStore();
  const tabId = scope?.tabId ?? null;
  const subscribe = useCallback(
    (listener: () => void) => (tabId && store.subscribeTab ? store.subscribeTab(tabId, listener) : store.subscribe(listener)),
    [store, tabId],
  );
  const stableSelector = useMemo(() => selector, [selector]);
  const stableIsEqual = useMemo(() => isEqual ?? Object.is, [isEqual]);
  return useSyncExternalStoreWithSelector(
    subscribe,
    store.getState,
    store.getState,
    stableSelector,
    stableIsEqual,
  );
}
