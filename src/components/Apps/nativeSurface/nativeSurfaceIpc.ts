import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { DEV_BUILD } from "../../../lib/devBuild";
import {
  bindSurfaceDaemonRelay,
  closeSurfaceDaemonRelay,
  handleSurfaceDaemonMessage,
  openSurfaceDaemonRelay,
} from "./nativeSurfaceDaemonHost";
import type { NativeSurfaceSyncEntry } from "./nativeSurfaceModel";
import {
  EVENT_CHILD_TO_HOST,
  EVENT_HOST_TO_CHILD,
  parseChildToHostMessage,
  parseHostToChildMessage,
  type ChildToHostEnvelope,
  type ChildToHostMessage,
  type HostToChildMessage,
} from "./nativeSurfaceProtocol";

function inNativeShell(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

interface AppSurfaceCapabilities {
  native_child_webviews: boolean;
  probe?: boolean;
}

type CapabilityListener = () => void;
let nativeChildWebviews: boolean | null = inNativeShell() ? null : false;
let capabilityRequest: Promise<void> | null = null;
const capabilityListeners = new Set<CapabilityListener>();

function loadCapability(): void {
  if (capabilityRequest || nativeChildWebviews !== null) return;
  capabilityRequest = invoke<AppSurfaceCapabilities>("app_surface_capabilities")
    .then((caps) => {
      if (DEV_BUILD && caps.probe === true) void import("./surfaceProbe").then((probe) => probe.startSurfaceProbe());
      return caps.native_child_webviews === true;
    })
    .catch(() => false)
    .then((supported) => {
      nativeChildWebviews = supported;
      for (const listener of capabilityListeners) listener();
    });
}

/** Platform capability for useSyncExternalStore; null until the native shell answers once. */
export function getNativeChildWebviewsCapability(): boolean | null {
  loadCapability();
  return nativeChildWebviews;
}

export function subscribeNativeChildWebviewsCapability(listener: CapabilityListener): () => void {
  capabilityListeners.add(listener);
  loadCapability();
  return () => capabilityListeners.delete(listener);
}

export interface MountNativeSurfaceParams {
  key: string;
  appId: string;
  backgroundColor: string | null;
}

export function mountNativeSurface(params: MountNativeSurfaceParams): Promise<void> {
  openSurfaceDaemonRelay(params.key, params.appId);
  return invoke("app_surface_mount", { request: params });
}

export function unmountNativeSurface(key: string, options?: { preserveCapture?: boolean }): Promise<void> {
  closeSurfaceDaemonRelay(key, options);
  return invoke("app_surface_unmount", { key });
}

/** The host viewport in device pixels: the native side derives its own pixel scale from it. */
export interface HostViewport {
  width: number;
  height: number;
}

export function syncNativeSurfaces(entries: readonly NativeSurfaceSyncEntry[], viewport: HostViewport): Promise<void> {
  return invoke("app_surface_sync", { entries, viewport });
}

export function postToNativeSurface(key: string, message: HostToChildMessage): Promise<void> {
  // The page's daemon calls are checked against the app the host last showed in it.
  if (message.kind === "state") {
    const { app, peerId } = message.state;
    bindSurfaceDaemonRelay(key, { appId: app.app_id, peerId, controllerTabId: app.controller_tab_id ?? null });
  }
  return invoke("app_surface_post", { key, message });
}

export function focusNativeSurface(key: string): Promise<void> {
  return invoke("app_surface_focus", { key });
}

/** A hung or reloaded-after-crash child: the shell broadcasts the shared app-crash event for it. */
/** `unresponsive`: the page stopped answering, so the shell also ends its busy content process. */
export function reportNativeSurfaceStopped(key: string, unresponsive = false): Promise<void> {
  return invoke("app_surface_report_stopped", { key, unresponsive });
}

/** PNG of the child webview's current content, or null when it cannot answer quickly (hung, hidden). */
export async function snapshotNativeSurface(key: string): Promise<Blob | null> {
  try {
    // The command answers with a raw binary body, which arrives as an ArrayBuffer.
    const data = await invoke<ArrayBuffer>("app_surface_snapshot", { key });
    return data.byteLength > 0 ? new Blob([data], { type: "image/png" }) : null;
  } catch {
    return null;
  }
}

function relayToChild(key: string, message: HostToChildMessage): void {
  void postToNativeSurface(key, message).catch(() => undefined);
}

type ChildMessageHandler = (message: ChildToHostMessage) => void;
const childHandlers = new Map<string, Set<ChildMessageHandler>>();
let childListen: Promise<void> | null = null;

function ensureChildListener(): void {
  if (childListen || !inNativeShell()) return;
  childListen = listen<ChildToHostEnvelope>(EVENT_CHILD_TO_HOST, (event) => {
    const envelope = event.payload;
    if (!envelope || typeof envelope.key !== "string") return;
    const message = parseChildToHostMessage(envelope.message);
    if (!message) return;
    // The relay serves the surface whether or not a slot is mounted for it right now.
    if (handleSurfaceDaemonMessage(envelope.key, message, relayToChild)) return;
    for (const handler of childHandlers.get(envelope.key) ?? []) handler(message);
  }).then(() => undefined);
}

/** Host side: messages from one surface's child page, demultiplexed by the shell-assigned key. */
export function subscribeNativeSurfaceMessages(key: string, handler: ChildMessageHandler): () => void {
  ensureChildListener();
  let handlers = childHandlers.get(key);
  if (!handlers) {
    handlers = new Set();
    childHandlers.set(key, handlers);
  }
  handlers.add(handler);
  return () => {
    handlers.delete(handler);
    if (handlers.size === 0) childHandlers.delete(key);
  };
}

/** Child side: the shell resolves the sender from this webview's label, never from the payload. */
export function sendToHost(message: ChildToHostMessage): Promise<void> {
  return invoke("app_surface_child_event", { message });
}

/** Child side: only events targeted at this webview's own label reach the handler. */
export function subscribeHostMessages(handler: (message: HostToChildMessage) => void): Promise<() => void> {
  return getCurrentWebview().listen<unknown>(EVENT_HOST_TO_CHILD, (event) => {
    const message = parseHostToChildMessage(event.payload);
    if (message) handler(message);
  });
}
