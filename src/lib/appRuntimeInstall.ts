import { invoke, listen } from "./bridge";
import type { AppRuntimeRequirement } from "./workspaceAppsTypes";

/**
 * The app runtime installer, as the UI sees it. One adapter so the daemon contract (command and event names, owned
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
const INSTALL_COMMAND = "install_app_runtime";
const RECHECK_COMMAND = "recheck_app_runtime";
const INSTALL_EVENT = "app-runtime-install";

export async function startAppRuntimeInstall(appId: string, runtime: AppRuntimeRequirement["runtime"]): Promise<{ operation_id: string; tab_id?: string | null }> {
  return invoke<{ operation_id: string; tab_id?: string | null }>(INSTALL_COMMAND, { runtime, appId });
}

export async function recheckAppRuntime(appId: string): Promise<void> {
  await invoke(RECHECK_COMMAND, { appId });
}

export function onAppRuntimeInstall(handler: (event: AppRuntimeInstallEvent) => void): Promise<() => void> {
  return listen<AppRuntimeInstallEvent>(INSTALL_EVENT, ({ payload }) => handler(payload));
}

export function runtimeDisplayName(runtime: AppRuntimeRequirement["runtime"]): string {
  return runtime === "node" ? "Node.js" : runtime;
}
