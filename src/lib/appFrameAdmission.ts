import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { useEffect, useSyncExternalStore } from "react";
import { IS_WEB } from "./webApi";

/**
 * WKWebView and WebKitGTK pass every subframe navigation through the native shell's navigation
 * guard, which cancels origins it does not know. An app frame mounts only after the shell has
 * admitted the frame's origin; the browser web client has no such guard.
 */
const admitted = new Set<string>();
const pending = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();
let version = 0;
let nativeShellOverride: boolean | null = null;

function nativeShell(): boolean {
  return nativeShellOverride ?? !IS_WEB;
}

function notify(): void {
  version += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function isAppFrameOriginAdmitted(origin: string | null): boolean {
  if (!origin) return false;
  return !nativeShell() || admitted.has(origin);
}

/**
 * Admits `origin` with the native shell; settles once its navigations are allowed (or not needed).
 * `urlSource` marks a `url` app's own server, which may be a dev server on `localhost`.
 */
export function admitAppFrameOrigin(origin: string, urlSource = false): Promise<void> {
  if (isAppFrameOriginAdmitted(origin)) return Promise.resolve();
  const inFlight = pending.get(origin);
  if (inFlight) return inFlight;
  const request = tauriInvoke<boolean>("admit_app_frame_origin", { origin, urlSource })
    // A refusal (an origin that is not an app site) still mounts the frame, as before admission existed.
    .catch(() => false)
    .then(() => {
      pending.delete(origin);
      admitted.add(origin);
      notify();
    });
  pending.set(origin, request);
  return request;
}

/** Re-renders whenever an origin is admitted; the value only changes, it carries no meaning. */
export function useAppFrameAdmissionVersion(): number {
  return useSyncExternalStore(subscribe, () => version, () => version);
}

/** Whether a frame for `origin` may mount now; starts admission when it may not. */
export function useAppFrameOriginAdmitted(origin: string | null, urlSource = false): boolean {
  useAppFrameAdmissionVersion();
  const ready = isAppFrameOriginAdmitted(origin);
  useEffect(() => {
    if (origin && !ready) void admitAppFrameOrigin(origin, urlSource);
  }, [origin, ready, urlSource]);
  return ready;
}

export function __setNativeShellForAppFramesForTest(native: boolean | null): void {
  nativeShellOverride = native;
  admitted.clear();
  pending.clear();
  notify();
}
