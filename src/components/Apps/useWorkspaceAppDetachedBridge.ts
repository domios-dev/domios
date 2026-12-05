import { useCallback, useEffect, useRef, type MutableRefObject } from "react";
import { nativeBridge } from "../../lib/nativeBridge";
import { workspaceAppsSelectionStore, type ActiveAppInstance } from "../../lib/workspaceApps";
import {
  clearActiveDetachedSnap,
  detachedAppDragStore,
  processDetachedWindowDragEvent,
} from "./detachedAppDragStore";
import { detachedAppOwnerPeer } from "./detachedAppPeer";
import { surfaceDragOverlayStore } from "./surfaceHostContext";
import type { EdgeSnapResult, ShellBounds } from "./workspaceAppEdgeSnapModel";
import {
  markRememberedDetachedState,
  subscribeWorkspaceAppRedock,
  subscribeWorkspaceAppWindowBounds,
  subscribeWorkspaceAppWindowClosed,
  subscribeWorkspaceAppWindowDrag,
  updateRememberedDetachedBounds,
  type DetachedAppWindowInfo,
} from "./workspaceAppNativeWindows";
import { DEFAULT_VIEWPORT, type ViewportSize } from "./workspaceAppWindowModel";
import { workspaceAppWindowStore } from "./workspaceAppWindowStore";

function currentViewport(): ViewportSize {
  if (typeof window === "undefined") return DEFAULT_VIEWPORT;
  return {
    width: window.innerWidth || DEFAULT_VIEWPORT.width,
    height: window.innerHeight || DEFAULT_VIEWPORT.height,
  };
}

export interface UseWorkspaceAppDetachedBridgeOptions {
  allAppsRef: MutableRefObject<readonly ActiveAppInstance[]>;
  lastKnownAppsRef: MutableRefObject<Map<string, ActiveAppInstance>>;
  getShellBounds: () => ShellBounds;
  onDetachedDraggingChange: (active: boolean) => void;
  onSnapPreviewChange: (snap: EdgeSnapResult) => void;
  onEnsureWorkspaceView: () => void;
}

