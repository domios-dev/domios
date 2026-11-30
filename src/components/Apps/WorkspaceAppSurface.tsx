import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import type { ActiveAppInstance } from "../../lib/workspaceApps";
import { isLiveTranscriptApp } from "../Terminal/liveTranscriptBridge";
import { saveRememberedLiveTranscriptRect } from "../Terminal/liveTranscriptWindowModel";
import { WorkspaceAppView, type WorkspaceAppAgentTab } from "./WorkspaceAppView";
import {
  computeTearOffDetachedBounds,
  computeUnsnapFloatingRect,
  resolveEdgeSnap,
  shouldTearOffToDetachedWindow,
  UNSNAP_DRAG_THRESHOLD_PX,
  type DockSnapContext,
  type EdgeSnapResult,
  type ShellBounds,
  type StickyEdgeAnchor,
} from "./workspaceAppEdgeSnapModel";
import { isNativeDesktopAppWindowsSupported } from "./workspaceAppNativeWindows";
import {
  DEFAULT_VIEWPORT,
  SPLIT_DIVIDER_WIDTH,
  type DockMoveDirection,
  type DockRightPosition,
  type FloatingAppRect,
  type FloatingWindowState,
  type ViewportSize,
  type WorkspaceAppWindowMode,
} from "./workspaceAppWindowModel";
import { workspaceAppWindowStore } from "./workspaceAppWindowStore";

const KEYBOARD_STEP_PX = 24;
const NO_SNAP: EdgeSnapResult = { kind: "none" };

function currentViewport(): ViewportSize {
  if (typeof window === "undefined") return DEFAULT_VIEWPORT;
  return {
    width: window.innerWidth || DEFAULT_VIEWPORT.width,
    height: window.innerHeight || DEFAULT_VIEWPORT.height,
  };
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest("button, input, textarea, select, a, [role='menu'], form"));
}

export interface DockedSlotLayout {
  index: number;
  count: number;
  topCss: string;
  heightCss: string;
}

export interface WorkspaceAppSurfaceProps {
  app: ActiveAppInstance;
  workspaceName?: string;
  agentTabs: readonly WorkspaceAppAgentTab[];
  mode: WorkspaceAppWindowMode;
  visible: boolean;
  floating: FloatingWindowState;
  edgeAnchor: StickyEdgeAnchor | null;
  hasVisibleDockedApp: boolean;
  dockedCount: number;
  dockedSlot?: DockedSlotLayout | null;
  splitWidth: number;
  pointerShieldActive: boolean;
  getShellBounds: () => ShellBounds;
  onModeChange: (app: ActiveAppInstance, nextMode: WorkspaceAppWindowMode) => void;
  onDockRight: (app: ActiveAppInstance, position?: DockRightPosition) => void;
  onStickFloating: (app: ActiveAppInstance, rect: FloatingAppRect, anchor: StickyEdgeAnchor) => void;
  onTearOffToDetached: (app: ActiveAppInstance, bounds: FloatingAppRect) => void;
  onMoveDocked: (appId: string, direction: DockMoveDirection) => void;
  onPopOut: (app: ActiveAppInstance) => void;
  onBringToFront: (appId: string) => void;
  onSnapPreviewChange: (snap: EdgeSnapResult) => void;
  onInteractionChange: (active: boolean) => void;
  onSurfaceRef?: (appId: string, node: HTMLElement | null) => void;
  onClose: (appId: string) => void;
  onStop: (appId: string) => void;
}

