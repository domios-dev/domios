import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { DEV_BUILD } from "../../lib/devBuild";
import { nativeBridge } from "../../lib/nativeBridge";
import type { Tab, Workspace } from "../../lib/types";
import { displayTitleForTab } from "../../store/multiplexer/tree";
import {
  resolveAppScope,
  useAllApps,
  useWorkspaceApps,
  useWorkspaceAppsSelection,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
} from "../../lib/workspaceApps";
import { Loader } from "../shared/Loader";
import type { WorkspaceAppAgentTab } from "./WorkspaceAppView";
import {
  WorkspaceAppSurface,
  type WorkspaceAppSurfaceProps,
} from "./WorkspaceAppSurface";
import { WorkspaceAppSnapPreview } from "./WorkspaceAppSnapPreview";
import { WorkspaceAppDragCardOverlay } from "./WorkspaceAppDragCardOverlay";
import { detachedAppDragStore, processDetachedWindowDragEvent } from "./detachedAppDragStore";
import { ensureMainWindowMetricsSubscribed } from "./mainWindowMetrics";
import { useWorkspaceAppFocus } from "./useWorkspaceAppFocus";
import {
  edgeSnapResultsEqual,
  shellBoundsFromViewport,
  type EdgeSnapResult,
  type ShellBounds,
  type StickyEdgeAnchor,
} from "./workspaceAppEdgeSnapModel";
import {
  closeWorkspaceAppWindow,
  focusWorkspaceAppWindow,
  getRememberedDetachedApp,
  isNativeDesktopAppWindowsSupported,
  markRememberedDetachedState,
  openWorkspaceAppWindow,
  restoreRememberedDetachedApps,
  subscribeWorkspaceAppRedock,
  subscribeWorkspaceAppWindowBounds,
  subscribeWorkspaceAppWindowClosed,
  subscribeWorkspaceAppWindowDrag,
  updateRememberedDetachedBounds,
  upsertRememberedDetachedApp,
  type DetachedAppWindowInfo,
} from "./workspaceAppNativeWindows";
import {
  canPruneWorkspaceApps,
  canPruneWorkspaceSurfaces,
  clampSplitWidth,
  DEFAULT_VIEWPORT,
  DOCKED_STACK_DIVIDER_HEIGHT,
  MAX_SPLIT_VIEWPORT_RATIO,
  MAX_SPLIT_WIDTH,
  MIN_SPLIT_WIDTH,
  minDockedRatioForHeight,
  resizeDockedStackRatios,
  tabSurface,
  type DockMoveDirection,
  type DockRightPosition,
  type FloatingAppRect,
  type FloatingWindowState,
  type ViewportSize,
  type WorkspaceAppWindowMode,
} from "./workspaceAppWindowModel";
import {
  SurfaceHostShellContext,
  surfaceDragOverlayStore,
  useSurfaceDragOverlay,
  type SurfaceHostShellValue,
} from "./surfaceHostContext";
import { computeDockedSurfaceSlots } from "../Terminal/tabWindowModel";
import {
  useWorkspaceAppWindowState,
  workspaceAppWindowStore,
} from "./workspaceAppWindowStore";
import "./workspaceApps.css";

export { WorkspaceAppSurface, useWorkspaceAppWindowState, type WorkspaceAppSurfaceProps };

const EMPTY_AGENT_TABS: readonly WorkspaceAppAgentTab[] = [];
const KEYBOARD_STEP_PX = 24;
const NO_SNAP: EdgeSnapResult = { kind: "none" };

