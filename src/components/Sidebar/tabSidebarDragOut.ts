import { useSyncExternalStore } from "react";
import {
  surfaceDragOverlayStore,
  tabSurfaceFocusStore,
} from "../Apps/surfaceHostContext";
import {
  DEFAULT_VIEWPORT,
  type FloatingSurfaceRect,
  type ViewportSize,
  getSurfaceEntry,
  tabSurface,
} from "../Apps/surfaceWindowModel";
import type { EdgeSnapResult, SnapPointer } from "../Apps/workspaceAppEdgeSnapModel";
import { surfaceWindowStore } from "../Apps/workspaceAppWindowStore";
import { resolveTabSidebarDragOut } from "../Terminal/tabWindowModel";
import { composerMentionDropTarget } from "./composerMentionDrop";

export interface TabSidebarDragOutState {
  active: boolean;
  tabId: string | null;
  workspaceId: string;
  detachedFromSidebar: boolean;
  overComposer: boolean;
  snap: EdgeSnapResult;
  floatingRect: FloatingSurfaceRect | null;
}

const NO_SNAP: EdgeSnapResult = { kind: "none" };
const IDLE_STATE: TabSidebarDragOutState = {
  active: false,
  tabId: null,
  workspaceId: "",
  detachedFromSidebar: false,
  overComposer: false,
  snap: NO_SNAP,
  floatingRect: null,
};

let currentState: TabSidebarDragOutState = IDLE_STATE;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function setState(next: TabSidebarDragOutState): void {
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

export const tabSidebarDragOutStore = {
  get(): TabSidebarDragOutState {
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

export function useTabSidebarDragOut(): TabSidebarDragOutState {
  return useSyncExternalStore(
    tabSidebarDragOutStore.subscribe,
    tabSidebarDragOutStore.get,
    tabSidebarDragOutStore.get,
  );
}

export interface TabSidebarDragTracker {
  finish(commit: boolean): boolean;
  cancel(): void;
}

export function startTabSidebarDragOut(input: {
  tabId: string;
  workspaceId: string;
}): TabSidebarDragTracker {
  const { tabId, workspaceId } = input;
  const sidebarEl = document.querySelector<HTMLElement>('[data-testid="sidebar"]');
  const initialSidebarRight = sidebarEl?.getBoundingClientRect().right ?? 0;
  const existingEntry = getSurfaceEntry(surfaceWindowStore.get(), tabSurface(tabId));
  const floatingSize = existingEntry
    ? { width: existingEntry.floating.width, height: existingEntry.floating.height }
    : undefined;

  let lastPoint: SnapPointer | null = null;
  let active = true;

  setState({
    active: true,
    tabId,
    workspaceId,
    detachedFromSidebar: false,
    overComposer: false,
    snap: NO_SNAP,
    floatingRect: null,
  });

  const evaluate = (point: SnapPointer) => {
    if (!active) return;
    lastPoint = point;
    const sidebarRight =
      document.querySelector<HTMLElement>('[data-testid="sidebar"]')?.getBoundingClientRect()
        .right ?? initialSidebarRight;
    if (sidebarRight <= 0) return;

    const editors = document.querySelectorAll<HTMLTextAreaElement>(
      'textarea[data-testid="chat-composer"]',
    );
    const overComposer = Boolean(composerMentionDropTarget(point, editors));
    const shellRect = surfaceDragOverlayStore.getShellBounds();
    const storeSnap = surfaceWindowStore.get();
    const resolved = resolveTabSidebarDragOut({
      pointer: point,
      sidebarRight,
      shellRect,
      viewport: currentViewport(),
      overComposer,
      dock: {
        splitWidth: storeSnap.splitWidth,
        dockedCount: storeSnap.dockedRightOrder.length,
        dockedRatios: storeSnap.dockedRightRatios,
      },
      floatingSize,
    });

    if (resolved.stage === "sidebar") {
      surfaceDragOverlayStore.clear();
      if (currentState.detachedFromSidebar || currentState.overComposer) {
        setState({
          active: true,
          tabId,
          workspaceId,
          detachedFromSidebar: false,
          overComposer: false,
          snap: NO_SNAP,
          floatingRect: null,
        });
      }
      return;
    }

    if (resolved.stage === "composer") {
      surfaceDragOverlayStore.clear();
      setState({
        active: true,
        tabId,
        workspaceId,
        detachedFromSidebar: true,
        overComposer: true,
        snap: NO_SNAP,
        floatingRect: null,
      });
      return;
    }

    surfaceDragOverlayStore.setSnap(resolved.snap, true);
    setState({
      active: true,
      tabId,
      workspaceId,
      detachedFromSidebar: true,
      overComposer: false,
      snap: resolved.snap,
      floatingRect: resolved.floatingRect,
    });
  };

  const onMouseMove = (event: MouseEvent) => {
    evaluate({ x: event.clientX, y: event.clientY });
  };
  const onPointerMove = (event: PointerEvent) => {
    evaluate({ x: event.clientX, y: event.clientY });
  };
  const onTouchMove = (event: TouchEvent) => {
    const item = event.touches[0] ?? event.changedTouches[0];
    if (item) evaluate({ x: item.clientX, y: item.clientY });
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
      if (lastPoint) evaluate(lastPoint);
      const snapshot = currentState;
      detachListeners();
      tabSidebarDragOutStore.clear();

      if (!commit || !snapshot.detachedFromSidebar || snapshot.overComposer || !snapshot.floatingRect) {
        return false;
      }

      const surface = tabSurface(tabId);
      const vp = currentViewport();
      const shellRect = surfaceDragOverlayStore.getShellBounds();
      if (snapshot.snap.kind === "dock-right") {
        surfaceWindowStore.dockSurfaceRight(surface, workspaceId, snapshot.snap.position, vp);
      } else if (snapshot.snap.kind === "stick") {
        surfaceWindowStore.stickFloatingSurface(
          surface,
          workspaceId,
          snapshot.snap.rect,
          snapshot.snap.anchor,
          vp,
          shellRect,
        );
      } else {
        surfaceWindowStore.setSurfaceMode(surface, workspaceId, "floating", vp);
        surfaceWindowStore.updateSurfaceFloatingRect(surface, snapshot.floatingRect, vp, {
          persist: true,
          edgeAnchor: null,
          shellRect,
        });
        surfaceWindowStore.persistLayout();
      }
      tabSurfaceFocusStore.requestFocus(tabId);
      return true;
    },
    cancel(): void {
      detachListeners();
      tabSidebarDragOutStore.clear();
    },
  };
}
