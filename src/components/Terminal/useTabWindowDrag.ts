import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import {
  clampFloatingRectForAnchor,
  DEFAULT_VIEWPORT,
  RIGHT_DOCK_SNAP_EDGE_PX,
  type DockZone,
  type FloatingSurfaceRect,
  type FloatingWindowState,
  type ShellBounds,
  type StickyEdgeAnchor,
  type SurfaceWindowMode,
  type ViewportSize,
  getSurfaceEntry,
  tabSurface,
} from "../Apps/surfaceWindowModel";
import {
  UNSNAP_DRAG_THRESHOLD_PX,
  computeUnsnapFloatingRect,
  resolveEdgeSnap,
  type DockSnapContext,
  type EdgeSnapResult,
} from "../Apps/workspaceAppEdgeSnapModel";
import { surfaceWindowStore } from "../Apps/workspaceAppWindowStore";
import { commitSplitDrop, dragSplits } from "../Apps/splitDropActions";

const KEYBOARD_STEP_PX = 24;
const NO_SNAP: EdgeSnapResult = { kind: "none" };
const INTERACTIVE_HEADER_SELECTOR =
  "button, input, textarea, select, a, [role='menu'], [role='menuitem'], [role='tab'], [role='tablist'], form";

function currentViewport(): ViewportSize {
  if (typeof window === "undefined") return DEFAULT_VIEWPORT;
  return {
    width: window.innerWidth || DEFAULT_VIEWPORT.width,
    height: window.innerHeight || DEFAULT_VIEWPORT.height,
  };
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest(INTERACTIVE_HEADER_SELECTOR));
}

export interface UseTabWindowDragOptions {
  tabId: string;
  workspaceId: string;
  mode: SurfaceWindowMode;
  floating: FloatingWindowState;
  surfaceNodeRef: RefObject<HTMLDivElement | null>;
  getShellBounds: () => ShellBounds;
  getLiveDockContext: (movingKey: string) => DockSnapContext;
  onDockToZone: (zone: DockZone, insertIndex?: number) => void;
  onStickFloating: (rect: FloatingSurfaceRect, anchor: StickyEdgeAnchor) => void;
  onBringToFront: () => void;
  onSnapPreviewChange: (snap: EdgeSnapResult) => void;
  onInteractionChange: (active: boolean) => void;
}

