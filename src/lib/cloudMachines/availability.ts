import { useSyncExternalStore } from "react";
import {
  isCloudMachinesUiEnabled,
  subscribeCloudMachinesUiEnabled,
} from "./featureFlag";

let enabled = false;
const listeners = new Set<() => void>();

export function applyCloudAvailability(value: unknown): void {
  const next = value === true;
  if (next === enabled) return;
  enabled = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const stopFlag = subscribeCloudMachinesUiEnabled(listener);
  return () => {
    listeners.delete(listener);
    stopFlag();
  };
}

export function useCloudMachinesEnabled(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => isCloudMachinesUiEnabled() && enabled,
    () => false,
  );
}
