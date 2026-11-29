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
import { WorkspaceAppView, type WorkspaceAppAgentTab } from "./WorkspaceAppView";
import {
  DEFAULT_VIEWPORT,
  shouldSnapToRightDock,
  SPLIT_DIVIDER_WIDTH,
  type DockMoveDirection,
  type DockRightPosition,
  type FloatingWindowState,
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
  hasVisibleDockedApp: boolean;
  dockedCount: number;
  dockedSlot?: DockedSlotLayout | null;
  splitWidth: number;
  pointerShieldActive: boolean;
  onModeChange: (app: ActiveAppInstance, nextMode: WorkspaceAppWindowMode) => void;
  onDockRight: (app: ActiveAppInstance, position?: DockRightPosition) => void;
  onMoveDocked: (appId: string, direction: DockMoveDirection) => void;
  onPopOut: (app: ActiveAppInstance) => void;
  onBringToFront: (appId: string) => void;
  onSnapPreviewChange: (visible: boolean) => void;
  onInteractionChange: (active: boolean) => void;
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
  hasVisibleDockedApp,
  dockedCount,
  dockedSlot = null,
  splitWidth,
  pointerShieldActive,
  onModeChange,
  onDockRight,
  onMoveDocked,
  onPopOut,
  onBringToFront,
  onSnapPreviewChange,
  onInteractionChange,
  onClose,
  onStop,
}: WorkspaceAppSurfaceProps) {
  const [dragging, setDragging] = useState(false);
  const cleanupRef = useRef<(() => void) | null>(null);
  const appRef = useRef(app);
  appRef.current = app;
  const hasVisibleDockedRef = useRef(hasVisibleDockedApp);
  hasVisibleDockedRef.current = hasVisibleDockedApp;

  useEffect(() => {
    return () => {
      cleanupRef.current?.();
      cleanupRef.current = null;
    };
  }, []);

  const handleHeaderPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (mode !== "floating" || event.button !== 0 || isInteractiveTarget(event.target)) return;
      event.preventDefault();
      onBringToFront(app.app_id);

      const startX = event.clientX;
      const startY = event.clientY;
      const originX = floating.x;
      const originY = floating.y;
      const width = floating.width;
      const height = floating.height;

      setDragging(true);
      onInteractionChange(true);

      const onMove = (moveEvent: PointerEvent) => {
        const vp = currentViewport();
        const nextX = originX + (moveEvent.clientX - startX);
        const nextY = originY + (moveEvent.clientY - startY);
        workspaceAppWindowStore.updateFloatingRect(
          app.app_id,
          { x: nextX, y: nextY, width, height },
          vp,
        );
        onSnapPreviewChange(shouldSnapToRightDock(moveEvent.clientX, vp.width));
      };

      const finish = (endEvent: PointerEvent, commitSnap: boolean) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        cleanupRef.current = null;
        setDragging(false);
        onInteractionChange(false);
        onSnapPreviewChange(false);
        const vp = currentViewport();
        if (commitSnap && shouldSnapToRightDock(endEvent.clientX, vp.width)) {
          const snapPosition: DockRightPosition =
            hasVisibleDockedRef.current && endEvent.clientY < vp.height * 0.5 ? "top" : "bottom";
          onDockRight(appRef.current, snapPosition);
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
        setDragging(false);
        onInteractionChange(false);
        onSnapPreviewChange(false);
      };
    },
    [
      app.app_id,
      floating.height,
      floating.width,
      floating.x,
      floating.y,
      mode,
      onBringToFront,
      onDockRight,
      onInteractionChange,
      onSnapPreviewChange,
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
        workspaceAppWindowStore.updateFloatingRect(
          app.app_id,
          {
            x: originX,
            y: originY,
            width: originW + (moveEvent.clientX - startX),
            height: originH + (moveEvent.clientY - startY),
          },
          vp,
        );
      };

      const finish = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        cleanupRef.current = null;
        onInteractionChange(false);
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

  return (
    <div
      data-testid={`workspace-app-surface-${app.app_id}`}
      data-app-surface="true"
      data-app-id={app.app_id}
      data-window-mode={mode}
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
        onClose={() => onClose(app.app_id)}
        onStop={() => onStop(app.app_id)}
      />
    </div>
  );
}
