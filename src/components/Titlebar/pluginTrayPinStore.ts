import { useSyncExternalStore } from "react";

export const PINNED_TRAY_STORAGE_KEY = "domios.pluginTray.pinned";
export const KEEP_AWAKE_TRAY_ID = "keep-awake";
const DEFAULT_PINNED_IDS: readonly string[] = [KEEP_AWAKE_TRAY_ID];
const MAX_PINNED_ITEMS = 32;

const listeners = new Set<() => void>();
let cachedRaw: string | null | undefined = undefined;
let cachedIds: readonly string[] = DEFAULT_PINNED_IDS;

function sanitizeIds(parsed: unknown): string[] {
  if (!Array.isArray(parsed)) return [];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of parsed) {
    if (typeof item === "string" && item.trim() && !seen.has(item)) {
      seen.add(item);
      ids.push(item);
      if (ids.length >= MAX_PINNED_ITEMS) break;
    }
  }
  return ids;
}

export function getPinnedTrayIds(): readonly string[] {
  try {
    if (typeof localStorage === "undefined") return DEFAULT_PINNED_IDS;
    const raw = localStorage.getItem(PINNED_TRAY_STORAGE_KEY);
    if (raw === cachedRaw) return cachedIds;
    cachedRaw = raw;
    if (raw === null) {
      cachedIds = DEFAULT_PINNED_IDS;
      return cachedIds;
    }
    cachedIds = sanitizeIds(JSON.parse(raw));
    return cachedIds;
  } catch {
    return DEFAULT_PINNED_IDS;
  }
}

export function setPinnedTrayIds(ids: readonly string[]): void {
  const next = sanitizeIds(ids);
  const serialized = JSON.stringify(next);
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(PINNED_TRAY_STORAGE_KEY, serialized);
    }
  } catch {
    // Ignore quota / private-mode storage failures.
  }
  cachedRaw = serialized;
  cachedIds = next;
  for (const listener of listeners) listener();
}

export function togglePinnedTrayId(id: string): void {
  const current = getPinnedTrayIds();
  const next = current.includes(id)
    ? current.filter((item) => item !== id)
    : [...current, id].slice(0, MAX_PINNED_ITEMS);
  setPinnedTrayIds(next);
}

export function resetPinnedTrayCacheForTest(): void {
  cachedRaw = undefined;
  cachedIds = DEFAULT_PINNED_IDS;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function usePinnedTrayIds(): readonly string[] {
  return useSyncExternalStore(subscribe, getPinnedTrayIds, () => DEFAULT_PINNED_IDS);
}
