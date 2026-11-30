import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import {
  bindWorkspaceApp,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
} from "../../lib/workspaceApps";
import { isLiveTranscriptApp } from "../Terminal/liveTranscriptBridge";
import { saveRememberedLiveTranscriptRect } from "../Terminal/liveTranscriptWindowModel";
import { detachedAppDragStore } from "./detachedAppDragStore";
import { pointerScreenPoint, readMainWindowScreenMetrics } from "./mainWindowMetrics";
import { markAppCardArrival } from "./useAppCardDropAnimation";
import { inWindowAppDragCardStore } from "./WorkspaceAppDragCardOverlay";
import {
  computeTearOffDetachedBounds,
  computeUnsnapFloatingRect,
  resolveEdgeSnap,
  resolveTearOffDecision,
  UNSNAP_DRAG_THRESHOLD_PX,
  type DockSnapContext,
  type EdgeSnapResult,
  type ShellBounds,
  type SnapPointer,
  type StickyEdgeAnchor,
} from "./workspaceAppEdgeSnapModel";
import { isNativeDesktopAppWindowsSupported } from "./workspaceAppNativeWindows";
import {
  DEFAULT_VIEWPORT,
  FLOATING_VIEWPORT_MARGIN,
  type DockRightPosition,
  type FloatingAppRect,
  type FloatingWindowState,
  type ViewportSize,
  type WorkspaceAppWindowMode,
} from "./workspaceAppWindowModel";
import { workspaceAppWindowStore } from "./workspaceAppWindowStore";

const NO_SNAP: EdgeSnapResult = { kind: "none" };
const INTERACTIVE_TARGET_SELECTOR = "button, input, textarea, select, a, [role='menu'], form";

function currentViewport(): ViewportSize {
  if (typeof window === "undefined") return DEFAULT_VIEWPORT;
  return {
    width: window.innerWidth || DEFAULT_VIEWPORT.width,
    height: window.innerHeight || DEFAULT_VIEWPORT.height,
  };
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest(INTERACTIVE_TARGET_SELECTOR));
}

function clampRectInsideShell(rect: FloatingAppRect, shellRect: ShellBounds): FloatingAppRect {
  const minX = Math.round(shellRect.left + FLOATING_VIEWPORT_MARGIN);
  const maxX = Math.max(minX, Math.round(shellRect.left + shellRect.width - rect.width - FLOATING_VIEWPORT_MARGIN));
  const minY = Math.round(shellRect.top + FLOATING_VIEWPORT_MARGIN);
  const maxY = Math.max(minY, Math.round(shellRect.top + shellRect.height - rect.height - FLOATING_VIEWPORT_MARGIN));
  const x = rect.x < shellRect.left ? Math.min(maxX, minX) : Math.max(Math.round(shellRect.left), Math.min(maxX, Math.round(rect.x)));
  const y = Math.max(Math.round(shellRect.top), Math.min(maxY, Math.round(rect.y)));
  return { ...rect, x, y };
}

export interface UseWorkspaceAppHeaderDragOptions {
  app: ActiveAppInstance;
  mode: WorkspaceAppWindowMode;
  floating: FloatingWindowState;
  edgeAnchor: StickyEdgeAnchor | null;
  surfaceNodeRef: RefObject<HTMLDivElement | null>;
  getShellBounds: () => ShellBounds;
  onBringToFront: (appId: string) => void;
  onDockRight: (app: ActiveAppInstance, position?: DockRightPosition) => void;
  onStickFloating: (app: ActiveAppInstance, rect: FloatingAppRect, anchor: StickyEdgeAnchor) => void;
  onTearOffToDetached: (app: ActiveAppInstance, bounds: FloatingAppRect) => void;
  onSnapPreviewChange: (snap: EdgeSnapResult) => void;
  onInteractionChange: (active: boolean) => void;
}

export interface WorkspaceAppHeaderDragState {
  dragging: boolean;
  tearOffArmed: boolean;
  morphingToCard: boolean;
  morphRestoring: boolean;
  clearMorphRestoring: () => void;
  handleHeaderPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
}

