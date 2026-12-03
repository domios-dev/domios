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
import type { Tab, Workspace } from "../../lib/types";
import { displayTitleForTab } from "../../store/multiplexer/tree";
import { usePairedWorkspaceInventory } from "../../store/multiplexer/context";
import {
  isSurfaceWorkspaceApp,
  resolveAppScope,
  surfaceTabIdFromAppId,
  useAllApps,
  useWorkspaceApps,
  useWorkspaceAppsSelection,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
} from "../../lib/workspaceApps";
import { useOptionalMuxActions } from "../Extensions/useOptionalMux";
import { Loader } from "../shared/Loader";
import type { WorkspaceAppAgentTab } from "./WorkspaceAppView";
import {
  WorkspaceAppSurface,
  type WorkspaceAppSurfaceProps,
} from "./WorkspaceAppSurface";
import { WorkspaceAppSnapPreview } from "./WorkspaceAppSnapPreview";
import { WorkspaceAppDragCardOverlay } from "./WorkspaceAppDragCardOverlay";
import { ensureMainWindowMetricsSubscribed } from "./mainWindowMetrics";
import { useWorkspaceAppDetachedBridge } from "./useWorkspaceAppDetachedBridge";
import { useWorkspaceAppFocus } from "./useWorkspaceAppFocus";
import {
  shellBoundsFromViewport,
  type EdgeSnapResult,
  type ShellBounds,
  type StickyEdgeAnchor,
  type TearOffDragHandoff,
} from "./workspaceAppEdgeSnapModel";
import {
  closeWorkspaceAppWindow,
  focusWorkspaceAppWindow,
  getRememberedDetachedApp,
  isNativeDesktopAppWindowsSupported,
  markRememberedDetachedState,
  openWorkspaceAppWindow,
  restoreRememberedDetachedApps,
  upsertRememberedDetachedApp,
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
  useDndPointerShieldActive,
  useSurfaceDragOverlay,
  type SurfaceHostShellValue,
} from "./surfaceHostContext";
import { computeDockedSurfaceSlots } from "../Terminal/tabWindowModel";
import {
  useWorkspaceAppWindowState,
  workspaceAppWindowStore,
} from "./workspaceAppWindowStore";
import {
  ExtraPeerAppsFeed,
  ExtraWorkspaceAppsFeed,
  updateExtraFeedRecord,
  type ExtraWorkspaceSnapshot,
} from "./workspaceAppHostFeeds";
import "./workspaceApps.css";

export { WorkspaceAppSurface, useWorkspaceAppWindowState, type WorkspaceAppSurfaceProps };

const EMPTY_AGENT_TABS: readonly WorkspaceAppAgentTab[] = [];
const KEYBOARD_STEP_PX = 24;

function HostSnapPreviewOverlay() {
  const overlay = useSurfaceDragOverlay();
  return <WorkspaceAppSnapPreview snap={overlay.snap} dragActive={overlay.dragActive} />;
}