export function WorkspaceAppSurface({
  app,
  workspaceName,
  agentTabs,
  mode,
  visible,
  floating,
  edgeAnchor,
  hasVisibleDockedApp,
  dockedCount,
  dockedSlot = null,
  splitWidth,
  pointerShieldActive,
  getShellBounds,
  onModeChange,
  onDockRight,
  onStickFloating,
  onTearOffToDetached,
  onMoveDocked,
  onPopOut,
  onBringToFront,
  onSnapPreviewChange,
  onInteractionChange,
  onSurfaceRef,
  onClose,
  onStop,
}: WorkspaceAppSurfaceProps) {
  const [dragging, setDragging] = useState(false);
  const [exiting, setExiting] = useState(false);
  const isLiveTranscript = isLiveTranscriptApp(app);
  const cleanupRef = useRef<(() => void) | null>(null);
  const surfaceNodeRef = useRef<HTMLDivElement | null>(null);
  const appRef = useRef(app);
  appRef.current = app;
  const getShellBoundsRef = useRef(getShellBounds);
  getShellBoundsRef.current = getShellBounds;

  useEffect(() => {
    setExiting(false);
  }, [mode, visible]);

  useEffect(() => {
    return () => {
      cleanupRef.current?.();
      cleanupRef.current = null;
    };
  }, []);

  const handleRef = useCallback(
    (node: HTMLDivElement | null) => {
      surfaceNodeRef.current = node;
      onSurfaceRef?.(app.app_id, node);
    },
    [app.app_id, onSurfaceRef],
  );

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
        (mode !== "floating" && mode !== "docked") ||
        event.button !== 0 ||
        isInteractiveTarget(event.target)
      ) {
        return;
      }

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
      const screenPointFrom = (ev: PointerEvent) => {
        const hasScreen =
          typeof ev.screenX === "number" &&
          typeof ev.screenY === "number" &&
          (ev.screenX !== 0 || ev.screenY !== 0);
        return hasScreen
          ? { x: ev.screenX, y: ev.screenY }
          : { x: (window.screenX || 0) + ev.clientX, y: (window.screenY || 0) + ev.clientY };
      };

      if (mode === "floating") {
        event.preventDefault();
        acquireCapture();
        onBringToFront(app.app_id);

        const originX = floating.x;
        const originY = floating.y;
        const grabOffsetX = Math.max(0, Math.min(startFloatingW, startX - originX));
        const grabOffsetY = Math.max(0, startY - originY);
        let lastRect: FloatingAppRect = {
          x: originX,
          y: originY,
          width: startFloatingW,
          height: startFloatingH,
        };
        let tornOff = false;

        setDragging(true);
        onInteractionChange(true);

        const tearOffNow = (ev: PointerEvent) => {
          tornOff = true;
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          window.removeEventListener("pointercancel", onCancel);
          releaseCapture();
          cleanupRef.current = null;
          setDragging(false);
          onInteractionChange(false);
          onSnapPreviewChange(NO_SNAP);
          onTearOffToDetached(
            appRef.current,
            computeTearOffDetachedBounds({
              pointerScreen: screenPointFrom(ev),
              grabOffsetX,
              grabOffsetY,
              floatingSize: { width: startFloatingW, height: startFloatingH },
            }),
          );
        };

        const onMove = (moveEvent: PointerEvent) => {
          if (tornOff) return;
          const vp = currentViewport();
          if (
            shouldTearOffToDetachedWindow({
              pointer: { x: moveEvent.clientX, y: moveEvent.clientY },
              viewport: vp,
              nativeWindowsSupported: isNativeDesktopAppWindowsSupported(),
            })
          ) {
            tearOffNow(moveEvent);
            return;
          }
          const shellRect = getShellBoundsRef.current();
          const nextRect: FloatingAppRect = {
            x: originX + (moveEvent.clientX - startX),
            y: originY + (moveEvent.clientY - startY),
            width: startFloatingW,
            height: startFloatingH,
          };
          lastRect = nextRect;
          workspaceAppWindowStore.updateFloatingRect(app.app_id, nextRect, vp, {
            persist: false,
            edgeAnchor: null,
            shellRect,
          });
          const liveRect = workspaceAppWindowStore.get().entries[app.app_id]?.floating ?? nextRect;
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
          if (tornOff) return;
          const vp = currentViewport();
          if (
            commitSnap &&
            shouldTearOffToDetachedWindow({
              pointer: { x: endEvent.clientX, y: endEvent.clientY },
              viewport: vp,
              nativeWindowsSupported: isNativeDesktopAppWindowsSupported(),
            })
          ) {
            tearOffNow(endEvent);
            return;
          }
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          window.removeEventListener("pointercancel", onCancel);
          releaseCapture();
          cleanupRef.current = null;
          setDragging(false);
          onInteractionChange(false);
          onSnapPreviewChange(NO_SNAP);

          const shellRect = getShellBoundsRef.current();
          const finalRect: FloatingAppRect = {
            x: originX + (endEvent.clientX - startX),
            y: originY + (endEvent.clientY - startY),
            width: startFloatingW,
            height: startFloatingH,
          };
          const liveRect =
            workspaceAppWindowStore.get().entries[app.app_id]?.floating ?? lastRect ?? finalRect;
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
            if (isLiveTranscriptApp(appRef.current)) {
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
          setDragging(false);
          onInteractionChange(false);
          onSnapPreviewChange(NO_SNAP);
        };
        return;
      }

      // Docked pane header: un-snap to floating only after moving past UNSNAP_DRAG_THRESHOLD_PX.
      const surfaceBounds = surfaceNodeRef.current?.getBoundingClientRect();
      const grabRelativeX =
        surfaceBounds && surfaceBounds.width > 0
          ? Math.max(0, Math.min(1, (startX - surfaceBounds.left) / surfaceBounds.width))
          : 0.5;
      const grabOffsetY = surfaceBounds ? Math.max(0, startY - surfaceBounds.top) : 16;

      let unsnapped = false;
      let tornOff = false;
      let lastRect: FloatingAppRect = {
        x: floating.x,
        y: floating.y,
        width: startFloatingW,
        height: startFloatingH,
      };

      const tearOffDockedNow = (ev: PointerEvent) => {
        tornOff = true;
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        releaseCapture();
        cleanupRef.current = null;
        setDragging(false);
        onInteractionChange(false);
        onSnapPreviewChange(NO_SNAP);
        onTearOffToDetached(
          appRef.current,
          computeTearOffDetachedBounds({
            pointerScreen: screenPointFrom(ev),
            grabOffsetX: grabRelativeX * startFloatingW,
            grabOffsetY,
            floatingSize: { width: startFloatingW, height: startFloatingH },
          }),
        );
      };

      const onMove = (moveEvent: PointerEvent) => {
        if (tornOff) return;
        const dx = moveEvent.clientX - startX;
        const dy = moveEvent.clientY - startY;
        const vp = currentViewport();
        const shellRect = getShellBoundsRef.current();

        if (!unsnapped) {
          if (Math.hypot(dx, dy) < UNSNAP_DRAG_THRESHOLD_PX) return;
          unsnapped = true;
          acquireCapture();
          if (
            shouldTearOffToDetachedWindow({
              pointer: { x: moveEvent.clientX, y: moveEvent.clientY },
              viewport: vp,
              nativeWindowsSupported: isNativeDesktopAppWindowsSupported(),
            })
          ) {
            tearOffDockedNow(moveEvent);
            return;
          }
          const nextRect = computeUnsnapFloatingRect(
            { x: moveEvent.clientX, y: moveEvent.clientY },
            grabRelativeX,
            grabOffsetY,
            { width: startFloatingW, height: startFloatingH },
            shellRect,
          );
          lastRect = nextRect;
          workspaceAppWindowStore.unsnapDockedToFloating(
            app.app_id,
            app.workspace_id,
            nextRect,
            vp,
            { persist: false },
          );
          setDragging(true);
          onInteractionChange(true);
        } else {
          if (
            shouldTearOffToDetachedWindow({
              pointer: { x: moveEvent.clientX, y: moveEvent.clientY },
              viewport: vp,
              nativeWindowsSupported: isNativeDesktopAppWindowsSupported(),
            })
          ) {
            tearOffDockedNow(moveEvent);
            return;
          }
          const nextRect = computeUnsnapFloatingRect(
            { x: moveEvent.clientX, y: moveEvent.clientY },
            grabRelativeX,
            grabOffsetY,
            { width: startFloatingW, height: startFloatingH },
            shellRect,
          );
          lastRect = nextRect;
          workspaceAppWindowStore.updateFloatingRect(app.app_id, nextRect, vp, {
            persist: false,
            edgeAnchor: null,
            shellRect,
          });
        }

        const liveRect = workspaceAppWindowStore.get().entries[app.app_id]?.floating ?? lastRect;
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
        if (tornOff) return;
        const vp = currentViewport();
        if (
          unsnapped &&
          commitSnap &&
          shouldTearOffToDetachedWindow({
            pointer: { x: endEvent.clientX, y: endEvent.clientY },
            viewport: vp,
            nativeWindowsSupported: isNativeDesktopAppWindowsSupported(),
          })
        ) {
          tearOffDockedNow(endEvent);
          return;
        }
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        releaseCapture();
        cleanupRef.current = null;

        if (!unsnapped) return;

        setDragging(false);
        onInteractionChange(false);
        onSnapPreviewChange(NO_SNAP);

        const shellRect = getShellBoundsRef.current();
        const finalRect = computeUnsnapFloatingRect(
          { x: endEvent.clientX, y: endEvent.clientY },
          grabRelativeX,
          grabOffsetY,
          { width: startFloatingW, height: startFloatingH },
          shellRect,
        );
        const liveRect =
          workspaceAppWindowStore.get().entries[app.app_id]?.floating ?? lastRect ?? finalRect;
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
      app.app_id,
      app.workspace_id,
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
    ],
  );

  const handleResizePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (mode !== "floating" || event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      onBringToFront(app.app_id);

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
        workspaceAppWindowStore.updateFloatingRect(
          app.app_id,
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
        workspaceAppWindowStore.persistLayout();
        if (isLiveTranscriptApp(appRef.current)) {
          const saved = workspaceAppWindowStore.get().entries[app.app_id]?.floating;
          if (saved) saveRememberedLiveTranscriptRect(saved);
        }
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
      cleanupRef.current = finish;
    },
    [
      app.app_id,
      floating.height,
      floating.width,
      floating.x,
      floating.y,
      mode,
      onBringToFront,
      onInteractionChange,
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
      workspaceAppWindowStore.updateFloatingRect(
        app.app_id,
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
    [app.app_id, floating.height, floating.width, floating.x, floating.y, mode],
  );

  const surfaceStyle = useMemo<CSSProperties>(() => {
    const base: CSSProperties = !visible ? { display: "none" } : {};
    if (mode === "floating") {
      return {
        ...base,
        position: "fixed",
        left: `${floating.x}px`,
        top: `${floating.y}px`,
        width: `${floating.width}px`,
        height: `${floating.height}px`,
        zIndex: floating.zIndex,
      };
    }
    if (mode === "docked") {
      if (dockedSlot && dockedSlot.count > 1) {
        return {
          ...base,
          position: "absolute",
          top: dockedSlot.topCss,
          right: 0,
          height: dockedSlot.heightCss,
          width: `${splitWidth}px`,
          zIndex: 26,
        };
      }
      return {
        ...base,
        position: "absolute",
        top: 0,
        right: 0,
        bottom: 0,
        width: `${splitWidth}px`,
        zIndex: 26,
      };
    }
    return {
      ...base,
      position: "absolute",
      top: 0,
      left: 0,
      bottom: 0,
      right: hasVisibleDockedApp ? `${splitWidth + SPLIT_DIVIDER_WIDTH}px` : 0,
      zIndex: 26,
    };
  }, [
    dockedSlot,
    floating.height,
    floating.width,
    floating.x,
    floating.y,
    floating.zIndex,
    hasVisibleDockedApp,
    mode,
    splitWidth,
    visible,
  ]);

  const handleDismissClose = useCallback(() => {
    if (!isLiveTranscript || mode !== "floating" || exiting) {
      onClose(app.app_id);
      return;
    }
    const node = surfaceNodeRef.current;
    if (!node || typeof node.getAnimations !== "function") {
      onClose(app.app_id);
      return;
    }
    setExiting(true);
    requestAnimationFrame(() => {
      const anims = node.getAnimations();
      if (anims.length === 0) {
        onClose(app.app_id);
        return;
      }
      void Promise.allSettled(anims.map((anim) => anim.finished)).then(() => {
        onClose(app.app_id);
      });
    });
  }, [app.app_id, exiting, isLiveTranscript, mode, onClose]);

  return (
    <div
      ref={handleRef}
      tabIndex={-1}
      data-testid={`workspace-app-surface-${app.app_id}`}
      data-app-surface="true"
      data-app-id={app.app_id}
      data-window-mode={mode}
      data-live-transcript={isLiveTranscript ? "true" : undefined}
      data-exiting={exiting ? "true" : undefined}
      data-dragging={dragging ? "true" : undefined}
      data-edge-anchor={mode === "floating" && edgeAnchor ? edgeAnchor : undefined}
      data-dock-index={dockedSlot ? String(dockedSlot.index) : undefined}
      className={`workspace-app-surface is-${mode}`}
      style={surfaceStyle}
      onPointerDown={mode === "floating" ? () => onBringToFront(app.app_id) : undefined}
    >
      <WorkspaceAppView
        app={app}
        workspaceName={workspaceName}
        agentTabs={agentTabs}
        mode={mode}
        dockedIndex={dockedSlot?.index}
        dockedCount={mode === "docked" ? (dockedSlot?.count ?? dockedCount) : dockedCount}
        isDragging={dragging}
        pointerShieldActive={pointerShieldActive}
        onModeChange={(nextMode) => onModeChange(app, nextMode)}
        onDockRight={(position) => onDockRight(app, position)}
        onMoveDocked={(direction) => onMoveDocked(app.app_id, direction)}
        onPopOut={() => onPopOut(app)}
        onHeaderPointerDown={handleHeaderPointerDown}
        onResizePointerDown={handleResizePointerDown}
        onResizeKeyDown={handleResizeKeyDown}
        onClose={handleDismissClose}
        onStop={() => onStop(app.app_id)}
      />
    </div>
  );
}
