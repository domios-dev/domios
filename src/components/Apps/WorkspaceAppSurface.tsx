import {
  memo,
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
import { useWorkspaceAppHeaderDrag } from "./useWorkspaceAppHeaderDrag";
import { WorkspaceAppView, type WorkspaceAppAgentTab } from "./WorkspaceAppView";
import type { SurfaceHostTestHooks } from "./WorkspaceAppNativeSurfaceBody";
import type {
  DockSnapContext,
  EdgeSnapResult,
  ShellBounds,
  StickyEdgeAnchor,
  TearOffDragHandoff,
} from "./workspaceAppEdgeSnapModel";
import {
  DEFAULT_VIEWPORT,
  type DockedZoneSlot,
  type DockMoveDirection,
  type DockZone,
  type DockZonesMap,
  type FloatingAppRect,
  type FloatingWindowState,
  type LayoutRect,
  type ViewportSize,
  type WorkspaceAppWindowMode,
} from "./workspaceAppWindowModel";
import { workspaceAppWindowStore } from "./workspaceAppWindowStore";

const KEYBOARD_STEP_PX = 24;

function currentViewport(): ViewportSize {
  if (typeof window === "undefined") return DEFAULT_VIEWPORT;
  return {
    width: window.innerWidth || DEFAULT_VIEWPORT.width,
    height: window.innerHeight || DEFAULT_VIEWPORT.height,
  };
}

export interface WorkspaceAppSurfaceProps {
  app: ActiveAppInstance;
  peerId?: string | null;
  workspaceName?: string;
  agentTabs: readonly WorkspaceAppAgentTab[];
  generalTab?: WorkspaceAppAgentTab | null;
  mode: WorkspaceAppWindowMode;
  dockZone: DockZone | null;
  zones: DockZonesMap;
  visible: boolean;
  floating: FloatingWindowState;
  edgeAnchor: StickyEdgeAnchor | null;
  mainRect: LayoutRect;
  dockedSlot?: DockedZoneSlot | null;
  dockedCount: number;
  pointerShieldActive: boolean;
  getShellBounds: () => ShellBounds;
  getLiveDockContext: (movingKey: string) => DockSnapContext;
  onModeChange: (app: ActiveAppInstance, nextMode: WorkspaceAppWindowMode) => void;
  onDockToZone: (app: ActiveAppInstance, zone: DockZone, insertIndex?: number) => void;
  onToggleHidden: (appId: string) => void;
  onStickFloating: (app: ActiveAppInstance, rect: FloatingAppRect, anchor: StickyEdgeAnchor) => void;
  onTearOffToDetached: (
    app: ActiveAppInstance,
    bounds: FloatingAppRect,
    dragHandoff?: TearOffDragHandoff,
  ) => void;
  onMoveDocked: (appId: string, direction: DockMoveDirection) => void;
  onPopOut: (app: ActiveAppInstance) => void;
  onBringToFront: (appId: string) => void;
  onSnapPreviewChange: (snap: EdgeSnapResult) => void;
  onInteractionChange: (active: boolean) => void;
  onSurfaceRef?: (appId: string, node: HTMLElement | null) => void;
  onClose: (appId: string) => void;
  onStop: (appId: string) => void;
  surfaceTestHooks?: SurfaceHostTestHooks;
}

export const WorkspaceAppSurface = memo(function WorkspaceAppSurface({
  app,
  peerId,
  workspaceName,
  agentTabs,
  generalTab = null,
  mode,
  dockZone,
  zones,
  visible,
  floating,
  edgeAnchor,
  mainRect,
  dockedSlot = null,
  dockedCount,
  pointerShieldActive,
  getShellBounds,
  getLiveDockContext,
  onModeChange,
  onDockToZone,
  onToggleHidden,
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
  surfaceTestHooks,
}: WorkspaceAppSurfaceProps) {
  const [exiting, setExiting] = useState(false);
  const isLiveTranscript = isLiveTranscriptApp(app);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const surfaceNodeRef = useRef<HTMLDivElement | null>(null);
  const lastDockedRectRef = useRef<LayoutRect | null>(null);
  if (dockedSlot?.rect) {
    lastDockedRectRef.current = dockedSlot.rect;
  }
  const appRef = useRef(app);
  appRef.current = app;
  const getShellBoundsRef = useRef(getShellBounds);
  getShellBoundsRef.current = getShellBounds;

  const {
    dragging,
    tearOffArmed,
    morphingToCard,
    morphRestoring,
    clearMorphRestoring,
    handleHeaderPointerDown,
  } = useWorkspaceAppHeaderDrag({
    app,
    mode,
    floating,
    edgeAnchor,
    surfaceNodeRef,
    getShellBounds,
    getLiveDockContext,
    onBringToFront,
    onDockToZone,
    onStickFloating,
    onTearOffToDetached,
    onSnapPreviewChange,
    onInteractionChange,
  });

  useEffect(() => {
    setExiting(false);
  }, [mode, visible]);

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
    };
  }, []);

  const handleRef = useCallback(
    (node: HTMLDivElement | null) => {
      surfaceNodeRef.current = node;
      onSurfaceRef?.(app.app_id, node);
    },
    [app.app_id, onSurfaceRef],
  );

  const handleResizePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (mode !== "floating" || event.button !== 0) return;
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
      event.preventDefault();
      event.stopPropagation();
      onBringToFront(app.app_id);

      const handleEl = event.currentTarget;
      const pointerId = event.pointerId;
      const matchesPointer = (ev: PointerEvent) =>
        pointerId === undefined || ev.pointerId === undefined || ev.pointerId === pointerId;
      try {
        handleEl.setPointerCapture?.(pointerId);
      } catch {
        // Ignore synthetic pointer events in tests.
      }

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
        workspaceAppWindowStore.updateFloatingRect(
          app.app_id,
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
        resizeCleanupRef.current = null;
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
      window.addEventListener("resize", refreshGeometry);
      resizeCleanupRef.current = () => finish();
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
    if (mode === "floating") {
      return {
        ...(!visible ? { visibility: "hidden", opacity: 0, pointerEvents: "none" } : {}),
        position: "fixed",
        left: `${floating.x}px`,
        top: `${floating.y}px`,
        width: `${floating.width}px`,
        height: `${floating.height}px`,
        zIndex: visible ? floating.zIndex : 0,
      };
    }
    if (mode === "docked") {
      // Keep hidden docked apps mounted with visibility:hidden so their iframe never reloads (Iris §4).
      const rect = dockedSlot?.rect ?? lastDockedRectRef.current ?? {
        left: 0,
        top: 0,
        width: 400,
        height: 300,
      };
      return {
        position: "absolute",
        left: `${rect.left}px`,
        top: `${rect.top}px`,
        width: `${rect.width}px`,
        height: `${rect.height}px`,
        zIndex: visible && dockedSlot ? 26 : 0,
        ...(visible && dockedSlot
          ? { visibility: "visible", opacity: 1, pointerEvents: "auto" }
          : { visibility: "hidden", opacity: 0, pointerEvents: "none" }),
      };
    }
    return {
      ...(!visible ? { display: "none" } : {}),
      position: "absolute",
      left: `${mainRect.left}px`,
      top: `${mainRect.top}px`,
      width: `${mainRect.width}px`,
      height: `${mainRect.height}px`,
      zIndex: 26,
    };
  }, [
    dockedSlot,
    floating.height,
    floating.width,
    floating.x,
    floating.y,
    floating.zIndex,
    mainRect.height,
    mainRect.left,
    mainRect.top,
    mainRect.width,
    mode,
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
      data-dock-zone={mode === "docked" && dockZone ? dockZone : undefined}
      data-dock-hidden={mode === "docked" && !visible ? "true" : undefined}
      data-live-transcript={isLiveTranscript ? "true" : undefined}
      data-exiting={exiting ? "true" : undefined}
      data-dragging={dragging ? "true" : undefined}
      data-tear-off-armed={tearOffArmed ? "true" : undefined}
      data-morph-card={morphingToCard ? "true" : undefined}
      data-morph-restore={morphRestoring ? "true" : undefined}
      data-edge-anchor={mode === "floating" && edgeAnchor && !dragging ? edgeAnchor : undefined}
      data-dock-index={dockedSlot ? String(dockedSlot.index) : undefined}
      aria-hidden={!visible ? true : undefined}
      data-motion={!visible ? "paused" : undefined}
      data-layer-hidden={!visible ? "true" : undefined}
      data-content-motion={!visible ? "paused" : undefined}
      className={`workspace-app-surface is-${mode}${mode === "docked" && !visible ? " is-dock-hidden" : ""}`}
      style={surfaceStyle}
      onPointerDown={() => {
        if (mode === "floating") onBringToFront(app.app_id);
      }}
      // A click inside a native child webview never reaches the host; its slot takes focus instead.
      onFocusCapture={(event) => {
        if (mode === "floating" && event.target instanceof HTMLElement && event.target.hasAttribute("data-native-app-surface")) {
          onBringToFront(app.app_id);
        }
      }}
      onAnimationEnd={(event) => {
        if (event.target === event.currentTarget && event.animationName === "app-surface-morph-restore") {
          clearMorphRestoring();
        }
      }}
    >
      <WorkspaceAppView
        app={app}
        peerId={peerId}
        workspaceName={workspaceName}
        agentTabs={agentTabs}
        generalTab={generalTab}
        mode={mode}
        dockZone={dockZone}
        zones={zones}
        dockHidden={mode === "docked" && !visible}
        dockedIndex={dockedSlot?.index}
        dockedCount={mode === "docked" ? (dockedSlot?.count ?? dockedCount) : dockedCount}
        isDragging={dragging}
        pointerShieldActive={pointerShieldActive}
        surfaceVisible={visible}
        surfaceZIndex={mode === "floating" ? floating.zIndex : 26}
        onModeChange={(nextMode) => onModeChange(app, nextMode)}
        onDockToZone={(zone) => onDockToZone(app, zone)}
        onToggleDockHidden={() => onToggleHidden(app.app_id)}
        onMoveDocked={(direction) => onMoveDocked(app.app_id, direction)}
        onPopOut={() => onPopOut(app)}
        onHeaderPointerDown={handleHeaderPointerDown}
        onResizePointerDown={handleResizePointerDown}
        onResizeKeyDown={handleResizeKeyDown}
        onClose={handleDismissClose}
        onStop={() => onStop(app.app_id)}
        surfaceTestHooks={surfaceTestHooks}
      />
    </div>
  );
});