export function useWorkspaceAppDetachedBridge({
  allAppsRef,
  lastKnownAppsRef,
  getShellBounds,
  onDetachedDraggingChange,
  onSnapPreviewChange,
  onEnsureWorkspaceView,
}: UseWorkspaceAppDetachedBridgeOptions): {
  flushDetachedBounds: (appId?: string) => void;
} {
  const boundsSaveTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const pendingBoundsRef = useRef<Map<string, DetachedAppWindowInfo>>(new Map());
  const detachedDraggingAppsRef = useRef<Set<string>>(new Set());

  const onDetachedDraggingChangeRef = useRef(onDetachedDraggingChange);
  onDetachedDraggingChangeRef.current = onDetachedDraggingChange;
  const onSnapPreviewChangeRef = useRef(onSnapPreviewChange);
  onSnapPreviewChangeRef.current = onSnapPreviewChange;
  const onEnsureWorkspaceViewRef = useRef(onEnsureWorkspaceView);
  onEnsureWorkspaceViewRef.current = onEnsureWorkspaceView;

  const flushDetachedBounds = useCallback((appId?: string) => {
    if (appId) {
      const timer = boundsSaveTimersRef.current.get(appId);
      if (timer) {
        clearTimeout(timer);
        boundsSaveTimersRef.current.delete(appId);
      }
      const pending = pendingBoundsRef.current.get(appId);
      if (pending) {
        pendingBoundsRef.current.delete(appId);
        updateRememberedDetachedBounds(appId, pending);
      }
      return;
    }
    for (const timer of boundsSaveTimersRef.current.values()) clearTimeout(timer);
    boundsSaveTimersRef.current.clear();
    for (const [id, pending] of pendingBoundsRef.current.entries()) {
      updateRememberedDetachedBounds(id, pending);
    }
    pendingBoundsRef.current.clear();
  }, []);

  useEffect(() => {
    let cancelled = false;
    const unsubs: Array<() => void> = [];

    const clearStaleDetachedDrag = () => {
      detachedDraggingAppsRef.current.clear();
      clearActiveDetachedSnap();
      detachedAppDragStore.cancelDrag();
      onDetachedDraggingChangeRef.current(false);
      onSnapPreviewChangeRef.current({ kind: "none" });
    };

    const onMainPointerDown = () => {
      if (detachedDraggingAppsRef.current.size > 0) clearStaleDetachedDrag();
    };
    window.addEventListener("pointerdown", onMainPointerDown, true);

    void subscribeWorkspaceAppWindowBounds((info) => {
      if (cancelled) return;
      workspaceAppWindowStore.setDetachedBounds(info.app_id, info);
      pendingBoundsRef.current.set(info.app_id, info);
      const existingTimer = boundsSaveTimersRef.current.get(info.app_id);
      if (existingTimer) clearTimeout(existingTimer);
      // Defer localStorage writes while the OS window is actively moving; flush on drag end/cancel.
      if (detachedDraggingAppsRef.current.has(info.app_id)) {
        boundsSaveTimersRef.current.delete(info.app_id);
        return;
      }
      boundsSaveTimersRef.current.set(
        info.app_id,
        setTimeout(() => {
          boundsSaveTimersRef.current.delete(info.app_id);
          const latest = pendingBoundsRef.current.get(info.app_id);
          if (latest) {
            pendingBoundsRef.current.delete(info.app_id);
            updateRememberedDetachedBounds(info.app_id, latest);
          }
        }, 250),
      );
    }).then((unsub) => {
      if (cancelled) unsub();
      else unsubs.push(unsub);
    });

    void subscribeWorkspaceAppWindowClosed(({ app_id }) => {
      if (cancelled) return;
      if (
        detachedDraggingAppsRef.current.has(app_id) ||
        detachedAppDragStore.get().app?.app_id === app_id
      ) {
        clearStaleDetachedDrag();
      }
      flushDetachedBounds(app_id);
      markRememberedDetachedState(app_id, false);
      if (workspaceAppWindowStore.get().entries[app_id]?.mode === "detached") {
        workspaceAppWindowStore.removeApp(app_id);
      }
    }).then((unsub) => {
      if (cancelled) unsub();
      else unsubs.push(unsub);
    });

    void subscribeWorkspaceAppRedock(({ app_id, workspace_id, target_mode }) => {
      if (cancelled) return;
      flushDetachedBounds(app_id);
      markRememberedDetachedState(app_id, false);
      const known =
        allAppsRef.current.find((item) => item.app_id === app_id) ??
        lastKnownAppsRef.current.get(app_id);
      const wsId = known?.workspace_id ?? workspace_id ?? "";
      if (target_mode === "docked") {
        workspaceAppWindowStore.dockApp(app_id, wsId, "right", {
          position: "bottom",
          viewport: currentViewport(),
        });
        workspaceAppsSelectionStore.closeApp(app_id);
      } else {
        workspaceAppWindowStore.undockToTab(app_id, wsId, currentViewport());
        workspaceAppsSelectionStore.openApp(wsId, app_id, detachedAppOwnerPeer(app_id));
      }
      void nativeBridge.window?.show().catch(() => {});
      void nativeBridge.window?.focus().catch(() => {});
    }).then((unsub) => {
      if (cancelled) unsub();
      else unsubs.push(unsub);
    });

    void subscribeWorkspaceAppWindowDrag((event) => {
      if (cancelled) return;
      if (event.phase === "move") {
        detachedDraggingAppsRef.current.add(event.app_id);
        const timer = boundsSaveTimersRef.current.get(event.app_id);
        if (timer) {
          clearTimeout(timer);
          boundsSaveTimersRef.current.delete(event.app_id);
        }
      } else {
        detachedDraggingAppsRef.current.delete(event.app_id);
      }
      processDetachedWindowDragEvent(event, {
        findApp: (appId) =>
          allAppsRef.current.find((item) => item.app_id === appId) ??
          lastKnownAppsRef.current.get(appId) ??
          null,
        getShellBounds,
        getViewport: currentViewport,
        onDetachedDraggingChange: (active) => onDetachedDraggingChangeRef.current(active),
        onSnapPreviewChange: (snap) => onSnapPreviewChangeRef.current(snap),
        flushDetachedBounds,
        onEnsureWorkspaceView: () => onEnsureWorkspaceViewRef.current(),
      });
      if (event.phase !== "move" && workspaceAppWindowStore.isDetached(event.app_id)) {
        flushDetachedBounds(event.app_id);
      }
    }).then((unsub) => {
      if (cancelled) unsub();
      else unsubs.push(unsub);
    });

    return () => {
      cancelled = true;
      window.removeEventListener("pointerdown", onMainPointerDown, true);
      detachedDraggingAppsRef.current.clear();
      clearActiveDetachedSnap();
      detachedAppDragStore.cancelDrag();
      surfaceDragOverlayStore.clearHost();
      flushDetachedBounds();
      for (const unsub of unsubs) unsub();
    };
  }, [allAppsRef, flushDetachedBounds, getShellBounds, lastKnownAppsRef]);

  return { flushDetachedBounds };
}
