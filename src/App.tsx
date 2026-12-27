import { AppProviders } from "./AppProviders";
import { firstRunLocked, firstRunSelection } from "./lib/firstRunGate";
import { FirstRunGeneralPicker } from "./components/AgentPicker/FirstRunGeneralPicker";
import { t } from "./i18n";
import { Loader } from "./components/shared/Loader";
import { DeferredPresence } from "./components/shared/DeferredPresence";
import { releaseBootCover } from "./lib/bootCover";
import { ServerConnectionLayer } from "./components/brand/ServerConnectionLayer";
import { initialRouteReady } from "./store/multiplexer/pageSelection";
import { useAppNavigation } from "./hooks/useAppNavigation";
import { emitFeatureUsed } from "./lib/productAnalytics";
import { localJson } from "./lib/webApi";
import { frontendBootDiagnostic } from "./lib/frontendBootDiagnostic";
import { useFrontendApp } from "./lib/frontendUpdate/useFrontendApp";
import { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef } from "react";
import { invoke, IS_WEB } from "./lib/bridge";
import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { buildTeamActions } from "./lib/teamActions";
import { selectAiHelperTab } from "./lib/aiHelperFocus";
import { getCurrentTabUiMode, resolveInitialTabUiMode, setClientTabUiMode } from "./lib/clientTabUiMode";
import { tabChatCapable } from "./lib/chatUiMode";
import { useComposerDraftGc } from "./lib/useComposerDraftGc";
import { Titlebar } from "./components/Titlebar/Titlebar";
import { RateUsTray } from "./components/Titlebar/RateUsTray";
import { Sidebar } from "./components/Sidebar/Sidebar";
import { SidebarDrawer } from "./components/Sidebar/SidebarDrawer";
import { NewSessionPickerHost } from "./components/Terminal/NewSessionPickerHost";
import { WorkspaceTabLayer, useWorkspaceTabPrewarm } from "./components/Terminal/WorkspaceTabLayer";
import { ChatWallpaperContext, useChatWallpaperAssetLease } from "./components/Terminal/ChatWallpaperBackdrop";
import { LocalRecordingCaptureStatus } from "./components/Terminal/voice/LocalRecordingCaptureStatus";
import { LocalRecordingSetup } from "./components/Terminal/voice/LocalRecordingSetup";
import { useLocalRecordingCapture } from "./components/Terminal/voice/useLocalRecordingCapture";
import { deferredComponent } from "./components/shared/deferredComponent";
import { MemoryPanelSkeleton, MeshPanelSkeleton, NeighborsSkeleton } from "./components/shared/PanelSkeletons";
import { isSettingsLinkId, type SettingsLinkId } from "./components/Settings/sections";
import { ChatBlockHostProvider, GuideNavigationProvider } from "@codeterm/chat-ui";
import { appChatBlockHost } from "./lib/chatBlocks/appChatBlockHost";
import { AppChatBlockServices } from "./lib/chatBlocks/AppChatBlockServices";
import { GUIDE_SECTIONS, guideRequest, type GuideRequest } from "./help/guideNavigation";
import type { AgentLevelChoice } from "./lib/types";
import type { MemoryInitialState } from "./components/MemoryPanel/MemoryPanel";
import { PluginConsentDialog } from "./components/Extensions/PluginConsentDialog";
import { PluginView } from "./components/Extensions/PluginView";
import { ANALYTICS_PLUGIN_ID, isAnalyticsAvailable } from "./components/Titlebar/analyticsTrayLogic";
import { ensurePluginSnapshot, usePluginSnapshotStore } from "./lib/pluginSnapshotStore";
import { useBackDismissal } from "./lib/backDismissal";
import { pluginViewBelongsToActiveTab, pluginViewScope, type PluginViewScope } from "./components/Extensions/pluginViewScope";
import { NavigationBackBar } from "./components/Navigation/NavigationBackBar";
import { navigationStore } from "./components/Navigation/navigationStore";
import { workerFocusStore } from "./components/MemoryPanel/workerFocusStore";
import { CommandPalette, buildDefaultCommands } from "./components/CommandPalette/CommandPalette";
import { useAppNotices } from "./hooks/useAppNotices";
import { useDocumentPerfState } from "./hooks/useDocumentPerfState";
import { StorageUnavailableToast } from "./components/StorageUnavailableToast";
import { SecureInputProvider } from "./components/SecureInput/SecureInputContext";
import { SecureInputRequestHost } from "./components/SecureInput/SecureInputRequestHost";
import { ImageEditorHost } from "./components/Terminal/ImageEditorHost";
import { UpdateProgressLayer } from "./components/UpdateProgressLayer";
import { PlansProvider } from "./components/Canvas/PlansProvider";
import { PlanSidePanelHost } from "./components/Canvas/PlanSidePanelHost";
import { canvasFocusStore, useCanvasFocusOpen, useCanvasFocusTarget, useCanvasWorkspaceDismissed, useCanvasWorkspaceOpen, useCanvasWorkspaceTarget } from "./components/Canvas/canvasFocusStore";
import { resolveWorkspaceCanvasVisibility } from "./components/Canvas/workspacePlanEntry";
import type { JobsTarget } from "./components/Jobs/JobsView";
import { useReturnToChat } from "./hooks/useReturnToChat";
import type { ReturnTo } from "./lib/returnTo";
import { OPEN_JOB_EVENT, type OpenJobDetail } from "./components/Jobs/openJobEvent";
import { jobsEntryFilter, jobsOpenEntry, type JobsOpenScope } from "./components/Jobs/jobsLayout";
import { cronSelectionStore, useCronSelection } from "./components/Cron/cronSelectionStore";
import { useWorkspaceAppsSelection, workspaceAppsSelectionStore } from "./lib/workspaceApps";
import { WorkspaceAppHostLayer } from "./components/Apps/WorkspaceAppHostLayer";
import { useWorkspaceAppWindowMode } from "./components/Apps/workspaceAppWindowStore";
import { useConfig } from "./hooks/useConfig";
import { useAppearanceMotion } from "./hooks/useAppearanceMotion";
import { useNotificationSound } from "./hooks/useNotificationSound";
import { useKeyboardInset } from "./hooks/useKeyboardInset";
import { useSidebarViewport } from "./hooks/useSidebarViewport";
import { usageTrackingOverrides } from "./components/Terminal/usageTracking";
import { useAgentProviderCachePublisher, useAgentProviders } from "./hooks/useAgentProviders";
import { usePluginProviderMetaSync } from "./hooks/usePluginProviderMeta";
import { usePluginActivity } from "./lib/usePluginActivity";
import { createNoticePublisher } from "./lib/notices";
import { useWorkspaceBrowseTarget } from "./lib/workspaceBrowseTarget";
import { resolveRemoteWorkspaceForShortcut, useRemoteWorkspaceManagement } from "./components/Sidebar/remoteWorkspaceManagement";
import {
  useMultiplexer,
  useMuxSelector,
  usePairedWorkspaceInventory,
} from "./store/multiplexer";
import { appShellStateEqual } from "./store/multiplexer/selectors";
import type { ExtendedState } from "./store/multiplexer/tree";
import { zoomedFontSize } from "./lib/appShortcuts";
import { useAppShortcuts } from "./hooks/useAppShortcuts";
import { dispatchDictationToggle, isScreenRecordingAvailable, isScreenshotAvailable, requestScreenRecordingToggle, requestScreenshotCapture } from "./lib/screenshot/screenshotCapability";
import { useFolderPicker } from "./hooks/useFolderPicker";
import { copyFromTab, pasteToTab } from "./lib/tabClipboardRegistry";
import { buildSidebarCycleItems, cycleStep } from "./components/Sidebar/sidebarCycle";
import { openNotificationCenter } from "./components/Notifications/openNotificationCenter";
import { paletteTabTargets } from "./components/CommandPalette/paletteTabs";
import { forwardTerminalFallback } from "./lib/terminalFallbackInput";
import { writeTerminalInput } from "./hooks/terminal/terminalInputWrite";
import { cacheThemeSnapshot, isLightColor } from "./lib/themeCss";
import { MachineAppearanceContext, useMachineAppearance, useWallpaperAssetResult } from "./lib/useMachineAppearance";
import { wallpaperRenderStyle } from "./lib/chatWallpaper";
import { appearanceLookKey, appearanceLookStyle } from "./lib/appearance";
import { OPEN_APPEARANCE, type OpenAppearance } from "./lib/appearanceClient";
import { generalAgentTab } from "./lib/generalAgent";
import type { TransientChatMount } from "./components/Terminal/transientTabChat";
import { useAppearanceLabSession } from "./components/Settings/AppearanceLabSession";
import { AppearanceLabHost } from "./components/Settings/AppearanceLabHost";
import { fontSizeToUiFontScale } from "./lib/uiFontScale";
import { DEV_BUILD } from "./lib/devBuild";
import { FreeLimitPlansModal } from "./components/billing/FreeLimitPlansModal";
import { ScreenshotHost } from "./components/Screenshot/ScreenshotHost";
import { useSessionRevocationScreen } from "./components/Settings/useSessionRevocationScreen";
import { useAccountMeshLimitNotice } from "./components/MeshPanel/accountMeshLimitNotice";
import type { MeshTab } from "./components/MeshPanel/types";
import { precheckFreeLimit } from "./components/billing/freeLimitGate";
import { neighborsEnabled } from "./components/Neighbors/neighborsSwitch";