export function useTabWindowDrag({
  tabId,
  workspaceId,
  mode,
  floating,
  surfaceNodeRef,
  getShellBounds,
  getLiveDockContext,
  onDockToZone,
  onStickFloating,
  onBringToFront,
  onSnapPreviewChange,
  onInteractionChange,
}: UseTabWindowDragOptions) {
  const [dragging, setDragging] = useState(false);
  const cleanupRef = useRef<(() => void) | null>(null);
  const getShellBoundsRef = useRef(getShellBounds);
  getShellBoundsRef.current = getShellBounds;
  const getLiveDockContextRef = useRef(getLiveDockContext);
  getLiveDockContextRef.current = getLiveDockContext;

  useEffect(() => {
    return () => {
      cleanupRef.current?.();
      cleanupRef.current = null;
    };
  }, []);

  const readLiveDockContext = useCallback((): DockSnapContext => {
    return getLiveDockContextRef.current(`tab:${tabId}`);
  }, [tabId]);

  const handleHeaderPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (
        (mode !== "floating" && mode !== "docked") ||
        event.button !== 0 ||
        isInteractiveTarget(event.target)
      ) {
        return;
      }

      cleanupRef.current?.();
      cleanupRef.current = null;

      const surface = tabSurface(tabId);
      const startX = event.clientX;
      const startY = event.clientY;
      const startFloatingW = floating.width;
      const startFloatingH = floating.height;
      const headerEl = event.currentTarget;
      const pointerId = event.pointerId;
      const matchesPointer = (ev: PointerEvent) =>
        pointerId === undefined || ev.pointerId === undefined || ev.pointerId === pointerId;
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

      let cachedVp = currentViewport();
      let cachedShellRect = getShellBoundsRef.current();
      const refreshGeometry = () => {
        cachedVp = currentViewport();
        cachedShellRect = getShellBoundsRef.current();
      };

      let baseX = floating.x;
      let baseY = floating.y;
      const applyDragTransform = (dx: number, dy: number) => {
        const node = surfaceNodeRef.current;
        if (!node) return;
        node.style.willChange = "transform";
        node.style.transform = dx === 0 && dy === 0 ? "" : `translate3d(${dx}px, ${dy}px, 0)`;
      };
      const clearDragTransform = () => {
        const node = surfaceNodeRef.current;
        if (!node) return;
        node.style.transform = "";
        node.style.willChange = "";
      };

      const startsFloating = mode === "floating";
      const surfaceBounds = startsFloating ? null : surfaceNodeRef.current?.getBoundingClientRect();
      const grabRelativeX =
        surfaceBounds && surfaceBounds.width > 0
          ? Math.max(0, Math.min(1, (startX - surfaceBounds.left) / surfaceBounds.width))
          : 0.5;
      const grabOffsetY = surfaceBounds ? Math.max(0, startY - surfaceBounds.top) : 16;

      let unsnapped = startsFloating;
      let hasExitedRightDockZone =
        mode !== "docked" ||
        startX < cachedShellRect.left + cachedShellRect.width - RIGHT_DOCK_SNAP_EDGE_PX;
      let interactionActive = false;
      let activeSnap: EdgeSnapResult = NO_SNAP;
      let lastRect: FloatingSurfaceRect = {
        x: floating.x,
        y: floating.y,
        width: startFloatingW,
        height: startFloatingH,
      };

      const beginInteraction = () => {
        if (interactionActive) return;
        interactionActive = true;
        onInteractionChange(true);
      };
      const endInteraction = () => {
        if (!interactionActive) return;
        interactionActive = false;
        onInteractionChange(false);
      };

      const computeRectAt = (pointX: number, pointY: number, shellRect: ShellBounds): FloatingSurfaceRect => {
        if (startsFloating) {
          return {
            x: floating.x + (pointX - startX),
            y: floating.y + (pointY - startY),
            width: startFloatingW,
            height: startFloatingH,
          };
        }
        return computeUnsnapFloatingRect(
          { x: pointX, y: pointY },
          grabRelativeX,
          grabOffsetY,
          { width: startFloatingW, height: startFloatingH },
          shellRect,
        );
      };

      event.preventDefault();
      acquireCapture();
      beginInteraction();
      if (startsFloating) {
        onBringToFront();
        setDragging(true);
      }

      const detachListeners = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        window.removeEventListener("blur", onAbort);
        window.removeEventListener("resize", refreshGeometry);
        headerEl.removeEventListener("lostpointercapture", onLostCapture);
        releaseCapture();
        cleanupRef.current = null;
      };

      const onMove = (moveEvent: PointerEvent) => {
        if (!matchesPointer(moveEvent)) return;
        if (moveEvent.isTrusted && moveEvent.pointerType === "mouse" && (moveEvent.buttons & 1) === 0) {
          finish(moveEvent, true);
          return;
        }
        const vp = cachedVp;
        const shellRect = cachedShellRect;

        if (!unsnapped) {
          if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < UNSNAP_DRAG_THRESHOLD_PX) {
            return;
          }
          unsnapped = true;
          const nextRect = computeRectAt(moveEvent.clientX, moveEvent.clientY, shellRect);
          surfaceWindowStore.unsnapDockedSurfaceToFloating(surface, workspaceId, nextRect, vp, {
            persist: false,
          });
          const stored = getSurfaceEntry(surfaceWindowStore.get(), surface)?.floating ?? nextRect;
          baseX = stored.x;
          baseY = stored.y;
          lastRect = { x: stored.x, y: stored.y, width: stored.width, height: stored.height };
          setDragging(true);
        } else {
          const nextRect = computeRectAt(moveEvent.clientX, moveEvent.clientY, shellRect);
          const liveRect = clampFloatingRectForAnchor(nextRect, null, vp, shellRect);
          lastRect = liveRect;
          applyDragTransform(liveRect.x - baseX, liveRect.y - baseY);
        }

        const hadExitedRightDockZone = hasExitedRightDockZone;
        if (
          !hasExitedRightDockZone &&
          moveEvent.clientX < shellRect.left + shellRect.width - RIGHT_DOCK_SNAP_EDGE_PX
        ) {
          hasExitedRightDockZone = true;
        }
        const snap = resolveEdgeSnap({
          pointer: { x: moveEvent.clientX, y: moveEvent.clientY },
          windowRect: lastRect,
          shellRect,
          dock: readLiveDockContext(),
          source: "floating",
          activeSnap: hadExitedRightDockZone ? activeSnap : NO_SNAP,
          split: dragSplits(startsFloating, moveEvent.shiftKey),
        });
        activeSnap = snap;
        onSnapPreviewChange(snap);
      };

      const finish = (endEvent: PointerEvent, commitSnap: boolean) => {
        if (!matchesPointer(endEvent)) return;
        const priorSnap = activeSnap;
        activeSnap = NO_SNAP;
        detachListeners();
        if (!unsnapped) {
          endInteraction();
          return;
        }

        clearDragTransform();
        setDragging(false);
        endInteraction();
        onSnapPreviewChange(NO_SNAP);

        const vp = cachedVp;
        const shellRect = cachedShellRect;
        const finalRect = computeRectAt(endEvent.clientX, endEvent.clientY, shellRect);
        const liveRect = clampFloatingRectForAnchor(finalRect, null, vp, shellRect) ?? lastRect;
        const hadExitedRightDockZone = hasExitedRightDockZone;
        if (
          !hasExitedRightDockZone &&
          endEvent.clientX < shellRect.left + shellRect.width - RIGHT_DOCK_SNAP_EDGE_PX
        ) {
          hasExitedRightDockZone = true;
        }
        const snap = commitSnap
          ? resolveEdgeSnap({
              pointer: { x: endEvent.clientX, y: endEvent.clientY },
              windowRect: liveRect,
              shellRect,
              dock: readLiveDockContext(),
              source: "floating",
              activeSnap: hadExitedRightDockZone ? priorSnap : NO_SNAP,
              split: dragSplits(startsFloating, endEvent.shiftKey),
            })
          : NO_SNAP;

        if (snap.kind === "split") {
          commitSplitDrop(surface, workspaceId, snap);
        } else if (snap.kind === "dock" && !snap.full) {
          onDockToZone(snap.zone, snap.insertIndex);
        } else if (snap.kind === "stick") {
          onStickFloating(snap.rect, snap.anchor);
        } else {
          surfaceWindowStore.updateSurfaceFloatingRect(surface, finalRect, vp, {
            persist: true,
            edgeAnchor: null,
            shellRect,
          });
          surfaceWindowStore.persistLayout();
        }
      };

      const onUp = (upEvent: PointerEvent) => finish(upEvent, true);
      const onCancel = (cancelEvent: PointerEvent) => finish(cancelEvent, false);
      const onAbort = () => {
        activeSnap = NO_SNAP;
        detachListeners();
        clearDragTransform();
        endInteraction();
        if (unsnapped) {
          setDragging(false);
          onSnapPreviewChange(NO_SNAP);
        }
      };
      const onLostCapture = (captureEvent: PointerEvent) => {
        if (!matchesPointer(captureEvent)) return;
        if ((captureEvent.buttons & 1) !== 0) return;
        onAbort();
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
      window.addEventListener("blur", onAbort);
      window.addEventListener("resize", refreshGeometry);
      headerEl.addEventListener("lostpointercapture", onLostCapture);
      cleanupRef.current = onAbort;
    },
    [
      floating.height,
      floating.width,
      floating.x,
      floating.y,
      mode,
      onBringToFront,
      onDockToZone,
      onInteractionChange,
      onSnapPreviewChange,
      onStickFloating,
      readLiveDockContext,
      surfaceNodeRef,
      tabId,
      workspaceId,
    ],
  );

  const handleResizePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (mode !== "floating" || event.button !== 0) return;
      cleanupRef.current?.();
      cleanupRef.current = null;
      event.preventDefault();
      event.stopPropagation();
      onBringToFront();

      const handleEl = event.currentTarget;
      const pointerId = event.pointerId;
      const matchesPointer = (ev: PointerEvent) =>
        pointerId === undefined || ev.pointerId === undefined || ev.pointerId === pointerId;
      try {
        handleEl.setPointerCapture?.(pointerId);
      } catch {
        // Ignore synthetic pointer events in tests.
      }

      const surface = tabSurface(tabId);
      const startX = event.clientX;
      const startY = event.clientY;
      const originX = floating.x;
      const originY = floating.y;
      const originW = floating.width;
      const originH = floating.height;
      let cachedVp = currentViewport();
      let cachedShellRect = getShellBoundsRef.current();
      const refreshGeometry = () => {
        cachedVp = currentViewport();
        cachedShellRect = getShellBoundsRef.current();
      };

      onInteractionChange(true);

      const onMove = (moveEvent: PointerEvent) => {
        if (!matchesPointer(moveEvent)) return;
        if (moveEvent.isTrusted && moveEvent.pointerType === "mouse" && (moveEvent.buttons & 1) === 0) {
          finish();
          return;
        }
        surfaceWindowStore.updateSurfaceFloatingRect(
          surface,
          {
            x: originX,
            y: originY,
            width: originW + (moveEvent.clientX - startX),
            height: originH + (moveEvent.clientY - startY),
          },
          cachedVp,
          { persist: false, shellRect: cachedShellRect },
        );
      };

      const finish = (endEvent?: PointerEvent) => {
        if (endEvent && !matchesPointer(endEvent)) return;
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        window.removeEventListener("resize", refreshGeometry);
        try {
          if (handleEl.hasPointerCapture?.(pointerId)) {
            handleEl.releasePointerCapture?.(pointerId);
          }
        } catch {
          // Ignore synthetic pointer events in tests.
        }
        cleanupRef.current = null;
        onInteractionChange(false);
        surfaceWindowStore.persistLayout();
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
      window.addEventListener("resize", refreshGeometry);
      cleanupRef.current = () => finish();
    },
    [
      floating.height,
      floating.width,
      floating.x,
      floating.y,
      mode,
      onBringToFront,
      onInteractionChange,
      tabId,
    ],
  );

  const handleResizeKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>) => {
      if (mode !== "floating") return;
      let dw = 0;
      let dh = 0;
      if (event.key === "ArrowRight") dw = KEYBOARD_STEP_PX;
      else if (event.key === "ArrowLeft") dw = -KEYBOARD_STEP_PX;
      else if (event.key === "ArrowDown") dh = KEYBOARD_STEP_PX;
      else if (event.key === "ArrowUp") dh = -KEYBOARD_STEP_PX;
      else return;
      event.preventDefault();
      surfaceWindowStore.updateSurfaceFloatingRect(
        tabSurface(tabId),
        {
          x: floating.x,
          y: floating.y,
          width: floating.width + dw,
          height: floating.height + dh,
        },
        currentViewport(),
        { persist: true, shellRect: getShellBoundsRef.current() },
      );
    },
    [floating.height, floating.width, floating.x, floating.y, mode, tabId],
  );

  return {
    dragging,
    handleHeaderPointerDown,
    handleResizePointerDown,
    handleResizeKeyDown,
  };
}
