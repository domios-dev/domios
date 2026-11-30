import { useSyncExternalStore } from "react";
import { workspaceAppsSelectionStore } from "../../lib/workspaceApps";
import { pointerScreenPoint, readMainWindowScreenMetrics } from "../Apps/mainWindowMetrics";
import { surfaceDragOverlayStore } from "../Apps/surfaceHostContext";
import {
  appSurface,
  DEFAULT_FLOATING_HEIGHT,
  DEFAULT_FLOATING_WIDTH,
  DEFAULT_VIEWPORT,
  getSurfaceEntry,
  type FloatingAppRect,
  type ViewportSize,
} from "../Apps/surfaceWindowModel";
import {
  computeTearOffDetachedBounds,
  resolveAppSidebarDragOut,
  type EdgeSnapResult,
  type SnapPointer,
} from "../Apps/workspaceAppEdgeSnapModel";
import {
  closeWorkspaceAppWindow,
  isNativeDesktopAppWindowsSupported,
  markRememberedDetachedState,
} from "../Apps/workspaceAppNativeWindows";
import { workspaceAppWindowStore } from "../Apps/workspaceAppWindowStore";

export interface AppSidebarDragOutState {
  active: boolean;
  appId: string | null;
  workspaceId: string;
  detachedFromSidebar: boolean;
  tearOffArmed: boolean;
  tornOff: boolean;
  snap: EdgeSnapResult;
  floatingRect: FloatingAppRect | null;
}

const NO_SNAP: EdgeSnapResult = { kind: "none" };
const IDLE_STATE: AppSidebarDragOutState = {
  active: false,
  appId: null,
  workspaceId: "",
  detachedFromSidebar: false,
  tearOffArmed: false,
  tornOff: false,
  snap: NO_SNAP,
  floatingRect: null,
};

let currentState: AppSidebarDragOutState = IDLE_STATE;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function setState(next: AppSidebarDragOutState): void {
  currentState = next;
  emit();
}

function currentViewport(): ViewportSize {
  if (typeof window === "undefined") return DEFAULT_VIEWPORT;
  return {
    width: window.innerWidth || DEFAULT_VIEWPORT.width,
    height: window.innerHeight || DEFAULT_VIEWPORT.height,
  };
}

