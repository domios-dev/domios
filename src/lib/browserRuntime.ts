import type { BrowserRuntimeRequirement } from "../../gen/BrowserRuntimeRequirement";
import { listen } from "./bridge";
import { daemonTransportForPeer } from "./daemonBootstrap";
import { peerEventRail } from "./peerEventRail";
import { webJson } from "./webApi";

/**
 * The browser runtime as the UI sees it (machine level): which browser the Browser surface uses, what this machine
 * has, and the per-user Chrome for Testing install. One adapter so the daemon contract changes in one place.
 */
export type BrowserKind = "chrome" | "edge" | "chromium" | "brave" | "chrome_for_testing" | "custom";
export type BrowserChoice = "auto" | "system" | "bundled" | "custom";

export interface DetectedBrowser {
  kind: BrowserKind;
  path: string;
  version?: string | null;
}

export interface BrowserRuntimeState {
  status: "ready" | "needs_browser" | "installing";
  choice: BrowserChoice;
  active?: DetectedBrowser | null;
  detected: DetectedBrowser[];
  bundled: { installed: boolean; version?: string | null; install_supported: boolean };
  custom_path?: string | null;
  /** While an install runs: its operation and phase, so a late viewer picks up the progress. */
  operation_id?: string | null;
  phase?: BrowserInstallPhase | null;
  /** The last unsuccessful install while the browser is still missing; cleared when a new install starts. */
  failure?: { code: "browser_install_failed" | "browser_install_cancelled"; message: string; operation_id: string } | null;
}

export type BrowserInstallPhase = "downloading" | "installing" | "verifying" | "completed" | "failed";

export interface BrowserRuntimeInstallEvent {
  operation_id: string;
  phase: BrowserInstallPhase;
  version?: string | null;
  error?: string | null;
  detail?: string | null;
  tab_id?: string | null;
}

/** What the Browser surface reports when it cannot launch (SurfaceState.needsBrowser, generated from the daemon). */
export type NeedsBrowser = BrowserRuntimeRequirement;

export const CHROME_DOWNLOAD_URL = "https://www.google.com/chrome/";
const BASE = "/api/browser/runtime";
const INSTALL_EVENT = "browser-runtime-install";

function call<T>(method: "GET" | "POST", path: string, body: unknown, peerId?: string | null): Promise<T> {
  const peer = peerId?.trim();
  return peer ? daemonTransportForPeer(peer).json<T>(method, path, body) : webJson<T>(method, path, body);
}

export function readBrowserRuntime(peerId?: string | null): Promise<BrowserRuntimeState> {
  return call<BrowserRuntimeState>("GET", BASE, undefined, peerId);
}

export function chooseBrowser(choice: BrowserChoice, path?: string | null, peerId?: string | null): Promise<BrowserRuntimeState> {
  return call<BrowserRuntimeState>("POST", `${BASE}/choice`, path ? { choice, path } : { choice }, peerId);
}

export function startBrowserInstall(peerId?: string | null): Promise<{ operation_id: string; tab_id?: string | null }> {
  return call<{ operation_id: string; tab_id?: string | null }>("POST", `${BASE}/install`, {}, peerId);
}

/** Cancels the running install; it then ends as a failed event with a plain-language message. */
export function cancelBrowserInstall(peerId?: string | null): Promise<{ cancelled: boolean }> {
  return call<{ cancelled: boolean }>("POST", `${BASE}/install/cancel`, {}, peerId);
}

export function recheckBrowserRuntime(peerId?: string | null): Promise<BrowserRuntimeState> {
  return call<BrowserRuntimeState>("POST", `${BASE}/recheck`, {}, peerId);
}

/** Install progress from this machine, or from the peer that owns the browser (over its event rail). */
export async function onBrowserInstall(handler: (event: BrowserRuntimeInstallEvent) => void, peerId?: string | null): Promise<() => void> {
  const peer = peerId?.trim();
  if (peer) return peerEventRail.observe(peer, (event) => { if (event.type === "browser-runtime-install") handler(event.data); });
  return listen<BrowserRuntimeInstallEvent>(INSTALL_EVENT, ({ payload }) => handler(payload));
}

export function browserLabel(browser: Pick<DetectedBrowser, "kind" | "version">): string {
  const name = { chrome: "Google Chrome", edge: "Microsoft Edge", chromium: "Chromium", brave: "Brave", chrome_for_testing: "Domios browser", custom: "Custom browser" }[browser.kind];
  return browser.version ? `${name} ${browser.version}` : name;
}
