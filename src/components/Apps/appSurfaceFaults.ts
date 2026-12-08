import { listen } from "@tauri-apps/api/event";
import { appTargetOrigin } from "./workspaceAppBridgeModel";

/** Emitted by the native host when an app's own renderer process dies (see app_surface_faults.rs). */
export const EVENT_APP_SURFACE_CRASHED = "workspace-app-surface-crashed";

export interface AppSurfaceCrashedEvent {
  app_ids: readonly string[];
  origins: readonly string[];
}

export function isAppSurfaceCrash(event: AppSurfaceCrashedEvent, appId: string, frameUrl: string): boolean {
  if (event.app_ids.includes(appId)) return true;
  const origin = appTargetOrigin(frameUrl);
  return origin !== null && event.origins.includes(origin);
}

type Handler = (event: AppSurfaceCrashedEvent) => void;

const handlers = new Set<Handler>();
let unlistenNative: Promise<() => void> | null = null;

function dispatch(event: AppSurfaceCrashedEvent): void {
  for (const handler of handlers) handler(event);
}

function parsePayload(payload: unknown): AppSurfaceCrashedEvent | null {
  if (!payload || typeof payload !== "object") return null;
  const { app_ids, origins } = payload as Partial<Record<keyof AppSurfaceCrashedEvent, unknown>>;
  const strings = (value: unknown) =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  return { app_ids: strings(app_ids), origins: strings(origins) };
}

function hasNativeHost(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/** One native listener shared by every app view; it is released when the last view unsubscribes. */
export function subscribeAppSurfaceCrashed(handler: Handler): () => void {
  handlers.add(handler);
  if (!unlistenNative && hasNativeHost()) {
    unlistenNative = listen(EVENT_APP_SURFACE_CRASHED, (event) => {
      const parsed = parsePayload(event.payload);
      if (parsed) dispatch(parsed);
    }).catch(() => () => {});
  }
  return () => {
    handlers.delete(handler);
    if (handlers.size === 0 && unlistenNative) {
      const pending = unlistenNative;
      unlistenNative = null;
      void pending.then((unlisten) => unlisten());
    }
  };
}

export function __emitAppSurfaceCrashedForTest(payload: unknown): void {
  const parsed = parsePayload(payload);
  if (parsed) dispatch(parsed);
}
