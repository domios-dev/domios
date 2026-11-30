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
  DEFAULT_VIEWPORT,
  type DockRightPosition,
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
  onDockRight: (position?: DockRightPosition) => void;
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
  onDockRight,
  onStickFloating,
  onBringToFront,
  onSnapPreviewChange,
  onInteractionChange,
}: UseTabWindowDragOptions) {
  const [dragging, setDragging] = useState(false);
  const cleanupRef = useRef<(() => void) | null>(null);
  const getShellBoundsRef = useRef(getShellBounds);
  getShellBoundsRef.current = getShellBounds;

  useEffect(() => {
    return () => {
      cleanupRef.current?.();
      cleanupRef.current = null;
    };
  }, []);

  const readLiveDockContext = useCallback((): DockSnapContext => {
    const snap = surfaceWindowStore.get();
    return {
      splitWidth: snap.splitWidth,
      dockedCount: snap.dockedRightOrder.length,
      dockedRatios: snap.dockedRightRatios,
    };
  }, []);

  const handleHeaderPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (
        (mode !== "floating" && mode !== "docked") ||
        event.button !== 0 ||
        isInteractiveTarget(event.target)
      ) {
        return;
      }

      const surface = tabSurface(tabId);
      const startX = event.clientX;
      const startY = event.clientY;
      const startFloatingW = floating.width;
      const startFloatingH = floating.height;
      const headerEl = event.currentTarget;
      const pointerId = event.pointerId;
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

      if (mode === "floating") {
        event.preventDefault();
        acquireCapture();
        onBringToFront();

        const originX = floating.x;
        const originY = floating.y;
        let lastRect: FloatingSurfaceRect = {
          x: originX,
          y: originY,
          width: startFloatingW,
          height: startFloatingH,
        };

        setDragging(true);
        onInteractionChange(true);

        const onMove = (moveEvent: PointerEvent) => {
          const vp = currentViewport();
          const shellRect = getShellBoundsRef.current();
          const nextRect: FloatingSurfaceRect = {
            x: originX + (moveEvent.clientX - startX),
            y: originY + (moveEvent.clientY - startY),
            width: startFloatingW,
            height: startFloatingH,
          };
          lastRect = nextRect;
          surfaceWindowStore.updateSurfaceFloatingRect(surface, nextRect, vp, {
            persist: false,
            edgeAnchor: null,
            shellRect,
          });
          const liveRect =
            getSurfaceEntry(surfaceWindowStore.get(), surface)?.floating ?? nextRect;
          const snap = resolveEdgeSnap({
            pointer: { x: moveEvent.clientX, y: moveEvent.clientY },
            windowRect: liveRect,
            shellRect,
            dock: readLiveDockContext(),
            source: "floating",
          });
          onSnapPreviewChange(snap);
        };

        const finish = (endEvent: PointerEvent, commitSnap: boolean) => {
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          window.removeEventListener("pointercancel", onCancel);
          releaseCapture();
          cleanupRef.current = null;
          setDragging(false);
          onInteractionChange(false);
          onSnapPreviewChange(NO_SNAP);

          const vp = currentViewport();
          const shellRect = getShellBoundsRef.current();
          const finalRect: FloatingSurfaceRect = {
            x: originX + (endEvent.clientX - startX),
            y: originY + (endEvent.clientY - startY),
            width: startFloatingW,
            height: startFloatingH,
          };
          const liveRect =
            getSurfaceEntry(surfaceWindowStore.get(), surface)?.floating ?? lastRect ?? finalRect;
          const snap = commitSnap
            ? resolveEdgeSnap({
                pointer: { x: endEvent.clientX, y: endEvent.clientY },
                windowRect: liveRect,
                shellRect,
                dock: readLiveDockContext(),
                source: "floating",
              })
            : NO_SNAP;

          if (snap.kind === "dock-right") {
            onDockRight(snap.position);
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

        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onCancel);
        cleanupRef.current = () => {
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          window.removeEventListener("pointercancel", onCancel);
          releaseCapture();
          setDragging(false);
          onInteractionChange(false);
          onSnapPreviewChange(NO_SNAP);
        };
        return;
      }

      const surfaceBounds = surfaceNodeRef.current?.getBoundingClientRect();
      const grabRelativeX =
        surfaceBounds && surfaceBounds.width > 0
          ? Math.max(0, Math.min(1, (startX - surfaceBounds.left) / surfaceBounds.width))
          : 0.5;
      const grabOffsetY = surfaceBounds ? Math.max(0, startY - surfaceBounds.top) : 16;

      let unsnapped = false;
      let lastRect: FloatingSurfaceRect = {
        x: floating.x,
        y: floating.y,
        width: startFloatingW,
        height: startFloatingH,
      };

      const onMove = (moveEvent: PointerEvent) => {
        const dx = moveEvent.clientX - startX;
        const dy = moveEvent.clientY - startY;
        const vp = currentViewport();
        const shellRect = getShellBoundsRef.current();

        if (!unsnapped) {
          if (Math.hypot(dx, dy) < UNSNAP_DRAG_THRESHOLD_PX) return;
          unsnapped = true;
          acquireCapture();
          const nextRect = computeUnsnapFloatingRect(
            { x: moveEvent.clientX, y: moveEvent.clientY },
            grabRelativeX,
            grabOffsetY,
            { width: startFloatingW, height: startFloatingH },
            shellRect,
          );
          lastRect = nextRect;
          surfaceWindowStore.unsnapDockedSurfaceToFloating(surface, workspaceId, nextRect, vp, {
            persist: false,
          });
          setDragging(true);
          onInteractionChange(true);
        } else {
          const nextRect = computeUnsnapFloatingRect(
            { x: moveEvent.clientX, y: moveEvent.clientY },
            grabRelativeX,
            grabOffsetY,
            { width: startFloatingW, height: startFloatingH },
            shellRect,
          );
          lastRect = nextRect;
          surfaceWindowStore.updateSurfaceFloatingRect(surface, nextRect, vp, {
            persist: false,
            edgeAnchor: null,
            shellRect,
          });
        }

        const liveRect =
          getSurfaceEntry(surfaceWindowStore.get(), surface)?.floating ?? lastRect;
        const snap = resolveEdgeSnap({
          pointer: { x: moveEvent.clientX, y: moveEvent.clientY },
          windowRect: liveRect,
          shellRect,
          dock: readLiveDockContext(),
          source: "floating",
        });
        onSnapPreviewChange(snap);
      };

      const finish = (endEvent: PointerEvent, commitSnap: boolean) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        releaseCapture();
        cleanupRef.current = null;

        if (!unsnapped) return;

        setDragging(false);
        onInteractionChange(false);
        onSnapPreviewChange(NO_SNAP);

        const vp = currentViewport();
        const shellRect = getShellBoundsRef.current();
        const finalRect = computeUnsnapFloatingRect(
          { x: endEvent.clientX, y: endEvent.clientY },
          grabRelativeX,
          grabOffsetY,
          { width: startFloatingW, height: startFloatingH },
          shellRect,
        );
        const liveRect =
          getSurfaceEntry(surfaceWindowStore.get(), surface)?.floating ?? lastRect ?? finalRect;
        const snap = commitSnap
          ? resolveEdgeSnap({
              pointer: { x: endEvent.clientX, y: endEvent.clientY },
              windowRect: liveRect,
              shellRect,
              dock: readLiveDockContext(),
              source: "floating",
            })
          : NO_SNAP;

        if (snap.kind === "dock-right") {
          onDockRight(snap.position);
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

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
      cleanupRef.current = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        releaseCapture();
        if (unsnapped) {
          setDragging(false);
          onInteractionChange(false);
          onSnapPreviewChange(NO_SNAP);
        }
      };
    },
    [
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
      readLiveDockContext,
      surfaceNodeRef,
      tabId,
      workspaceId,
    ],
  );

  const handleResizePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (mode !== "floating" || event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      onBringToFront();

      const surface = tabSurface(tabId);
      const startX = event.clientX;
      const startY = event.clientY;
      const originX = floating.x;
      const originY = floating.y;
      const originW = floating.width;
      const originH = floating.height;

      onInteractionChange(true);

      const onMove = (moveEvent: PointerEvent) => {
        const vp = currentViewport();
        const shellRect = getShellBoundsRef.current();
        surfaceWindowStore.updateSurfaceFloatingRect(
          surface,
          {
            x: originX,
            y: originY,
            width: originW + (moveEvent.clientX - startX),
            height: originH + (moveEvent.clientY - startY),
          },
          vp,
          { persist: false, shellRect },
        );
      };

      const finish = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        cleanupRef.current = null;
        onInteractionChange(false);
        surfaceWindowStore.persistLayout();
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
      cleanupRef.current = finish;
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
