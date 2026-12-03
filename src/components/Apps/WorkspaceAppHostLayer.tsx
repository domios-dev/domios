import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { Tab, Workspace } from "../../lib/types";
import { displayTitleForTab } from "../../store/multiplexer/tree";
import { usePairedWorkspaceInventory } from "../../store/multiplexer/context";
import {
  isSurfaceWorkspaceApp,
  surfaceTabIdFromAppId,
  useAllApps,
  useWorkspaceApps,
  useWorkspaceAppsSelection,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
} from "../../lib/workspaceApps";
import { rememberAppPlacement } from "../../lib/workspaceAppsDeepLink";
import { useOptionalMuxActions } from "../Extensions/useOptionalMux";
import { Loader } from "../shared/Loader";
import type { WorkspaceAppAgentTab } from "./WorkspaceAppView";
import { findLocalGeneralAgentTab, toWorkspaceAppAgentTab } from "./workspaceAppAskModel";
import { WorkspaceAppSurface, type WorkspaceAppSurfaceProps } from "./WorkspaceAppSurface";
import { WorkspaceAppSnapPreview } from "./WorkspaceAppSnapPreview";
import { WorkspaceAppDragCardOverlay } from "./WorkspaceAppDragCardOverlay";
import { DockActivityBar } from "./DockActivityBar";
import { DockDividers } from "./DockDividers";
import { ensureMainWindowMetricsSubscribed } from "./mainWindowMetrics";
import { useWorkspaceAppDetachedBridge } from "./useWorkspaceAppDetachedBridge";
import { useWorkspaceAppFocus } from "./useWorkspaceAppFocus";
import { useWorkspaceAppOpenLinkEvents } from "./useWorkspaceAppOpenLinkEvents";
import {
  useDockDividerControllers,
  useWorkspaceAppPlacementSync,
  useWorkspaceAppPopOut,
} from "./useDockHostControllers";
import {
  shellBoundsFromViewport,
  type DockSnapContext,
  type EdgeSnapResult,
  type ShellBounds,
  type StickyEdgeAnchor,
} from "./workspaceAppEdgeSnapModel";
import {
  closeWorkspaceAppWindow,
  focusWorkspaceAppWindow,
  isNativeDesktopAppWindowsSupported,
  markRememberedDetachedState,
  restoreRememberedDetachedApps,
} from "./workspaceAppNativeWindows";
import {
  appSurface,
  canPruneWorkspaceApps,
  canPruneWorkspaceSurfaces,
  computeZoneDropPreview,
  DEFAULT_VIEWPORT,
  DOCK_DIVIDER_SIZE,
  DOCK_ZONES,
  findSurfaceZone,
  solveDockLayout,
  tabSurface,
  type DockMoveDirection,
  type DockZone,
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
import { useWorkspaceAppWindowState, workspaceAppWindowStore } from "./workspaceAppWindowStore";
import {
  ExtraPeerAppsFeed,
  ExtraWorkspaceAppsFeed,
  updateExtraFeedRecord,
  type ExtraWorkspaceSnapshot,
} from "./workspaceAppHostFeeds";
import "./workspaceApps.css";

export { WorkspaceAppSurface, useWorkspaceAppWindowState, type WorkspaceAppSurfaceProps };

const EMPTY_AGENT_TABS: readonly WorkspaceAppAgentTab[] = [];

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
  /** Optional left sidebar element rendered below the Top dock zone so Top pushes both sidebar and main down. */
  sidebar?: ReactNode;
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
  sidebar,
  children,
}: WorkspaceAppHostLayerProps) {
  const selection = useWorkspaceAppsSelection();
  const windowState = useWorkspaceAppWindowState();
  const muxActions = useOptionalMuxActions();
  const { peerWorkspaces } = usePairedWorkspaceInventory();

  const shellRef = useRef<HTMLDivElement | null>(null);
  const sidebarSlotRef = useRef<HTMLDivElement | null>(null);
  const lastSelectionKeyRef = useRef<string | null>(null);
  const lastKnownAppsRef = useRef<Map<string, ActiveAppInstance>>(new Map());
  const dividerCleanupRef = useRef<(() => void) | null>(null);
  const didAutoRestoreRef = useRef(false);
  const mountedRef = useRef(true);
  const pruneGateOpenRef = useRef(false);
  const tabPruneGateOpenRef = useRef(false);

  const [shellBounds, setShellBounds] = useState<ShellBounds>(() =>
    shellBoundsFromViewport(currentViewport()),
  );
  const [sidebarWidth, setSidebarWidth] = useState(0);
  const [focusedAppId, setFocusedAppId] = useState<string | null>(null);
  const [extraFeeds, setExtraFeeds] = useState<Record<string, ExtraWorkspaceSnapshot>>({});
  const [extraPeerFeeds, setExtraPeerFeeds] = useState<Record<string, ExtraWorkspaceSnapshot>>({});
  const dndPointerShieldActive = useDndPointerShieldActive();
  const [floatingInteractingCount, setFloatingInteractingCount] = useState(0);
  const detachedDraggingRef = useRef(false);
  const floatingInteractingRef = useRef(0);
  const draggingDividerRef = useRef(false);

  const syncHostPointerShield = useCallback(() => {
    surfaceDragOverlayStore.setHostPointerShield(
      floatingInteractingRef.current > 0 || draggingDividerRef.current,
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

  // Keep per-workspace dock layout synced to the active workspace.
  useEffect(() => {
    if (activeWorkspaceId) {
      workspaceAppWindowStore.setActiveWorkspace(activeWorkspaceId);
    }
  }, [activeWorkspaceId]);

  const handleSnapPreviewChange = useCallback((next: EdgeSnapResult) => {
    surfaceDragOverlayStore.setHostSnap(next);
  }, []);

  const workspacesRef = useRef(workspaces);
  workspacesRef.current = workspaces;
  const activeWorkspaceIdRef = useRef(activeWorkspaceId);
  activeWorkspaceIdRef.current = activeWorkspaceId;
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
  useWorkspaceAppOpenLinkEvents(selectedPeerId);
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

  // Subscribe to live server-verified placement events (agent CLI/REST & Mesh peers).
  const subscribedPeersKey = useMemo(() => {
    const set = new Set<string>(extraPeerIds);
    if (selectedPeerId) set.add(selectedPeerId);
    return Array.from(set).sort().join(",");
  }, [extraPeerIds, selectedPeerId]);

  useWorkspaceAppPlacementSync({
    subscribedPeersKey,
    activeWorkspaceIdRef,
    getViewport: currentViewport,
    onFocusApp: setFocusedAppId,
  });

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
                workspaceAppWindowStore.undockToTab(selectedAppId, selectedWorkspaceId, currentViewport());
                workspaceAppsSelectionStore.openApp(selectedWorkspaceId, selectedAppId);
              }
            })
            .catch(() => {
              markRememberedDetachedState(selectedAppId, false);
              workspaceAppWindowStore.undockToTab(selectedAppId, selectedWorkspaceId, currentViewport());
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
      const sbRect = sidebarSlotRef.current?.getBoundingClientRect();
      const nextSbW = sbRect && sbRect.width > 0 ? Math.round(sbRect.width) : 0;
      setSidebarWidth((prev) => (prev === nextSbW ? prev : nextSbW));
      workspaceAppWindowStore.clampToViewport(vp, nextBounds);
    };

    syncViewport();
    window.addEventListener("resize", syncViewport);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(syncViewport);
      if (shellRef.current) observer.observe(shellRef.current);
      if (sidebarSlotRef.current) observer.observe(sidebarSlotRef.current);
    }
    return () => {
      window.removeEventListener("resize", syncViewport);
      observer?.disconnect();
    };
  }, [sidebar]);

  useEffect(() => {
    return () => {
      dividerCleanupRef.current?.();
      dividerCleanupRef.current = null;
      floatingInteractingRef.current = 0;
      draggingDividerRef.current = false;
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
          list.push(toWorkspaceAppAgentTab(session.tab, displayTitleForTab(session.tab)));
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
          list.push(toWorkspaceAppAgentTab(tab, displayTitleForTab(tab)));
        }
      }
      map.set(ws.id, list);
    }
    return map;
  }, [workspaces, tabs]);
  const localGeneralTab = useMemo(() => findLocalGeneralAgentTab(tabs, displayTitleForTab), [tabs]);

  const liveDockedKeys = useMemo(() => {
    const set = new Set<string>();
    if (!navigationReady || mainView !== "workspace") return set;
    for (const zone of DOCK_ZONES) {
      for (const key of windowState.zones[zone].order) {
        const entry = windowState.entries[key];
        if (!entry || entry.mode !== "docked") continue;
        if (entry.surfaceKind === "app" && activeAppsById.has(entry.surfaceId)) {
          set.add(key);
        } else if (entry.surfaceKind === "tab" && Boolean(tabs[entry.surfaceId])) {
          set.add(key);
        }
      }
    }
    return set;
  }, [activeAppsById, mainView, navigationReady, tabs, windowState.entries, windowState.zones]);

  const liveDockedKeysRef = useRef(liveDockedKeys);
  liveDockedKeysRef.current = liveDockedKeys;
  const sidebarWidthRef = useRef(sidebarWidth);
  sidebarWidthRef.current = sidebarWidth;

  const getLiveDockContext = useCallback(
    (movingKey: string): DockSnapContext => ({
      zones: workspaceAppWindowStore.get().zones,
      liveKeys: liveDockedKeysRef.current,
      sidebarWidth: sidebarWidthRef.current,
      viewport: currentViewport(),
      movingKey,
    }),
    [],
  );

  useEffect(() => {
    ensureMainWindowMetricsSubscribed();
    const unsubBounds = surfaceDragOverlayStore.registerShellBoundsGetter(getShellBounds);
    const unsubDock = surfaceDragOverlayStore.registerDockContextGetter(getLiveDockContext);
    return () => {
      unsubBounds();
      unsubDock();
    };
  }, [getLiveDockContext, getShellBounds]);

  const dockLayout = useMemo(
    () =>
      solveDockLayout({
        shell: shellBounds,
        sidebarWidth,
        zones: windowState.zones,
        liveKeys: liveDockedKeys,
        viewport: currentViewport(),
      }),
    [liveDockedKeys, shellBounds, sidebarWidth, windowState.zones],
  );

  const dockLayoutRef = useRef(dockLayout);
  dockLayoutRef.current = dockLayout;

  const hasAnyVisibleDockZone =
    dockLayout.zoneRects.top !== null ||
    dockLayout.zoneRects.right !== null ||
    dockLayout.zoneRects.bottom !== null ||
    dockLayout.zoneRects["bottom-right"] !== null;

  // Flat sorted order keeps React from reparenting iframes across zone, mode, hide, and order transitions.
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
      dockZone: DockZone | null;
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
      const dockZone = mode === "docked" ? findSurfaceZone(windowState.zones, appId) : null;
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
            ? navigationReady && mainView === "workspace" && dockLayout.slotsByKey.has(appId)
            : navigationReady && mainView === "workspace" && selection.activeAppId === app.app_id;
      items.push({ app, mode, dockZone, floating, edgeAnchor, visible });
    }
    return items;
  }, [
    activeAppsById,
    dockLayout.slotsByKey,
    fullSelectedApp,
    mainView,
    navigationReady,
    selection.activeAppId,
    windowState.entries,
    windowState.zones,
  ]);

  useEffect(() => {
    for (const item of mountedSurfaces) {
      flushPendingFocus(item.app.app_id, item.mode, item.visible);
    }
  }, [mountedSurfaces, flushPendingFocus]);

  const handleModeChange = useCallback((app: ActiveAppInstance, nextMode: WorkspaceAppWindowMode) => {
    const ownerPeer = appPeerByIdRef.current.get(app.app_id) ?? workspaceAppsSelectionStore.getAppPeer(app.app_id);
    workspaceAppsSelectionStore.rememberAppPeer(app.app_id, ownerPeer);
    workspaceAppWindowStore.setMode(app.app_id, app.workspace_id, nextMode, currentViewport());
    if (nextMode === "full" || nextMode === "docked" || nextMode === "floating") {
      rememberAppPlacement(app.slug, nextMode);
    }
    if (nextMode === "full") {
      workspaceAppsSelectionStore.openApp(app.workspace_id, app.app_id, ownerPeer);
    } else {
      workspaceAppsSelectionStore.closeApp(app.app_id, ownerPeer ?? undefined);
    }
  }, []);

  const handleDockToZone = useCallback(
    (app: ActiveAppInstance, zone: DockZone, insertIndex?: number) => {
      const ownerPeer = appPeerByIdRef.current.get(app.app_id) ?? workspaceAppsSelectionStore.getAppPeer(app.app_id);
      workspaceAppsSelectionStore.rememberAppPeer(app.app_id, ownerPeer);
      workspaceAppWindowStore.dockApp(app.app_id, app.workspace_id, zone, {
        ...(insertIndex !== undefined ? { index: insertIndex } : {}),
        viewport: currentViewport(),
      });
      rememberAppPlacement(app.slug, "docked");
      workspaceAppsSelectionStore.closeApp(app.app_id, ownerPeer ?? undefined);
    },
    [],
  );

  const handleToggleHidden = useCallback((appId: string) => {
    workspaceAppWindowStore.toggleAppHidden(appId);
  }, []);

  const handleReorderInZone = useCallback((zone: DockZone, appId: string, targetIndex: number) => {
    workspaceAppWindowStore.reorderSurfaceInZone(zone, appSurface(appId), targetIndex, currentViewport());
  }, []);

  const handleTileDragPreview = useCallback(
    (info: { appId: string; zone: DockZone } | null) => {
      if (!info) {
        surfaceDragOverlayStore.setHostDragActive(false);
        surfaceDragOverlayStore.setHostSnap({ kind: "none" });
        return;
      }
      const target = computeZoneDropPreview({
        shell: getShellBounds(),
        sidebarWidth: sidebarWidthRef.current,
        zones: workspaceAppWindowStore.get().zones,
        liveKeys: liveDockedKeysRef.current,
        viewport: currentViewport(),
        zone: info.zone,
        movingKey: info.appId,
      });
      surfaceDragOverlayStore.setHostDragActive(true);
      surfaceDragOverlayStore.setHostSnap({
        kind: "dock",
        zone: target.zone,
        insertIndex: target.insertIndex,
        full: target.full,
        previewRect: target.previewRect,
      });
    },
    [getShellBounds],
  );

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
      rememberAppPlacement(app.slug, "floating");
      workspaceAppsSelectionStore.closeApp(app.app_id, ownerPeer ?? undefined);
    },
    [getShellBounds],
  );

  const handleMoveDocked = useCallback((appId: string, direction: DockMoveDirection) => {
    workspaceAppWindowStore.moveDockedSurfaceInZone(appSurface(appId), direction, currentViewport());
  }, []);

  const handlePopOut = useWorkspaceAppPopOut({
    appPeerByIdRef,
    getViewport: currentViewport,
    onFallbackModeChange: handleModeChange,
  });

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

  const {
    draggingOuterTrack,
    draggingInnerId,
    handleOuterDividerPointerDown,
    handleOuterDividerDoubleClick,
    handleOuterDividerStep,
    handleCrossPointerDown,
    handleInnerDividerPointerDown,
    handleInnerDividerStep,
  } = useDockDividerControllers({
    dockLayoutRef,
    dividerCleanupRef,
    draggingDividerRef,
    getShellBounds,
    getViewport: currentViewport,
    syncHostPointerShield,
  });

  const isResizingAnyDivider = draggingOuterTrack !== null || draggingInnerId !== null;
  const pointerShieldActive =
    isResizingAnyDivider || floatingInteractingCount > 0 || dndPointerShieldActive;

  const hostShellContextValue = useMemo<SurfaceHostShellValue>(
    () => ({
      shellBounds,
      getShellBounds,
      sidebarWidth,
      mainRect: dockLayout.mainRect,
      splitWidth: dockLayout.effectiveSizes.rightColWidth,
      dockedCount: dockLayout.slotsByKey.size,
      dockedSlotsByKey: dockLayout.slotsByKey,
      dockedVisible: navigationReady && mainView === "workspace",
      pointerShieldActive,
      getLiveDockContext,
      onSnapPreviewChange: handleSnapPreviewChange,
      onInteractionChange: handleFloatingInteractionChange,
    }),
    [
      dockLayout.effectiveSizes.rightColWidth,
      dockLayout.mainRect,
      dockLayout.slotsByKey,
      getLiveDockContext,
      getShellBounds,
      handleFloatingInteractionChange,
      handleSnapPreviewChange,
      mainView,
      navigationReady,
      pointerShieldActive,
      shellBounds,
      sidebarWidth,
    ],
  );

  const reserveRightPx =
    dockLayout.zoneRects.right || dockLayout.cornerFallbackAsRight
      ? dockLayout.effectiveSizes.rightColWidth + DOCK_DIVIDER_SIZE
      : 0;
  const reserveBottomPx = dockLayout.zoneRects.bottom
    ? dockLayout.effectiveSizes.bottomRowHeight + DOCK_DIVIDER_SIZE
    : 0;

  return (
    <SurfaceHostShellContext.Provider value={hostShellContextValue}>
      <div
        ref={shellRef}
        className={`workspace-app-host-shell${isResizingAnyDivider ? " is-resizing" : ""}`}
        data-testid="workspace-app-host-shell"
      >
        {extraWorkspaceIds.map((wsId) => (
          <ExtraWorkspaceAppsFeed key={wsId} workspaceId={wsId} onSnapshot={handleExtraSnapshot} />
        ))}
        {extraPeerIds.map((peerId) => (
          <ExtraPeerAppsFeed key={peerId} peerId={peerId} onSnapshot={handleExtraPeerSnapshot} />
        ))}

        <div className="workspace-app-host-content">
          {dockLayout.zoneRects.top && (
            <div
              data-testid="dock-zone-slot-top"
              data-dock-zone-slot="top"
              data-docked-count={String(dockLayout.visibleKeysByZone.top.length)}
              className="dock-zone-slot is-top"
              style={{
                height: `${dockLayout.zoneRects.top.height}px`,
                marginBottom: `${DOCK_DIVIDER_SIZE}px`,
              }}
            />
          )}

          <div className="workspace-app-host-body">
            {sidebar && (
              <div ref={sidebarSlotRef} className="workspace-app-host-sidebar">
                {sidebar}
              </div>
            )}

            <div className="workspace-app-host-workspace">
              <div
                className="workspace-app-host-main"
                style={
                  hasAnyVisibleDockZone
                    ? {
                        marginRight: reserveRightPx > 0 ? `${reserveRightPx}px` : undefined,
                        marginBottom: reserveBottomPx > 0 ? `${reserveBottomPx}px` : undefined,
                      }
                    : undefined
                }
              >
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

              {dockLayout.zoneRects.right && (
                <div
                  data-testid="workspace-app-docked-slot"
                  data-dock-zone-slot="right"
                  data-docked-count={String(dockLayout.visibleKeysByZone.right.length)}
                  className="dock-zone-slot is-right"
                  style={{
                    left: `${dockLayout.zoneRects.right.left - sidebarWidth}px`,
                    top: `${dockLayout.zoneRects.right.top - (dockLayout.zoneRects.top ? dockLayout.zoneRects.top.height + DOCK_DIVIDER_SIZE : 0)}px`,
                    width: `${dockLayout.zoneRects.right.width}px`,
                    height: `${dockLayout.zoneRects.right.height}px`,
                  }}
                />
              )}

              {dockLayout.zoneRects.bottom && (
                <div
                  data-testid="dock-zone-slot-bottom"
                  data-dock-zone-slot="bottom"
                  data-docked-count={String(dockLayout.visibleKeysByZone.bottom.length)}
                  className="dock-zone-slot is-bottom"
                  style={{
                    left: `${dockLayout.zoneRects.bottom.left - sidebarWidth}px`,
                    top: `${dockLayout.zoneRects.bottom.top - (dockLayout.zoneRects.top ? dockLayout.zoneRects.top.height + DOCK_DIVIDER_SIZE : 0)}px`,
                    width: `${dockLayout.zoneRects.bottom.width}px`,
                    height: `${dockLayout.zoneRects.bottom.height}px`,
                  }}
                />
              )}

              {dockLayout.zoneRects["bottom-right"] && (
                <div
                  data-testid="dock-zone-slot-bottom-right"
                  data-dock-zone-slot="bottom-right"
                  data-docked-count={String(dockLayout.visibleKeysByZone["bottom-right"].length)}
                  className="dock-zone-slot is-corner"
                  style={{
                    left: `${dockLayout.zoneRects["bottom-right"].left - sidebarWidth}px`,
                    top: `${dockLayout.zoneRects["bottom-right"].top - (dockLayout.zoneRects.top ? dockLayout.zoneRects.top.height + DOCK_DIVIDER_SIZE : 0)}px`,
                    width: `${dockLayout.zoneRects["bottom-right"].width}px`,
                    height: `${dockLayout.zoneRects["bottom-right"].height}px`,
                  }}
                />
              )}
            </div>
          </div>
        </div>

        {dockLayout.activityBarVisible && (
          <DockActivityBar
            zones={windowState.zones}
            activeAppsById={activeAppsById}
            autoHiddenZones={dockLayout.autoHiddenZones}
            focusedAppId={focusedAppId}
            onToggleHidden={handleToggleHidden}
            onMoveToZone={handleDockToZone}
            onReorderInZone={handleReorderInZone}
            onFloat={(app) => handleModeChange(app, "floating")}
            onOpenAsTab={(app) => handleModeChange(app, "full")}
            onClose={handleDismissAppView}
            onTileDragPreview={handleTileDragPreview}
          />
        )}

        <DockDividers
          outerDividers={dockLayout.outerDividers}
          innerDividers={dockLayout.innerDividers}
          crossJunction={dockLayout.crossJunction}
          draggingTrack={draggingOuterTrack}
          draggingInnerId={draggingInnerId}
          onOuterPointerDown={handleOuterDividerPointerDown}
          onOuterDoubleClick={handleOuterDividerDoubleClick}
          onOuterStep={handleOuterDividerStep}
          onInnerPointerDown={handleInnerDividerPointerDown}
          onInnerStep={handleInnerDividerStep}
          onCrossPointerDown={handleCrossPointerDown}
        />

        <HostSnapPreviewOverlay />
        <WorkspaceAppDragCardOverlay />

        <div className="workspace-app-surfaces-layer" data-testid="workspace-app-surfaces-layer">
          {mountedSurfaces.map(({ app, mode, dockZone, floating, edgeAnchor, visible }) => {
            const surfacePeerId = appPeerById.get(app.app_id) ?? null;
            const remoteKey = surfacePeerId ? `${surfacePeerId}:${app.workspace_id}` : null;
            return (
              <WorkspaceAppSurface
                key={app.app_id}
                app={app}
                peerId={surfacePeerId}
                workspaceName={
                  remoteKey ? remoteWorkspaceMeta.names.get(remoteKey) : workspaceMap.get(app.workspace_id)?.name
                }
                agentTabs={
                  (remoteKey ? remoteWorkspaceMeta.agentTabs.get(remoteKey) : agentTabsByWorkspace.get(app.workspace_id)) ??
                  EMPTY_AGENT_TABS
                }
                generalTab={remoteKey ? null : localGeneralTab}
                mode={mode}
                dockZone={dockZone}
                zones={windowState.zones}
                visible={visible}
                floating={floating}
                edgeAnchor={edgeAnchor}
                mainRect={dockLayout.mainRect}
                dockedSlot={mode === "docked" ? dockLayout.slotsByKey.get(app.app_id) ?? null : null}
                dockedCount={dockLayout.slotsByKey.size}
                pointerShieldActive={pointerShieldActive}
                getShellBounds={getShellBounds}
                getLiveDockContext={getLiveDockContext}
                onModeChange={handleModeChange}
                onDockToZone={handleDockToZone}
                onToggleHidden={handleToggleHidden}
                onStickFloating={handleStickFloating}
                onTearOffToDetached={handlePopOut}
                onMoveDocked={handleMoveDocked}
                onPopOut={handlePopOut}
                onBringToFront={handleBringToFront}
                onFocusSurface={setFocusedAppId}
                onSnapPreviewChange={handleSnapPreviewChange}
                onInteractionChange={handleFloatingInteractionChange}
                onSurfaceRef={registerSurfaceElement}
                onClose={handleDismissAppView}
                onStop={handleStopApp}
              />
            );
          })}
        </div>
      </div>
    </SurfaceHostShellContext.Provider>
  );
}
