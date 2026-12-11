import { useSyncExternalStore } from "react";
import { relayTarget } from "./webApi";
import { normalizeAppPeerId } from "./workspaceAppsClient";
import type { WorkspaceAppsSelection } from "./workspaceAppsTypes";

const EMPTY_SELECTION: WorkspaceAppsSelection = {
  activeAppId: null,
  activeAppWorkspaceId: null,
};

export interface WorkspaceAppActivationEvent {
  workspaceId: string;
  appId: string;
  peerId?: string | null;
  seq: number;
}

export function currentAppPeerKey(): string {
  return relayTarget()?.id ?? "self";
}

export function resolveAppPeerKey(peerId?: string | null): string {
  return normalizeAppPeerId(peerId) ?? currentAppPeerKey();
}

let selection: WorkspaceAppsSelection = EMPTY_SELECTION;
let activationSeq = 0;
const remoteAppOwners = new Map<string, string>();
const selectionListeners = new Set<() => void>();
const activationListeners = new Set<(event: WorkspaceAppActivationEvent) => void>();

function emitSelection(): void {
  for (const listener of selectionListeners) listener();
}

function emitActivation(workspaceId: string, appId: string, peerId: string | null): void {
  activationSeq += 1;
  const event: WorkspaceAppActivationEvent = peerId
    ? { workspaceId, appId, peerId, seq: activationSeq }
    : { workspaceId, appId, seq: activationSeq };
  for (const listener of activationListeners) listener(event);
}

/**
 * An app open as a tab belongs to its workspace: when the user switches to another local workspace
 * it closes instead of covering that workspace's main pane. Opening an app in another workspace
 * switches to it, which never counts as leaving it behind.
 */
export function appSelectionLeftBehind(
  current: WorkspaceAppsSelection,
  previousWorkspaceId: string | null,
  nextWorkspaceId: string | null,
): boolean {
  if (previousWorkspaceId === null || nextWorkspaceId === null || previousWorkspaceId === nextWorkspaceId) return false;
  if (current.activeAppId === null || current.activeAppPeerId || current.activeAppWorkspaceId === null) return false;
  return current.activeAppWorkspaceId !== nextWorkspaceId;
}

export const workspaceAppsSelectionStore = {
  openApp(workspaceId: string, appId: string, peerId?: string | null) {
    const normalizedPeerId = normalizeAppPeerId(peerId);
    if (normalizedPeerId) {
      remoteAppOwners.set(appId, normalizedPeerId);
    } else {
      remoteAppOwners.delete(appId);
    }
    const changed =
      selection.activeAppId !== appId ||
      selection.activeAppWorkspaceId !== workspaceId ||
      (selection.activeAppPeerId ?? null) !== normalizedPeerId;
    if (changed) {
      selection = normalizedPeerId
        ? { activeAppId: appId, activeAppWorkspaceId: workspaceId, activeAppPeerId: normalizedPeerId }
        : { activeAppId: appId, activeAppWorkspaceId: workspaceId };
      emitSelection();
    }
    emitActivation(workspaceId, appId, normalizedPeerId);
  },
  focusApp(workspaceId: string, appId: string, peerId?: string | null) {
    const normalizedPeerId = normalizeAppPeerId(peerId);
    if (normalizedPeerId) {
      remoteAppOwners.set(appId, normalizedPeerId);
    } else {
      remoteAppOwners.delete(appId);
    }
    emitActivation(workspaceId, appId, normalizedPeerId);
  },
  close() {
    if (selection.activeAppId === null) return;
    selection = EMPTY_SELECTION;
    emitSelection();
  },
  closeApp(appId: string, peerId?: string | null) {
    if (selection.activeAppId !== appId) return;
    if (peerId !== undefined && resolveAppPeerKey(selection.activeAppPeerId) !== resolveAppPeerKey(peerId)) return;
    selection = EMPTY_SELECTION;
    emitSelection();
  },
  rememberAppPeer(appId: string, peerId?: string | null) {
    const normalizedPeerId = normalizeAppPeerId(peerId);
    if (normalizedPeerId) remoteAppOwners.set(appId, normalizedPeerId);
    else remoteAppOwners.delete(appId);
  },
  getAppPeer(appId: string): string | null {
    return remoteAppOwners.get(appId) ?? null;
  },
  forgetAppPeer(appId: string, peerId?: string | null) {
    if (peerId !== undefined) {
      const normalizedPeerId = normalizeAppPeerId(peerId);
      if ((remoteAppOwners.get(appId) ?? null) !== normalizedPeerId) return;
    }
    remoteAppOwners.delete(appId);
  },
  resetForTest() {
    remoteAppOwners.clear();
    this.close();
  },
  get(): WorkspaceAppsSelection {
    return selection;
  },
  getActivationSeq(): number {
    return activationSeq;
  },
  subscribe(listener: () => void): () => void {
    selectionListeners.add(listener);
    return () => {
      selectionListeners.delete(listener);
    };
  },
  subscribeActivation(listener: (event: WorkspaceAppActivationEvent) => void): () => void {
    activationListeners.add(listener);
    return () => {
      activationListeners.delete(listener);
    };
  },
};

export function useWorkspaceAppsSelection(): WorkspaceAppsSelection {
  return useSyncExternalStore(
    workspaceAppsSelectionStore.subscribe,
    workspaceAppsSelectionStore.get,
    () => EMPTY_SELECTION,
  );
}
