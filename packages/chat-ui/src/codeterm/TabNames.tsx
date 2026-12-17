import { createContext, useContext, useSyncExternalStore, type ReactNode } from "react";
import type { TabNameResolver } from "./templates";

export interface TabNameStore {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => ReadonlyMap<string, string>;
}

const TabNameStoreContext = createContext<TabNameStore | null>(null);
const NOOP_SUBSCRIBE = () => () => {};
const EMPTY_NAMES: ReadonlyMap<string, string> = new Map();
const getEmptyNames = () => EMPTY_NAMES;

/** Supplies live tab names via an external store so only leaves that render tab names re-render on rename. */
export function TabNameProvider({ store, children }: { store: TabNameStore; children: ReactNode }) {
  return <TabNameStoreContext.Provider value={store}>{children}</TabNameStoreContext.Provider>;
}

/** Subscribes the calling component to live tab-name updates; falls back to the prop resolver outside a provider. */
export function useLiveTabNameResolver(fallback?: TabNameResolver): TabNameResolver | undefined {
  const store = useContext(TabNameStoreContext);
  const names = useSyncExternalStore(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    store ? store.getSnapshot : getEmptyNames,
    store ? store.getSnapshot : getEmptyNames,
  );
  if (!store) return fallback;
  return (ref: string) => names.get(ref) ?? fallback?.(ref);
}

/** Subscribes the calling component only to a single tab ref's live display name. */
export function useLiveTabName(tabRef: string | undefined, fallback?: TabNameResolver): string | undefined {
  const store = useContext(TabNameStoreContext);
  const live = useSyncExternalStore(
    store && tabRef ? store.subscribe : NOOP_SUBSCRIBE,
    () => (store && tabRef ? store.getSnapshot().get(tabRef) : undefined),
    () => (store && tabRef ? store.getSnapshot().get(tabRef) : undefined),
  );
  if (!store) return tabRef ? fallback?.(tabRef) : undefined;
  return live ?? (tabRef ? fallback?.(tabRef) : undefined);
}
