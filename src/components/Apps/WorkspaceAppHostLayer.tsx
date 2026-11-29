import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { PanelRight } from "lucide-react";
import type { Tab, Workspace } from "../../lib/types";
import { displayTitleForTab } from "../../store/multiplexer/tree";
import {
  useAllApps,
  useWorkspaceApps,
  useWorkspaceAppsSelection,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
} from "../../lib/workspaceApps";
import { Loader } from "../shared/Loader";
import { WorkspaceAppsPanel } from "./WorkspaceAppsPanel";
import { WorkspaceAppView, type WorkspaceAppAgentTab } from "./WorkspaceAppView";
import {
  clampSplitWidth,
  DEFAULT_VIEWPORT,
  FLOATING_HEADER_HEIGHT,
  MAX_SPLIT_VIEWPORT_RATIO,
  MAX_SPLIT_WIDTH,
  MIN_SPLIT_WIDTH,
  shouldSnapToRightDock,
  SPLIT_DIVIDER_WIDTH,
  type FloatingWindowState,
  type ViewportSize,
  type WorkspaceAppWindowMode,
} from "./workspaceAppWindowModel";
import {
  useWorkspaceAppWindowState,
  workspaceAppWindowStore,
} from "./workspaceAppWindowStore";
import "./workspaceApps.css";

const EMPTY_AGENT_TABS: readonly WorkspaceAppAgentTab[] = [];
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

interface ExtraWorkspaceSnapshot {
  active: readonly ActiveAppInstance[];
  loaded: boolean;
  loading: boolean;
}

function ExtraWorkspaceAppsFeed({
  workspaceId,
  onSnapshot,
}: {
  workspaceId: string;
  onSnapshot: (workspaceId: string, snapshot: ExtraWorkspaceSnapshot) => void;
}) {
  const { active, loaded, loading } = useWorkspaceApps(workspaceId, true);
  useEffect(() => {
    onSnapshot(workspaceId, { active, loaded, loading });
  }, [workspaceId, active, loaded, loading, onSnapshot]);
  return null;
}

export interface WorkspaceAppSurfaceProps {
  app: ActiveAppInstance;
  workspaceName?: string;
  agentTabs: readonly WorkspaceAppAgentTab[];
  mode: WorkspaceAppWindowMode;
  visible: boolean;
  floating: FloatingWindowState;
  hasVisibleDockedApp: boolean;
  splitWidth: number;
  pointerShieldActive: boolean;
  onModeChange: (app: ActiveAppInstance, nextMode: WorkspaceAppWindowMode) => void;
  onBringToFront: (appId: string) => void;
  onSnapPreviewChange: (visible: boolean) => void;
  onInteractionChange: (active: boolean) => void;
  onClose: (appId: string) => void;
}

export function WorkspaceAppSurface({
  app,
  workspaceName,
  agentTabs,
  mode,
  visible,
  floating,
  hasVisibleDockedApp,
  splitWidth,
  pointerShieldActive,
  onModeChange,
  onBringToFront,
  onSnapPreviewChange,
  onInteractionChange,
  onClose,
}: WorkspaceAppSurfaceProps) {
  const [dragging, setDragging] = useState(false);
  const cleanupRef = useRef<(() => void) | null>(null);
  const appRef = useRef(app);
  appRef.current = app;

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
          onModeChange(appRef.current, "docked");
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
      onInteractionChange,
      onModeChange,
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
    [app.app_id, floating.height, floating.width, floating.x, floating.y, mode, onBringToFront, onInteractionChange],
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
        width: floating.collapsed ? "auto" : `${floating.width}px`,
        height: floating.collapsed ? `${FLOATING_HEADER_HEIGHT}px` : `${floating.height}px`,
        zIndex: floating.zIndex,
      };
    }
    if (mode === "docked") {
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
  }, [floating.collapsed, floating.height, floating.width, floating.x, floating.y, floating.zIndex, hasVisibleDockedApp, mode, splitWidth, visible]);

  return (
    <div
      data-testid={`workspace-app-surface-${app.app_id}`}
      data-app-surface="true"
      data-app-id={app.app_id}
      data-window-mode={mode}
      data-collapsed={mode === "floating" && floating.collapsed ? "true" : undefined}
      className={`workspace-app-surface is-${mode}${mode === "floating" && floating.collapsed ? " is-collapsed" : ""}`}
      style={surfaceStyle}
      onPointerDown={mode === "floating" ? () => onBringToFront(app.app_id) : undefined}
    >
      <WorkspaceAppView
        app={app}
        workspaceName={workspaceName}
        agentTabs={agentTabs}
        mode={mode}
        collapsed={mode === "floating" && floating.collapsed}
        isDragging={dragging}
        pointerShieldActive={pointerShieldActive}
        onModeChange={(nextMode) => onModeChange(app, nextMode)}
        onCollapsedChange={(nextCollapsed) =>
          workspaceAppWindowStore.setFloatingCollapsed(app.app_id, nextCollapsed)
        }
        onHeaderPointerDown={handleHeaderPointerDown}
        onResizePointerDown={handleResizePointerDown}
        onResizeKeyDown={handleResizeKeyDown}
        onClose={() => onClose(app.app_id)}
      />
    </div>
  );
}

