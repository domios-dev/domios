import { useEffect, useRef, useSyncExternalStore } from "react";
import type { TranscriptState } from "@codeterm/chat-core";
import { invoke, listen, type UnlistenFn } from "../../lib/bridge";
import { EVENT_STREAM_LOST, EVENT_STREAM_READY } from "../../lib/eventStreamReady";
import { onResync } from "../../lib/resync";
import { classifyTabTarget } from "../../lib/remoteTabTransport";
import { onRemoteTabEventSignal } from "../../lib/remoteTabEvents";
import { preferProviderSwitchStatus } from "../Sidebar/providerSwitchStatusModel";
import type { ProviderSwitchStatus } from "../Sidebar/tabProviderMenu";
import type { ChatAttachmentState } from "./chatSessionAuthority";
import type { TranscriptWindow } from "./transcriptStore";

export interface SwitchHoldRecord {
  status: ProviderSwitchStatus;
  /** True after a failed switch until the restored window settles with rows (or finishes empty). */
  awaitingRollbackWindow: boolean;
}

export interface HeldSwitchWindow {
  tabId: string;
  sourceWindowKey: string;
  window: TranscriptWindow;
  operationId: string | null;
}

export interface SwitchHoldDecision {
  displayWindow: TranscriptWindow;
  holdingSwitchWindow: boolean;
  nextHeld: HeldSwitchWindow | null;
  clearRollbackOperationId: string | null;
}

const MAX_TERMINAL_RECORDS = 128;

const records = new Map<string, SwitchHoldRecord>();
const tabListeners = new Map<string, Set<() => void>>();
const reconcileInFlight = new Map<string, Promise<void>>();
const remoteCleanup = new Map<string, { count: number; stop: () => void }>();

let localSubscriberCount = 0;
let stopLocalTransport: (() => void) | null = null;

function isActivePhase(phase: string): boolean {
  return phase === "pending" || phase === "running";
}

function hasTranscriptRows(transcript: TranscriptState): boolean {
  return transcript.segments.some((segment) => segment.rows.length > 0);
}

function notifyTab(tabId: string): void {
  const listeners = tabListeners.get(tabId);
  if (!listeners) return;
  for (const listener of listeners) listener();
}

function pruneTerminalRecords(): void {
  if (records.size <= MAX_TERMINAL_RECORDS) return;
  for (const [tabId, record] of records) {
    if (records.size <= MAX_TERMINAL_RECORDS) break;
    if (!isActivePhase(record.status.phase) && !record.awaitingRollbackWindow && !tabListeners.has(tabId)) {
      records.delete(tabId);
    }
  }
}

export function applyProviderSwitchStatus(status: ProviderSwitchStatus): void {
  const tabId = status.tab_id;
  if (!tabId || !status.operation_id) return;
  const previous = records.get(tabId);
  const preferred = preferProviderSwitchStatus(previous?.status, status);
  if (previous && preferred === previous.status) return;
  const wasActiveSameOp = previous != null
    && previous.status.operation_id === preferred.operation_id
    && isActivePhase(previous.status.phase);
  const awaitingRollbackWindow = preferred.phase === "failed" && wasActiveSameOp;
  records.delete(tabId);
  records.set(tabId, { status: preferred, awaitingRollbackWindow });
  pruneTerminalRecords();
  notifyTab(tabId);
}

export function clearRollbackHold(tabId: string, operationId: string): void {
  const current = records.get(tabId);
  if (!current || !current.awaitingRollbackWindow || current.status.operation_id !== operationId) return;
  records.set(tabId, { status: current.status, awaitingRollbackWindow: false });
  notifyTab(tabId);
}

function clearAbandonedActiveSwitch(tabId: string, operationId: string): void {
  const current = records.get(tabId);
  if (!current || current.status.operation_id !== operationId || !isActivePhase(current.status.phase)) return;
  records.delete(tabId);
  notifyTab(tabId);
}

export function readSwitchHoldRecord(tabId: string): SwitchHoldRecord | null {
  return records.get(tabId) ?? null;
}

