import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { peekAllActiveApps, refreshAllApps } from "../../../lib/workspaceApps";
import { resolveAppSurfaceBackend, type AppSurfaceBackendDecision } from "../appSurfaceHost";
import type { BridgeNotice } from "../useWorkspaceAppBridge";
import { APP_ASK_INSPECT_TIMEOUT_MS, type AppInspectSnapshot } from "../workspaceAppAskModel";
import { applyOpenAppPlacementAndFocus } from "../workspaceAppBridgeOpenApp";
import type { WorkspaceAppWindowMode } from "../workspaceAppWindowModel";
import {
  getNativeChildWebviewsCapability,
  postToNativeSurface,
  subscribeNativeChildWebviewsCapability,
  subscribeNativeSurfaceMessages,
} from "./nativeSurfaceIpc";
import { nativeSurfaceKey } from "./nativeSurfaceModel";
import type { ForwardedShortcut } from "./nativeSurfaceProtocol";

const INSPECT_TRANSPORT_SLACK_MS = 400;

export interface UseNativeAppSurfaceOptions {
  appId: string;
  /** Owning machine as the frame identity sees it (explicit or relay peer). */
  peerId: string | null;
  isSurface: boolean;
  mode: WorkspaceAppWindowMode;
  onAskShortcut: () => void;
}

export interface NativeAppSurfaceHandle {
  backend: AppSurfaceBackendDecision;
  /** The app renders in its own child webview; the host draws only chrome and the slot. */
  active: boolean;
  surfaceKey: string;
  notice: BridgeNotice | null;
  failedReload: { detail: string } | null;
  /** Round-trips an inspect request to the bridge in the child page. */
  requestInspectSnapshot: ((timeoutMs?: number) => Promise<AppInspectSnapshot | null>) | undefined;
}

/** Re-dispatches a host shortcut pressed while the child page had focus, as if typed in the host. */
function redispatchShortcut(shortcut: ForwardedShortcut): void {
  const target = document.activeElement ?? document.body;
  target.dispatchEvent(new KeyboardEvent("keydown", { ...shortcut, bubbles: true, cancelable: true }));
}

/** The host re-resolves the opened instance from its own store; the child sends only ids. */
async function placeOpenedApp(appId: string, peerId: string | null): Promise<void> {
  let instance = peekAllActiveApps(peerId).find((item) => item.app_id === appId);
  if (!instance) {
    await refreshAllApps(peerId).catch(() => undefined);
    instance = peekAllActiveApps(peerId).find((item) => item.app_id === appId);
  }
  if (instance) applyOpenAppPlacementAndFocus(instance, peerId);
}

export function useNativeAppSurface({
  appId,
  peerId,
  isSurface,
  mode,
  onAskShortcut,
}: UseNativeAppSurfaceOptions): NativeAppSurfaceHandle {
  const capability = useSyncExternalStore(
    subscribeNativeChildWebviewsCapability,
    getNativeChildWebviewsCapability,
    () => false,
  );
  const backend = resolveAppSurfaceBackend({
    nativeChildWebviews: capability,
    mode,
    isSurfaceApp: isSurface,
    embedded: false,
  });
  const active = backend === "native-webview";
  const surfaceKey = nativeSurfaceKey(appId, peerId);
  const [notice, setNotice] = useState<BridgeNotice | null>(null);
  const [failedReload, setFailedReload] = useState<{ detail: string } | null>(null);
  const onAskShortcutRef = useRef(onAskShortcut);
  onAskShortcutRef.current = onAskShortcut;
  const inspectSeqRef = useRef(0);
  const pendingInspectsRef = useRef(new Map<number, (snapshot: AppInspectSnapshot | null) => void>());

  useEffect(() => {
    setNotice(null);
    setFailedReload(null);
    if (!active) return;
    const pending = pendingInspectsRef.current;
    const unsubscribe = subscribeNativeSurfaceMessages(surfaceKey, (message) => {
      switch (message.kind) {
        case "notice":
          setNotice(message.notice);
          return;
        case "frame-health":
          setFailedReload(message.failedReload);
          return;
        case "inspect-result": {
          const resolve = pending.get(message.requestId);
          pending.delete(message.requestId);
          resolve?.(message.snapshot);
          return;
        }
        case "ask-shortcut":
          onAskShortcutRef.current();
          return;
        case "open-app-placement":
          void placeOpenedApp(message.appId, message.peerId);
          return;
        case "shortcut":
          redispatchShortcut(message.shortcut);
          return;
        default:
          return;
      }
    });
    return () => {
      unsubscribe();
      for (const resolve of pending.values()) resolve(null);
      pending.clear();
    };
  }, [active, surfaceKey]);

  const requestInspectSnapshot = useCallback(
    (timeoutMs = APP_ASK_INSPECT_TIMEOUT_MS): Promise<AppInspectSnapshot | null> =>
      new Promise((resolve) => {
        inspectSeqRef.current += 1;
        const requestId = inspectSeqRef.current;
        const pending = pendingInspectsRef.current;
        const timer = setTimeout(() => {
          if (pending.delete(requestId)) resolve(null);
        }, timeoutMs + INSPECT_TRANSPORT_SLACK_MS);
        pending.set(requestId, (snapshot) => {
          clearTimeout(timer);
          resolve(snapshot);
        });
        void postToNativeSurface(surfaceKey, { kind: "inspect", requestId, timeoutMs }).catch(() => {
          if (pending.delete(requestId)) {
            clearTimeout(timer);
            resolve(null);
          }
        });
      }),
    [surfaceKey],
  );

  return {
    backend,
    active,
    surfaceKey,
    notice: active ? notice : null,
    failedReload: active ? failedReload : null,
    requestInspectSnapshot: active ? requestInspectSnapshot : undefined,
  };
}
