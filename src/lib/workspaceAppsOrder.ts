import { useCallback, useSyncExternalStore } from "react";
import type { ActiveAppInstance } from "./workspaceAppsTypes";

const APP_ORDER_STORAGE_KEY = "codeterm.workspaceAppsOrder.v1";
const MAX_ORDER_WORKSPACES = 40;
const MAX_ORDER_APPS_PER_WORKSPACE = 64;
const EMPTY_APP_ORDER: readonly string[] = [];

let appOrderByWorkspace: Map<string, readonly string[]> | null = null;
const appOrderListeners = new Set<() => void>();

function loadAppOrderMap(): Map<string, readonly string[]> {
  if (appOrderByWorkspace) return appOrderByWorkspace;
  const map = new Map<string, readonly string[]>();
  if (typeof localStorage !== "undefined") {
    try {
      const raw = localStorage.getItem(APP_ORDER_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          let count = 0;
          for (const [workspaceId, ids] of Object.entries(parsed as Record<string, unknown>)) {
            if (count >= MAX_ORDER_WORKSPACES) break;
            if (!Array.isArray(ids)) continue;
            const clean = ids
              .filter((id): id is string => typeof id === "string" && id.length > 0)
              .slice(0, MAX_ORDER_APPS_PER_WORKSPACE);
            if (clean.length > 0) {
              map.set(workspaceId, clean);
              count += 1;
            }
          }
        }
      }
    } catch {
      // Ignore malformed storage entries.
    }
  }
  appOrderByWorkspace = map;
  return map;
}

function persistAppOrderMap(map: Map<string, readonly string[]>): void {
  if (typeof localStorage === "undefined") return;
  try {
    const obj: Record<string, readonly string[]> = {};
    for (const [workspaceId, ids] of map) obj[workspaceId] = ids;
    localStorage.setItem(APP_ORDER_STORAGE_KEY, JSON.stringify(obj));
  } catch {
    // Ignore storage quota / privacy errors.
  }
}

function emitAppOrder(): void {
  for (const listener of appOrderListeners) listener();
}

export function applyWorkspaceAppOrder(
  apps: readonly ActiveAppInstance[],
  order: readonly string[],
): ActiveAppInstance[] {
  if (apps.length <= 1 || order.length === 0) return [...apps];
  const rank = new Map(order.map((id, index) => [id, index]));
  return [...apps].sort((a, b) => {
    const ra = rank.get(a.app_id);
    const rb = rank.get(b.app_id);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return 0;
  });
}

export function mergeAppOrder(
  existingOrder: readonly string[],
  orderedGroupIds: readonly string[],
): string[] {
  const uniqueGroup: string[] = [];
  const seen = new Set<string>();
  for (const id of orderedGroupIds) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    uniqueGroup.push(id);
  }
  const rest = existingOrder.filter((id) => !seen.has(id));
  return [...uniqueGroup, ...rest].slice(0, MAX_ORDER_APPS_PER_WORKSPACE);
}

export const workspaceAppsOrderStore = {
  get(scopeKey: string): readonly string[] {
    return loadAppOrderMap().get(scopeKey) ?? EMPTY_APP_ORDER;
  },
  set(scopeKey: string, orderedAppIds: readonly string[]): void {
    const map = loadAppOrderMap();
    const clean = orderedAppIds.filter((id) => id.length > 0).slice(0, MAX_ORDER_APPS_PER_WORKSPACE);
    map.delete(scopeKey);
    if (clean.length > 0) map.set(scopeKey, clean);
    while (map.size > MAX_ORDER_WORKSPACES) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
    persistAppOrderMap(map);
    emitAppOrder();
  },
  reorder(scopeKey: string, orderedGroupAppIds: readonly string[]): void {
    const existing = this.get(scopeKey);
    this.set(scopeKey, mergeAppOrder(existing, orderedGroupAppIds));
  },
  subscribe(listener: () => void): () => void {
    appOrderListeners.add(listener);
    return () => {
      appOrderListeners.delete(listener);
    };
  },
  reset(): void {
    appOrderByWorkspace = new Map();
    if (typeof localStorage !== "undefined") {
      try {
        localStorage.removeItem(APP_ORDER_STORAGE_KEY);
      } catch {
        // Ignore storage errors in tests.
      }
    }
    emitAppOrder();
  },
};

export function reorderApps(scopeKey: string, orderedAppIds: readonly string[]): void {
  workspaceAppsOrderStore.reorder(scopeKey, orderedAppIds);
}

export function useWorkspaceAppsOrder(scopeKey: string | null | undefined): readonly string[] {
  const getSnapshot = useCallback(
    () => (scopeKey ? workspaceAppsOrderStore.get(scopeKey) : EMPTY_APP_ORDER),
    [scopeKey],
  );
  return useSyncExternalStore(
    workspaceAppsOrderStore.subscribe,
    getSnapshot,
    () => EMPTY_APP_ORDER,
  );
}