function reconcileTabSwitchOperation(tabId: string): void {
  const current = records.get(tabId);
  if (!current || !isActivePhase(current.status.phase)) return;
  const operationId = current.status.operation_id;
  const key = `${tabId}:${operationId}`;
  if (reconcileInFlight.has(key)) return;
  const run = async (): Promise<void> => {
    try {
      const status = await invoke<ProviderSwitchStatus | null>("provider_switch_status", {
        tabId,
        operationId,
        wait: false,
      });
      if (!status || status.operation_id !== operationId) {
        clearAbandonedActiveSwitch(tabId, operationId);
        return;
      }
      applyProviderSwitchStatus({ ...status, tab_id: tabId });
    } catch {
      // Daemon no longer holds this operation (or restarted): release the hold instead of waiting on time.
      clearAbandonedActiveSwitch(tabId, operationId);
    }
  };
  const task = run();
  reconcileInFlight.set(key, task);
  void task.finally(() => {
    if (reconcileInFlight.get(key) === task) reconcileInFlight.delete(key);
  });
}

function reconcileAllLocalActiveSwitches(): void {
  for (const [tabId, record] of records) {
    if (isActivePhase(record.status.phase) && classifyTabTarget(tabId).kind !== "remote") {
      reconcileTabSwitchOperation(tabId);
    }
  }
}

function retainLocalTransport(): void {
  localSubscriberCount += 1;
  if (localSubscriberCount > 1) return;
  let cancelled = false;
  let unlisten: UnlistenFn | null = null;
  void listen<ProviderSwitchStatus>("provider-switch-status", ({ payload }) => {
    if (!cancelled) applyProviderSwitchStatus(payload);
  }).then((release) => {
    if (cancelled) release();
    else unlisten = release;
  }).catch(() => {});
  const onRefresh = () => reconcileAllLocalActiveSwitches();
  if (typeof window !== "undefined") {
    window.addEventListener(EVENT_STREAM_READY, onRefresh);
    window.addEventListener(EVENT_STREAM_LOST, onRefresh);
  }
  const stopResync = onResync(onRefresh);
  stopLocalTransport = () => {
    cancelled = true;
    unlisten?.();
    unlisten = null;
    if (typeof window !== "undefined") {
      window.removeEventListener(EVENT_STREAM_READY, onRefresh);
      window.removeEventListener(EVENT_STREAM_LOST, onRefresh);
    }
    stopResync();
  };
}

function releaseLocalTransport(): void {
  localSubscriberCount = Math.max(0, localSubscriberCount - 1);
  if (localSubscriberCount === 0) {
    stopLocalTransport?.();
    stopLocalTransport = null;
  }
}

function retainRemoteTransport(tabId: string): void {
  const existing = remoteCleanup.get(tabId);
  if (existing) {
    existing.count += 1;
    return;
  }
  let cancelled = false;
  let unlisten: UnlistenFn | null = null;
  const event = `provider-switch-status:${tabId}`;
  void listen<ProviderSwitchStatus>(event, ({ payload }) => {
    if (!cancelled) applyProviderSwitchStatus({ ...payload, tab_id: tabId });
  }).then((release) => {
    if (cancelled) release();
    else unlisten = release;
  }).catch(() => {});
  const stopSignal = onRemoteTabEventSignal(event, () => reconcileTabSwitchOperation(tabId));
  remoteCleanup.set(tabId, {
    count: 1,
    stop: () => {
      cancelled = true;
      unlisten?.();
      unlisten = null;
      stopSignal();
    },
  });
}

function releaseRemoteTransport(tabId: string): void {
  const existing = remoteCleanup.get(tabId);
  if (!existing) return;
  existing.count -= 1;
  if (existing.count <= 0) {
    existing.stop();
    remoteCleanup.delete(tabId);
  }
}

function subscribeTabRecord(tabId: string, listener: () => void): () => void {
  let set = tabListeners.get(tabId);
  if (!set) {
    set = new Set();
    tabListeners.set(tabId, set);
  }
  set.add(listener);
  return () => {
    const listeners = tabListeners.get(tabId);
    if (!listeners) return;
    listeners.delete(listener);
    if (listeners.size === 0) tabListeners.delete(tabId);
  };
}