/** One stable empty list, so a config still loading does not hand the chime a
 *  fresh array on every render. */
const EMPTY_LEVELS: AgentLevelChoice[] = [];

const SettingsPanel = deferredComponent(async () => ({ default: (await import("./components/Settings/SettingsPanel")).SettingsPanel }));
const MemoryPanel = deferredComponent(async () => ({ default: (await import("./components/MemoryPanel/MemoryPanel")).MemoryPanel }), <MemoryPanelSkeleton />);
const MeshPanel = deferredComponent(async () => ({ default: (await import("./components/MeshPanel/MeshPanel")).MeshPanel }), <MeshPanelSkeleton />);
const NeighborsView = deferredComponent(async () => ({ default: (await import("./components/Neighbors/NeighborsView")).NeighborsView }), <NeighborsSkeleton />);
const NeighborConversationView = deferredComponent(async () => ({ default: (await import("./components/Neighbors/NeighborConversationView")).NeighborConversationView }));
const ExtensionsView = deferredComponent(async () => ({ default: (await import("./components/Extensions/ExtensionsView")).ExtensionsView }));
const AnalyticsSupporterSection = deferredComponent(async () => ({ default: (await import("./components/Supporter/AnalyticsSupporterSection")).AnalyticsSupporterSection }));
const CanvasView = deferredComponent(async () => ({ default: (await import("./components/Canvas/CanvasView")).CanvasView }));
const EssenceMapCanvas = deferredComponent(async () => ({ default: (await import("./components/Canvas/EssenceMapCanvas")).EssenceMapCanvas }));
const JobsView = deferredComponent(async () => ({ default: (await import("./components/Jobs/JobsView")).JobsView }));
const CronWorkspaceView = deferredComponent(async () => ({ default: (await import("./components/Cron/CronWorkspaceView")).CronWorkspaceView }));

function jsonEquals<T>(a: T, b: T): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function useStableJsonValue<T>(value: T): T {
  const ref = useRef({ input: value, stable: value });
  if (!Object.is(ref.current.input, value)) {
    const stable = jsonEquals(ref.current.stable, value) ? ref.current.stable : value;
    ref.current = { input: value, stable };
  }
  return ref.current.stable;
}

const selectWholeState = (state: ExtendedState) => state;

