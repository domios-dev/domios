import { useSyncExternalStore } from "react";
import { DEV_BUILD } from "../devBuild";

/**
 * 1.24 feature flag for user-facing managed Cloud VPS UI surfaces.
 * Defaults strictly to `false` so Cloud VPS stays hidden while all
 * implementation code remains intact for future BYO-token enablement.
 */
export const CLOUD_MACHINES_UI_ENABLED = false;

const DEV_STORAGE_KEY = "domios.cloudMachinesUiEnabled";

let testOverride: boolean | null = null;
const listeners = new Set<() => void>();

function readDevStorageOverride(): boolean {
  if (!DEV_BUILD || typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(DEV_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function isCloudMachinesUiEnabled(): boolean {
  if (testOverride !== null) return testOverride;
  if (CLOUD_MACHINES_UI_ENABLED) return true;
  return readDevStorageOverride();
}

export function __setCloudMachinesUiEnabledForTest(value: boolean | null): void {
  const prev = isCloudMachinesUiEnabled();
  testOverride = value;
  const next = isCloudMachinesUiEnabled();
  if (next === prev) return;
  for (const listener of listeners) listener();
}

export function subscribeCloudMachinesUiEnabled(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useCloudMachinesUiEnabled(): boolean {
  return useSyncExternalStore(
    subscribeCloudMachinesUiEnabled,
    isCloudMachinesUiEnabled,
    () => CLOUD_MACHINES_UI_ENABLED,
  );
}
