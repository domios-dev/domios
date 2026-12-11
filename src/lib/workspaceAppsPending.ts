import { useSyncExternalStore } from "react";

interface PendingSnapshot {
  stoppingAppIds: ReadonlySet<string>;
  startingKeys: ReadonlySet<string>;
}

const EMPTY_SET: ReadonlySet<string> = new Set();

let snapshot: PendingSnapshot = {
  stoppingAppIds: EMPTY_SET,
  startingKeys: EMPTY_SET,
};

const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function startingAppKey(scopeKey: string, slug: string): string {
  return `${scopeKey}::${slug}`;
}

export const workspaceAppsPendingStore = {
  get(): PendingSnapshot {
    return snapshot;
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  isStopping(appId: string): boolean {
    return snapshot.stoppingAppIds.has(appId);
  },
  isStarting(scopeKey: string, slug: string): boolean {
    return snapshot.startingKeys.has(startingAppKey(scopeKey, slug));
  },
  markStopping(appId: string): void {
    if (!appId || snapshot.stoppingAppIds.has(appId)) return;
    const next = new Set(snapshot.stoppingAppIds);
    next.add(appId);
    snapshot = { ...snapshot, stoppingAppIds: next };
    emit();
  },
  clearStopping(appId: string): void {
    if (!appId || !snapshot.stoppingAppIds.has(appId)) return;
    const next = new Set(snapshot.stoppingAppIds);
    next.delete(appId);
    snapshot = { ...snapshot, stoppingAppIds: next };
    emit();
  },
  markStarting(scopeKey: string, slug: string): void {
    const key = startingAppKey(scopeKey, slug);
    if (!slug || snapshot.startingKeys.has(key)) return;
    const next = new Set(snapshot.startingKeys);
    next.add(key);
    snapshot = { ...snapshot, startingKeys: next };
    emit();
  },
  clearStarting(scopeKey: string, slug: string): void {
    const key = startingAppKey(scopeKey, slug);
    if (!snapshot.startingKeys.has(key)) return;
    const next = new Set(snapshot.startingKeys);
    next.delete(key);
    snapshot = { ...snapshot, startingKeys: next };
    emit();
  },
  reset(): void {
    if (snapshot.stoppingAppIds.size === 0 && snapshot.startingKeys.size === 0) return;
    snapshot = { stoppingAppIds: EMPTY_SET, startingKeys: EMPTY_SET };
    emit();
  },
};

export function useWorkspaceAppsPending(): PendingSnapshot {
  return useSyncExternalStore(
    workspaceAppsPendingStore.subscribe,
    workspaceAppsPendingStore.get,
    workspaceAppsPendingStore.get,
  );
}
