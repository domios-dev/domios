import { useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { nativeBridge } from "../../lib/nativeBridge";
import {
  bindWorkspaceApp,
  resolveAppScope,
  sameAppScope,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
  type AppScope,
} from "../../lib/workspaceApps";
import type { SortableGroupData } from "../Sidebar/sidebarReorderModel";
import { appCardTarget, type AppCardSource } from "./appCardDropModel";
import { surfaceDragOverlayStore } from "./surfaceHostContext";
import { markAppCardArrival } from "./useAppCardDropAnimation";
import {
  DETACHED_OUTER_MARGIN_PX,
  resolveEdgeSnap,
  type EdgeSnapResult,
  type ShellBounds,
} from "./workspaceAppEdgeSnapModel";
import {
  closeWorkspaceAppWindow,
  markRememberedDetachedState,
  type DetachedAppWindowDragEvent,
} from "./workspaceAppNativeWindows";
import { detachedAppOwnerPeer } from "./detachedAppPeer";
import type { ViewportSize } from "./workspaceAppWindowModel";
import { workspaceAppWindowStore } from "./workspaceAppWindowStore";

export interface DetachedOwnerTargetRegistration {
  targetId: string;
  data: SortableGroupData;
  element: HTMLElement;
  onDropCallback?: () => void;
}

export interface DetachedOwnerDropHit {
  targetId: string;
  scope: AppScope;
  workspaceId: string | null;
  rect: RectLike;
  onDropCallback?: () => void;
}

export interface DetachedAppDragSnapshot {
  active: boolean;
  app: ActiveAppInstance | null;
  source: AppCardSource | null;
  overTargetId: string | null;
  overScope: AppScope | null;
  overWorkspaceId: string | null;
  allowSameScope: boolean;
}

const IDLE_SNAPSHOT: DetachedAppDragSnapshot = {
  active: false,
  app: null,
  source: null,
  overTargetId: null,
  overScope: null,
  overWorkspaceId: null,
  allowSameScope: true,
};

export interface RectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface PureOwnerCandidate {
  targetId: string;
  data: SortableGroupData;
  rect: RectLike;
  onDropCallback?: () => void;
}

export function detachedOwnerTarget(
  id: string,
  data: SortableGroupData | undefined,
  source?: AppCardSource,
): AppScope | undefined {
  // Detached OS windows may return to their own current owner while still honoring app scope constraints.
  return appCardTarget(id, data, source, { allowSameScope: true });
}

export function isPointerWithinMainWindow(
  pointer: { x: number; y: number },
  shellRect: ShellBounds,
): boolean {
  if (
    !Number.isFinite(pointer.x) ||
    !Number.isFinite(pointer.y) ||
    !Number.isFinite(shellRect.left) ||
    !Number.isFinite(shellRect.top) ||
    !Number.isFinite(shellRect.width) ||
    !Number.isFinite(shellRect.height) ||
    shellRect.width <= 0 ||
    shellRect.height <= 0
  ) {
    return false;
  }
  const mainRight = shellRect.left + shellRect.width;
  const mainBottom = shellRect.top + shellRect.height;
  return (
    pointer.x >= -DETACHED_OUTER_MARGIN_PX &&
    pointer.x <= mainRight + DETACHED_OUTER_MARGIN_PX &&
    pointer.y >= -DETACHED_OUTER_MARGIN_PX &&
    pointer.y <= mainBottom + DETACHED_OUTER_MARGIN_PX
  );
}

export function resolveDetachedOwnerHit(
  pointer: { x: number; y: number },
  source: AppCardSource,
  candidates: readonly PureOwnerCandidate[],
  options?: { allowSameScope?: boolean },
): DetachedOwnerDropHit | null {
  if (!Number.isFinite(pointer.x) || !Number.isFinite(pointer.y)) return null;
  const allowSameScope = options?.allowSameScope ?? true;
  let best: { hit: DetachedOwnerDropHit; area: number } | null = null;
  for (const candidate of candidates) {
    const { rect } = candidate;
    if (rect.width <= 0 || rect.height <= 0) continue;
    if (
      pointer.x < rect.left ||
      pointer.x > rect.left + rect.width ||
      pointer.y < rect.top ||
      pointer.y > rect.top + rect.height
    ) {
      continue;
    }
    const scope = allowSameScope
      ? detachedOwnerTarget(candidate.targetId, candidate.data, source)
      : appCardTarget(candidate.targetId, candidate.data, source);
    if (!scope) continue;
    const area = rect.width * rect.height;
    if (!best || area < best.area) {
      best = {
        area,
        hit: {
          targetId: candidate.targetId,
          scope,
          workspaceId: candidate.data.workspaceId ?? null,
          rect,
          onDropCallback: candidate.onDropCallback,
        },
      };
    }
  }
  return best?.hit ?? null;
}

let snapshot: DetachedAppDragSnapshot = IDLE_SNAPSHOT;
const listeners = new Set<() => void>();
const registeredTargets = new Map<string, DetachedOwnerTargetRegistration>();
let dragCacheDepth = 0;
let cachedCandidates: PureOwnerCandidate[] | null = null;
let cachedBounds: { left: number; top: number; right: number; bottom: number } | null = null;
let detachedCacheOpen = false;

function invalidateDragCache(): void {
  cachedCandidates = null;
  cachedBounds = null;
}

function attachCacheInvalidationListeners(): void {
  if (typeof window === "undefined") return;
  window.addEventListener("scroll", invalidateDragCache, true);
  window.addEventListener("resize", invalidateDragCache);
}

function detachCacheInvalidationListeners(): void {
  if (typeof window === "undefined") return;
  window.removeEventListener("scroll", invalidateDragCache, true);
  window.removeEventListener("resize", invalidateDragCache);
}

function emit(): void {
  for (const listener of listeners) listener();
}

function measureLiveCandidates(): {
  candidates: PureOwnerCandidate[];
  bounds: { left: number; top: number; right: number; bottom: number } | null;
} {
  const result: PureOwnerCandidate[] = [];
  let minLeft = Infinity;
  let minTop = Infinity;
  let maxRight = -Infinity;
  let maxBottom = -Infinity;
  for (const reg of registeredTargets.values()) {
    if (!reg.element.isConnected) continue;
    const rect = reg.element.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      if (rect.left < minLeft) minLeft = rect.left;
      if (rect.top < minTop) minTop = rect.top;
      if (rect.left + rect.width > maxRight) maxRight = rect.left + rect.width;
      if (rect.top + rect.height > maxBottom) maxBottom = rect.top + rect.height;
    }
    result.push({
      targetId: reg.targetId,
      data: reg.data,
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      onDropCallback: reg.onDropCallback,
    });
  }
  const bounds =
    minLeft <= maxRight && minTop <= maxBottom
      ? { left: minLeft, top: minTop, right: maxRight, bottom: maxBottom }
      : null;
  return { candidates: result, bounds };
}