function currentViewport(): ViewportSize {
  if (typeof window === "undefined") return DEFAULT_VIEWPORT;
  return {
    width: window.innerWidth || DEFAULT_VIEWPORT.width,
    height: window.innerHeight || DEFAULT_VIEWPORT.height,
  };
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
  const muxActions = useOptionalMuxActions();
  const { peerWorkspaces } = usePairedWorkspaceInventory();

  const shellRef = useRef<HTMLDivElement | null>(null);
  const lastSelectionKeyRef = useRef<string | null>(null);
  const lastKnownAppsRef = useRef<Map<string, ActiveAppInstance>>(new Map());
  const splitCleanupRef = useRef<(() => void) | null>(null);
  const stackCleanupRef = useRef<(() => void) | null>(null);
  const didAutoRestoreRef = useRef(false);
  const mountedRef = useRef(true);
  const pruneGateOpenRef = useRef(false);
  const tabPruneGateOpenRef = useRef(false);

  const [shellBounds, setShellBounds] = useState<ShellBounds>(() =>
    shellBoundsFromViewport(currentViewport()),
  );
  const shellSize: ViewportSize = { width: shellBounds.width, height: shellBounds.height };
  const [extraFeeds, setExtraFeeds] = useState<Record<string, ExtraWorkspaceSnapshot>>({});
  const [extraPeerFeeds, setExtraPeerFeeds] = useState<Record<string, ExtraWorkspaceSnapshot>>({});
  const dndPointerShieldActive = useDndPointerShieldActive();
  const [floatingInteractingCount, setFloatingInteractingCount] = useState(0);
  const [resizingSplit, setResizingSplit] = useState(false);
  const [resizingStackDivider, setResizingStackDivider] = useState<number | null>(null);
  const detachedDraggingRef = useRef(false);
  const floatingInteractingRef = useRef(0);
  const resizingSplitRef = useRef(false);
  const resizingStackDividerRef = useRef<number | null>(null);

  const syncHostPointerShield = useCallback(() => {
    surfaceDragOverlayStore.setHostPointerShield(
      floatingInteractingRef.current > 0 ||
        resizingSplitRef.current ||
        resizingStackDividerRef.current !== null,
    );
  }, []);

  const syncHostDragActive = useCallback(() => {
    surfaceDragOverlayStore.setHostDragActive(
      floatingInteractingRef.current > 0 || detachedDraggingRef.current,
    );
    syncHostPointerShield();
  }, [syncHostPointerShield]);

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
    surfaceDragOverlayStore.setHostSnap(next);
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

  const selectedPeerId = selection.activeAppPeerId ?? null;
  const primaryWorkspaceId = selection.activeAppWorkspaceId ?? activeWorkspaceId ?? null;
  const primaryPeerId = selection.activeAppWorkspaceId ? selectedPeerId : null;
  const primaryFeed = useWorkspaceApps(primaryWorkspaceId, Boolean(primaryWorkspaceId), primaryPeerId);
  const allAppsFeed = useAllApps(true);
  const selectedPeerAllAppsFeed = useAllApps(Boolean(selectedPeerId), selectedPeerId);
  const allAppsFeedRef = useRef(allAppsFeed);
  allAppsFeedRef.current = allAppsFeed;
  const allActiveAppsRef = useRef<readonly ActiveAppInstance[]>(allAppsFeed.active);
  allActiveAppsRef.current = allAppsFeed.active;
  const prevMainViewRef = useRef(mainView);

  const extraWorkspaceIds = useMemo(() => {
    const ids = new Set<string>();
    for (const entry of Object.values(windowState.entries)) {
      if (
        entry.surfaceKind === "app" &&
        (entry.mode === "docked" || entry.mode === "floating") &&
        !workspaceAppsSelectionStore.getAppPeer(entry.surfaceId) &&
        entry.workspaceId !== primaryWorkspaceId
      ) {
        ids.add(entry.workspaceId);
      }
    }
    return Array.from(ids).sort();
  }, [windowState.entries, primaryWorkspaceId]);

  const extraPeerIds = useMemo(() => {
    const ids = new Set<string>();
    for (const entry of Object.values(windowState.entries)) {
      if (entry.surfaceKind === "app" && (entry.mode === "docked" || entry.mode === "floating")) {
        const ownerPeer = workspaceAppsSelectionStore.getAppPeer(entry.surfaceId);
        if (ownerPeer && ownerPeer !== selectedPeerId) ids.add(ownerPeer);
      }
    }
    return Array.from(ids).sort();
  }, [windowState.entries, selectedPeerId]);

  const handleExtraSnapshot = useCallback((workspaceId: string, snapshot: ExtraWorkspaceSnapshot) => {
    setExtraFeeds((prev) => updateExtraFeedRecord(prev, workspaceId, snapshot));
  }, []);

  const handleExtraPeerSnapshot = useCallback((peerId: string, snapshot: ExtraWorkspaceSnapshot) => {
    setExtraPeerFeeds((prev) => updateExtraFeedRecord(prev, peerId, snapshot));
  }, []);

  const handleDetachedDraggingChange = useCallback(
    (active: boolean) => {
      detachedDraggingRef.current = active;
      syncHostDragActive();
    },
    [syncHostDragActive],
  );

  const { flushDetachedBounds } = useWorkspaceAppDetachedBridge({
    allAppsRef: allActiveAppsRef,
    lastKnownAppsRef,
    getShellBounds,
    onDetachedDraggingChange: handleDetachedDraggingChange,
    onSnapPreviewChange: handleSnapPreviewChange,
    onEnsureWorkspaceView: () => onClearOverlaysRef.current(),
  });

  useEffect(() => {
    if (!primaryWorkspaceId || primaryPeerId || !primaryFeed.loaded || primaryFeed.loading) return;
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
        !workspaceAppsSelectionStore.getAppPeer(entry.surfaceId) &&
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
  }, [primaryWorkspaceId, primaryPeerId, primaryFeed.active, primaryFeed.loaded, primaryFeed.loading, flushDetachedBounds]);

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
    const primaryLiveIds = primaryPeerId ? new Set<string>() : new Set(primaryFeed.active.map((item) => item.app_id));
    const currentEntries = workspaceAppWindowStore.get().entries;
    for (const entry of Object.values(currentEntries)) {
      if (entry.surfaceKind !== "app") continue;
      if (workspaceAppsSelectionStore.getAppPeer(entry.surfaceId)) continue;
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
    primaryPeerId,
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
      ? `app:${selectedPeerId ?? "self"}:${selection.activeAppWorkspaceId ?? ""}:${selection.activeAppId}`
      : null;
    if (key && key !== lastSelectionKeyRef.current) {
      if (selection.activeAppId && !selectedPeerId) {
        const selectedAppId = selection.activeAppId;
        const selectedWorkspaceId = selection.activeAppWorkspaceId ?? "";
        const surfaceTabId = surfaceTabIdFromAppId(selectedAppId);
        if (surfaceTabId) {
          lastSelectionKeyRef.current = null;
          onClearOverlays();
          workspaceAppsSelectionStore.closeApp(selectedAppId);
          void muxActions?.selectTabByTab(selectedWorkspaceId, surfaceTabId);
          return;
        }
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
      if (!selectedPeerId && targetWorkspaceId && workspaces.some((workspace) => workspace.id === targetWorkspaceId)) {
        onActivateWorkspace(targetWorkspaceId);
      }
      onClearOverlays();
    }
    lastSelectionKeyRef.current = key;
  }, [
    selection.activeAppId,
    selection.activeAppWorkspaceId,
    selectedPeerId,
    targetWorkspaceId,
    workspaces,
    muxActions,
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
    if (!navigationReady || !targetWorkspaceId || selectedPeerId) return;
    if (
      !workspaces.some((workspace) => workspace.id === targetWorkspaceId) &&
      !allAppsFeed.active.some((app) => app.app_id === selection.activeAppId)
    ) {
      workspaceAppsSelectionStore.close();
    }
  }, [navigationReady, targetWorkspaceId, selectedPeerId, workspaces, allAppsFeed.active, selection.activeAppId]);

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
      floatingInteractingRef.current = 0;
      resizingSplitRef.current = false;
      resizingStackDividerRef.current = null;
      surfaceDragOverlayStore.clearHost();
    };
  }, []);

  const { activeAppsById, appPeerById } = useMemo(() => {
    const map = new Map<string, ActiveAppInstance>();
    const peers = new Map<string, string>();
    const authoritativeWorkspaces = new Set<string>();
    const mergeApp = (app: ActiveAppInstance, ownerPeer: string | null = null) => {
      if (isSurfaceWorkspaceApp(app)) return;
      const existing = map.get(app.app_id);
      if (!existing || app.revision >= existing.revision || ownerPeer !== null) {
        map.set(app.app_id, app);
        if (ownerPeer) peers.set(app.app_id, ownerPeer);
        else peers.delete(app.app_id);
        lastKnownAppsRef.current.set(app.app_id, app);
      }
    };
    for (const app of allAppsFeed.active) mergeApp(app);
    if (primaryWorkspaceId && !primaryPeerId) {
      for (const app of primaryFeed.active) mergeApp(app);
      if (primaryFeed.loaded && !primaryFeed.loading) authoritativeWorkspaces.add(primaryWorkspaceId);
    }
    for (const wsId of extraWorkspaceIds) {
      const feed = extraFeeds[wsId];
      if (!feed) continue;
      for (const app of feed.active) mergeApp(app);
      if (feed.loaded && !feed.loading) authoritativeWorkspaces.add(wsId);
    }
    for (const peerId of extraPeerIds) {
      const feed = extraPeerFeeds[peerId];
      if (!feed) continue;
      for (const app of feed.active) mergeApp(app, peerId);
    }
    if (selectedPeerId) {
      for (const app of selectedPeerAllAppsFeed.active) mergeApp(app, selectedPeerId);
      if (primaryPeerId === selectedPeerId) {
        for (const app of primaryFeed.active) mergeApp(app, selectedPeerId);
      }
    }
    for (const [appId, cached] of lastKnownAppsRef.current.entries()) {
      if (map.has(appId)) continue;
      const rememberedPeer = workspaceAppsSelectionStore.getAppPeer(appId);
      if (!rememberedPeer && authoritativeWorkspaces.has(cached.workspace_id)) {
        lastKnownAppsRef.current.delete(appId);
      } else if (windowState.entries[appId]) {
        map.set(appId, cached);
        if (rememberedPeer) peers.set(appId, rememberedPeer);
      } else {
        lastKnownAppsRef.current.delete(appId);
      }
    }
    return { activeAppsById: map, appPeerById: peers };
  }, [
    allAppsFeed.active,
    primaryWorkspaceId,
    primaryPeerId,
    primaryFeed.active,
    primaryFeed.loaded,
    primaryFeed.loading,
    selectedPeerId,
    selectedPeerAllAppsFeed.active,
    extraWorkspaceIds,
    extraFeeds,
    extraPeerIds,
    extraPeerFeeds,
    windowState.entries,
  ]);

  const appPeerByIdRef = useRef(appPeerById);
  appPeerByIdRef.current = appPeerById;

  const fullSelectedApp = useMemo(() => {
    if (!selection.activeAppId) return null;
    if (selectedPeerId) {
      return (
        selectedPeerAllAppsFeed.active.find((app) => app.app_id === selection.activeAppId) ??
        (primaryPeerId === selectedPeerId
          ? primaryFeed.active.find((app) => app.app_id === selection.activeAppId) ?? null
          : null)
      );
    }
    return activeAppsById.get(selection.activeAppId) ?? null;
  }, [selection.activeAppId, selectedPeerId, selectedPeerAllAppsFeed.active, primaryPeerId, primaryFeed.active, activeAppsById]);

  useEffect(() => {
    if (!selection.activeAppId || fullSelectedApp) return;
    if (selectedPeerId) {
      if (
        selectedPeerAllAppsFeed.loaded &&
        !selectedPeerAllAppsFeed.loading &&
        (!primaryWorkspaceId || (primaryFeed.loaded && !primaryFeed.loading))
      ) {
        workspaceAppsSelectionStore.closeApp(selection.activeAppId, selectedPeerId);
      }
      return;
    }
    if (
      selection.activeAppWorkspaceId === primaryWorkspaceId &&
      primaryFeed.loaded &&
      !primaryFeed.loading
    ) {
      workspaceAppsSelectionStore.closeApp(selection.activeAppId);
    }
  }, [
    selection.activeAppId,
    selection.activeAppWorkspaceId,
    selectedPeerId,
    selectedPeerAllAppsFeed.loaded,
    selectedPeerAllAppsFeed.loading,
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

  const remoteWorkspaceMeta = useMemo(() => {
    const names = new Map<string, string>();
    const agentTabs = new Map<string, WorkspaceAppAgentTab[]>();
    for (const entry of peerWorkspaces ?? []) {
      const key = `${entry.peerId}:${entry.workspace.id}`;
      names.set(key, entry.workspace.name);
      const list: WorkspaceAppAgentTab[] = [];
      for (const session of entry.tabs) {
        if (session.peerId) continue;
        if (session.tab.agent_type || session.tab.backing?.kind === "chat_backend") {
          list.push({ id: session.tab.id, title: displayTitleForTab(session.tab) });
        }
      }
      agentTabs.set(key, list);
    }
    return { names, agentTabs };
  }, [peerWorkspaces]);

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
    const ownerPeer = appPeerByIdRef.current.get(app.app_id) ?? workspaceAppsSelectionStore.getAppPeer(app.app_id);
    workspaceAppsSelectionStore.rememberAppPeer(app.app_id, ownerPeer);
    workspaceAppWindowStore.setMode(app.app_id, app.workspace_id, nextMode, currentViewport());
    if (nextMode === "full") {
      workspaceAppsSelectionStore.openApp(app.workspace_id, app.app_id, ownerPeer);
    } else {
      workspaceAppsSelectionStore.closeApp(app.app_id, ownerPeer ?? undefined);
    }
  }, []);

  const handleDockRight = useCallback((app: ActiveAppInstance, position?: DockRightPosition) => {
    const ownerPeer = appPeerByIdRef.current.get(app.app_id) ?? workspaceAppsSelectionStore.getAppPeer(app.app_id);
    workspaceAppsSelectionStore.rememberAppPeer(app.app_id, ownerPeer);
    workspaceAppWindowStore.dockRight(app.app_id, app.workspace_id, position, currentViewport());
    workspaceAppsSelectionStore.closeApp(app.app_id, ownerPeer ?? undefined);
  }, []);

  const handleStickFloating = useCallback(
    (app: ActiveAppInstance, rect: FloatingAppRect, anchor: StickyEdgeAnchor) => {
      const ownerPeer = appPeerByIdRef.current.get(app.app_id) ?? workspaceAppsSelectionStore.getAppPeer(app.app_id);
      workspaceAppsSelectionStore.rememberAppPeer(app.app_id, ownerPeer);
      workspaceAppWindowStore.stickFloating(
        app.app_id,
        app.workspace_id,
        rect,
        anchor,
        currentViewport(),
        getShellBounds(),
      );
      workspaceAppsSelectionStore.closeApp(app.app_id, ownerPeer ?? undefined);
    },
    [getShellBounds],
  );

  const handleMoveDocked = useCallback((appId: string, direction: DockMoveDirection) => {
    workspaceAppWindowStore.moveDockedRight(appId, direction);
  }, []);

  const handlePopOut = useCallback(
    (app: ActiveAppInstance, overrideBounds?: FloatingAppRect, dragHandoff?: TearOffDragHandoff) => {
      const ownerPeer = appPeerByIdRef.current.get(app.app_id) ?? workspaceAppsSelectionStore.getAppPeer(app.app_id);
      if (ownerPeer || !isNativeDesktopAppWindowsSupported()) {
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
        ...(dragHandoff ? { dragHandoff } : {}),
      })
        .then((opened) => {
          if (!opened || !workspaceAppWindowStore.isDetached(app.app_id)) return;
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
    return surfaceDragOverlayStore.registerAppTearOffHandler((appId, bounds, dragHandoff) => {
      const targetApp =
        activeAppsByIdRef.current.get(appId) ?? lastKnownAppsRef.current.get(appId) ?? null;
      if (!targetApp) return false;
      handlePopOut(targetApp, bounds, dragHandoff);
      return true;
    });
  }, [handlePopOut]);

  const handleBringToFront = useCallback((appId: string) => {
    workspaceAppWindowStore.bringToFront(appId);
  }, []);

  const handleFloatingInteractionChange = useCallback(
    (active: boolean) => {
      floatingInteractingRef.current = Math.max(0, floatingInteractingRef.current + (active ? 1 : -1));
      syncHostDragActive();
      setFloatingInteractingCount(floatingInteractingRef.current);
    },
    [syncHostDragActive],
  );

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
      splitCleanupRef.current?.();
      event.preventDefault();
      const handleEl = event.currentTarget;
      const pointerId = event.pointerId;
      try { handleEl.setPointerCapture?.(pointerId); } catch {}
      const startX = event.clientX;
      const startWidth = clampedSplitWidth;
      const measuredShellWidth = shellRef.current?.getBoundingClientRect().width || shellSize.width;
      resizingSplitRef.current = true;
      syncHostPointerShield();
      setResizingSplit(true);
      const onMove = (moveEvent: PointerEvent) => {
        if (pointerId !== undefined && moveEvent.pointerId !== undefined && moveEvent.pointerId !== pointerId) return;
        const nextWidth = startWidth + (startX - moveEvent.clientX);
        workspaceAppWindowStore.setSplitWidth(nextWidth, measuredShellWidth, { persist: false });
      };
      const finish = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        try { if (handleEl.hasPointerCapture?.(pointerId)) handleEl.releasePointerCapture?.(pointerId); } catch {}
        splitCleanupRef.current = null;
        resizingSplitRef.current = false;
        syncHostPointerShield();
        setResizingSplit(false);
        workspaceAppWindowStore.persistLayout();
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
      splitCleanupRef.current = finish;
    },
    [clampedSplitWidth, shellSize.width, syncHostPointerShield],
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
      stackCleanupRef.current?.();
      event.preventDefault();
      const handleEl = event.currentTarget;
      const pointerId = event.pointerId;
      try { handleEl.setPointerCapture?.(pointerId); } catch {}
      const startY = event.clientY;
      const startRatios = dockedStackMetrics.ratios;
      const measuredHeight = shellRef.current?.getBoundingClientRect().height || shellSize.height;
      resizingStackDividerRef.current = dividerIndex;
      syncHostPointerShield();
      setResizingStackDivider(dividerIndex);
      const onMove = (moveEvent: PointerEvent) => {
        if (pointerId !== undefined && moveEvent.pointerId !== undefined && moveEvent.pointerId !== pointerId) return;
        const nextRatios = resizeDockedStackRatios(startRatios, dividerIndex, moveEvent.clientY - startY, measuredHeight);
        workspaceAppWindowStore.setDockedRightRatios(nextRatios, measuredHeight, { persist: false });
      };
      const finish = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        try { if (handleEl.hasPointerCapture?.(pointerId)) handleEl.releasePointerCapture?.(pointerId); } catch {}
        stackCleanupRef.current = null;
        resizingStackDividerRef.current = null;
        syncHostPointerShield();
        setResizingStackDivider(null);
        workspaceAppWindowStore.persistLayout();
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
      stackCleanupRef.current = finish;
    },
    [dockedStackMetrics.ratios, shellSize.height, syncHostPointerShield],
  );

  const handleStackDividerKeyDown = useCallback(
    (dividerIndex: number, event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === "ArrowUp") {
        event.preventDefault();
        workspaceAppWindowStore.resizeDockedStackDivider(dividerIndex, -KEYBOARD_STEP_PX, shellSize.height);
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        workspaceAppWindowStore.resizeDockedStackDivider(dividerIndex, KEYBOARD_STEP_PX, shellSize.height);
      }
    },
    [shellSize.height],
  );

  const pointerShieldActive =
    resizingSplit ||
    resizingStackDivider !== null ||
    floatingInteractingCount > 0 ||
    dndPointerShieldActive;
  const minStackRatio = minDockedRatioForHeight(visibleDockedSurfaceKeys.length, shellSize.height);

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
      {extraPeerIds.map((peerId) => (
        <ExtraPeerAppsFeed key={peerId} peerId={peerId} onSnapshot={handleExtraPeerSnapshot} />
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

      <HostSnapPreviewOverlay />

      <WorkspaceAppDragCardOverlay />

      <div className="workspace-app-surfaces-layer" data-testid="workspace-app-surfaces-layer">
        {mountedSurfaces.map(({ app, mode, floating, edgeAnchor, visible }) => {
          const surfacePeerId = appPeerById.get(app.app_id) ?? null;
          const remoteKey = surfacePeerId ? `${surfacePeerId}:${app.workspace_id}` : null;
          return (
          <WorkspaceAppSurface
            key={app.app_id}
            app={app}
            peerId={surfacePeerId}
            workspaceName={remoteKey ? remoteWorkspaceMeta.names.get(remoteKey) : workspaceMap.get(app.workspace_id)?.name}
            agentTabs={(remoteKey ? remoteWorkspaceMeta.agentTabs.get(remoteKey) : agentTabsByWorkspace.get(app.workspace_id)) ?? EMPTY_AGENT_TABS}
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
          );
        })}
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