export const appSidebarDragOutStore = {
  get(): AppSidebarDragOutState {
    return currentState;
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  clear(): void {
    surfaceDragOverlayStore.clear();
    if (currentState !== IDLE_STATE) {
      setState(IDLE_STATE);
    }
  },
};

export function useAppSidebarDragOut(): AppSidebarDragOutState {
  return useSyncExternalStore(
    appSidebarDragOutStore.subscribe,
    appSidebarDragOutStore.get,
    appSidebarDragOutStore.get,
  );
}

export interface AppSidebarDragTracker {
  finish(commit: boolean): boolean;
  cancel(): void;
}

export function startAppSidebarDragOut(input: {
  appId: string;
  workspaceId: string;
}): AppSidebarDragTracker {
  const { appId, workspaceId } = input;
  const sidebarEl = document.querySelector<HTMLElement>('[data-testid="sidebar"]');
  const initialSidebarRight = sidebarEl?.getBoundingClientRect().right ?? 0;
  const existingEntry = getSurfaceEntry(workspaceAppWindowStore.get(), appSurface(appId));
  const floatingSize = existingEntry
    ? { width: existingEntry.floating.width, height: existingEntry.floating.height }
    : { width: DEFAULT_FLOATING_WIDTH, height: DEFAULT_FLOATING_HEIGHT };

  let lastPoint: SnapPointer | null = null;
  let lastScreenPoint: SnapPointer | null = null;
  let prevPoint: SnapPointer | null = null;
  let prevScreenPoint: SnapPointer | null = null;
  let active = true;
  let tornOff = false;

  setState({
    active: true,
    appId,
    workspaceId,
    detachedFromSidebar: false,
    tearOffArmed: false,
    tornOff: false,
    snap: NO_SNAP,
    floatingRect: null,
  });

  const tearOffAt = (screenPoint: SnapPointer) => {
    tornOff = true;
    surfaceDragOverlayStore.clear();
    setState({
      active: true,
      appId,
      workspaceId,
      detachedFromSidebar: true,
      tearOffArmed: false,
      tornOff: true,
      snap: NO_SNAP,
      floatingRect: null,
    });
    const bounds = computeTearOffDetachedBounds({
      pointerScreen: screenPoint,
      grabOffsetX: Math.round(floatingSize.width * 0.35),
      grabOffsetY: 16,
      floatingSize,
    });
    surfaceDragOverlayStore.tearOffApp(appId, bounds);
  };

  const evaluate = (point: SnapPointer, screenPoint: SnapPointer) => {
    if (!active || tornOff) return;
    const prev = prevPoint;
    const prevScreen = prevScreenPoint;
    lastPoint = point;
    lastScreenPoint = screenPoint;
    prevPoint = point;
    prevScreenPoint = screenPoint;

    const sidebarRight =
      document.querySelector<HTMLElement>('[data-testid="sidebar"]')?.getBoundingClientRect()
        .right ?? initialSidebarRight;
    if (sidebarRight <= 0) return;

    const shellRect = surfaceDragOverlayStore.getShellBounds();
    const storeSnap = workspaceAppWindowStore.get();
    const resolved = resolveAppSidebarDragOut({
      pointer: point,
      prevPointer: prev,
      pointerScreen: screenPoint,
      prevPointerScreen: prevScreen,
      sidebarRight,
      shellRect,
      viewport: currentViewport(),
      dock: {
        splitWidth: storeSnap.splitWidth,
        dockedCount: storeSnap.dockedRightOrder.length,
        dockedRatios: storeSnap.dockedRightRatios,
      },
      nativeWindowsSupported: isNativeDesktopAppWindowsSupported(),
      windowMetrics: readMainWindowScreenMetrics(),
      wasDetachedFromSidebar: currentState.detachedFromSidebar,
      wasTearOffArmed: currentState.tearOffArmed,
      floatingSize,
    });

    if (resolved.stage === "sidebar") {
      surfaceDragOverlayStore.clear();
      if (currentState.detachedFromSidebar || currentState.tearOffArmed) {
        setState({
          active: true,
          appId,
          workspaceId,
          detachedFromSidebar: false,
          tearOffArmed: false,
          tornOff: false,
          snap: NO_SNAP,
          floatingRect: null,
        });
      }
      return;
    }

    if (resolved.stage === "tear-off-immediate") {
      tearOffAt(screenPoint);
      return;
    }

    if (resolved.stage === "tear-off-armed") {
      surfaceDragOverlayStore.clear();
      setState({
        active: true,
        appId,
        workspaceId,
        detachedFromSidebar: true,
        tearOffArmed: true,
        tornOff: false,
        snap: NO_SNAP,
        floatingRect: resolved.floatingRect,
      });
      return;
    }

    surfaceDragOverlayStore.setSnap(resolved.snap, true);
    setState({
      active: true,
      appId,
      workspaceId,
      detachedFromSidebar: true,
      tearOffArmed: false,
      tornOff: false,
      snap: resolved.snap,
      floatingRect: resolved.floatingRect,
    });
  };

  const onMouseMove = (event: MouseEvent) => {
    evaluate({ x: event.clientX, y: event.clientY }, pointerScreenPoint(event));
  };
  const onPointerMove = (event: PointerEvent) => {
    evaluate({ x: event.clientX, y: event.clientY }, pointerScreenPoint(event));
  };
  const onTouchMove = (event: TouchEvent) => {
    const item = event.touches[0] ?? event.changedTouches[0];
    if (item) evaluate({ x: item.clientX, y: item.clientY }, pointerScreenPoint(item));
  };

  document.addEventListener("mousemove", onMouseMove);
  document.addEventListener("pointermove", onPointerMove);
  document.addEventListener("touchmove", onTouchMove);

  const detachListeners = () => {
    active = false;
    document.removeEventListener("mousemove", onMouseMove);
    document.removeEventListener("pointermove", onPointerMove);
    document.removeEventListener("touchmove", onTouchMove);
  };

  return {
    finish(commit: boolean): boolean {
      if (lastPoint && lastScreenPoint && !tornOff) {
        evaluate(lastPoint, lastScreenPoint);
      }
      const snapshot = currentState;
      const screenPoint = lastScreenPoint ?? { x: 0, y: 0 };
      detachListeners();
      appSidebarDragOutStore.clear();

      if (tornOff || snapshot.tornOff) {
        return true;
      }

      if (!commit || !snapshot.detachedFromSidebar) {
        return false;
      }

      if (snapshot.tearOffArmed) {
        const bounds = computeTearOffDetachedBounds({
          pointerScreen: screenPoint,
          grabOffsetX: Math.round(floatingSize.width * 0.35),
          grabOffsetY: 16,
          floatingSize,
        });
        surfaceDragOverlayStore.tearOffApp(appId, bounds);
        return true;
      }

      if (!snapshot.floatingRect) return false;

      const wasDetached = workspaceAppWindowStore.isDetached(appId);
      if (wasDetached) {
        markRememberedDetachedState(appId, false);
        void closeWorkspaceAppWindow(appId);
      }

      const vp = currentViewport();
      const shellRect = surfaceDragOverlayStore.getShellBounds();
      if (snapshot.snap.kind === "dock-right") {
        workspaceAppWindowStore.dockRight(appId, workspaceId, snapshot.snap.position, vp);
      } else if (snapshot.snap.kind === "stick") {
        workspaceAppWindowStore.stickFloating(
          appId,
          workspaceId,
          snapshot.snap.rect,
          snapshot.snap.anchor,
          vp,
          shellRect,
        );
      } else {
        workspaceAppWindowStore.setMode(appId, workspaceId, "floating", vp);
        workspaceAppWindowStore.updateFloatingRect(appId, snapshot.floatingRect, vp, {
          persist: true,
          edgeAnchor: null,
          shellRect,
        });
        workspaceAppWindowStore.persistLayout();
      }
      workspaceAppsSelectionStore.closeApp(appId);
      return true;
    },
    cancel(): void {
      detachListeners();
      appSidebarDragOutStore.clear();
    },
  };
}