function AppInner() {
  useDocumentPerfState();
  useAppNotices();
  useAgentProviderCachePublisher();
  usePluginProviderMetaSync();
  const { activities: pluginActivities, displayMap: pluginActivityDisplayMap } = usePluginActivity();
  // Phone width owns the sidebar: it becomes an overlay drawer and yields the viewport to the content until the hamburger reopens it.
  const {
    open: sidebarOpen,
    mounted: sidebarMounted,
    shown: sidebarShown,
    toggle: toggleSidebar,
    close: closeSidebar,
    closeOnPhone: closeSidebarOnMobile,
    phone: phoneViewport,
  } = useSidebarViewport();
  const [sidebarRailCollapsed, setSidebarRailCollapsed] = useState(false);
  const [sidebarExpandRequest, setSidebarExpandRequest] = useState(0);

  const viewLayerStyle = (active: boolean): React.CSSProperties => ({
    zIndex: active ? 2 : 0,
    opacity: active ? 1 : 0,
    visibility: active ? "visible" : "hidden",
    pointerEvents: active ? "auto" : "none",
    transition: active
      ? "opacity 200ms ease, visibility 0ms linear 0ms"
      : "opacity 200ms ease, visibility 0ms linear 200ms",
  });
  const { inset: keyboardInset, keyboardOpen } = useKeyboardInset();
  const backendState = useMuxSelector(selectWholeState, appShellStateEqual);
  const { config, updateConfig, ready: configReady, loading: configLoading } = useConfig();
  const machineAppearance = useMachineAppearance(config, configReady);
  const nextWallpaperAsset = useWallpaperAssetResult(machineAppearance.peerId,
    machineAppearance.ready ? machineAppearance.appearance.wallpaper?.asset : undefined);
  const appliedAppearance = useAppearanceMotion(machineAppearance, nextWallpaperAsset);
  useChatWallpaperAssetLease(appliedAppearance.asset);
  const locked = firstRunLocked(configLoading ? undefined : config.general_agent);
  const state = firstRunSelection(locked, backendState);
  const interfaceReady = !configLoading && (initialRouteReady(state.generation) || state.storageUnavailable);
  const lockedRef = useRef(locked);
  lockedRef.current = locked;
  const { providers: firstRunProviders, loading: firstRunProvidersLoading, error: firstRunProvidersError } = useAgentProviders();
  const { navigationReady, mainView: savedMainView, setMainView, openSettingsView, closeSettingsView, automationWorkspaceId, setAutomationWorkspaceId, jobsScope, setJobsScope, workspaceMapWorkspaceId, setWorkspaceMapWorkspaceId, neighborChat, setNeighborChat } = useAppNavigation(state.generation, state.focused_tab_id, state.workspaces);
  const mainView = locked ? "workspace" : savedMainView;
  const automationOpener = useRef<HTMLElement | null>(null);
  const [jobsTarget, setJobsTarget] = useState<(JobsTarget & { request: number; returnTo?: ReturnTo }) | null>(null);
  const [pluginViewId, setPluginViewId] = useState<string | null>(null);
  const [pluginViewCwd, setPluginViewCwd] = useState<string | null>(null);
  const [pluginViewOwner, setPluginViewOwner] = useState<PluginViewScope | null>(null);
  const [settingsVisit, setSettingsVisit] = useState<{ id: number; section?: SettingsLinkId; guide?: GuideRequest; focusAppearance?: boolean } | null>(null);
  const [firstRunSettings, setFirstRunSettings] = useState(false);
  const [memoryInitial, setMemoryInitial] = useState<MemoryInitialState | undefined>(undefined);
  // Lazy-mount panels: mount once on first open, stay mounted for instant switching.
  const [mountedMemory, setMountedMemory] = useState(false);
  const [mountedMesh, setMountedMesh] = useState(false);
  const [mountedNeighbors, setMountedNeighbors] = useState(false);
  const [mountedExtensions, setMountedExtensions] = useState(false);
  useEffect(() => {
    if (mainView === "memory") setMountedMemory(true);
    if (mainView === "mesh") setMountedMesh(true);
    if (mainView === "neighbors") setMountedNeighbors(true);
    if (mainView === "extensions") setMountedExtensions(true);
  }, [mainView]);
  const analyticsButtonRef = useRef<HTMLButtonElement>(null);
  const { snapshot: pluginSnapshot, hasLoaded: pluginSnapshotLoaded } = usePluginSnapshotStore();
  const analyticsAvailable = isAnalyticsAvailable(pluginSnapshot.plugins);
  useEffect(() => {
    const controller = new AbortController();
    void ensurePluginSnapshot({ background: true, signal: controller.signal }).catch(() => {});
    return () => controller.abort();
  }, []);
  useEffect(() => {
    if (pluginSnapshotLoaded && !analyticsAvailable) {
      setMainView((cur) => (cur === "analytics" ? "workspace" : cur));
    }
  }, [analyticsAvailable, pluginSnapshotLoaded, setMainView]);
  const closeAnalytics = useCallback(() => {
    setMainView((cur) => (cur === "analytics" ? "workspace" : cur));
    analyticsButtonRef.current?.focus();
  }, [setMainView]);
  useBackDismissal(mainView === "analytics" && analyticsAvailable, closeAnalytics);
  const activeViewTab = state.active_workspace_id ? state.activeTabIds[state.active_workspace_id] ?? undefined : undefined;
  const appsSelection = useWorkspaceAppsSelection();
  const activeAppWindowMode = useWorkspaceAppWindowMode(appsSelection.activeAppId ?? "");
  const workspaceAppsOpen = appsSelection.activeAppId !== null;
  const workspaceAppsCoverMain = appsSelection.activeAppId !== null && activeAppWindowMode === "full";
  const lab = useAppearanceLabSession(mainView === "workspace" && !pluginViewId && !automationWorkspaceId && !workspaceMapWorkspaceId && !workspaceAppsCoverMain, activeViewTab, machineAppearance.peerId);
  const enterLab = useCallback((showWallpaper = false, proposal?: OpenAppearance) => {
    if (lockedRef.current) return;
    const main = generalAgentTab(state);
    if (!main) return;
    const origin = !proposal ? "settings" : state.active_workspace_id && activeViewTab
      ? { workspaceId: state.active_workspace_id, tabId: activeViewTab } : undefined;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    lab.enter({ main, previousTab: activeViewTab, machine: machineAppearance.peerId, origin, opener, proposal, showWallpaper });
    setClientTabUiMode(main.tabId, "chat");
    setAutomationWorkspaceId(null);
    setWorkspaceMapWorkspaceId(null);
    canvasFocusStore.close();
    cronSelectionStore.close();
    workspaceAppsSelectionStore.close();
    setMainView("workspace");
    closeSidebarOnMobile();
    window.dispatchEvent(new CustomEvent("codeterm:focus-tab", { detail: main }));
  }, [state, activeViewTab, machineAppearance.peerId, lab.enter, setAutomationWorkspaceId, setWorkspaceMapWorkspaceId, setMainView, closeSidebarOnMobile]);
  const openSettings = useCallback((section?: SettingsLinkId, guide?: GuideRequest, focusAppearance?: boolean) => {
    if (lockedRef.current) return;
    if (section === "appearance-lab" || section === "chat-wallpaper") {
      enterLab(section === "chat-wallpaper");
      return;
    }
    lab.close();
    setSettingsVisit((visit) => ({ id: (visit?.id ?? 0) + 1, section, guide, focusAppearance }));
    openSettingsView();
  }, [openSettingsView, enterLab, lab.close]);
  const exitLab = useCallback((returnToOrigin: boolean) => {
    const origin = lab.session?.origin;
    lab.close();
    if (!returnToOrigin || !origin) return;
    if (origin === "settings") openSettings("general", undefined, true);
    else window.dispatchEvent(new CustomEvent("codeterm:focus-tab", { detail: origin }));
  }, [lab.session?.origin, lab.close, openSettings]);
  const openAgentsSettings = useCallback(() => openSettings("agents"), [openSettings]);
  const openGuide = (sectionId: string) => openSettings("guide", guideRequest(sectionId));
  useEffect(() => {
    const open = (event: Event) => enterLab(false, (event as CustomEvent<OpenAppearance>).detail);
    window.addEventListener(OPEN_APPEARANCE, open);
    return () => window.removeEventListener(OPEN_APPEARANCE, open);
  }, [enterLab]);
  const setMemoryOpen = useCallback((next: boolean | ((v: boolean) => boolean)) => {
    setMainView((cur) => {
      const wasOpen = cur === "memory";
      const open = typeof next === "function" ? next(wasOpen) : next;
      return open ? "memory" : "workspace";
    });
  }, []);
  const [meshTabRequest, setMeshTabRequest] = useState<{ tab: MeshTab; newMachine?: boolean; cloudTopUp?: boolean; seq?: number }>();
  const consumeCloudTopUp = useCallback((seq?: number) => {
    setMeshTabRequest((request) => request?.cloudTopUp && request.seq === seq
      ? { ...request, cloudTopUp: false }
      : request);
  }, []);
  const setMeshOpen = useCallback((next: boolean | ((v: boolean) => boolean)) => {
    setMainView((cur) => {
      const wasOpen = cur === "mesh";
      const open = typeof next === "function" ? next(wasOpen) : next;
      return open ? "mesh" : "workspace";
    });
  }, []);
  const setExtensionsOpen = useCallback((next: boolean | ((v: boolean) => boolean)) => {
    setMainView((cur) => {
      const wasOpen = cur === "extensions";
      const open = typeof next === "function" ? next(wasOpen) : next;
      return open ? "extensions" : "workspace";
    });
  }, []);
  const projection = lab.projection;
  const projected = projection && (!projection.committed || appearanceLookKey(projection.look) !== appearanceLookKey(appliedAppearance.look))
    ? projection : undefined;
  const { theme: stableTheme, tuning } = projected?.look ?? appliedAppearance.look;
  const stagedWallpaper = useWallpaperAssetResult(projected?.peer, projected?.look.wallpaper?.asset);
  const stableFontConfig = useStableJsonValue(config.font);
  const stableTerminalConfig = useStableJsonValue(config.terminal);
  const stableApiConfig = useStableJsonValue(config.api);
  const uiFontScale = fontSizeToUiFontScale(stableFontConfig.size + (tuning?.font_size ?? 0));
  useNotificationSound(
    Boolean(config.notifications?.sound),
    config.notifications?.agent_levels ?? EMPTY_LEVELS,
  );

  // events on its own (the per-bubble `useConfig` was multiplying invokes by tab count and made the webview unresponsive after many resumes).
  const computedUsageEnabledByProvider = useMemo(() => {
    return usageTrackingOverrides(config.agents ?? {});
  }, [config.agents]);
  const usageEnabledByProvider = useStableJsonValue(computedUsageEnabledByProvider);

  const {
    createWorkspace,
    createTab,
    attachRemoteTab,
    closeTab,
    reopenClosed,
    setFocusedTab,
    setActiveTab,
    selectTabByTab,
    setTabPty,
    setActiveWorkspace,
    markRead,
    markAllRead,
    deleteNotification,
    clearNotifications,
    answerNotification,
    dismissToast,
    spawnClaudeTab,
    upsertToast,
  } = useMultiplexer();
  const browseTarget = useWorkspaceBrowseTarget();
  const { generals: pairedGenerals, peerWorkspaces, refreshPeerInventory } = usePairedWorkspaceInventory();
  const generalWorkspaceId = useMemo(() => state.workspaces.find((workspace) => workspace.protected)?.id ?? null, [state.workspaces]);
  const remoteWorkspace = useRemoteWorkspaceManagement({
    availabilityForPeer: useCallback((peerId: string) => pairedGenerals.find((peer) => peer.peerId === peerId)?.availability, [pairedGenerals]),
    machineNameForPeer: useCallback((peerId: string) => pairedGenerals.find((peer) => peer.peerId === peerId)?.name ?? browseTarget?.name ?? "Machine", [pairedGenerals, browseTarget?.name]),
    generalWorkspaceId, attachRemoteTab, refreshPeerInventory, notify: useMemo(() => createNoticePublisher({ upsertToast }), [upsertToast]),
  });
  useEffect(() => {
    if (IS_WEB && !configLoading) void emitFeatureUsed(localJson, "web_ui_opened");
  }, [configLoading]);
  const larkCapture = useLocalRecordingCapture({ tabs: state.tabs });
  // The capture listener's readiness promise lives for the hook's lifetime; readiness is reported once.
  const larkReadyRef = useRef(larkCapture.ready);
  larkReadyRef.current = larkCapture.ready;
  useEffect(() => {
    if (!interfaceReady) return;
    if (IS_WEB || !("__TAURI_INTERNALS__" in window)) return;
    releaseBootCover();
    const clientUrl = new URL(window.location.href);
    const [viewText, navigationText] =
      clientUrl.searchParams.get("__codeterm_client_view")?.split(":") ?? [];
    const clientView = viewText && navigationText
      ? { viewGeneration: Number(viewText), navigationGeneration: Number(navigationText) }
      : undefined;
    if (
      clientView &&
      Number.isSafeInteger(clientView.viewGeneration) &&
      Number.isSafeInteger(clientView.navigationGeneration)
    ) {
      void tauriInvoke<boolean>("frontend_view_root_ready", {
        viewGeneration: clientView.viewGeneration,
        navigationGeneration: clientView.navigationGeneration,
      }).then((accepted) => {
        frontendBootDiagnostic(accepted ? "client-root-accepted" : "client-root-rejected");
        const currentUrl = new URL(window.location.href);
        const currentGenerations = currentUrl.searchParams.getAll("__codeterm_client_view");
        if (
          accepted &&
          currentGenerations.length === 1 &&
          currentGenerations[0] === `${clientView.viewGeneration}:${clientView.navigationGeneration}`
        ) {
          currentUrl.searchParams.delete("__codeterm_client_view");
          const search = currentUrl.searchParams.toString();
          window.history.replaceState(
            window.history.state,
            "",
            `${currentUrl.pathname}${search ? `?${search}` : ""}${currentUrl.hash}`,
          );
        }
      }).catch(() => {
        frontendBootDiagnostic("client-root-failed");
      });
    } else {
      frontendBootDiagnostic("client-root-generation-missing");
    }
    void (async () => {
      frontendBootDiagnostic("ready-request");
      await larkReadyRef.current;
      const generation = await invoke<number>("frontend_readiness_generation");
      const accepted = await invoke<boolean>("frontend_ready", { generation });
      frontendBootDiagnostic(accepted ? "ready-accepted" : "ready-rejected");
      if (!accepted) throw new Error("frontend readiness generation was replaced");
    })().catch((error) => {
      frontendBootDiagnostic("ready-failed");
      console.warn("Unable to report frontend readiness", error);
    });
  }, [interfaceReady]);
  useFrontendApp({
    pageSnapshot: IS_WEB ? { workspaces: state.workspaces, tabs: state.tabs, active_workspace_id: state.active_workspace_id } : undefined,
    generation: state.generation,
    workspaceId: state.active_workspace_id,
    tabId: state.active_workspace_id ? state.activeTabIds[state.active_workspace_id] ?? null : null,
    userNavigated: state.selectionNavigated === true,
    hasWorkspace: id => state.workspaces.some(ws => ws.id === id),
    hasTab: id => !!state.tabs[id],
    selectWorkspace: setActiveWorkspace,
    selectTab: setActiveTab,
  });
  useEffect(() => {
    if (!interfaceReady) return;
    // Release after the restored interface has painted, so the cover hands over to a complete frame.
    const frame = requestAnimationFrame(() => requestAnimationFrame(releaseBootCover));
    return () => cancelAnimationFrame(frame);
  }, [interfaceReady]);

  const navigateToNotificationTab = useCallback(
    (tabId: string, workspaceId: string | null) => {
      const workspaces = stateRef.current.workspaces;
      const owner = workspaces.find((workspace) => workspace.tabs.includes(tabId))?.id;
      if (tabId.startsWith("mesh:")) {
        const viewerWorkspace = owner ?? workspaces.find((workspace) => workspace.protected)?.id;
        if (viewerWorkspace) void selectTabByTab(viewerWorkspace, tabId);
        return;
      }
      const workspace = workspaceId ?? owner;
      if (workspace) {
        void selectTabByTab(workspace, tabId);
        return;
      }
      setFocusedTab(tabId);
    },
    [selectTabByTab, setFocusedTab],
  );

  const stateRef = useRef(state);
  stateRef.current = state;
  const teamActions = useMemo(
    () => buildTeamActions({
      invoke,
      callerNonce: (tabId) => stateRef.current.tabs[tabId]?.session_binding_nonce ?? undefined,
    }),
    [],
  );

  useComposerDraftGc(state.tabs);
  useAccountMeshLimitNotice();
  const configRef = useRef(config);
  configRef.current = config;

  // (e.g. the Git plugin's "Open Git" button, or a glance's "Open settings").
  useEffect(() => {
    const onOpenPanel = (e: Event) => {
      const detail = (e as CustomEvent<{ panel?: string; cwd?: string | null; memoryState?: MemoryInitialState; meshTab?: MeshTab; newMachine?: boolean; cloudTopUp?: boolean }>).detail;
      const panel = detail?.panel;
      if (lockedRef.current) {
        if (panel === "settings:general") setFirstRunSettings(true);
        return;
      }
      if (panel?.startsWith("view:")) {
        const fp = stateRef.current.focused_tab_id
          ? stateRef.current.tabs[stateRef.current.focused_tab_id]
          : null;
        setPluginViewCwd(detail?.cwd || fp?.cwd || null);
        setPluginViewOwner(pluginViewScope(stateRef.current.active_workspace_id, stateRef.current.activeTabIds));
        setPluginViewId(panel.slice("view:".length));
      } else if (panel === "extensions") {
        setExtensionsOpen(true);
      } else if (panel?.startsWith("settings:") && isSettingsLinkId(panel.slice("settings:".length))) {
        openSettings(panel.slice("settings:".length) as SettingsLinkId);
      } else if (panel === "mesh") {
        setMeshTabRequest((prev) => ({ tab: detail?.meshTab === "activity" ? "activity" : "inventory", newMachine: detail?.newMachine === true, cloudTopUp: detail?.cloudTopUp === true, seq: (prev?.seq ?? 0) + 1 }));
        setMeshOpen(true);
        closeSidebarOnMobile();
      } else if (panel === "neighbors") {
        setMainView("neighbors");
        closeSidebarOnMobile();
      } else if (panel?.startsWith("neighbor:")) {
        setNeighborChat(panel.slice("neighbor:".length));
        setMainView("neighbor");
        closeSidebarOnMobile();
      } else if (panel === "memory") {
        if (DEV_BUILD && import.meta.env.VITE_CODETERM_TEST === "1") setMemoryInitial(detail?.memoryState);
        setMemoryOpen(true);
      }
    };
    window.addEventListener("codeterm:open-panel", onOpenPanel);
    return () => window.removeEventListener("codeterm:open-panel", onOpenPanel);
  }, [closeSidebarOnMobile, openSettings, setExtensionsOpen, setMainView, setMeshOpen, setNeighborChat]);

  // dismiss any covering Extensions/glance overlay and focus the new tab.
  useEffect(() => {
    const onFocusTab = (e: Event) => {
      if (lockedRef.current) return;
      const detail = (e as CustomEvent<{ tabId?: string; workspaceId?: string }>).detail;
      const tabId = detail?.tabId;
      if (!tabId) return;
      if (stateRef.current.tabs[tabId]?.hidden) workerFocusStore.focus(tabId);
      setExtensionsOpen(false);
      const workspaceId = detail.workspaceId ?? stateRef.current.workspaces.find((ws) => ws.tabs.includes(tabId))?.id;
      if (workspaceId) selectAiHelperTab(workspaceId, tabId, setActiveTab, setFocusedTab);
      else setFocusedTab(tabId);
    };
    window.addEventListener("codeterm:focus-tab", onFocusTab);
    return () => window.removeEventListener("codeterm:focus-tab", onFocusTab);
  }, [setActiveTab, setExtensionsOpen, setFocusedTab]);

  const handleBackToMemory = useCallback(() => {
    const ret = navigationStore.get();
    const focused = stateRef.current.focused_tab_id;
    if (focused) workerFocusStore.unfocus(focused);
    if (ret) {
      setMemoryInitial({
        selectedId: ret.memoryState.selectedNodeId,
        feedVisible: ret.memoryState.feedVisible,
        workerPanelVisible: ret.memoryState.workerPanelVisible,
      });
    }
    setMemoryOpen(true);
    navigationStore.clear();
  }, []);

  const closeMemory = useCallback(() => { setMemoryOpen(false); setMemoryInitial(undefined); }, [setMemoryOpen]);
  const closeMesh = useCallback(() => setMeshOpen(false), [setMeshOpen]);
  const closeCanvasFocus = useCallback(() => canvasFocusStore.close(), []);

  const handleMemoryFocusTab = useCallback((tabId: string) => {
    setFocusedTab(tabId);
  }, []);

  const activeWs = useMemo(
    () => state.workspaces.find((ws) => ws.id === state.active_workspace_id),
    [state.workspaces, state.active_workspace_id],
  );

  const activeTab = useMemo(
    () => {
      const activeTabId = activeWs ? state.activeTabIds[activeWs.id] : null;
      return activeTabId ? state.tabs[activeTabId] : undefined;
    },
    [activeWs, state.activeTabIds, state.tabs],
  );
  const activePluginViewScope = useMemo(
    () => pluginViewScope(state.active_workspace_id, state.activeTabIds),
    [state.active_workspace_id, state.activeTabIds],
  );
  const closePluginView = useCallback(() => {
    setPluginViewId(null);
    setPluginViewCwd(null);
    setPluginViewOwner(null);
  }, []);
  useEffect(() => {
    if (pluginViewId && !pluginViewBelongsToActiveTab(pluginViewOwner, activePluginViewScope)) {
      closePluginView();
    }
  }, [activePluginViewScope, closePluginView, pluginViewId, pluginViewOwner]);
  const toggleAnalytics = useCallback(() => {
    if (mainView === "analytics") {
      closeAnalytics();
      return;
    }
    closePluginView();
    setMainView("analytics");
  }, [closeAnalytics, closePluginView, mainView, setMainView]);
  const prewarmTabIds = useWorkspaceTabPrewarm({
    locked,
    activeWorkspace: activeWs,
    activeTabId: activeTab?.id ?? null,
    workspaces: state.workspaces,
    tabs: state.tabs,
  });
  const workspaceCanvasOpen = useCanvasWorkspaceOpen();
  const workspaceCanvasDismissed = useCanvasWorkspaceDismissed();
  const workspaceCanvasTarget = useCanvasWorkspaceTarget();
  const {
    inline: showInlineWorkspaceCanvas,
    overlay: showOverlayWorkspaceCanvas,
    visible: workspaceCanvasVisible,
  } = resolveWorkspaceCanvasVisibility({
    initialReady: initialRouteReady(state.generation),
    mainView,
    pluginViewOpen: Boolean(pluginViewId),
    hasActiveWorkspace: activeWs != null,
    hasActiveTab: Boolean(activeTab),
    workspaceCanvasOpen,
    workspaceCanvasDismissed,
    workspaceTarget: workspaceCanvasTarget,
  });
  const cronSelection = useCronSelection();
  const closeWorkspaceMap = useCallback(() => {
    setWorkspaceMapWorkspaceId(null);
  }, []);
  const activateReturnTo = useReturnToChat();
  const closeWorkspaceAutomation = useCallback(() => {
    setAutomationWorkspaceId(null);
    if (automationOpener.current?.isConnected) automationOpener.current.focus();
  }, []);
  const openWorkspaceAutomation = useCallback((workspaceId: string, target?: JobsTarget, scope: JobsOpenScope = "workspace", returnTo?: ReturnTo) => {
    if (document.activeElement instanceof HTMLElement) automationOpener.current = document.activeElement;
    closePluginView();
    setActiveWorkspace(workspaceId);
    canvasFocusStore.closeWorkspace();
    canvasFocusStore.close();
    cronSelectionStore.close();
    workspaceAppsSelectionStore.close();
    setWorkspaceMapWorkspaceId(null);
    setMainView("workspace");
    setAutomationWorkspaceId(workspaceId);
    setJobsScope(scope);
    setJobsTarget((current) => target ? { ...target, returnTo, request: (current?.request ?? 0) + 1 } : null);
    closeSidebarOnMobile();
  }, [closePluginView, closeSidebarOnMobile, setActiveWorkspace]);
  useEffect(() => {
    const onOpenJob = (event: Event) => {
      if (lockedRef.current) return;
      const detail = (event as CustomEvent<OpenJobDetail>).detail;
      if (detail?.peerId && detail.target.cronId) {
        closePluginView();
        setAutomationWorkspaceId(null);
        setWorkspaceMapWorkspaceId(null);
        canvasFocusStore.closeWorkspace();
        canvasFocusStore.close();
        workspaceAppsSelectionStore.close();
        setMainView("workspace");
        cronSelectionStore.open({
          cronId: detail.target.cronId,
          workspaceId: detail.workspaceId,
          peerId: detail.peerId,
          peerName: detail.peerName,
        });
        closeSidebarOnMobile();
        return;
      }
      if (detail?.workspaceId) openWorkspaceAutomation(detail.workspaceId, detail.target, "workspace", detail.returnTo);
    };
    window.addEventListener(OPEN_JOB_EVENT, onOpenJob);
    return () => window.removeEventListener(OPEN_JOB_EVENT, onOpenJob);
  }, [closePluginView, closeSidebarOnMobile, openWorkspaceAutomation, setMainView]);
  const openWorkspaceMap = useCallback((workspaceId: string) => {
    setAutomationWorkspaceId(null); closePluginView(); setActiveWorkspace(workspaceId);
    canvasFocusStore.closeWorkspace(); cronSelectionStore.close(); workspaceAppsSelectionStore.close();
    setMainView("workspace"); setWorkspaceMapWorkspaceId(workspaceId); closeSidebarOnMobile();
  }, [closePluginView, closeSidebarOnMobile, setActiveWorkspace]);
  const clearOverlaysForApps = useCallback(() => {
    setAutomationWorkspaceId(null); closePluginView(); closeWorkspaceMap();
    canvasFocusStore.closeWorkspace(); canvasFocusStore.close(); cronSelectionStore.close();
    setMainView("workspace"); closeSidebarOnMobile();
  }, [closePluginView, closeSidebarOnMobile, closeWorkspaceMap, setAutomationWorkspaceId, setMainView]);
  const openMemoryFromSidebar = useCallback(() => { setMemoryOpen(true); closeSidebarOnMobile(); }, [closeSidebarOnMobile, setMemoryOpen]);
  const openMeshFromSidebar = useCallback(() => { setMeshOpen(true); closeSidebarOnMobile(); }, [closeSidebarOnMobile, setMeshOpen]);
  const openNeighborsFromSidebar = useCallback(() => { setMainView("neighbors"); closeSidebarOnMobile(); }, [closeSidebarOnMobile, setMainView]);
  const handleNavigateToTab = useCallback(() => {
    setAutomationWorkspaceId(null); closeWorkspaceMap(); canvasFocusStore.closeWorkspace();
    cronSelectionStore.close(); workspaceAppsSelectionStore.close();
    setMainView("workspace"); closeSidebarOnMobile();
  }, [closeSidebarOnMobile, closeWorkspaceMap]);
  const [guideChatMount, setGuideChatMount] = useState<TransientChatMount | null>(null);
  const generalChat = generalAgentTab(state);
  useEffect(() => {
    if (mainView !== "workspace") setWorkspaceMapWorkspaceId(null);
    if (mainView !== "workspace" || cronSelection) setAutomationWorkspaceId(null);
    if (cronSelection) workspaceAppsSelectionStore.close();
  }, [mainView, cronSelection, setAutomationWorkspaceId, setWorkspaceMapWorkspaceId]);
  useEffect(() => {
    if (!activeTab) canvasFocusStore.resetWorkspaceDismissed();
  }, [activeTab]);
  const canvasFocusOpen = useCanvasFocusOpen();
  const canvasFocusTarget = useCanvasFocusTarget();
  const handleNewTab = useCallback(() => {
    if (lockedRef.current) return;
    if (browseTarget) {
      const target = resolveRemoteWorkspaceForShortcut(browseTarget.id, activeTab, peerWorkspaces);
      if (target) void remoteWorkspace.createRemoteTerminalTab(target.peerId, target.workspace.id, target.workspace.cwd);
      return;
    }
    if (!activeWs) return;
    const focusedTab = state.focused_tab_id ? state.tabs[state.focused_tab_id] : null;
    const cwd = focusedTab?.cwd || undefined;
    createTab(activeWs.id, cwd);
  }, [browseTarget, activeTab, peerWorkspaces, remoteWorkspace, activeWs, state.focused_tab_id, state.tabs, createTab]);

  const handleCloseCurrentTab = useCallback(() => {
    if (lockedRef.current) return;
    if (activeWs && activeTab) {
      closeTab(activeWs.id, activeTab.id);
    }
  }, [activeWs, activeTab, closeTab]);

  const { pickFolder, folderPicker } = useFolderPicker();
  const handleNewWorkspace = useCallback(async () => {
    if (lockedRef.current) return;
    if (precheckFreeLimit(["workspaces"])) return;
    const folder = await pickFolder("Choose workspace folder");
    if (!folder) return;
    const basename = folder.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "Workspace";
    await createWorkspace(basename, folder);
  }, [pickFolder, createWorkspace]);
  const showRevokedSignIn = useCallback(() => openSettings("account"), [openSettings]);
  useSessionRevocationScreen(showRevokedSignIn);
  const showBell = config.notifications?.show_bell !== false;

  const paletteCommands = useMemo(
    () =>
      buildDefaultCommands({
        newTab: handleNewTab,
        closeTab: handleCloseCurrentTab,
        newWorkspace: () => void handleNewWorkspace(),
        openSettings: () => openSettings(),
        openThemeSettings: () => openSettings("general"),
        toggleSidebar,
        openNotifications: showBell ? openNotificationCenter : undefined,
        spawnClaude: async () => {
          const wsId = stateRef.current.active_workspace_id ?? stateRef.current.workspaces[0]?.id;
          if (!wsId || precheckFreeLimit(["agent.tabs"])) return;
          const workspace = stateRef.current.workspaces.find((candidate) => candidate.id === wsId);
          const folder = workspace?.cwd || await pickFolder("Choose project folder", workspace?.cwd);
          if (folder) spawnClaudeTab(wsId, folder);
        },
      }, {
        bindings: config.keybindings,
        tabs: paletteTabTargets(state.workspaces, state.tabs),
        goToTab: (workspaceId, tabId) => { setActiveTab(workspaceId, tabId); handleNavigateToTab(); },
      }),
    [
      handleNewTab,
      handleCloseCurrentTab,
      handleNewWorkspace,
      openSettings,
      showBell,
      config.keybindings,
      pickFolder,
      spawnClaudeTab,
      toggleSidebar,
      state.workspaces,
      state.tabs,
      setActiveTab,
      handleNavigateToTab,
    ],
  );

  const activeWorkspaceId = activeWs?.id ?? null;
  const workspaceCanvasActive = workspaceCanvasVisible || !!cronSelection || workspaceMapWorkspaceId !== null || automationWorkspaceId !== null || workspaceAppsOpen;
  const cycleTab = (direction: 1 | -1) => {
    const ws = stateRef.current.workspaces.find((w) => w.id === stateRef.current.active_workspace_id);
    if (!ws) return false;
    const items = buildSidebarCycleItems(ws.tabs, stateRef.current.tabs, false);
    if (items.length < 2) return false;
    const next = cycleStep(items, stateRef.current.activeTabIds[ws.id], workspaceCanvasActive, direction);
    if (!next || next.kind !== "tab") return false;
    setActiveTab(ws.id, next.tabId);
    handleNavigateToTab();
    return true;
  };
  const zoom = (action: "zoom_in" | "zoom_out" | "zoom_reset") => {
    const size = zoomedFontSize(config.font.size, action);
    if (size !== config.font.size) void updateConfig({ ...config, font: { ...config.font, size } }).catch(() => {});
  };
  const focusedTabId = () => stateRef.current.focused_tab_id
    ?? (stateRef.current.active_workspace_id ? stateRef.current.activeTabIds[stateRef.current.active_workspace_id] ?? null : null);
  useAppShortcuts(config.keybindings, {
    new_tab: handleNewTab,
    close_tab: handleCloseCurrentTab,
    reopen_tab: () => { if (activeWorkspaceId) void reopenClosed(activeWorkspaceId, 0); },
    next_tab: () => cycleTab(1),
    prev_tab: () => cycleTab(-1),
    new_workspace: () => void handleNewWorkspace(),
    copy: () => { const tabId = focusedTabId(); return tabId ? copyFromTab(tabId) : false; },
    paste: () => { const tabId = focusedTabId(); return tabId ? pasteToTab(tabId) : false; },
    search: () => {
      const tabId = focusedTabId();
      if (!tabId) return false;
      window.dispatchEvent(new CustomEvent("codeterm-toggle-search", { detail: { tabId } }));
    },
    zoom_in: () => zoom("zoom_in"),
    zoom_out: () => zoom("zoom_out"),
    zoom_reset: () => zoom("zoom_reset"),
    open_settings: () => openSettings(),
    dictation: () => dispatchDictationToggle(focusedTabId()),
    screenshot: () => { if (!isScreenshotAvailable()) return false; requestScreenshotCapture({ tabId: focusedTabId(), source: "shortcut" }); },
    screen_recording: () => { if (!isScreenRecordingAvailable()) return false; requestScreenRecordingToggle({ tabId: focusedTabId() }); },
    toggle_sidebar: toggleSidebar,
  }, locked);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (lockedRef.current) return;
      if (["Control", "Shift", "Alt", "Meta"].includes(e.key)) return;

      // FALLBACK: If xterm.js textarea doesn't have focus, send keys directly to PTY.
      // Skip when the focused tab is in Chat UI mode — keys shouldn't leak into the PTY.
      const active = document.activeElement;
      if (stateRef.current.focused_tab_id) {
        const focusedTabId = stateRef.current.focused_tab_id;
        const tab = stateRef.current.tabs[focusedTabId];
        if (tab?.pty_id) {
          const tabUiMode = getCurrentTabUiMode(focusedTabId)
            ?? resolveInitialTabUiMode(focusedTabId, { chatCapable: tabChatCapable(tab) });
          forwardTerminalFallback(e, active, (data) => writeTerminalInput(tab.id, tab.pty_id!, data), tabUiMode);
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const themeStyles = useMemo(() => appearanceLookStyle({ theme: stableTheme, tuning }), [stableTheme, tuning]);
  const wallpaper = (projected?.look ?? appliedAppearance.look).wallpaper ?? undefined;
  const wallAsset = projected ? stagedWallpaper.asset ?? (wallpaper?.asset === appliedAppearance.look.wallpaper?.asset
    ? appliedAppearance.asset : undefined) : appliedAppearance.asset;
  const { background, foreground, chat_background: chatBackground } = stableTheme;
  const wallpaperStyle = useMemo(() => ({
    "--ct-bg": background,
    "--ct-fg": foreground,
    ...wallpaperRenderStyle({ foreground, chat_background: chatBackground }, wallpaper, isLightColor(background), wallAsset?.url),
  } as React.CSSProperties), [background, foreground, chatBackground, wallpaper, wallAsset?.url]);
  const isCRT = stableTheme.name.toLowerCase().replace(/[\s-]/g, "") === "pipboy";

  // Set color-scheme + theme vars on documentElement so portals (modals, popups rendered into document.body via createPortal) inherit them.
  useLayoutEffect(() => {
    const root = document.documentElement;
    for (const [k, v] of Object.entries(themeStyles)) {
      if (root.style.getPropertyValue(k) !== v) root.style.setProperty(k, v);
    }
  }, [themeStyles]);
  useLayoutEffect(() => {
    const scheme = isLightColor(background) ? "light" : "dark";
    document.documentElement.style.colorScheme = scheme;
    document.documentElement.dataset.ctTheme = scheme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", background);
  }, [background]);
  useLayoutEffect(() => {
    document.documentElement.style.fontSize = `${stableFontConfig.size + 2 + (tuning?.font_size ?? 0)}px`;
  }, [stableFontConfig.size, tuning?.font_size]);
  useEffect(() => {
    cacheThemeSnapshot(appliedAppearance.look.theme, appearanceLookStyle(appliedAppearance.look));
  }, [appliedAppearance.look]);

  return (
    <GuideNavigationProvider sections={GUIDE_SECTIONS} onOpen={openGuide}>
    <SecureInputProvider>
    <ChatBlockHostProvider value={appChatBlockHost}>
    <MachineAppearanceContext.Provider value={{ ...machineAppearance, viewerTheme: stableTheme }}>
    <ChatWallpaperContext.Provider value={wallpaperStyle}>
    <PluginConsentDialog />
    <div
      className={`relative flex flex-col w-screen overflow-hidden ${isCRT ? "crt-mode" : ""}`}
      data-appearance-staged={projected && !projected.committed ? "" : undefined}
      style={{
        ...themeStyles,
        ...(projected ? wallpaperStyle : undefined),
        backgroundColor: stableTheme.background,
        color: stableTheme.foreground,
        // covers iOS Safari, where the keyboard shrinks only the VISUAL viewport and dvh stays put (see useKeyboardInset).
        height: keyboardInset ? `calc(100% - ${keyboardInset}px)` : "100%",
        // keyboardOpen (not keyboardInset) drives this: in standalone the inset reads 0 even with the keyboard up, which would leave a dead safe-area stripe under the composer.
        "--ct-composer-bottom-padding": keyboardOpen
          ? "0px"
          : "calc(0.5rem + var(--ct-safe-bottom, 0px))",
      } as React.CSSProperties}
    >
      {/* Native + web mirror share one titlebar strip (parity decision A) — its
          own --ct-safe-top padding covers the web notch/status-bar inset. */}
      <Titlebar
        locked={locked}
        api={stableApiConfig}
        onToggleSidebar={sidebarRailCollapsed && sidebarOpen ? () => setSidebarExpandRequest((count) => count + 1) : toggleSidebar}
        showSidebarToggle={phoneViewport || !sidebarOpen || sidebarRailCollapsed}
        onNewTab={handleNewTab}
        theme={stableTheme}
        onOpenSettings={openSettings}
        onOpenExtensions={() => { setExtensionsOpen(true); }}
        analyticsOpen={mainView === "analytics"}
        onToggleAnalytics={analyticsAvailable ? toggleAnalytics : undefined}
        analyticsButtonRef={analyticsButtonRef}
        notifications={state.notifications}
        notificationsLoaded={state.notificationsLoaded ?? false}
        showBell={config.notifications?.show_bell !== false}
        toasts={state.toasts}
        onMarkNotificationRead={markRead}
        onMarkAllNotificationsRead={markAllRead}
        onDeleteNotification={deleteNotification}
        onClearNotifications={clearNotifications}
        onAnswerNotification={answerNotification}
        onDismissToast={dismissToast}
        onNavigateToast={navigateToNotificationTab}
      />
      <RateUsTray locked={locked} />
      <PlansProvider api={stableApiConfig} enabled={!configLoading}>
      <AppChatBlockServices api={stableApiConfig}>
      <ServerConnectionLayer
        className="flex flex-1 min-h-0"
        contentClassName="flex flex-1 min-h-0 relative"
        data-testid="app-shell-body"
        data-shell-viewport={phoneViewport ? "phone" : "desktop"}
      >
      <div className="flex flex-1 min-h-0 relative">
        <LocalRecordingCaptureStatus state={larkCapture.state} />
        {larkCapture.setupPluginId && <LocalRecordingSetup pluginId={larkCapture.setupPluginId} onClose={larkCapture.closeSetup} />}
        <NewSessionPickerHost firstRunActive={locked} agentsConfig={config.agents} />

        {/* The first-run gate shows its own workspace; apps keep the owner's layout and stay out of it. */}
        <WorkspaceAppHostLayer
          mainView={mainView}
          navigationReady={navigationReady && !locked}
          workspaces={state.workspaces}
          activeWorkspaceId={locked ? null : state.active_workspace_id}
          tabs={state.tabs}
          onActivateWorkspace={setActiveWorkspace}
          onClearOverlays={clearOverlaysForApps}
          sidebar={
            sidebarMounted ? (
              <>
                {/* Narrow shell: the sidebar overlays the content with a tap-to-close
                    backdrop; wide shell it participates in the flex row below Top dock. */}
                <div
                  className={`shell-wide:hidden fixed inset-0 z-30 bg-black/40 ct-sidebar-backdrop ${sidebarShown ? "is-open" : ""}`}
                  onClick={closeSidebar}
                  aria-hidden={!sidebarShown}
                  style={{ pointerEvents: sidebarOpen ? "auto" : "none" }}
                />
                <SidebarDrawer phone={phoneViewport} shown={sidebarShown}>
                  <Sidebar
                    firstRunActive={locked}
                    onCollapse={closeSidebar}
                    onCollapsedChange={setSidebarRailCollapsed}
                    expandRequest={sidebarExpandRequest}
                    onOpenMemory={openMemoryFromSidebar}
                    onOpenMesh={openMeshFromSidebar}
                    onOpenNeighbors={openNeighborsFromSidebar}
                    activeNeighborChat={mainView === "neighbor" ? neighborChat : null}
                    onNavigateToTab={handleNavigateToTab}
                    mainView={mainView}
                    config={config}
                    uiFontScale={uiFontScale}
                    workspaceCanvasActive={workspaceCanvasActive}
                    onOpenWorkspaceMap={openWorkspaceMap}
                    onOpenWorkspaceAutomation={openWorkspaceAutomation}
                    teamActions={teamActions}
                    restoring={!interfaceReady}
                  />
                </SidebarDrawer>
              </>
            ) : null
          }
        >
        <main className="flex-1 min-w-0 min-h-0 relative overflow-hidden">
          {locked ? (configLoading ? <Loader label={t("Loading settings")} deferred={false} />
            : firstRunSettings ? <SettingsPanel config={config} onUpdateConfig={updateConfig} initialSection="general" onClose={() => setFirstRunSettings(false)} />
            : <FirstRunGeneralPicker providers={firstRunProviders} providersLoading={firstRunProvidersLoading} providersError={firstRunProvidersError} home={state.active_workspace_id && state.focused_tab_id
              ? { workspaceId: state.active_workspace_id, tabId: state.focused_tab_id } : undefined} />) : !interfaceReady ? (
            <DeferredPresence present className="absolute inset-0">
              <Loader label={t("Restoring workspace")} deferred={false} />
            </DeferredPresence>
          ) : <>
          {/* Keep the workspace mounted so returning does not replay xterm history. */}
          {mainView === "settings" && (
            <div className="absolute inset-0" style={viewLayerStyle(true)}>
              <SettingsPanel
                key={settingsVisit?.id}
                config={config}
                onUpdateConfig={updateConfig}
                onClose={closeSettingsView}
                generalChat={generalChat ? {
                  tabId: generalChat.tabId,
                  mount: setGuideChatMount,
                  open: () => {
                    setActiveTab(generalChat.workspaceId, generalChat.tabId);
                    handleNavigateToTab();
                  },
                } : undefined}
                initialSection={settingsVisit?.section}
                guideRequest={settingsVisit?.guide}
                onOpenAppearance={enterLab}
                focusAppearance={settingsVisit?.focusAppearance}
                restoreNavigation={settingsVisit === null}
              />
            </div>
          )}
          {mountedMemory && (
            <div
              className="absolute inset-0"
              style={viewLayerStyle(mainView === "memory")}
              aria-hidden={mainView !== "memory"}
              inert={mainView !== "memory" || undefined}
              data-motion={mainView !== "memory" ? "paused" : undefined}
              data-layer-hidden={mainView !== "memory" ? "true" : undefined}
            >
              <MemoryPanel
                api={stableApiConfig}
                onClose={closeMemory}
                initialState={memoryInitial}
                onFocusTab={handleMemoryFocusTab}
                config={config}
                onConfigUpdate={updateConfig}
                onOpenAgentsSettings={openAgentsSettings}
                visible={mainView === "memory"}
              />
            </div>
          )}
          {mountedMesh && (
            <div
              className="absolute inset-0"
              style={viewLayerStyle(mainView === "mesh")}
              aria-hidden={mainView !== "mesh"}
              inert={mainView !== "mesh" || undefined}
              data-motion={mainView !== "mesh" ? "paused" : undefined}
              data-layer-hidden={mainView !== "mesh" ? "true" : undefined}
            >
              <MeshPanel
                api={stableApiConfig}
                config={config}
                onConfigUpdate={updateConfig}
                onClose={closeMesh}
                tabRequest={meshTabRequest}
                onCloudTopUpOpened={consumeCloudTopUp}
                visible={mainView === "mesh"}
              />
            </div>
          )}
          {mainView === "neighbor" && neighborChat && (
            <div className="absolute inset-0">
              <NeighborConversationView key={neighborChat} friendship={neighborChat} enabled={neighborsEnabled(config)} />
            </div>
          )}
          {mountedNeighbors && (
            <div
              className="absolute inset-0"
              style={viewLayerStyle(mainView === "neighbors")}
              aria-hidden={mainView !== "neighbors"}
              inert={mainView !== "neighbors" || undefined}
              data-motion={mainView !== "neighbors" ? "paused" : undefined}
              data-layer-hidden={mainView !== "neighbors" ? "true" : undefined}
            >
              <NeighborsView config={config} visible={mainView === "neighbors"} />
            </div>
          )}
          {mountedExtensions && (
            <div
              className="absolute inset-0"
              style={viewLayerStyle(mainView === "extensions")}
              aria-hidden={mainView !== "extensions"}
              inert={mainView !== "extensions" || undefined}
              data-motion={mainView !== "extensions" ? "paused" : undefined}
              data-layer-hidden={mainView !== "extensions" ? "true" : undefined}
            >
              <ExtensionsView
                visible={mainView === "extensions"}
                pluginActivities={pluginActivities}
                pluginActivityDisplayMap={pluginActivityDisplayMap}
              />
            </div>
          )}
          {mainView === "analytics" && analyticsAvailable && (
            <div
              data-testid="analytics-view"
              className="absolute inset-0 flex flex-col"
              style={viewLayerStyle(true)}
            >
              <div className="relative min-h-0 flex-1">
                <PluginView
                  pluginId={ANALYTICS_PLUGIN_ID}
                  api={stableApiConfig}
                  focusOnActive
                  kpiNotices
                  onClose={closeAnalytics}
                />
              </div>
              <AnalyticsSupporterSection api={stableApiConfig} />
            </div>
          )}
          {pluginViewId && (
            <div className="absolute inset-0 z-30">
              <PluginView pluginId={pluginViewId} api={config.api} cwd={pluginViewCwd} onClose={closePluginView} />
            </div>
          )}
          {automationWorkspaceId && navigationReady && mainView === "workspace" && (
            <div className="absolute inset-0" style={{ zIndex: 26 }}>
              <JobsView key={`${automationWorkspaceId}:${jobsScope}:${jobsTarget?.request ?? 0}`} workspaces={state.workspaces} teams={state.teams} tabs={state.tabs} initialFilter={jobsEntryFilter(jobsOpenEntry(automationWorkspaceId, jobsScope, jobsTarget?.teamId))} initialScenarioId={jobsTarget?.scenarioId} initialRunId={jobsTarget?.runId} initialCronId={jobsTarget?.cronId} initialBlueprintId={jobsTarget?.blueprintId} returnTo={jobsTarget?.returnTo} onReturnTo={activateReturnTo} onClose={closeWorkspaceAutomation} />
            </div>
          )}
          {workspaceMapWorkspaceId && navigationReady && mainView === "workspace" && (
            <div className="absolute inset-0" style={{ zIndex: 26 }}>
              <EssenceMapCanvas workspaceId={workspaceMapWorkspaceId} onClose={closeWorkspaceMap} />
            </div>
          )}
          {showInlineWorkspaceCanvas && (
            <div className="absolute inset-0" style={{ zIndex: 1 }}>
              <CanvasView
                mode="workspace"
                workspaceId={activeWs?.id}
                api={stableApiConfig}
              />
            </div>
          )}
          {showOverlayWorkspaceCanvas && (
            <div className="absolute inset-0" style={{ zIndex: 25 }}>
              <CanvasView
                mode="workspace"
                workspaceId={activeWs?.id}
                api={stableApiConfig}
              />
            </div>
          )}
          {canvasFocusOpen && canvasFocusTarget && (
            <div className="absolute inset-0" style={{ zIndex: 25 }}>
              <CanvasView
                mode="focus"
                planId={canvasFocusTarget.planId}
                orchestratorTabId={canvasFocusTarget.orchestratorTabId}
                focusTabId={canvasFocusTarget.focusTabId}
                api={stableApiConfig}
                onClose={closeCanvasFocus}
              />
            </div>
          )}
          {cronSelection && mainView === "workspace" && (
            <div className="absolute inset-0" style={{ zIndex: 24 }}>
              <CronWorkspaceView cronId={cronSelection.cronId} peerId={cronSelection.peerId} peerName={cronSelection.peerName} />
            </div>
          )}
          {state.storageUnavailable ? (
            <div className="absolute inset-0" data-testid="storage-unavailable-empty" />
          ) : state.workspaces.length > 0 ? (
            <WorkspaceTabLayer
              workspaces={state.workspaces}
              tabs={state.tabs}
              activeWorkspaceId={state.active_workspace_id}
              activeTabIds={state.activeTabIds}
              focusedTabId={state.focused_tab_id}
              prewarmTabIds={prewarmTabIds}
              workspaceViewActive={mainView === "workspace" && !pluginViewId}
              portalTabId={generalChat?.tabId}
              chatPortal={mainView === "settings" ? guideChatMount : null}
              workspaceCanvasVisible={workspaceCanvasVisible}
              coveredByOverlay={!!automationWorkspaceId || workspaceAppsCoverMain}
              mainCovered={(phoneViewport && sidebarShown) || !!cronSelection || workspaceMapWorkspaceId !== null || (canvasFocusOpen && canvasFocusTarget !== null)}
              onFocusTab={setFocusedTab}
              onReturnTabToFull={(workspaceId, tabId) => { setActiveTab(workspaceId, tabId); handleNavigateToTab(); }}
              onNewTab={handleNewTab}
              onTabPty={setTabPty}
              theme={stableTheme}
              fontConfig={stableFontConfig}
              terminalConfig={stableTerminalConfig}
              usageEnabledByProvider={usageEnabledByProvider}
              api={stableApiConfig}
              uiFontScale={uiFontScale}
            />
          ) : mainView === "workspace" ? (
            <CanvasView mode="workspace" api={stableApiConfig} />
          ) : null}
          <PlanSidePanelHost api={stableApiConfig} onOpenCanvas={handleNavigateToTab} />
          <AppearanceLabHost config={config} session={lab.session} onProject={lab.project} onClose={exitLab} />
          </>}
        </main>
        </WorkspaceAppHostLayer>
      </div>
      </ServerConnectionLayer>
      </AppChatBlockServices>
      </PlansProvider>

      <CommandPalette commands={paletteCommands} disabled={locked} />
      {folderPicker}
      <StorageUnavailableToast active={state.storageUnavailable === true} />
      <NavigationBackBar onBack={handleBackToMemory} />
      <UpdateProgressLayer />
      <SecureInputRequestHost />
      <ImageEditorHost />
      <FreeLimitPlansModal />
      <ScreenshotHost bindings={config.keybindings} tabs={state.tabs} workspaces={state.workspaces} focusedTabId={focusedTabId()} onActivateTab={(wsId, tabId) => { setActiveTab(wsId, tabId); handleNavigateToTab(); }} />
    </div>
    </ChatWallpaperContext.Provider>
    </MachineAppearanceContext.Provider>
    </ChatBlockHostProvider>
    </SecureInputProvider>
    </GuideNavigationProvider>
  );
}

export function App() {
  return (
    <AppProviders>
      <AppInner />
    </AppProviders>
  );
}