/** Pure decision for displaying the same tab's previous rows across a provider switch or rollback gap. */
export function resolveSwitchHeldWindow(input: {
  tabId: string;
  windowKey: string;
  current: TranscriptWindow;
  record: SwitchHoldRecord | null;
  snapshotReady: boolean;
  attachmentState: ChatAttachmentState;
  loading: boolean;
  previousHeld: HeldSwitchWindow | null;
}): SwitchHoldDecision {
  const { tabId, windowKey, current, record, snapshotReady, attachmentState, loading, previousHeld } = input;
  const activeOpId = record && isActivePhase(record.status.phase) ? record.status.operation_id : null;
  const rollbackOpId = record?.awaitingRollbackWindow ? record.status.operation_id : null;

  if (hasTranscriptRows(current.transcript)) {
    return {
      displayWindow: current,
      holdingSwitchWindow: false,
      nextHeld: {
        tabId,
        sourceWindowKey: windowKey,
        window: current,
        operationId: activeOpId,
      },
      clearRollbackOperationId: rollbackOpId,
    };
  }

  if (!previousHeld || previousHeld.tabId !== tabId) {
    return {
      displayWindow: current,
      holdingSwitchWindow: false,
      nextHeld: null,
      clearRollbackOperationId: null,
    };
  }

  if (activeOpId) {
    return {
      displayWindow: previousHeld.window,
      holdingSwitchWindow: true,
      nextHeld: { ...previousHeld, operationId: activeOpId },
      clearRollbackOperationId: null,
    };
  }

  if (rollbackOpId) {
    const settledEmpty = (windowKey === previousHeld.sourceWindowKey && snapshotReady && !loading)
      || attachmentState === "failed";
    if (!settledEmpty) {
      return {
        displayWindow: previousHeld.window,
        holdingSwitchWindow: true,
        nextHeld: { ...previousHeld, operationId: rollbackOpId },
        clearRollbackOperationId: null,
      };
    }
    return {
      displayWindow: current,
      holdingSwitchWindow: false,
      nextHeld: null,
      clearRollbackOperationId: rollbackOpId,
    };
  }

  // Completed switch with an empty target, new session, or clear: never show old rows.
  return {
    displayWindow: current,
    holdingSwitchWindow: false,
    nextHeld: null,
    clearRollbackOperationId: null,
  };
}

export function useSwitchHeldTranscript(
  tabId: string,
  windowKey: string,
  current: TranscriptWindow,
  active: boolean,
  snapshotReady: boolean,
  attachmentState: ChatAttachmentState,
  loading: boolean,
): { displayWindow: TranscriptWindow; holdingSwitchWindow: boolean } {
  useEffect(() => {
    if (!active) return;
    const isRemote = classifyTabTarget(tabId).kind === "remote";
    if (isRemote) retainRemoteTransport(tabId);
    else retainLocalTransport();
    return () => {
      if (isRemote) releaseRemoteTransport(tabId);
      else releaseLocalTransport();
    };
  }, [active, tabId]);

  const record = useSyncExternalStore(
    (onStoreChange) => subscribeTabRecord(tabId, onStoreChange),
    () => readSwitchHoldRecord(tabId),
    () => null,
  );

  const heldRef = useRef<HeldSwitchWindow | null>(null);
  const decision = resolveSwitchHeldWindow({
    tabId,
    windowKey,
    current,
    record,
    snapshotReady,
    attachmentState,
    loading,
    previousHeld: heldRef.current,
  });
  heldRef.current = decision.nextHeld;

  useEffect(() => {
    if (decision.clearRollbackOperationId) {
      clearRollbackHold(tabId, decision.clearRollbackOperationId);
    }
  }, [decision.clearRollbackOperationId, tabId]);

  return {
    displayWindow: decision.displayWindow,
    holdingSwitchWindow: decision.holdingSwitchWindow,
  };
}

export function clearProviderSwitchHoldStore(): void {
  stopLocalTransport?.();
  stopLocalTransport = null;
  localSubscriberCount = 0;
  for (const entry of remoteCleanup.values()) entry.stop();
  remoteCleanup.clear();
  records.clear();
  reconcileInFlight.clear();
  for (const listeners of tabListeners.values()) {
    for (const listener of listeners) listener();
  }
}
