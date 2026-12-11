import { listen, type UnlistenFn } from "./bridge";
import { peerEventRail } from "./peerEventRail";
import { normalizeAppPeerId, resolveWorkspaceAppsClient } from "./workspaceAppsClient";
import type {
  WorkspaceAppDockZone,
  WorkspaceAppPlacementEvent,
  WorkspaceAppPlacementHostPayload,
  WorkspaceAppPlacementResultPayload,
  WorkspaceAppPlacementResultResponse,
  WorkspaceAppUndockTarget,
} from "./workspaceAppsTypes";

export function dockWorkspaceApp(
  appId: string,
  zone: WorkspaceAppDockZone,
  peerId?: string | null,
): Promise<WorkspaceAppPlacementEvent> {
  const client = resolveWorkspaceAppsClient(peerId);
  if (!client.dock) return Promise.reject(new Error("Dock API unavailable"));
  return client.dock(appId, zone);
}

export function undockWorkspaceApp(
  appId: string,
  target: WorkspaceAppUndockTarget = "tab",
  peerId?: string | null,
): Promise<WorkspaceAppPlacementEvent> {
  const client = resolveWorkspaceAppsClient(peerId);
  if (!client.undock) return Promise.reject(new Error("Undock API unavailable"));
  return client.undock(appId, target);
}

export function focusWorkspaceApp(
  appId: string,
  peerId?: string | null,
): Promise<WorkspaceAppPlacementEvent> {
  const client = resolveWorkspaceAppsClient(peerId);
  if (!client.focus) return Promise.reject(new Error("Focus API unavailable"));
  return client.focus(appId);
}

export function updateWorkspaceAppPlacementHost(
  payload: WorkspaceAppPlacementHostPayload,
  peerId?: string | null,
): Promise<void> {
  const client = resolveWorkspaceAppsClient(peerId);
  return client.updatePlacementHost ? client.updatePlacementHost(payload) : Promise.resolve();
}

export function submitWorkspaceAppPlacementResult(
  appId: string,
  payload: WorkspaceAppPlacementResultPayload,
  peerId?: string | null,
): Promise<WorkspaceAppPlacementResultResponse | void> {
  const client = resolveWorkspaceAppsClient(peerId);
  return client.submitPlacementResult
    ? client.submitPlacementResult(appId, payload)
    : Promise.resolve();
}

export function subscribeWorkspaceAppPlacement(
  listener: (event: WorkspaceAppPlacementEvent) => void,
  peerId?: string | null,
): () => void {
  const normalizedPeer = normalizeAppPeerId(peerId);
  if (normalizedPeer) {
    return peerEventRail.observe(normalizedPeer, (ev) => {
      if (ev.type === "workspace-app-placement") listener(ev.data);
    });
  }
  let cancelled = false;
  let unlisten: UnlistenFn | null = null;
  void listen<WorkspaceAppPlacementEvent>("workspace-app-placement", (ev) => {
    if (!cancelled && ev.payload && typeof ev.payload.app_id === "string") {
      listener(ev.payload);
    }
  })
    .then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    })
    .catch(() => {});
  return () => {
    cancelled = true;
    unlisten?.();
    unlisten = null;
  };
}
