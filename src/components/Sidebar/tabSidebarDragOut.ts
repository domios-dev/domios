import { useSyncExternalStore } from "react";
import {
  surfaceDragOverlayStore,
  tabSurfaceFocusStore,
} from "../Apps/surfaceHostContext";
import { commitSplitDrop } from "../Apps/splitDropActions";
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

function updateState(next: TabSidebarDragOutState): void {
  const uiChanged =
    currentState.active !== next.active ||
    currentState.tabId !== next.tabId ||
    currentState.detachedFromSidebar !== next.detachedFromSidebar ||
    currentState.overComposer !== next.overComposer;
  currentState = next;
  if (uiChanged) emit();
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
      updateState(IDLE_STATE);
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

  let cachedSidebarRight = initialSidebarRight;
  let cachedShellRect = surfaceDragOverlayStore.getShellBounds();
  let cachedVp = currentViewport();
  const refreshGeometry = () => {
    cachedSidebarRight =
      document.querySelector<HTMLElement>('[data-testid="sidebar"]')?.getBoundingClientRect()
        .right ?? initialSidebarRight;
    cachedShellRect = surfaceDragOverlayStore.getShellBounds();
    cachedVp = currentViewport();
  };

  let active = true;
  let sawPointerMove = false;
  let shiftHeld = false;

  updateState({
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
    const sidebarRight = cachedSidebarRight;
    if (sidebarRight <= 0) return;

    const editors = document.querySelectorAll<HTMLTextAreaElement>(
      'textarea[data-testid="chat-composer"]',
    );
    const overComposer = Boolean(composerMentionDropTarget(point, editors));
    const shellRect = cachedShellRect;
    const resolved = resolveTabSidebarDragOut({
      pointer: point,
      sidebarRight,
      shellRect,
      viewport: cachedVp,
      overComposer,
      dock: surfaceDragOverlayStore.getDockContext(`tab:${tabId}`),
      activeSnap: currentState.snap,
      floatingSize,
      split: !shiftHeld,
    });

    if (resolved.stage === "sidebar") {
      surfaceDragOverlayStore.clear();
      if (currentState.detachedFromSidebar || currentState.overComposer) {
        updateState({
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
      updateState({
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
    updateState({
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
    if (sawPointerMove) return;
    shiftHeld = event.shiftKey;
    evaluate({ x: event.clientX, y: event.clientY });
  };
  const onPointerMove = (event: PointerEvent) => {
    sawPointerMove = true;
    shiftHeld = event.shiftKey;
    evaluate({ x: event.clientX, y: event.clientY });
  };
  const onTouchMove = (event: TouchEvent) => {
    const item = event.touches[0] ?? event.changedTouches[0];
    if (item) evaluate({ x: item.clientX, y: item.clientY });
  };

  document.addEventListener("mousemove", onMouseMove);
  document.addEventListener("pointermove", onPointerMove);
  document.addEventListener("touchmove", onTouchMove);
  window.addEventListener("resize", refreshGeometry);

  const detachListeners = () => {
    active = false;
    document.removeEventListener("mousemove", onMouseMove);
    document.removeEventListener("pointermove", onPointerMove);
    document.removeEventListener("touchmove", onTouchMove);
    window.removeEventListener("resize", refreshGeometry);
  };

  return {
    finish(commit: boolean): boolean {
      const snapshot = currentState;
      detachListeners();
      tabSidebarDragOutStore.clear();

      if (!commit || !snapshot.detachedFromSidebar || snapshot.overComposer || !snapshot.floatingRect) {
        return false;
      }

      const surface = tabSurface(tabId);
      const vp = cachedVp;
      const shellRect = cachedShellRect;
      if (snapshot.snap.kind === "split") {
        commitSplitDrop(surface, workspaceId, snapshot.snap);
        return true;
      }
      if (snapshot.snap.kind === "dock" && !snapshot.snap.full) {
        surfaceWindowStore.dockSurface(surface, workspaceId, snapshot.snap.zone, {
          index: snapshot.snap.insertIndex,
          viewport: vp,
        });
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