function liveCandidates(): PureOwnerCandidate[] {
  if (dragCacheDepth > 0) {
    if (!cachedCandidates) {
      const measured = measureLiveCandidates();
      cachedCandidates = measured.candidates;
      cachedBounds = measured.bounds;
    }
    return cachedCandidates;
  }
  return measureLiveCandidates().candidates;
}

export const detachedAppDragStore = {
  get(): DetachedAppDragSnapshot {
    return snapshot;
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  beginDragCache(): void {
    dragCacheDepth += 1;
    if (dragCacheDepth === 1) {
      invalidateDragCache();
      attachCacheInvalidationListeners();
    }
  },
  endDragCache(): void {
    if (dragCacheDepth === 0) return;
    dragCacheDepth -= 1;
    if (dragCacheDepth === 0) {
      invalidateDragCache();
      detachCacheInvalidationListeners();
    }
  },
  isPointNearRegisteredTargets(cursorX: number, cursorY: number): boolean {
    if (registeredTargets.size === 0) return false;
    if (dragCacheDepth > 0) {
      if (!cachedCandidates) {
        const measured = measureLiveCandidates();
        cachedCandidates = measured.candidates;
        cachedBounds = measured.bounds;
      }
      if (!cachedBounds) return false;
      return (
        cursorX >= cachedBounds.left &&
        cursorX <= cachedBounds.right &&
        cursorY >= cachedBounds.top &&
        cursorY <= cachedBounds.bottom
      );
    }
    return true;
  },
  registerTarget(reg: DetachedOwnerTargetRegistration): () => void {
    registeredTargets.set(reg.targetId, reg);
    invalidateDragCache();
    return () => {
      if (registeredTargets.get(reg.targetId)?.element === reg.element) {
        registeredTargets.delete(reg.targetId);
        invalidateDragCache();
      }
    };
  },
  updateDragMove(
    app: ActiveAppInstance | null,
    cursorX: number,
    cursorY: number,
    options?: { allowSameScope?: boolean },
  ): DetachedOwnerDropHit | null {
    if (!app) {
      if (snapshot.active) {
        snapshot = IDLE_SNAPSHOT;
        emit();
      }
      return null;
    }
    const allowSameScope = options?.allowSameScope ?? true;
    const source: AppCardSource = { kind: "running", app };
    const hit = detachedAppDragStore.isPointNearRegisteredTargets(cursorX, cursorY)
      ? resolveDetachedOwnerHit({ x: cursorX, y: cursorY }, source, liveCandidates(), {
          allowSameScope,
        })
      : null;
    const nextOverTargetId = hit?.targetId ?? null;
    const nextOverWorkspaceId = hit?.workspaceId ?? null;
    const changed =
      !snapshot.active ||
      snapshot.app?.app_id !== app.app_id ||
      snapshot.overTargetId !== nextOverTargetId ||
      snapshot.allowSameScope !== allowSameScope;
    if (changed) {
      snapshot = {
        active: true,
        app,
        source,
        overTargetId: nextOverTargetId,
        overScope: hit?.scope ?? null,
        overWorkspaceId: nextOverWorkspaceId,
        allowSameScope,
      };
      emit();
    }
    return hit;
  },
  peekOwnerHit(
    app: ActiveAppInstance | null,
    cursorX: number,
    cursorY: number,
    options?: { allowSameScope?: boolean },
  ): DetachedOwnerDropHit | null {
    if (!app || !detachedAppDragStore.isPointNearRegisteredTargets(cursorX, cursorY)) return null;
    return resolveDetachedOwnerHit(
      { x: cursorX, y: cursorY },
      { kind: "running", app },
      liveCandidates(),
      options,
    );
  },
  finishDrag(
    app: ActiveAppInstance | null,
    cursorX: number,
    cursorY: number,
    options?: { allowSameScope?: boolean },
  ): DetachedOwnerDropHit | null {
    const hit =
      app && detachedAppDragStore.isPointNearRegisteredTargets(cursorX, cursorY)
        ? resolveDetachedOwnerHit(
            { x: cursorX, y: cursorY },
            { kind: "running", app },
            liveCandidates(),
            options,
          )
        : null;
    invalidateDragCache();
    if (snapshot.active) {
      snapshot = IDLE_SNAPSHOT;
      emit();
    }
    return hit;
  },
  cancelDrag(): void {
    invalidateDragCache();
    if (!snapshot.active) return;
    snapshot = IDLE_SNAPSHOT;
    emit();
  },
  reset(): void {
    registeredTargets.clear();
    dragCacheDepth = 0;
    detachedCacheOpen = false;
    clearActiveDetachedSnap();
    invalidateDragCache();
    detachCacheInvalidationListeners();
    snapshot = IDLE_SNAPSHOT;
    emit();
  },
};

export function useDetachedAppDrag(): DetachedAppDragSnapshot {
  return useSyncExternalStore(
    detachedAppDragStore.subscribe,
    detachedAppDragStore.get,
    () => IDLE_SNAPSHOT,
  );
}

const NO_SNAP: EdgeSnapResult = { kind: "none" };
let activeDetachedSnapAppId: string | null = null;
let activeDetachedSnap: EdgeSnapResult = NO_SNAP;

export function clearActiveDetachedSnap(): void {
  activeDetachedSnapAppId = null;
  activeDetachedSnap = NO_SNAP;
}

export function processDetachedWindowDragEvent(
  event: DetachedAppWindowDragEvent,
  deps: {
    findApp: (appId: string) => ActiveAppInstance | null;
    getShellBounds: () => ShellBounds;
    getViewport: () => ViewportSize;
    onDetachedDraggingChange: (active: boolean) => void;
    onSnapPreviewChange: (snap: EdgeSnapResult) => void;
    flushDetachedBounds: (appId: string) => void;
    onEnsureWorkspaceView?: () => void;
  },
): void {
  if (event.phase === "cancel") {
    clearActiveDetachedSnap();
    if (detachedCacheOpen) {
      detachedCacheOpen = false;
      detachedAppDragStore.endDragCache();
    }
    detachedAppDragStore.cancelDrag();
    deps.onDetachedDraggingChange(false);
    deps.onSnapPreviewChange(NO_SNAP);
    return;
  }

  const runningApp = deps.findApp(event.app_id);
  const shellRect = deps.getShellBounds();
  const current = workspaceAppWindowStore.get();
  const pointerOverMain =
    event.main_visible &&
    isPointerWithinMainWindow({ x: event.cursor_x, y: event.cursor_y }, shellRect);
  const priorSnap = activeDetachedSnapAppId === event.app_id ? activeDetachedSnap : NO_SNAP;

  if (event.phase === "move") {
    if (!detachedCacheOpen) {
      detachedCacheOpen = true;
      detachedAppDragStore.beginDragCache();
    }
    deps.onDetachedDraggingChange(pointerOverMain);
    const ownerHit = pointerOverMain
      ? detachedAppDragStore.updateDragMove(runningApp, event.cursor_x, event.cursor_y)
      : (detachedAppDragStore.cancelDrag(), null);
    if (ownerHit) {
      clearActiveDetachedSnap();
      deps.onSnapPreviewChange(NO_SNAP);
      return;
    }
    const snap = pointerOverMain
      ? resolveEdgeSnap({
          pointer: { x: event.cursor_x, y: event.cursor_y },
          windowRect: { x: event.x, y: event.y, width: event.width, height: event.height },
          shellRect,
          dock: surfaceDragOverlayStore.getDockContext(event.app_id),
          source: "detached",
          activeSnap: priorSnap,
        })
      : NO_SNAP;
    activeDetachedSnapAppId = snap.kind === "none" ? null : event.app_id;
    activeDetachedSnap = snap;
    deps.onSnapPreviewChange(snap);
    return;
  }

  // phase === "end"
  clearActiveDetachedSnap();
  const ownerHit = pointerOverMain
    ? detachedAppDragStore.finishDrag(runningApp, event.cursor_x, event.cursor_y)
    : (detachedAppDragStore.cancelDrag(), null);
  if (detachedCacheOpen) {
    detachedCacheOpen = false;
    detachedAppDragStore.endDragCache();
  }
  deps.onDetachedDraggingChange(false);
  deps.onSnapPreviewChange(NO_SNAP);

  if (ownerHit && runningApp) {
    const targetWsId =
      ownerHit.workspaceId ||
      runningApp.workspace_id ||
      current.entries[event.app_id]?.workspaceId ||
      "";
    const finishReturn = (resolvedWsId: string) => {
      deps.flushDetachedBounds(event.app_id);
      markRememberedDetachedState(event.app_id, false);
      flushSync(() => {
        ownerHit.onDropCallback?.();
        deps.onEnsureWorkspaceView?.();
        workspaceAppWindowStore.undockToTab(event.app_id, resolvedWsId, deps.getViewport());
        workspaceAppsSelectionStore.openApp(resolvedWsId, event.app_id, detachedAppOwnerPeer(event.app_id));
      });
      markAppCardArrival(event.app_id);
      void closeWorkspaceAppWindow(event.app_id);
      void nativeBridge.window?.show().catch(() => {});
      void nativeBridge.window?.focus().catch(() => {});
    };

    if (sameAppScope(resolveAppScope(runningApp), ownerHit.scope)) {
      finishReturn(targetWsId);
      return;
    }

    const controllerTabId = ownerHit.scope.kind === "tab" ? ownerHit.scope.tab_id : null;
    void bindWorkspaceApp(event.app_id, controllerTabId, ownerHit.scope, detachedAppOwnerPeer(event.app_id))
      .then((boundApp) => {
        finishReturn(boundApp.workspace_id || targetWsId);
      })
      .catch(() => {
        // Rebind failed: keep the detached window intact.
      });
    return;
  }

  const snap = pointerOverMain
    ? resolveEdgeSnap({
        pointer: { x: event.cursor_x, y: event.cursor_y },
        windowRect: { x: event.x, y: event.y, width: event.width, height: event.height },
        shellRect,
        dock: surfaceDragOverlayStore.getDockContext(event.app_id),
        source: "detached",
        activeSnap: priorSnap,
      })
    : NO_SNAP;
  if (snap.kind === "none" || snap.kind === "split") return;
  if (snap.kind === "dock" && snap.full) return;

  const wsId =
    runningApp?.workspace_id ?? current.entries[event.app_id]?.workspaceId ?? "";
  deps.flushDetachedBounds(event.app_id);
  markRememberedDetachedState(event.app_id, false);
  if (snap.kind === "dock") {
    deps.onEnsureWorkspaceView?.();
    workspaceAppWindowStore.dockApp(event.app_id, wsId, snap.zone, {
      index: snap.insertIndex,
      viewport: deps.getViewport(),
    });
  } else {
    workspaceAppWindowStore.stickFloating(
      event.app_id,
      wsId,
      snap.rect,
      snap.anchor,
      deps.getViewport(),
      shellRect,
    );
  }
  workspaceAppsSelectionStore.closeApp(event.app_id);
  void closeWorkspaceAppWindow(event.app_id);
  void nativeBridge.window?.show().catch(() => {});
  void nativeBridge.window?.focus().catch(() => {});
}
