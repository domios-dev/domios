import { useEffect, useRef } from "react";
import { isTerminalReadingHistory } from "./terminalHistoryReaders";

export type TabUnloadPinReason = "draft" | "upload" | "dictation" | "dialog";

const GLOBAL_OWNER = Symbol("global");
const pinsByTab = new Map<string, Map<symbol, TabUnloadPinReason>>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function setTabUnloadPin(
  tabId: string,
  reason: TabUnloadPinReason,
  active: boolean,
  owner: symbol = GLOBAL_OWNER,
): void {
  let owners = pinsByTab.get(tabId);
  if (active) {
    if (owners?.get(owner) === reason) return;
    if (!owners) {
      owners = new Map();
      pinsByTab.set(tabId, owners);
    }
    owners.set(owner, reason);
  } else {
    if (!owners || owners.get(owner) !== reason) return;
    owners.delete(owner);
    if (owners.size === 0) pinsByTab.delete(tabId);
  }
  notify();
}

export function isTabPinnedMounted(tabId: string): boolean {
  return isTerminalReadingHistory(tabId) || (pinsByTab.get(tabId)?.size ?? 0) > 0;
}

export function clearTabUnloadPins(tabId: string): void {
  if (pinsByTab.delete(tabId)) notify();
}

export function subscribeTabUnloadPins(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useTabUnloadPin(tabId: string, reason: TabUnloadPinReason, active: boolean): void {
  const ownerRef = useRef<symbol | null>(null);
  if (!ownerRef.current) ownerRef.current = Symbol(reason);
  const owner = ownerRef.current;
  useEffect(() => {
    if (!active) return;
    setTabUnloadPin(tabId, reason, true, owner);
    return () => { setTabUnloadPin(tabId, reason, false, owner); };
  }, [tabId, reason, active, owner]);
}