export function useWorkspaceAppHeaderDrag({
  app,
  mode,
  floating,
  edgeAnchor,
  surfaceNodeRef,
  getShellBounds,
  onBringToFront,
  onDockRight,
  onStickFloating,
  onTearOffToDetached,
  onSnapPreviewChange,
  onInteractionChange,
}: UseWorkspaceAppHeaderDragOptions): WorkspaceAppHeaderDragState {
  const [dragging, setDragging] = useState(false);
  const [tearOffArmed, setTearOffArmed] = useState(false);
  const [morphingToCard, setMorphingToCard] = useState(false);
  const [morphRestoring, setMorphRestoring] = useState(false);

  const cleanupRef = useRef<(() => void) | null>(null);
  const appRef = useRef(app);
  appRef.current = app;
  const getShellBoundsRef = useRef(getShellBounds);
  getShellBoundsRef.current = getShellBounds;

  const clearMorphRestoring = useCallback(() => {
    setMorphRestoring(false);
  }, []);

  useEffect(() => {
    return () => {
      cleanupRef.current?.();
      cleanupRef.current = null;
    };
  }, []);

  const readLiveDockContext = useCallback((): DockSnapContext => {
    const snap = workspaceAppWindowStore.get();
    return {
      splitWidth: snap.splitWidth,
      dockedCount: snap.dockedRightOrder.length,
      dockedRatios: snap.dockedRightRatios,
    };
  }, []);

  const handleHeaderPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (
        (mode !== "floating" && mode !== "docked" && mode !== "full") ||
        event.button !== 0 ||
        isInteractiveTarget(event.target)
      ) {
        return;
      }

      const startX = event.clientX;
      const startY = event.clientY;
      const startScreen = pointerScreenPoint(event);
      const startFloatingW = floating.width;
      const startFloatingH = floating.height;
      const preDragFloatingRect: FloatingAppRect = {
        x: floating.x,
        y: floating.y,
        width: startFloatingW,
        height: startFloatingH,
      };
      const preDragEdgeAnchor = mode === "floating" ? edgeAnchor : null;
      const headerEl = event.currentTarget;
      const pointerId = event.pointerId;
      const startsFloating = mode === "floating";

      const surfaceBounds = surfaceNodeRef.current?.getBoundingClientRect();
      const grabRelativeX =
        surfaceBounds && surfaceBounds.width > 0
          ? Math.max(0, Math.min(1, (startX - surfaceBounds.left) / surfaceBounds.width))
          : 0.5;
      const grabOffsetX = startsFloating
        ? Math.max(0, Math.min(startFloatingW, startX - floating.x))
        : grabRelativeX * startFloatingW;
      const grabOffsetY = startsFloating
        ? Math.max(0, startY - floating.y)
        : surfaceBounds
          ? Math.max(0, startY - surfaceBounds.top)
          : 16;

      const releaseCapture = () => {
        try {
          if (headerEl.hasPointerCapture?.(pointerId)) {
            headerEl.releasePointerCapture?.(pointerId);
          }
        } catch {
          // Ignore synthetic pointer events in tests.
        }
      };
      const acquireCapture = () => {
        try {
          headerEl.setPointerCapture?.(pointerId);
        } catch {
          // Ignore synthetic pointer events in tests.
        }
      };

      let unsnapped = startsFloating;
      let tornOff = false;
      let armed = false;
      let cardActive = false;
      let prevPointer: SnapPointer = { x: startX, y: startY };
      let prevPointerScreen: SnapPointer = startScreen;
      let lastRect: FloatingAppRect = { ...preDragFloatingRect };

      const computeRectAt = (point: SnapPointer, shellRect: ShellBounds): FloatingAppRect => {
        if (startsFloating) {
          return {
            x: preDragFloatingRect.x + (point.x - startX),
            y: preDragFloatingRect.y + (point.y - startY),
            width: startFloatingW,
            height: startFloatingH,
          };
        }
        return computeUnsnapFloatingRect(
          point,
          grabRelativeX,
          grabOffsetY,
          { width: startFloatingW, height: startFloatingH },
          shellRect,
        );
      };

      const resetVisualDragState = () => {
        armed = false;
        cardActive = false;
        setDragging(false);
        setTearOffArmed(false);
        setMorphingToCard(false);
        onInteractionChange(false);
        onSnapPreviewChange(NO_SNAP);
        detachedAppDragStore.cancelDrag();
      };

      const tearOffNow = (ev: PointerEvent) => {
        tornOff = true;
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        releaseCapture();
        cleanupRef.current = null;
        inWindowAppDragCardStore.clear();
        resetVisualDragState();
        onTearOffToDetached(
          appRef.current,
          computeTearOffDetachedBounds({
            pointerScreen: pointerScreenPoint(ev),
            grabOffsetX,
            grabOffsetY,
            floatingSize: { width: startFloatingW, height: startFloatingH },
          }),
        );
      };

      if (startsFloating) {
        event.preventDefault();
        acquireCapture();
        onBringToFront(app.app_id);
        setMorphRestoring(false);
        setDragging(true);
        onInteractionChange(true);
      }

      const onMove = (moveEvent: PointerEvent) => {
        if (tornOff) return;
        const point: SnapPointer = { x: moveEvent.clientX, y: moveEvent.clientY };
        const screenPoint = pointerScreenPoint(moveEvent);
        const vp = currentViewport();
        const shellRect = getShellBoundsRef.current();

        if (!unsnapped) {
          if (Math.hypot(point.x - startX, point.y - startY) < UNSNAP_DRAG_THRESHOLD_PX) return;
          unsnapped = true;
          acquireCapture();
          try {
            window.getSelection?.()?.removeAllRanges();
          } catch {
            // Ignore selection errors in tests.
          }
          setMorphRestoring(false);
          const nextRect = computeRectAt(point, shellRect);
          lastRect = nextRect;
          workspaceAppWindowStore.unsnapDockedToFloating(
            app.app_id,
            app.workspace_id,
            nextRect,
            vp,
            { persist: false },
          );
          if (mode === "full") {
            workspaceAppsSelectionStore.closeApp(app.app_id);
          }
          setDragging(true);
          onInteractionChange(true);
        }

        const tearOff = resolveTearOffDecision({
          pointer: point,
          prevPointer,
          pointerScreen: screenPoint,
          prevPointerScreen,
          viewport: vp,
          nativeWindowsSupported: isNativeDesktopAppWindowsSupported(),
          surfaceKind: "app",
          windowMetrics: readMainWindowScreenMetrics(),
          wasArmed: armed,
        });
        prevPointer = point;
        prevPointerScreen = screenPoint;

        if (tearOff.kind === "immediate") {
          tearOffNow(moveEvent);
          return;
        }

        if (tearOff.kind === "armed") {
          if (!armed) {
            armed = true;
            setTearOffArmed(true);
          }
          onSnapPreviewChange(NO_SNAP);
          detachedAppDragStore.cancelDrag();
          if (cardActive) {
            inWindowAppDragCardStore.show(appRef.current, point, true);
          } else {
            const nextRect = computeRectAt(point, shellRect);
            lastRect = nextRect;
            workspaceAppWindowStore.updateFloatingRect(app.app_id, nextRect, vp, {
              persist: false,
              edgeAnchor: null,
              shellRect,
            });
          }
          return;
        }

        if (armed) {
          armed = false;
          setTearOffArmed(false);
        }

        const peekHit = detachedAppDragStore.peekOwnerHit(appRef.current, point.x, point.y, {
          allowSameScope: false,
        });
        const inSidebar = point.x < shellRect.left || peekHit !== null;

        if (inSidebar) {
          detachedAppDragStore.updateDragMove(appRef.current, point.x, point.y, {
            allowSameScope: false,
          });
          onSnapPreviewChange(NO_SNAP);
          if (!cardActive) {
            cardActive = true;
            setMorphingToCard(true);
          }
          inWindowAppDragCardStore.show(appRef.current, point, false);
          return;
        }

        if (cardActive) {
          cardActive = false;
          setMorphingToCard(false);
          detachedAppDragStore.cancelDrag();
          inWindowAppDragCardStore.hide();
        }

        const nextRect = computeRectAt(point, shellRect);
        lastRect = nextRect;
        workspaceAppWindowStore.updateFloatingRect(app.app_id, nextRect, vp, {
          persist: false,
          edgeAnchor: null,
          shellRect,
        });
        const liveRect = workspaceAppWindowStore.get().entries[app.app_id]?.floating ?? nextRect;
        const snap = resolveEdgeSnap({
          pointer: point,
          windowRect: liveRect,
          shellRect,
          dock: readLiveDockContext(),
          source: "floating",
        });
        onSnapPreviewChange(snap);
      };

      const restoreFloatingAfterSidebar = (vp: ViewportSize, shellRect: ShellBounds) => {
        const safeRect = clampRectInsideShell(preDragFloatingRect, shellRect);
        workspaceAppWindowStore.updateFloatingRect(app.app_id, safeRect, vp, {
          persist: true,
          edgeAnchor: preDragEdgeAnchor,
          shellRect,
        });
        workspaceAppWindowStore.persistLayout();
        setMorphRestoring(true);
      };

      const finish = (endEvent: PointerEvent, commit: boolean) => {
        if (tornOff) return;
        const point: SnapPointer = { x: endEvent.clientX, y: endEvent.clientY };
        const screenPoint = pointerScreenPoint(endEvent);
        const vp = currentViewport();
        const shellRect = getShellBoundsRef.current();

        if (unsnapped && commit) {
          const tearOff = resolveTearOffDecision({
            pointer: point,
            prevPointer,
            pointerScreen: screenPoint,
            prevPointerScreen,
            viewport: vp,
            nativeWindowsSupported: isNativeDesktopAppWindowsSupported(),
            surfaceKind: "app",
            windowMetrics: readMainWindowScreenMetrics(),
            wasArmed: armed,
          });
          if (tearOff.kind === "immediate" || tearOff.kind === "armed") {
            tearOffNow(endEvent);
            return;
          }
        }

        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        releaseCapture();
        cleanupRef.current = null;

        if (!unsnapped) return;

        const wasCardActive = cardActive;
        const ownerHit =
          commit && (wasCardActive || point.x < shellRect.left)
            ? detachedAppDragStore.finishDrag(appRef.current, point.x, point.y, {
                allowSameScope: false,
              })
            : (detachedAppDragStore.cancelDrag(), null);

        resetVisualDragState();

        if (ownerHit) {
          inWindowAppDragCardStore.dropInto(ownerHit.rect);
          restoreFloatingAfterSidebar(vp, shellRect);
          const targetApp = appRef.current;
          const controllerTabId = ownerHit.scope.kind === "tab" ? ownerHit.scope.tab_id : null;
          void bindWorkspaceApp(targetApp.app_id, controllerTabId, ownerHit.scope)
            .then(() => {
              flushSync(() => {
                ownerHit.onDropCallback?.();
              });
              markAppCardArrival(targetApp.app_id);
            })
            .catch(() => {
              // Binding failed: window already restored safely to its pre-drag floating rect.
            });
          return;
        }

        if (wasCardActive || point.x < shellRect.left) {
          inWindowAppDragCardStore.hide();
          restoreFloatingAfterSidebar(vp, shellRect);
          return;
        }

        inWindowAppDragCardStore.clear();

        const finalRect = computeRectAt(point, shellRect);
        const liveRect =
          workspaceAppWindowStore.get().entries[app.app_id]?.floating ?? lastRect ?? finalRect;
        const snap = commit
          ? resolveEdgeSnap({
              pointer: point,
              windowRect: liveRect,
              shellRect,
              dock: readLiveDockContext(),
              source: "floating",
            })
          : NO_SNAP;

        if (snap.kind === "dock-right") {
          onDockRight(appRef.current, snap.position);
        } else if (snap.kind === "stick") {
          onStickFloating(appRef.current, snap.rect, snap.anchor);
        } else {
          workspaceAppWindowStore.updateFloatingRect(app.app_id, finalRect, vp, {
            persist: true,
            edgeAnchor: null,
            shellRect,
          });
          workspaceAppWindowStore.persistLayout();
          if (startsFloating && isLiveTranscriptApp(appRef.current)) {
            const saved = workspaceAppWindowStore.get().entries[app.app_id]?.floating ?? finalRect;
            saveRememberedLiveTranscriptRect(saved);
          }
        }
      };

      const onUp = (upEvent: PointerEvent) => finish(upEvent, true);
      const onCancel = (cancelEvent: PointerEvent) => finish(cancelEvent, false);

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
      cleanupRef.current = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        releaseCapture();
        inWindowAppDragCardStore.clear();
        if (unsnapped) {
          resetVisualDragState();
        }
      };
    },
    [
      app.app_id,
      app.workspace_id,
      edgeAnchor,
      floating.height,
      floating.width,
      floating.x,
      floating.y,
      mode,
      onBringToFront,
      onDockRight,
      onInteractionChange,
      onSnapPreviewChange,
      onStickFloating,
      onTearOffToDetached,
      readLiveDockContext,
      surfaceNodeRef,
    ],
  );

  return {
    dragging,
    tearOffArmed,
    morphingToCard,
    morphRestoring,
    clearMorphRestoring,
    handleHeaderPointerDown,
  };
}