export interface WorkspaceAppHostLayerProps {
  mainView: string;
  navigationReady: boolean;
  workspaces: readonly Workspace[];
  activeWorkspaceId?: string | null;
  tabs: Readonly<Record<string, Tab>>;
  onActivateWorkspace: (workspaceId: string) => void;
  onClearOverlays: () => void;
  children?: ReactNode;
}

export function WorkspaceAppHostLayer({
  mainView,
  navigationReady,
  workspaces,
  activeWorkspaceId = null,
  tabs,
  onActivateWorkspace,
  onClearOverlays,
  children,
}: WorkspaceAppHostLayerProps) {
  const selection = useWorkspaceAppsSelection();
  const windowState = useWorkspaceAppWindowState();

  const shellRef = useRef<HTMLDivElement | null>(null);
  const lastSelectionKeyRef = useRef<string | null>(null);
  const lastKnownAppsRef = useRef<Map<string, ActiveAppInstance>>(new Map());
  const splitCleanupRef = useRef<(() => void) | null>(null);

  const [shellWidth, setShellWidth] = useState<number>(() => currentViewport().width);
  const [extraFeeds, setExtraFeeds] = useState<Record<string, ExtraWorkspaceSnapshot>>({});
  const [snapPreviewVisible, setSnapPreviewVisible] = useState(false);
  const [floatingInteractingCount, setFloatingInteractingCount] = useState(0);
  const [resizingSplit, setResizingSplit] = useState(false);

  const primaryWorkspaceId = selection.activeAppWorkspaceId ?? activeWorkspaceId ?? null;
  const primaryFeed = useWorkspaceApps(primaryWorkspaceId, Boolean(primaryWorkspaceId));
  const allAppsFeed = useAllApps(true);
  const prevMainViewRef = useRef(mainView);

  const extraWorkspaceIds = useMemo(() => {
    const ids = new Set<string>();
    for (const entry of Object.values(windowState.entries)) {
      if (
        (entry.mode === "docked" || entry.mode === "floating") &&
        entry.workspaceId !== primaryWorkspaceId
      ) {
        ids.add(entry.workspaceId);
      }
    }
    return Array.from(ids).sort();
  }, [windowState.entries, primaryWorkspaceId]);

  const handleExtraSnapshot = useCallback((workspaceId: string, snapshot: ExtraWorkspaceSnapshot) => {
    setExtraFeeds((prev) => {
      const existing = prev[workspaceId];
      if (
        existing &&
        existing.active === snapshot.active &&
        existing.loaded === snapshot.loaded &&
        existing.loading === snapshot.loading
      ) {
        return prev;
      }
      return { ...prev, [workspaceId]: snapshot };
    });
  }, []);

  useEffect(() => {
    if (!primaryWorkspaceId || !primaryFeed.loaded || primaryFeed.loading) return;
    workspaceAppWindowStore.pruneWorkspaceApps(
      primaryWorkspaceId,
      primaryFeed.active.map((item) => item.app_id),
    );
  }, [primaryWorkspaceId, primaryFeed.active, primaryFeed.loaded, primaryFeed.loading]);

  useEffect(() => {
    for (const wsId of extraWorkspaceIds) {
      const feed = extraFeeds[wsId];
      if (feed && feed.loaded && !feed.loading) {
        workspaceAppWindowStore.pruneWorkspaceApps(
          wsId,
          feed.active.map((item) => item.app_id),
        );
      }
    }
  }, [extraWorkspaceIds, extraFeeds]);

  const targetWorkspaceId = selection.appsPanelWorkspaceId ?? selection.activeAppWorkspaceId;

  useEffect(() => {
    const key = selection.activeAppId
      ? `app:${selection.activeAppWorkspaceId ?? ""}:${selection.activeAppId}`
      : selection.appsPanelWorkspaceId
        ? `panel:${selection.appsPanelWorkspaceId}`
        : null;
    if (key && key !== lastSelectionKeyRef.current) {
      if (targetWorkspaceId && workspaces.some((workspace) => workspace.id === targetWorkspaceId)) {
        onActivateWorkspace(targetWorkspaceId);
      }
      onClearOverlays();
      if (selection.activeAppId) {
        const currentMode = workspaceAppWindowStore.get().entries[selection.activeAppId]?.mode;
        if (currentMode === "docked" || currentMode === "floating") {
          workspaceAppWindowStore.setMode(
            selection.activeAppId,
            selection.activeAppWorkspaceId ?? "",
            "full",
            currentViewport(),
          );
        }
      }
    }
    lastSelectionKeyRef.current = key;
  }, [
    selection.activeAppId,
    selection.activeAppWorkspaceId,
    selection.appsPanelWorkspaceId,
    targetWorkspaceId,
    workspaces,
    onActivateWorkspace,
    onClearOverlays,
  ]);

  useEffect(() => {
    const wasWorkspace = prevMainViewRef.current === "workspace";
    prevMainViewRef.current = mainView;
    if (wasWorkspace && mainView !== "workspace" && (selection.activeAppId || selection.appsPanelWorkspaceId)) {
      workspaceAppsSelectionStore.close();
    }
  }, [mainView, selection.activeAppId, selection.appsPanelWorkspaceId]);

  useEffect(() => {
    if (!navigationReady || !targetWorkspaceId) return;
    if (
      !workspaces.some((workspace) => workspace.id === targetWorkspaceId) &&
      !allAppsFeed.active.some((app) => app.app_id === selection.activeAppId)
    ) {
      workspaceAppsSelectionStore.close();
    }
  }, [navigationReady, targetWorkspaceId, workspaces, allAppsFeed.active, selection.activeAppId]);

  useEffect(() => {
    const syncViewport = () => {
      const measured = shellRef.current?.getBoundingClientRect().width;
      const nextWidth = measured && measured > 0 ? measured : currentViewport().width;
      setShellWidth(nextWidth);
      workspaceAppWindowStore.clampToViewport(currentViewport());
    };

    syncViewport();
    window.addEventListener("resize", syncViewport);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && shellRef.current) {
      observer = new ResizeObserver(syncViewport);
      observer.observe(shellRef.current);
    }
    return () => {
      window.removeEventListener("resize", syncViewport);
      observer?.disconnect();
    };
  }, []);

  useEffect(() => {
    return () => {
      splitCleanupRef.current?.();
      splitCleanupRef.current = null;
    };
  }, []);

  const activeAppsById = useMemo(() => {
    const map = new Map<string, ActiveAppInstance>();
    const authoritativeWorkspaces = new Set<string>();
    for (const app of allAppsFeed.active) {
      map.set(app.app_id, app);
      lastKnownAppsRef.current.set(app.app_id, app);
    }
    if (primaryWorkspaceId) {
      for (const app of primaryFeed.active) {
        map.set(app.app_id, app);
        lastKnownAppsRef.current.set(app.app_id, app);
      }
      if (primaryFeed.loaded && !primaryFeed.loading) {
        authoritativeWorkspaces.add(primaryWorkspaceId);
      }
    }
    for (const wsId of extraWorkspaceIds) {
      const feed = extraFeeds[wsId];
      if (!feed) continue;
      for (const app of feed.active) {
        map.set(app.app_id, app);
        lastKnownAppsRef.current.set(app.app_id, app);
      }
      if (feed.loaded && !feed.loading) {
        authoritativeWorkspaces.add(wsId);
      }
    }
    for (const [appId, cached] of lastKnownAppsRef.current.entries()) {
      if (map.has(appId)) continue;
      if (authoritativeWorkspaces.has(cached.workspace_id)) {
        lastKnownAppsRef.current.delete(appId);
      } else if (windowState.entries[appId]) {
        map.set(appId, cached);
      } else {
        lastKnownAppsRef.current.delete(appId);
      }
    }
    return map;
  }, [allAppsFeed.active, primaryWorkspaceId, primaryFeed.active, primaryFeed.loaded, primaryFeed.loading, extraWorkspaceIds, extraFeeds, windowState.entries]);

  const fullSelectedApp = selection.activeAppId ? activeAppsById.get(selection.activeAppId) ?? null : null;

  useEffect(() => {
    if (
      selection.activeAppId &&
      selection.activeAppWorkspaceId === primaryWorkspaceId &&
      primaryFeed.loaded &&
      !primaryFeed.loading &&
      !fullSelectedApp
    ) {
      workspaceAppsSelectionStore.closeApp(selection.activeAppId);
    }
  }, [
    selection.activeAppId,
    selection.activeAppWorkspaceId,
    primaryWorkspaceId,
    primaryFeed.loaded,
    primaryFeed.loading,
    fullSelectedApp,
  ]);

  const workspaceMap = useMemo(() => {
    const map = new Map<string, Workspace>();
    for (const ws of workspaces) map.set(ws.id, ws);
    return map;
  }, [workspaces]);

  const tabTitles = useMemo(() => {
    const result: Record<string, string | undefined> = {};
    for (const [id, tab] of Object.entries(tabs)) {
      result[id] = displayTitleForTab(tab);
    }
    return result;
  }, [tabs]);

  const agentTabsByWorkspace = useMemo(() => {
    const map = new Map<string, WorkspaceAppAgentTab[]>();
    for (const ws of workspaces) {
      const list: WorkspaceAppAgentTab[] = [];
      for (const tabId of ws.tabs) {
        const tab = tabs[tabId];
        if (!tab) continue;
        if (tab.agent_type || tab.backing?.kind === "chat_backend") {
          list.push({ id: tab.id, title: displayTitleForTab(tab) });
        }
      }
      map.set(ws.id, list);
    }
    return map;
  }, [workspaces, tabs]);

  const dockedApp =
    windowState.dockedAppId && windowState.entries[windowState.dockedAppId]?.mode === "docked"
      ? activeAppsById.get(windowState.dockedAppId) ?? null
      : null;

  const hasVisibleDockedApp = Boolean(dockedApp && navigationReady && mainView === "workspace");
  const clampedSplitWidth = clampSplitWidth(windowState.splitWidth, shellWidth);
  const maxSplitWidth = Math.max(
    MIN_SPLIT_WIDTH,
    Math.min(MAX_SPLIT_WIDTH, Math.floor(shellWidth * MAX_SPLIT_VIEWPORT_RATIO)),
  );

  // Build one stably ordered list of mounted app surfaces so React never reparents iframes.
  const mountedSurfaces = useMemo(() => {
    const ids = new Set<string>();
    for (const entry of Object.values(windowState.entries)) {
      if ((entry.mode === "docked" || entry.mode === "floating") && activeAppsById.has(entry.appId)) {
        ids.add(entry.appId);
      }
    }
    if (navigationReady && mainView === "workspace" && fullSelectedApp) {
      ids.add(fullSelectedApp.app_id);
    }

    const items: Array<{
      app: ActiveAppInstance;
      mode: WorkspaceAppWindowMode;
      floating: FloatingWindowState;
      visible: boolean;
    }> = [];

    for (const appId of Array.from(ids).sort()) {
      const app = activeAppsById.get(appId);
      if (!app) continue;
      const entry = windowState.entries[appId];
      const mode: WorkspaceAppWindowMode = entry?.mode ?? "full";
      const floating: FloatingWindowState = entry?.floating ?? {
        x: 64,
        y: 56,
        width: 460,
        height: 400,
        collapsed: false,
        zIndex: 45,
      };
      const visible =
        mode === "floating"
          ? true
          : mode === "docked"
            ? navigationReady && mainView === "workspace"
            : navigationReady && mainView === "workspace" && selection.activeAppId === app.app_id;
      items.push({ app, mode, floating, visible });
    }
    return items;
  }, [activeAppsById, fullSelectedApp, mainView, navigationReady, selection.activeAppId, windowState.entries]);

  const handleModeChange = useCallback((app: ActiveAppInstance, nextMode: WorkspaceAppWindowMode) => {
    workspaceAppWindowStore.setMode(app.app_id, app.workspace_id, nextMode, currentViewport());
    if (nextMode === "full") {
      workspaceAppsSelectionStore.openApp(app.workspace_id, app.app_id);
    } else {
      workspaceAppsSelectionStore.closeApp(app.app_id);
    }
  }, []);

  const handleBringToFront = useCallback((appId: string) => {
    workspaceAppWindowStore.bringToFront(appId);
  }, []);

  const handleFloatingInteractionChange = useCallback((active: boolean) => {
    setFloatingInteractingCount((count) => Math.max(0, count + (active ? 1 : -1)));
  }, []);

  const handleCloseApp = useCallback((appId: string) => {
    workspaceAppWindowStore.removeApp(appId);
    workspaceAppsSelectionStore.closeApp(appId);
  }, []);

  const handleSplitPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const startX = event.clientX;
      const startWidth = clampedSplitWidth;
      const measuredShellWidth = shellRef.current?.getBoundingClientRect().width || shellWidth;

      setResizingSplit(true);

      const onMove = (moveEvent: PointerEvent) => {
        const nextWidth = startWidth + (startX - moveEvent.clientX);
        workspaceAppWindowStore.setSplitWidth(nextWidth, measuredShellWidth);
      };

      const finish = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        splitCleanupRef.current = null;
        setResizingSplit(false);
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
      splitCleanupRef.current = finish;
    },
    [clampedSplitWidth, shellWidth],
  );

  const handleSplitKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        workspaceAppWindowStore.setSplitWidth(clampedSplitWidth + KEYBOARD_STEP_PX, shellWidth);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        workspaceAppWindowStore.setSplitWidth(clampedSplitWidth - KEYBOARD_STEP_PX, shellWidth);
      }
    },
    [clampedSplitWidth, shellWidth],
  );

  const pointerShieldActive = resizingSplit || floatingInteractingCount > 0;
  const panelWorkspace = selection.appsPanelWorkspaceId
    ? workspaceMap.get(selection.appsPanelWorkspaceId) ?? null
    : null;

  return (
    <div ref={shellRef} className="workspace-app-host-shell" data-testid="workspace-app-host-shell">
      {extraWorkspaceIds.map((wsId) => (
        <ExtraWorkspaceAppsFeed key={wsId} workspaceId={wsId} onSnapshot={handleExtraSnapshot} />
      ))}

      <div className="workspace-app-host-workspace">
        <div className="workspace-app-host-main">
          {children}

          {navigationReady && mainView === "workspace" && selection.appsPanelWorkspaceId && (
            <div className="absolute inset-0" style={{ zIndex: 26 }}>
              <WorkspaceAppsPanel
                workspaceId={selection.appsPanelWorkspaceId}
                workspaceName={panelWorkspace?.name}
                tabTitles={tabTitles}
                onClose={() => workspaceAppsSelectionStore.close()}
              />
            </div>
          )}

          {navigationReady &&
            mainView === "workspace" &&
            selection.activeAppId &&
            selection.activeAppWorkspaceId &&
            !fullSelectedApp && (
              <div className="absolute inset-0" style={{ zIndex: 26 }}>
                <Loader variant="region" label="Loading app" />
              </div>
            )}
        </div>

        {hasVisibleDockedApp && (
          <>
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize docked app split"
              aria-valuenow={clampedSplitWidth}
              aria-valuemin={MIN_SPLIT_WIDTH}
              aria-valuemax={maxSplitWidth}
              tabIndex={0}
              data-testid="workspace-app-split-divider"
              className={`workspace-app-split-handle${resizingSplit ? " is-dragging" : ""}`}
              title="Drag to resize split"
              onPointerDown={handleSplitPointerDown}
              onKeyDown={handleSplitKeyDown}
            />
            <div
              data-testid="workspace-app-docked-slot"
              className="workspace-app-docked-slot"
              style={{ width: `${clampedSplitWidth}px` }}
            />
          </>
        )}
      </div>

      {snapPreviewVisible && (
        <div
          data-testid="workspace-app-snap-preview"
          className="workspace-app-snap-zone"
          aria-hidden="true"
        >
          <PanelRight size={18} strokeWidth={1.8} />
          <strong>Drop here to dock right</strong>
          <span>Side-by-side split pane</span>
        </div>
      )}

      <div className="workspace-app-surfaces-layer" data-testid="workspace-app-surfaces-layer">
        {mountedSurfaces.map(({ app, mode, floating, visible }) => (
          <WorkspaceAppSurface
            key={app.app_id}
            app={app}
            workspaceName={workspaceMap.get(app.workspace_id)?.name}
            agentTabs={agentTabsByWorkspace.get(app.workspace_id) ?? EMPTY_AGENT_TABS}
            mode={mode}
            visible={visible}
            floating={floating}
            hasVisibleDockedApp={hasVisibleDockedApp}
            splitWidth={clampedSplitWidth}
            pointerShieldActive={pointerShieldActive}
            onModeChange={handleModeChange}
            onBringToFront={handleBringToFront}
            onSnapPreviewChange={setSnapPreviewVisible}
            onInteractionChange={handleFloatingInteractionChange}
            onClose={handleCloseApp}
          />
        ))}
      </div>
    </div>
  );
}
