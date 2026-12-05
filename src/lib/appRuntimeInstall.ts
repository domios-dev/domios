import { listen } from "./bridge";
import { daemonTransportForPeer } from "./daemonBootstrap";
import { peerEventRail } from "./peerEventRail";
import { webJson } from "./webApi";
import type { ActiveAppInstance } from "./workspaceAppsTypes";
import type { AppRuntimeRequirement } from "./workspaceAppsTypes";

/**
 * The app runtime installer, as the UI sees it. One adapter so the daemon contract (routes and event name, owned
 * by the app runtime) changes in one place.
 */
export type AppRuntimeInstallPhase = "downloading" | "installing" | "verifying" | "completed" | "failed";

export interface AppRuntimeInstallEvent {
  operation_id: string;
  runtime: AppRuntimeRequirement["runtime"];
  phase: AppRuntimeInstallPhase;
  version?: string | null;
  /** Plain-language reason on failure. */
  error?: string | null;
  /** Raw installer output on failure, for Details. */
  detail?: string | null;
  tab_id?: string | null;
}

export const NODE_DOWNLOAD_URL = "https://nodejs.org/en/download";
const INSTALL_EVENT = "app-runtime-install";

function appRuntimePath(appId: string, action: "install" | "recheck"): string {
  return `/api/apps/${encodeURIComponent(appId)}/runtime/${action}`;
}

function post<T>(path: string, body: unknown, peerId?: string | null): Promise<T> {
  const peer = peerId?.trim();
  return peer ? daemonTransportForPeer(peer).json<T>("POST", path, body) : webJson<T>("POST", path, body);
}

/** POST /api/apps/{id}/runtime/install: starts the one shared install; progress arrives on `app-runtime-install`. */
export async function startAppRuntimeInstall(appId: string, runtime: AppRuntimeRequirement["runtime"], peerId?: string | null): Promise<{ operation_id: string; tab_id?: string | null }> {
  return post<{ operation_id: string; tab_id?: string | null }>(appRuntimePath(appId, "install"), { runtime }, peerId);
}

/** POST /api/apps/{id}/runtime/recheck: re-detects the runtime (after a manual install) and starts the backend if found. */
export async function recheckAppRuntime(appId: string, peerId?: string | null): Promise<ActiveAppInstance> {
  return post<ActiveAppInstance>(appRuntimePath(appId, "recheck"), {}, peerId);
}

/** Install progress from this machine, or from the peer that owns the app (over its event rail). */
export async function onAppRuntimeInstall(handler: (event: AppRuntimeInstallEvent) => void, peerId?: string | null): Promise<() => void> {
  const peer = peerId?.trim();
  if (peer) return peerEventRail.observe(peer, (event) => { if (event.type === "app-runtime-install") handler(event.data); });
  return listen<AppRuntimeInstallEvent>(INSTALL_EVENT, ({ payload }) => handler(payload));
}

export function runtimeDisplayName(runtime: AppRuntimeRequirement["runtime"]): string {
  return runtime === "node" ? "Node.js" : runtime;
}