function currentViewport(): ViewportSize {
  if (typeof window === "undefined") return DEFAULT_VIEWPORT;
  return {
    width: window.innerWidth || DEFAULT_VIEWPORT.width,
    height: window.innerHeight || DEFAULT_VIEWPORT.height,
  };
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
  const stackCleanupRef = useRef<(() => void) | null>(null);
  const didAutoRestoreRef = useRef(false);
  const mountedRef = useRef(true);
  const boundsSaveTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const pendingBoundsRef = useRef<Map<string, DetachedAppWindowInfo>>(new Map());
  const pruneGateOpenRef = useRef(false);
  const tabPruneGateOpenRef = useRef(false);

  const [shellBounds, setShellBounds] = useState<ShellBounds>(() =>
    shellBoundsFromViewport(currentViewport()),
  );
  const shellSize: ViewportSize = { width: shellBounds.width, height: shellBounds.height };
  const [extraFeeds, setExtraFeeds] = useState<Record<string, ExtraWorkspaceSnapshot>>({});
  const [snapPreview, setSnapPreview] = useState<EdgeSnapResult>(NO_SNAP);
  const externalDragOverlay = useSurfaceDragOverlay();
  const [floatingInteractingCount, setFloatingInteractingCount] = useState(0);
  const [detachedDragging, setDetachedDragging] = useState(false);
  const [resizingSplit, setResizingSplit] = useState(false);
  const [resizingStackDivider, setResizingStackDivider] = useState<number | null>(null);

  const getShellBounds = useCallback((): ShellBounds => {
    const rect = shellRef.current?.getBoundingClientRect();
    if (rect && rect.width > 0 && rect.height > 0) {
      return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
    }
    return shellBoundsFromViewport(currentViewport());
  }, []);

  useEffect(() => {
    ensureMainWindowMetricsSubscribed();
    return surfaceDragOverlayStore.registerShellBoundsGetter(getShellBounds);
  }, [getShellBounds]);

  const handleSnapPreviewChange = useCallback((next: EdgeSnapResult) => {
    setSnapPreview((prev) => (edgeSnapResultsEqual(prev, next) ? prev : next));
  }, []);

  const workspacesRef = useRef(workspaces);
  workspacesRef.current = workspaces;
  const onActivateWorkspaceRef = useRef(onActivateWorkspace);
  onActivateWorkspaceRef.current = onActivateWorkspace;
  const onClearOverlaysRef = useRef(onClearOverlays);
  onClearOverlaysRef.current = onClearOverlays;

  const { registerSurfaceElement, flushPendingFocus } = useWorkspaceAppFocus({
    onFocusDockedOrFloating: useCallback((wsId: string) => {
      if (wsId && workspacesRef.current.some((ws) => ws.id === wsId)) {
        onActivateWorkspaceRef.current(wsId);
      }
      onClearOverlaysRef.current();
    }, []),
  });

  const primaryWorkspaceId = selection.activeAppWorkspaceId ?? activeWorkspaceId ?? null;
  const primaryFeed = useWorkspaceApps(primaryWorkspaceId, Boolean(primaryWorkspaceId));
  const allAppsFeed = useAllApps(true);
  const allAppsFeedRef = useRef(allAppsFeed);
  allAppsFeedRef.current = allAppsFeed;
  const prevMainViewRef = useRef(mainView);

  const extraWorkspaceIds = useMemo(() => {
    const ids = new Set<string>();
    for (const entry of Object.values(windowState.entries)) {
      if (
        entry.surfaceKind === "app" &&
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

  const flushDetachedBounds = useCallback((appId?: string) => {
    if (appId) {
      const timer = boundsSaveTimersRef.current.get(appId);
      if (timer) {
        clearTimeout(timer);
        boundsSaveTimersRef.current.delete(appId);
      }
      const pending = pendingBoundsRef.current.get(appId);
      if (pending) {
        pendingBoundsRef.current.delete(appId);
        updateRememberedDetachedBounds(appId, pending);
      }
      return;
    }
    for (const timer of boundsSaveTimersRef.current.values()) clearTimeout(timer);
    boundsSaveTimersRef.current.clear();
    for (const [id, pending] of pendingBoundsRef.current.entries()) {
      updateRememberedDetachedBounds(id, pending);
    }
    pendingBoundsRef.current.clear();
  }, []);

  useEffect(() => {
    if (!primaryWorkspaceId || !primaryFeed.loaded || primaryFeed.loading) return;
    const activeIds = new Set(primaryFeed.active.map((item) => item.app_id));
    const gate = canPruneWorkspaceApps({
      loaded: primaryFeed.loaded,
      loading: primaryFeed.loading,
      activeAppIds: Array.from(activeIds),
      restoredAppIds: workspaceAppWindowStore.getRestoredAppIds(),
      hasPruneGateOpened: pruneGateOpenRef.current,
    });
    pruneGateOpenRef.current = gate.nextGateOpen;
    if (!gate.allowed) return;
    const currentEntries = workspaceAppWindowStore.get().entries;
    for (const entry of Object.values(currentEntries)) {
      if (
        entry.surfaceKind === "app" &&
        entry.mode === "detached" &&
        entry.workspaceId === primaryWorkspaceId &&
        !activeIds.has(entry.surfaceId) &&
        !allAppsFeedRef.current.active.some((app) => app.app_id === entry.surfaceId)
      ) {
        flushDetachedBounds(entry.surfaceId);
        markRememberedDetachedState(entry.surfaceId, false);
        void closeWorkspaceAppWindow(entry.surfaceId);
      }
    }
    workspaceAppWindowStore.pruneWorkspaceApps(primaryWorkspaceId, Array.from(activeIds));
  }, [primaryWorkspaceId, primaryFeed.active, primaryFeed.loaded, primaryFeed.loading, flushDetachedBounds]);

  useEffect(() => {
    if (!allAppsFeed.loaded || allAppsFeed.loading) return;
    const allLiveIds = new Set(allAppsFeed.active.map((item) => item.app_id));
    const gate = canPruneWorkspaceApps({
      loaded: allAppsFeed.loaded,
      loading: allAppsFeed.loading,
      activeAppIds: Array.from(allLiveIds),
      restoredAppIds: workspaceAppWindowStore.getRestoredAppIds(),
      hasPruneGateOpened: pruneGateOpenRef.current,
    });
    pruneGateOpenRef.current = gate.nextGateOpen;
    if (!gate.allowed) return;
    const primaryLiveIds = new Set(primaryFeed.active.map((item) => item.app_id));
    const currentEntries = workspaceAppWindowStore.get().entries;
    for (const entry of Object.values(currentEntries)) {
      if (entry.surfaceKind !== "app") continue;
      if (allLiveIds.has(entry.surfaceId)) continue;
      if (entry.workspaceId === primaryWorkspaceId && primaryLiveIds.has(entry.surfaceId)) continue;
      if (entry.mode === "detached") {
        flushDetachedBounds(entry.surfaceId);
        markRememberedDetachedState(entry.surfaceId, false);
        workspaceAppWindowStore.removeApp(entry.surfaceId);
        void closeWorkspaceAppWindow(entry.surfaceId);
      } else if (entry.mode === "docked" && !entry.workspaceId) {
        workspaceAppWindowStore.removeApp(entry.surfaceId);
      }
    }
  }, [
    allAppsFeed.active,
    allAppsFeed.loaded,
    allAppsFeed.loading,
    primaryFeed.active,
    primaryWorkspaceId,
    flushDetachedBounds,
  ]);

  useEffect(() => {
    if (!pruneGateOpenRef.current) return;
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

  useEffect(() => {
    let cancelled = false;
    const unsubs: Array<() => void> = [];

    void subscribeWorkspaceAppWindowBounds((info) => {
      if (cancelled) return;
      workspaceAppWindowStore.setDetachedBounds(info.app_id, info);
      pendingBoundsRef.current.set(info.app_id, info);
      const existingTimer = boundsSaveTimersRef.current.get(info.app_id);
      if (existingTimer) clearTimeout(existingTimer);
      boundsSaveTimersRef.current.set(
        info.app_id,
        setTimeout(() => {
          boundsSaveTimersRef.current.delete(info.app_id);
          const latest = pendingBoundsRef.current.get(info.app_id);
          if (latest) {
            pendingBoundsRef.current.delete(info.app_id);
            updateRememberedDetachedBounds(info.app_id, latest);
          }
        }, 250),
      );
    }).then((unsub) => {
      if (cancelled) unsub();
      else unsubs.push(unsub);
    });

    void subscribeWorkspaceAppWindowClosed(({ app_id }) => {
      if (cancelled) return;
      flushDetachedBounds(app_id);
      markRememberedDetachedState(app_id, false);
      if (workspaceAppWindowStore.get().entries[app_id]?.mode === "detached") {
        workspaceAppWindowStore.removeApp(app_id);
      }
    }).then((unsub) => {
      if (cancelled) unsub();
      else unsubs.push(unsub);
    });

    void subscribeWorkspaceAppRedock(({ app_id, workspace_id, target_mode }) => {
      if (cancelled) return;
      flushDetachedBounds(app_id);
      markRememberedDetachedState(app_id, false);
      const known =
        allAppsFeedRef.current.active.find((item) => item.app_id === app_id) ??
        lastKnownAppsRef.current.get(app_id);
      const wsId = known?.workspace_id ?? workspace_id ?? "";
      if (target_mode === "docked") {
        workspaceAppWindowStore.dockRight(app_id, wsId, "bottom", currentViewport());
        workspaceAppsSelectionStore.closeApp(app_id);
      } else {
        workspaceAppWindowStore.undockToTab(app_id, wsId, currentViewport());
        workspaceAppsSelectionStore.openApp(wsId, app_id);
      }
      void nativeBridge.window?.show().catch(() => {});
      void nativeBridge.window?.focus().catch(() => {});
    }).then((unsub) => {
      if (cancelled) unsub();
      else unsubs.push(unsub);
    });

    void subscribeWorkspaceAppWindowDrag((event) => {
      if (cancelled) return;
      processDetachedWindowDragEvent(event, {
        findApp: (appId) =>
          allAppsFeedRef.current.active.find((item) => item.app_id === appId) ??
          lastKnownAppsRef.current.get(appId) ??
          null,
        getShellBounds,
        getViewport: currentViewport,
        onDetachedDraggingChange: setDetachedDragging,
        onSnapPreviewChange: handleSnapPreviewChange,
        flushDetachedBounds,
        onEnsureWorkspaceView: () => onClearOverlaysRef.current(),
      });
    }).then((unsub) => {
      if (cancelled) unsub();
      else unsubs.push(unsub);
    });

    return () => {
      cancelled = true;
      detachedAppDragStore.cancelDrag();
      flushDetachedBounds();
      for (const unsub of unsubs) unsub();
    };
  }, [flushDetachedBounds, getShellBounds, handleSnapPreviewChange]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!isNativeDesktopAppWindowsSupported()) return;
    if (!allAppsFeed.loaded || allAppsFeed.loading || didAutoRestoreRef.current) return;
    didAutoRestoreRef.current = true;

    void restoreRememberedDetachedApps(allAppsFeedRef.current.active, {
      isCancelled: () => !mountedRef.current,
      onSyncDetached: (appId, workspaceId, info) => {
        workspaceAppWindowStore.detachToOsWindow(appId, workspaceId, currentViewport());
        if (info) workspaceAppWindowStore.setDetachedBounds(appId, info);
      },
    });
  }, [allAppsFeed.loaded, allAppsFeed.loading]);

  const targetWorkspaceId = selection.activeAppWorkspaceId;

  useEffect(() => {
    const key = selection.activeAppId
      ? `app:${selection.activeAppWorkspaceId ?? ""}:${selection.activeAppId}`
      : null;
    if (key && key !== lastSelectionKeyRef.current) {
      if (selection.activeAppId) {
        const selectedAppId = selection.activeAppId;
        const selectedWorkspaceId = selection.activeAppWorkspaceId ?? "";
        const currentMode = workspaceAppWindowStore.get().entries[selectedAppId]?.mode;
        if (currentMode === "detached") {
          lastSelectionKeyRef.current = null;
          workspaceAppsSelectionStore.closeApp(selectedAppId);
          void focusWorkspaceAppWindow(selectedAppId)
            .then((focused) => {
              if (!focused) {
                markRememberedDetachedState(selectedAppId, false);
                workspaceAppWindowStore.undockToTab(
                  selectedAppId,
                  selectedWorkspaceId,
                  currentViewport(),
                );
                workspaceAppsSelectionStore.openApp(selectedWorkspaceId, selectedAppId);
              }
            })
            .catch(() => {
              markRememberedDetachedState(selectedAppId, false);
              workspaceAppWindowStore.undockToTab(
                selectedAppId,
                selectedWorkspaceId,
                currentViewport(),
              );
              workspaceAppsSelectionStore.openApp(selectedWorkspaceId, selectedAppId);
            });
          return;
        }
      }
      if (targetWorkspaceId && workspaces.some((workspace) => workspace.id === targetWorkspaceId)) {
        onActivateWorkspace(targetWorkspaceId);
      }
      onClearOverlays();
    }
    lastSelectionKeyRef.current = key;
  }, [
    selection.activeAppId,
    selection.activeAppWorkspaceId,
    targetWorkspaceId,
    workspaces,
    onActivateWorkspace,
    onClearOverlays,
  ]);

  useEffect(() => {
    const wasWorkspace = prevMainViewRef.current === "workspace";
    prevMainViewRef.current = mainView;
    if (wasWorkspace && mainView !== "workspace" && selection.activeAppId) {
      workspaceAppsSelectionStore.close();
    }
  }, [mainView, selection.activeAppId]);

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
    if (!navigationReady) return;
    const allLiveTabIds = Object.keys(tabs);
    const gate = canPruneWorkspaceSurfaces({
      loaded: navigationReady,
      loading: false,
      activeSurfaceIds: allLiveTabIds,
      restoredSurfaceIds: workspaceAppWindowStore.getRestoredSurfaceIds("tab"),
      hasPruneGateOpened: tabPruneGateOpenRef.current,
    });
    tabPruneGateOpenRef.current = gate.nextGateOpen;
    if (!gate.allowed) return;
    const workspaceIds = new Set(workspaces.map((ws) => ws.id));
    for (const ws of workspaces) {
      workspaceAppWindowStore.pruneWorkspaceSurfaces("tab", ws.id, ws.tabs);
    }
    for (const entry of Object.values(workspaceAppWindowStore.get().entries)) {
      if (
        entry.surfaceKind === "tab" &&
        !tabs[entry.surfaceId] &&
        (!entry.workspaceId || !workspaceIds.has(entry.workspaceId))
      ) {
        workspaceAppWindowStore.removeSurface(tabSurface(entry.surfaceId));
      }
    }
  }, [navigationReady, tabs, workspaces]);

  useEffect(() => {
    const syncViewport = () => {
      const rect = shellRef.current?.getBoundingClientRect();
      const vp = currentViewport();
      const nextBounds: ShellBounds =
        rect && rect.width > 0 && rect.height > 0
          ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
          : shellBoundsFromViewport(vp);
      setShellBounds((prev) =>
        prev.left === nextBounds.left &&
        prev.top === nextBounds.top &&
        prev.width === nextBounds.width &&
        prev.height === nextBounds.height
          ? prev
          : nextBounds,
      );
      workspaceAppWindowStore.clampToViewport(vp, nextBounds);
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
      stackCleanupRef.current?.();
      stackCleanupRef.current = null;
    };
  }, []);

  const activeAppsById = useMemo(() => {
    const map = new Map<string, ActiveAppInstance>();
    const authoritativeWorkspaces = new Set<string>();
    const mergeApp = (app: ActiveAppInstance) => {
      const existing = map.get(app.app_id);
      if (!existing || app.revision >= existing.revision) {
        map.set(app.app_id, app);
        lastKnownAppsRef.current.set(app.app_id, app);
      }
    };
    for (const app of allAppsFeed.active) {
      mergeApp(app);
    }
    if (primaryWorkspaceId) {
      for (const app of primaryFeed.active) {
        mergeApp(app);
      }
      if (primaryFeed.loaded && !primaryFeed.loading) {
        authoritativeWorkspaces.add(primaryWorkspaceId);
      }
    }
    for (const wsId of extraWorkspaceIds) {
      const feed = extraFeeds[wsId];
      if (!feed) continue;
      for (const app of feed.active) {
        mergeApp(app);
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
  }, [
    allAppsFeed.active,
    primaryWorkspaceId,
    primaryFeed.active,
    primaryFeed.loaded,
    primaryFeed.loading,
    extraWorkspaceIds,
    extraFeeds,
    windowState.entries,
  ]);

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

  const visibleDockedSurfaceKeys = useMemo(() => {
    if (!navigationReady || mainView !== "workspace") return [];
    const ordered: string[] = [];
    for (const key of windowState.dockedRightOrder) {
      const entry = windowState.entries[key];
      if (!entry || entry.mode !== "docked") continue;
      if (entry.surfaceKind === "app" && activeAppsById.has(entry.surfaceId)) {
        ordered.push(key);
      } else if (entry.surfaceKind === "tab" && Boolean(tabs[entry.surfaceId])) {
        ordered.push(key);
      }
    }
    return ordered;
  }, [
    activeAppsById,
    mainView,
    navigationReady,
    tabs,
    windowState.dockedRightOrder,
    windowState.entries,
  ]);

  const hasVisibleDockedApp = visibleDockedSurfaceKeys.length > 0;
  const clampedSplitWidth = clampSplitWidth(windowState.splitWidth, shellSize.width);
  const maxSplitWidth = Math.max(
    MIN_SPLIT_WIDTH,
    Math.min(MAX_SPLIT_WIDTH, Math.floor(shellSize.width * MAX_SPLIT_VIEWPORT_RATIO)),
  );

  const dockedStackMetrics = useMemo(
    () =>
      computeDockedSurfaceSlots(
        visibleDockedSurfaceKeys,
        windowState.dockedRightRatios,
        shellBounds,
        clampedSplitWidth,
      ),
    [clampedSplitWidth, shellBounds, visibleDockedSurfaceKeys, windowState.dockedRightRatios],
  );

  // Flat sorted order keeps React from reparenting iframes across mode and stack-order transitions.
  const mountedSurfaces = useMemo(() => {
    const ids = new Set<string>();
    for (const entry of Object.values(windowState.entries)) {
      if (
        entry.surfaceKind === "app" &&
        (entry.mode === "docked" || entry.mode === "floating") &&
        activeAppsById.has(entry.surfaceId)
      ) {
        ids.add(entry.surfaceId);
      }
    }
    if (
      navigationReady &&
      mainView === "workspace" &&
      fullSelectedApp &&
      windowState.entries[fullSelectedApp.app_id]?.mode !== "detached"
    ) {
      ids.add(fullSelectedApp.app_id);
    }

    const items: Array<{
      app: ActiveAppInstance;
      mode: WorkspaceAppWindowMode;
      floating: FloatingWindowState;
      edgeAnchor: StickyEdgeAnchor | null;
      visible: boolean;
    }> = [];

    for (const appId of Array.from(ids).sort()) {
      const app = activeAppsById.get(appId);
      if (!app) continue;
      const entry = windowState.entries[appId];
      const mode: WorkspaceAppWindowMode = entry?.mode ?? "full";
      if (mode === "detached") continue;
      const floating: FloatingWindowState = entry?.floating ?? {
        x: 64,
        y: 56,
        width: 460,
        height: 400,
        zIndex: 45,
      };
      const edgeAnchor: StickyEdgeAnchor | null = entry?.edgeAnchor ?? null;
      const visible =
        mode === "floating"
          ? true
          : mode === "docked"
            ? navigationReady && mainView === "workspace"
            : navigationReady && mainView === "workspace" && selection.activeAppId === app.app_id;
      items.push({ app, mode, floating, edgeAnchor, visible });
    }
    return items;
  }, [activeAppsById, fullSelectedApp, mainView, navigationReady, selection.activeAppId, windowState.entries]);

  useEffect(() => {
    for (const item of mountedSurfaces) {
      flushPendingFocus(item.app.app_id, item.mode, item.visible);
    }
  }, [mountedSurfaces, flushPendingFocus]);

  const handleModeChange = useCallback((app: ActiveAppInstance, nextMode: WorkspaceAppWindowMode) => {
    workspaceAppWindowStore.setMode(app.app_id, app.workspace_id, nextMode, currentViewport());
    if (nextMode === "full") {
      workspaceAppsSelectionStore.openApp(app.workspace_id, app.app_id);
    } else {
      workspaceAppsSelectionStore.closeApp(app.app_id);
    }
  }, []);

  const handleDockRight = useCallback((app: ActiveAppInstance, position?: DockRightPosition) => {
    workspaceAppWindowStore.dockRight(app.app_id, app.workspace_id, position, currentViewport());
    workspaceAppsSelectionStore.closeApp(app.app_id);
  }, []);

  const handleStickFloating = useCallback(
    (app: ActiveAppInstance, rect: FloatingAppRect, anchor: StickyEdgeAnchor) => {
      workspaceAppWindowStore.stickFloating(
        app.app_id,
        app.workspace_id,
        rect,
        anchor,
        currentViewport(),
        getShellBounds(),
      );
      workspaceAppsSelectionStore.closeApp(app.app_id);
    },
    [getShellBounds],
  );

  const handleMoveDocked = useCallback((appId: string, direction: DockMoveDirection) => {
    workspaceAppWindowStore.moveDockedRight(appId, direction);
  }, []);

  const handlePopOut = useCallback(
    (app: ActiveAppInstance, overrideBounds?: FloatingAppRect) => {
      if (!isNativeDesktopAppWindowsSupported()) {
        handleModeChange(app, "floating");
        return;
      }
      const remembered = getRememberedDetachedApp(app);
      const cachedBounds = workspaceAppWindowStore.getDetachedBounds(app.app_id);
      const x = overrideBounds?.x ?? cachedBounds?.x ?? remembered?.x;
      const y = overrideBounds?.y ?? cachedBounds?.y ?? remembered?.y;
      const width = overrideBounds?.width ?? cachedBounds?.width ?? remembered?.width;
      const height = overrideBounds?.height ?? cachedBounds?.height ?? remembered?.height;

      workspaceAppWindowStore.detachToOsWindow(app.app_id, app.workspace_id, currentViewport());
      workspaceAppsSelectionStore.closeApp(app.app_id);
      upsertRememberedDetachedApp({
        appId: app.app_id,
        slug: app.slug ?? null,
        scope: resolveAppScope(app),
        workspaceId: app.workspace_id,
        title: app.title,
        detached: true,
        x,
        y,
        width,
        height,
      });

      void openWorkspaceAppWindow({
        appId: app.app_id,
        workspaceId: app.workspace_id,
        title: app.title,
        x,
        y,
        width,
        height,
      })
        .then((opened) => {
          if (!opened) return;
          workspaceAppWindowStore.setDetachedBounds(app.app_id, opened);
          upsertRememberedDetachedApp({
            appId: app.app_id,
            slug: app.slug ?? null,
            scope: resolveAppScope(app),
            workspaceId: app.workspace_id,
            title: app.title,
            detached: true,
            x: opened.x,
            y: opened.y,
            width: opened.width,
            height: opened.height,
          });
        })
        .catch((error: unknown) => {
          if (DEV_BUILD) {
            console.warn("[workspace-apps] failed to open detached OS window:", error);
          }
          markRememberedDetachedState(app.app_id, false);
          workspaceAppWindowStore.setMode(app.app_id, app.workspace_id, "floating", currentViewport());
        });
    },
    [handleModeChange],
  );

  const activeAppsByIdRef = useRef(activeAppsById);
  activeAppsByIdRef.current = activeAppsById;

  useEffect(() => {
    return surfaceDragOverlayStore.registerAppTearOffHandler((appId, bounds) => {
      const targetApp =
        activeAppsByIdRef.current.get(appId) ?? lastKnownAppsRef.current.get(appId) ?? null;
      if (!targetApp) return false;
      handlePopOut(targetApp, bounds);
      return true;
    });
  }, [handlePopOut]);

  const handleBringToFront = useCallback((appId: string) => {
    workspaceAppWindowStore.bringToFront(appId);
  }, []);

  const handleFloatingInteractionChange = useCallback((active: boolean) => {
    setFloatingInteractingCount((count) => Math.max(0, count + (active ? 1 : -1)));
  }, []);

  const handleDismissAppView = useCallback((appId: string) => {
    workspaceAppWindowStore.removeApp(appId);
    workspaceAppsSelectionStore.closeApp(appId);
  }, []);

  const handleStopApp = useCallback(
    (appId: string) => {
      flushDetachedBounds(appId);
      markRememberedDetachedState(appId, false);
      workspaceAppWindowStore.removeApp(appId);
      workspaceAppsSelectionStore.closeApp(appId);
      void closeWorkspaceAppWindow(appId);
    },
    [flushDetachedBounds],
  );

  const handleSplitPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const startX = event.clientX;
      const startWidth = clampedSplitWidth;
      const measuredShellWidth = shellRef.current?.getBoundingClientRect().width || shellSize.width;

      setResizingSplit(true);

      const onMove = (moveEvent: PointerEvent) => {
        const nextWidth = startWidth + (startX - moveEvent.clientX);
        workspaceAppWindowStore.setSplitWidth(nextWidth, measuredShellWidth, { persist: false });
      };

      const finish = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        splitCleanupRef.current = null;
        setResizingSplit(false);
        workspaceAppWindowStore.persistLayout();
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
      splitCleanupRef.current = finish;
    },
    [clampedSplitWidth, shellSize.width],
  );

  const handleSplitKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        workspaceAppWindowStore.setSplitWidth(clampedSplitWidth + KEYBOARD_STEP_PX, shellSize.width);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        workspaceAppWindowStore.setSplitWidth(clampedSplitWidth - KEYBOARD_STEP_PX, shellSize.width);
      }
    },
    [clampedSplitWidth, shellSize.width],
  );

  const handleStackDividerPointerDown = useCallback(
    (dividerIndex: number, event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const startY = event.clientY;
      const startRatios = dockedStackMetrics.ratios;
      const measuredHeight = shellRef.current?.getBoundingClientRect().height || shellSize.height;

      setResizingStackDivider(dividerIndex);

      const onMove = (moveEvent: PointerEvent) => {
        const nextRatios = resizeDockedStackRatios(
          startRatios,
          dividerIndex,
          moveEvent.clientY - startY,
          measuredHeight,
        );
        workspaceAppWindowStore.setDockedRightRatios(nextRatios, measuredHeight, { persist: false });
      };

      const finish = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        stackCleanupRef.current = null;
        setResizingStackDivider(null);
        workspaceAppWindowStore.persistLayout();
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
      stackCleanupRef.current = finish;
    },
    [dockedStackMetrics.ratios, shellSize.height],
  );

  const handleStackDividerKeyDown = useCallback(
    (dividerIndex: number, event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === "ArrowUp") {
        event.preventDefault();
        workspaceAppWindowStore.resizeDockedStackDivider(
          dividerIndex,
          -KEYBOARD_STEP_PX,
          shellSize.height,
        );
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        workspaceAppWindowStore.resizeDockedStackDivider(
          dividerIndex,
          KEYBOARD_STEP_PX,
          shellSize.height,
        );
      }
    },
    [shellSize.height],
  );

  const pointerShieldActive =
    resizingSplit || resizingStackDivider !== null || floatingInteractingCount > 0;
  const minStackRatio = minDockedRatioForHeight(visibleDockedSurfaceKeys.length, shellSize.height);
  const activeSnapPreview =
    snapPreview.kind !== "none" ? snapPreview : externalDragOverlay.snap;
  const anySnapDragActive =
    floatingInteractingCount > 0 || detachedDragging || externalDragOverlay.dragActive;

  const hostShellContextValue = useMemo<SurfaceHostShellValue>(
    () => ({
      shellBounds,
      getShellBounds,
      splitWidth: clampedSplitWidth,
      dockedCount: visibleDockedSurfaceKeys.length,
      dockedSlotsByKey: dockedStackMetrics.slotsByKey,
      dockedVisible: navigationReady && mainView === "workspace",
      pointerShieldActive,
      onSnapPreviewChange: handleSnapPreviewChange,
      onInteractionChange: handleFloatingInteractionChange,
    }),
    [
      clampedSplitWidth,
      dockedStackMetrics.slotsByKey,
      getShellBounds,
      handleFloatingInteractionChange,
      handleSnapPreviewChange,
      mainView,
      navigationReady,
      pointerShieldActive,
      shellBounds,
      visibleDockedSurfaceKeys.length,
    ],
  );

  return (
    <SurfaceHostShellContext.Provider value={hostShellContextValue}>
    <div ref={shellRef} className="workspace-app-host-shell" data-testid="workspace-app-host-shell">
      {extraWorkspaceIds.map((wsId) => (
        <ExtraWorkspaceAppsFeed key={wsId} workspaceId={wsId} onSnapshot={handleExtraSnapshot} />
      ))}

      <div className="workspace-app-host-workspace">
        <div className="workspace-app-host-main">
          {children}

          {navigationReady &&
            mainView === "workspace" &&
            selection.activeAppId &&
            selection.activeAppWorkspaceId &&
            (windowState.entries[selection.activeAppId]?.mode ?? "full") === "full" &&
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
              data-docked-count={String(visibleDockedSurfaceKeys.length)}
              className="workspace-app-docked-slot"
              style={{ width: `${clampedSplitWidth}px` }}
            />
          </>
        )}
      </div>

      <WorkspaceAppSnapPreview
        snap={activeSnapPreview}
        dragActive={anySnapDragActive}
      />

      <WorkspaceAppDragCardOverlay />

      <div className="workspace-app-surfaces-layer" data-testid="workspace-app-surfaces-layer">
        {mountedSurfaces.map(({ app, mode, floating, edgeAnchor, visible }) => (
          <WorkspaceAppSurface
            key={app.app_id}
            app={app}
            workspaceName={workspaceMap.get(app.workspace_id)?.name}
            agentTabs={agentTabsByWorkspace.get(app.workspace_id) ?? EMPTY_AGENT_TABS}
            mode={mode}
            visible={visible}
            floating={floating}
            edgeAnchor={edgeAnchor}
            hasVisibleDockedApp={hasVisibleDockedApp}
            dockedCount={visibleDockedSurfaceKeys.length}
            dockedSlot={mode === "docked" ? dockedStackMetrics.slotsByKey.get(app.app_id) ?? null : null}
            splitWidth={clampedSplitWidth}
            pointerShieldActive={pointerShieldActive}
            getShellBounds={getShellBounds}
            onModeChange={handleModeChange}
            onDockRight={handleDockRight}
            onStickFloating={handleStickFloating}
            onTearOffToDetached={handlePopOut}
            onMoveDocked={handleMoveDocked}
            onPopOut={handlePopOut}
            onBringToFront={handleBringToFront}
            onSnapPreviewChange={handleSnapPreviewChange}
            onInteractionChange={handleFloatingInteractionChange}
            onSurfaceRef={registerSurfaceElement}
            onClose={handleDismissAppView}
            onStop={handleStopApp}
          />
        ))}
        {dockedStackMetrics.dividerTops.map((topCss, index) => {
          const upperRatio = dockedStackMetrics.ratios[index] ?? 0.5;
          const pairTotal = upperRatio + (dockedStackMetrics.ratios[index + 1] ?? 0.5);
          return (
            <div
              key={`dock-stack-divider-${index}`}
              role="separator"
              aria-orientation="horizontal"
              aria-label={`Resize docked apps ${index + 1} and ${index + 2}`}
              aria-valuenow={Math.round(upperRatio * 100)}
              aria-valuemin={Math.round(minStackRatio * 100)}
              aria-valuemax={Math.round(Math.max(minStackRatio, pairTotal - minStackRatio) * 100)}
              tabIndex={0}
              data-testid={`workspace-app-dock-stack-divider-${index}`}
              className={`workspace-app-dock-stack-handle${resizingStackDivider === index ? " is-dragging" : ""}`}
              style={{
                top: topCss,
                right: 0,
                width: `${clampedSplitWidth}px`,
                height: `${DOCKED_STACK_DIVIDER_HEIGHT}px`,
              }}
              title="Drag to resize stacked apps"
              onPointerDown={(event) => handleStackDividerPointerDown(index, event)}
              onKeyDown={(event) => handleStackDividerKeyDown(index, event)}
            />
          );
        })}
      </div>
    </div>
    </SurfaceHostShellContext.Provider>
  );
}
