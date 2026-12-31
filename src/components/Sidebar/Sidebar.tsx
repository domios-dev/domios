import { isConciergeTab } from "../../lib/tabInputPolicy";
import { createNoticePublisher } from "../../lib/notices";
import { firstRunLocked, firstRunSelection, firstRunSidebarTabs } from "../../lib/firstRunGate";
import { FirstRunControls } from "../AgentPicker/FirstRunControls";
import { useTeamClose, useTeamClosePreview } from "./useTeamClose";
import { isWorkspaceCwdRefusal, spawnErrorMessage } from "../../lib/spawnErrorMessage";
import { precheckFreeLimit } from "../billing/freeLimitGate";
import { isFreeLimitRefusal } from "../billing/freeLimitModel";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "../../lib/bridge";
import { nativeFolderDialog as open } from "../../lib/nativeBridge";
import { IS_WEB } from "../../lib/webApi";
import { useTouchOptimizedUi } from "../../hooks/useTouchOptimizedUi";
import { isPhoneViewport } from "../../hooks/useSidebarViewport";
import { useAgentProviders } from "../../hooks/useAgentProviders";
import { useMultiplexer, useMuxSelector } from "../../store/multiplexer/hooks";
import { shareRecord } from "../../lib/sameJson";
import { selectSidebarState, sidebarStateEqual } from "./sidebarState";
import { getPlugin } from "../../lib/plugins/registry";
import { pickUiFontScaleValue } from "../../lib/uiFontScale";
import type { AppConfig, Tab } from "../../lib/types";
import { anchorsTeam } from "../../lib/roleKind";
import { bindWorkspaceApp, reorderApps, type AppScope } from "../../lib/workspaceApps";
import { executeSidebarAppDrop } from "../Apps/sidebarAppDropModel";
import { MemoryGraphIcon, MeshIcon, NeighborsIcon, SidebarNavButton } from "./SidebarNavButton";
import { SpinalCordButton } from "./SpinalCord";
import { SidebarStructuralSection } from "./SidebarStructuralSection";
import { activateSidebarTab } from "../Terminal/tabWindowActions";
import { SidebarNeighborsSection } from "../Neighbors/SidebarNeighborsSection";
import { useNeighborsSwitch } from "../Neighbors/neighborsSwitch";
import {
  keepPressFocusInPlace,
  SidebarDnd,
  sortByOrder,
  WS_PREFIX,
} from "./sortable";
import { RemoteFolderPicker } from "../shared/RemoteFolderPicker";
import { LiquidFlip } from "../shared/LiquidToggle";
import type { MeshPresence } from "./meshPresenceHeader";
import { flattenSidebarTabs, isGeneralSectionTab, isSidebarTabVisible, tabsInWorkspace } from "./workspaceTabs";
import { aggregateTabStatuses, countWorkingTabs } from "./tabStatuses";
import { usePlanIndexOptional, useSidebarPlansOptional } from "../Canvas/PlansProvider";
import { enrichWorkspaceCloseTargets, type PendingLocalWorkspaceClose, readTeamClosePlanMetadata } from "./teamClosePlanRead";
import { workspaceCloseNeedsConfirm } from "../shared/closeConfirmModel";
import { renamePlan } from "../Canvas/plansApi";
import {
  isGeneralSectionOwningTab,
  isWorkspaceTabActive,
  resolveSidebarActiveTabId,
} from "./sidebarSelection";
import { useSidebarMachineSelection } from "./useSidebarMachineSelection";
import { SidebarWorkspaceDetail, type SidebarWorkspaceDetailActions, type SidebarWorkspaceDetailData } from "./SidebarWorkspaceDetail";
import { SidebarGeneralSection } from "./SidebarGeneralSection";
import { SidebarScrollLayout } from "./SidebarScrollLayout";
import { SidebarSkeleton } from "./SidebarSkeleton";
import type { JobsTarget } from "../Jobs/JobsView";
import type { JobsOpenScope } from "../Jobs/jobsLayout";
import { useSidebarWorkspaceInitials } from "./useSidebarWorkspaceInitials";
import { WorkspaceCardGrid } from "./WorkspaceCardGrid";
import { WorkspaceBrowseSection } from "./WorkspaceBrowseSection";
import { usePairedWorkspaceInventory } from "../../store/multiplexer/context";
import { groupSidebarWorkspaceMachines, selectSidebarWorkspaceView, sidebarWorkspaceKey, useSidebarMachineFilter } from "./sidebarMachineFilter";
import { SidebarCompactRail, type CompactRailGroup } from "./SidebarCompactRail";
import { loadSelectedWorkspaceId, persistSelectedWorkspaceId } from "./workspaceCardMetadata";
import type { SidebarTeamActions } from "./TeamUnit";
import { GroupCloseConfirmDialog } from "./GroupCloseConfirmDialog";
import { BlueprintOwnerCloseDialog } from "./BlueprintOwnerCloseDialog";
import { WorkspaceCloseConfirmDialog } from "./WorkspaceCloseConfirmDialog";
import { useRemoteWorkspaceClose } from "./useRemoteWorkspaceClose";
import { remoteWorkspaceCreateErrorNotice, useRemoteWorkspaceCreate } from "./useRemoteWorkspaceCreate";
import { useRemoteTeamClose } from "./useRemoteTeamClose";
import {
  findObservedTabOwnerWorkspaceId,
  remoteWorkspaceCloseInventoryNotice,
  remoteWorkspaceCloseOutcomeNotice,
  useRemoteWorkspaceManagement,
} from "./remoteWorkspaceManagement";
import {
  remotePeerActionEligibility,
  remotePeerStatusLabel,
  remoteWorkspaceCloseAction,
  remoteWorkspaceCreateAction,
  workspaceNameFromPath,
} from "./remoteSidebarActionsModel";
import { hydrateProtectedExpanded, initialSidebarExpanded, partitionSidebarWorkspaces } from "./sidebarSections";
import { openNewSessionPicker } from "../../lib/newSessionChoice";
import { deskWorkspaceMembership, observedGeneralViewers } from "../../store/multiplexer/pairedWorkspaceProjection";
import { tabAttentionByTab } from "./tabAttention";
import { readTabCloseBlueprints } from "../Automation/blueprintOwner";
import { useRemoteMemberClose } from "./useRemoteMemberClose";
import { parseCompositeTabId } from "../../lib/remoteTabTransport";
import { workspaceSectionBodyVisible } from "./workspacesSectionModel";

import { useSidebarScrollAnchor } from "./useSidebarScrollAnchor";
import { useWorkspaceMachineGroups } from "./useWorkspaceMachineGroups";
import { usePrimedWorkspaceGraphs } from "../Jobs/useWorkspaceGraphs";
import { t } from "../../i18n";

const SIDEBAR_REGION_ID = "codeterm-sidebar";
const SIDEBAR_COLLAPSED_WIDTH = 0;
const SIDEBAR_COMPACT_WIDTH = 64;
const SIDEBAR_COMPACT_SNAP = 150;
const SIDEBAR_COLLAPSE_BELOW = 48;
const SIDEBAR_DEFAULT_WIDTH = 280;
const SIDEBAR_MAX_WIDTH = 400;
const SIDEBAR_PEEK_DWELL_MS = 280;

interface SidebarProps {
  onCollapse?: () => void;
  onOpenMemory?: () => void;
  onOpenMesh?: () => void;
  onOpenNeighbors?: () => void;
  /** The Neighbor whose conversation is the current view, for its row's highlight. */
  activeNeighborChat?: string | null;
  onNavigateToTab?: () => void;
  mainView?: "workspace" | "settings" | "memory" | "mesh" | "neighbors" | "neighbor" | "git" | "extensions" | "analytics";
  config?: AppConfig;
  uiFontScale?: number;
  workspaceCanvasActive?: boolean;
  onOpenWorkspaceMap?: (workspaceId: string) => void;
  onOpenWorkspaceAutomation?: (workspaceId: string, target?: JobsTarget, scope?: JobsOpenScope) => void;
  teamActions?: Partial<SidebarTeamActions>;
  onCollapsedChange?: (collapsed: boolean) => void;
  /** Bumped by the titlebar burger to bring a collapsed sidebar back. */
  expandRequest?: number;
  restoring?: boolean;
  firstRunActive?: boolean;
}

// Memoized: App re-renders on every store change; the sidebar has its own selector.
export const Sidebar = memo(function Sidebar({
  onCollapse,
  onOpenMemory,
  onOpenMesh,
  onOpenNeighbors,
  activeNeighborChat = null,
  onNavigateToTab,
  mainView = "workspace",
  config,
  uiFontScale,
  workspaceCanvasActive = false,
  onOpenWorkspaceMap,
  onOpenWorkspaceAutomation,
  teamActions,
  onCollapsedChange,
  expandRequest = 0,
  restoring: restoringWorkspace = false,
  firstRunActive = firstRunLocked(config?.general_agent),
}: SidebarProps) {
  const {
    createWorkspace,
    setActiveWorkspace,
    closeWorkspace,
    renameWorkspace,
    reorderTabs,
    reorderDisplay,
    reorderWorkspaces,
    createTab,
    attachRemoteTab,
    closeTab,
    setActiveTab,
    setFocusedTab,
    renameTab,
    spawnAgentTab,
    upsertToast,
  } = useMultiplexer();
  const { generals, browse, peerWorkspaces, refreshPeerInventory, ready: pairedInventoryReady = true } = usePairedWorkspaceInventory();
  const restoring = restoringWorkspace || !pairedInventoryReady;
  const backendState = useMuxSelector(selectSidebarState, sidebarStateEqual);
  const machineFilter = useSidebarMachineFilter();
  const selectedState = firstRunSelection(firstRunActive, { ...backendState, focused_tab_id: null });
  const visibleTabs = useMemo(() => firstRunSidebarTabs(firstRunActive, backendState.tabs), [firstRunActive, backendState.tabs]);
  const state = { ...selectedState, tabs: visibleTabs };
  // Rows compare attention by identity, so a tab whose attention did not change keeps its previous entry.
  const attentionRef = useRef<ReturnType<typeof tabAttentionByTab>>({});
  const attention = useMemo(() => {
    attentionRef.current = shareRecord(attentionRef.current, tabAttentionByTab(state.tabs, state.tabStatuses, state.notifications));
    return attentionRef.current;
  }, [state.tabs, state.tabStatuses, state.notifications]);
  const isWorkspaceMode = mainView === "workspace";
  const [folderPicker, setFolderPicker] = useState<{
    title: string;
    initialPath?: string | null;
    peerId?: string | null;
    machineName?: string;
    onSelect: (path: string) => void;
  } | null>(null);
  const [pendingWorkspaceClose, setPendingWorkspaceClose] = useState<PendingLocalWorkspaceClose | null>(null);
  const [closedRemoteWorkspaceKeys, setClosedRemoteWorkspaceKeys] = useState<ReadonlySet<string>>(() => new Set());
  const { providers, loading: providersLoading } = useAgentProviders();
  const { index: planIndex, refetch: refetchPlanIndex } = usePlanIndexOptional();
  const fullPlans = useSidebarPlansOptional();
  const planApi = config?.api;
  const refetchFullPlans = fullPlans.refetch;
  const handleRenamePlan = useMemo(() => planApi ? async (planId: string, title: string) => {
    await renamePlan(planApi, planId, title);
    await Promise.all([refetchPlanIndex(), refetchFullPlans()]);
  } : undefined, [planApi, refetchPlanIndex, refetchFullPlans]);
  const agentsConfig = config?.agents;
  const visibleProviders = useMemo(
    () => providers.filter((provider) => agentsConfig?.[provider.id]?.visible_in_menu !== false),
    [providers, agentsConfig],
  );
  const generalByPeerId = useMemo(() => new Map(generals.map(general => [general.peerId, general])), [generals]);
  const machineNameCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const general of generals) counts.set(general.name, (counts.get(general.name) ?? 0) + 1);
    return counts;
  }, [generals]);
  const machineNameForPeer = useCallback((peerId: string) => {
    const general = generalByPeerId.get(peerId);
    const name = general?.name ?? "Machine";
    return !general || (machineNameCounts.get(name) ?? 0) > 1 ? `${name} · ${peerId.slice(0, 8)}` : name;
  }, [generalByPeerId, machineNameCounts]);
  const availabilityForPeer = useCallback((peerId: string) => generalByPeerId.get(peerId)?.availability, [generalByPeerId]);

  const handleAgentSpawn = useCallback(async (
    agentId: string,
    workspaceId: string,
    workspaceCwd: string | null,
  ) => {
    if (state.workspaces.find((workspace) => workspace.id === workspaceId)?.cwd_missing) return;
    if (precheckFreeLimit(["agent.tabs"])) return;
    const reportFailure = (error: unknown) => {
      if (isWorkspaceCwdRefusal(error) || isFreeLimitRefusal(error)) return;
      createNoticePublisher({ upsertToast })({ kind: "toast", id: `spawn:${workspaceId}`,
        tabId: null,
        workspaceId: workspaceId,
        title: t("Session start failed"),
        detail: spawnErrorMessage(error),
        severity: "Error" });
    };
    let folder: string | null = workspaceCwd;
    if (!folder) {
      const provider = getPlugin(agentId);
      if (IS_WEB) {
        setFolderPicker({
          title: t("Project folder for {provider}", { provider: provider?.meta.displayName ?? agentId }),
          initialPath: workspaceCwd,
          onSelect: (path) => {
            void spawnAgentTab(workspaceId, agentId, path).catch(reportFailure);
          },
        });
        return;
      } else {
        try {
          folder = await open({
            directory: true,
            multiple: false,
            title: t("Choose project folder for {provider}", { provider: provider?.meta.displayName ?? agentId }),
          });
        } catch (err) {
          console.error(`[agent-spawn] folder picker failed:`, err);
          return;
        }
      }
      if (!folder) return;
    }
    void spawnAgentTab(workspaceId, agentId, folder).catch(reportFailure);
  }, [spawnAgentTab, state.workspaces, upsertToast]);

  const handleNewSession = useCallback((workspaceId: string, workspaceCwd: string | null) => {
    if (firstRunActive) return;
    openNewSessionPicker({ workspaceId, workspaceCwd, section: "workspace" });
  }, [firstRunActive]);

  const requestLocalWorkspaceClose = useCallback(async (workspaceId: string) => {
    const workspace = state.workspaces.find((workspace) => workspace.id === workspaceId);
    if (!workspace) return;
    try {
      const inventory = await readTeamClosePlanMetadata(workspaceId, null);
      if (!workspaceCloseNeedsConfirm(inventory) && !inventory.guests?.length) {
        closeWorkspace(workspaceId, true);
        return;
      }
      const enriched = enrichWorkspaceCloseTargets(inventory.teams, inventory.agentTitles, inventory.agentTabs, Object.values(state.tabs));
      setPendingWorkspaceClose({ ...inventory, id: workspaceId, name: workspace.name, tabCount: inventory.tabCount ?? workspace.tabs.length, ...enriched });
    } catch (error) {
      createNoticePublisher({ upsertToast })({ kind: "toast", tabId: null,
        workspaceId,
        title: t("Close inventory unavailable"),
        detail: error instanceof Error ? error.message : String(error),
        severity: "Error" });
    }
  }, [closeWorkspace, upsertToast, state.workspaces, state.tabs]);

  const [expandedWorkspaces, setExpandedWorkspaces] = useState<Set<string>>(
    () => initialSidebarExpanded(state.workspaces, state.active_workspace_id),
  );
  const hydratedProtectedWorkspaceIdsRef = useRef<Set<string>>(new Set());
  const [meshEnabledOverride, setMeshEnabledOverride] = useState<boolean | null>(null);
  useEffect(() => {
    const hydrated = hydrateProtectedExpanded(
      expandedWorkspaces,
      hydratedProtectedWorkspaceIdsRef.current,
      state.workspaces,
    );
    if (hydrated.hydratedProtectedIds.size !== hydratedProtectedWorkspaceIdsRef.current.size) {
      hydratedProtectedWorkspaceIdsRef.current = hydrated.hydratedProtectedIds;
      setExpandedWorkspaces(hydrated.expanded);
    }
  }, [expandedWorkspaces, state.workspaces]);

  const handleNewWorkspace = useCallback(async () => {
    if (precheckFreeLimit(["workspaces"])) return;
    let folder: string | null;
    if (IS_WEB) {
      setFolderPicker({
        title: t("Workspace folder"),
        onSelect: async (path) => {
          const basename = path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "Workspace";
          await createWorkspace(basename, path);
        },
      });
      return;
    } else {
      try {
        folder = await open({ directory: true, multiple: false, title: t("Choose workspace folder") });
      } catch {
        return;
      }
    }
    if (!folder) return;
    const basename = folder.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "Workspace";
    await createWorkspace(basename, folder);
  }, [createWorkspace]);

  useEffect(() => {
    setMeshEnabledOverride(null);
  }, [config?.mesh.enabled]);

  const meshPresence: MeshPresence = (meshEnabledOverride ?? config?.mesh.enabled ?? false) ? "online" : "offline";
  const setMeshEnabled = useCallback(async (nextEnabled: boolean) => {
    if ((meshPresence === "online") === nextEnabled) return;
    setMeshEnabledOverride(nextEnabled);
    try {
      await invoke("mesh_set_enabled", { enabled: nextEnabled });
    } catch {
      setMeshEnabledOverride(null);
    }
  }, [meshPresence]);

  const neighborsSwitch = useNeighborsSwitch(config);

  const [sidebarWidth, setSidebarWidth] = useState(SIDEBAR_DEFAULT_WIDTH);
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(false);
  const lastExpandedWidth = useRef(SIDEBAR_DEFAULT_WIDTH);
  const sidebarDragging = useRef(false);
  const sidebarMoved = useRef(false);
  const [peeking, setPeeking] = useState(false);
  const peekTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const holdPeek = useCallback(() => {
    if (peekTimer.current) clearTimeout(peekTimer.current);
    peekTimer.current = null;
    setPeeking(true);
  }, []);
  const releasePeek = useCallback(() => {
    if (peekTimer.current) clearTimeout(peekTimer.current);
    peekTimer.current = setTimeout(() => setPeeking(false), 220);
  }, []);
  const [dropY, setDropY] = useState<number | null>(null);
  const edgeEnter = useCallback(() => {
    if (peekTimer.current) clearTimeout(peekTimer.current);
    peekTimer.current = setTimeout(() => {
      setDropY(null);
      setPeeking(true);
    }, SIDEBAR_PEEK_DWELL_MS);
  }, []);
  const edgeLeave = useCallback(() => {
    setDropY(null);
    if (peekTimer.current) clearTimeout(peekTimer.current);
    peekTimer.current = setTimeout(() => setPeeking(false), 220);
  }, []);
  useEffect(() => () => {
    if (peekTimer.current) clearTimeout(peekTimer.current);
  }, []);
  const onCollapsedChangeRef = useRef(onCollapsedChange);
  onCollapsedChangeRef.current = onCollapsedChange;
  useEffect(() => {
    onCollapsedChangeRef.current?.(isSidebarCollapsed);
  }, [isSidebarCollapsed]);
  useEffect(() => {
    if (expandRequest === 0) return;
    setPeeking(false);
    setSidebarWidth(lastExpandedWidth.current);
    setIsSidebarCollapsed(false);
  }, [expandRequest]);

  const handleSidebarDragStart = useCallback((e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    setPeeking(false);
    sidebarDragging.current = true;
    sidebarMoved.current = false;
    const startX = e.clientX;
    const startWidth = isSidebarCollapsed ? SIDEBAR_COLLAPSED_WIDTH : sidebarWidth;
    let width = startWidth;
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      if (!sidebarDragging.current) return;
      const delta = ev.clientX - startX;
      if (Math.abs(delta) > 3) sidebarMoved.current = true;
      if (!sidebarMoved.current) return;
      width = Math.max(SIDEBAR_COLLAPSED_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, startWidth + delta));
      setIsSidebarCollapsed(false);
      setSidebarWidth(width);
    };
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      sidebarDragging.current = false;
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", onUp);
      document.removeEventListener("pointercancel", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      if (!sidebarMoved.current) return;
      if (width < SIDEBAR_COLLAPSE_BELOW) {
        setIsSidebarCollapsed(true);
        if (isPhoneViewport()) onCollapse?.();
        return;
      }
      const settled = width < SIDEBAR_COMPACT_SNAP ? SIDEBAR_COMPACT_WIDTH : width;
      lastExpandedWidth.current = settled;
      setSidebarWidth(settled);
    };
    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", onUp);
    document.addEventListener("pointercancel", onUp);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }, [isSidebarCollapsed, onCollapse, sidebarWidth]);

  const sidebarRef = useRef<HTMLDivElement>(null);
  const touchMode = useTouchOptimizedUi();
  const sidebarActionText = pickUiFontScaleValue(uiFontScale, ["text-[10px]", "text-[11px]", "text-[12px]", "text-[13px]"]);
  const sidebarNavText = pickUiFontScaleValue(uiFontScale, ["text-[10px]", "text-[11px]", "text-[12px]", "text-[13px]"]);
  const sidebarNavTouchText = pickUiFontScaleValue(uiFontScale, ["text-[12px]", "text-[13px]", "text-[14px]", "text-[15px]"]);
  const navIconSize = touchMode ? 18 : 14;
  const scaledTouchSidebarWidth = Math.round(sidebarWidth * 1.3);
  const visibleSidebarWidth = isSidebarCollapsed
    ? SIDEBAR_COLLAPSED_WIDTH
    : touchMode
      ? `min(85vw, ${scaledTouchSidebarWidth}px)`
      : sidebarWidth;
  const isCompact = !touchMode && !isSidebarCollapsed && sidebarWidth < SIDEBAR_COMPACT_SNAP;
  const navButtonLayout = { compact: isCompact, touchMode, labelClassName: touchMode ? sidebarNavTouchText : sidebarNavText };
  const isPeeking = isSidebarCollapsed && peeking && !touchMode;
  const peekWidth = sidebarWidth >= SIDEBAR_COMPACT_SNAP ? sidebarWidth : 240;
  const [closingTabs, setClosingTabs] = useState<Map<string, { wsId: string }>>(new Map());
  const { pending: pendingTeamClose, request: readTeamClosePreview, dismiss: dismissTeamClose } = useTeamClosePreview();
  const [pendingTabClose, setPendingTabClose] = useState<{ workspaceId: string; tabId: string; title: string; blueprints: string[] } | null>(null);

  const performCloseTab = useCallback((wsId: string, tabId: string) => {
    if (parseCompositeTabId(tabId)) {
      closeTab(wsId, tabId);
      return;
    }
    setClosingTabs((prev) => {
      const next = new Map(prev);
      next.set(tabId, { wsId });
      return next;
    });
    setTimeout(() => {
      closeTab(wsId, tabId);
      setClosingTabs((prev) => {
        const next = new Map(prev);
        next.delete(tabId);
        return next;
      });
    }, 350);
  }, [closeTab]);

  const memberClose = useRemoteMemberClose(useMemo(() => createNoticePublisher({ upsertToast }), [upsertToast]));
  const animatedCloseTab = useCallback((wsId: string, tabId: string, title?: string, ownerWorkspaceId?: string) => {
    void (async () => {
      let running: string[];
      try {
        const gate = await memberClose.gate(state.tabs[tabId]);
        if (gate === "handled") return;
        const resolvedOwner = ownerWorkspaceId ?? state.tabs[tabId]?.remote_workspace_id ?? findObservedTabOwnerWorkspaceId(tabId, peerWorkspaces, generals);
        running = gate === "uninspected" ? [] : await readTabCloseBlueprints(wsId, tabId, resolvedOwner);
      } catch (error) {
        createNoticePublisher({ upsertToast })({ kind: "toast", tabId: tabId,
          workspaceId: wsId,
          title: t("Close inventory unavailable"),
          detail: error instanceof Error ? error.message : String(error),
          severity: "Error" });
        return;
      }
      if (running.length > 0) {
        setPendingTabClose({ workspaceId: wsId, tabId, title: title || state.tabs[tabId]?.title || t("Tab"), blueprints: running });
        return;
      }
      performCloseTab(wsId, tabId);
    })();
  }, [upsertToast, performCloseTab, state.tabs, peerWorkspaces, generals, memberClose.gate]);

  // An observed peer tab is closed on that peer, so it needs the peer online; attached rows keep the shared close path.
  const closeObservedTab = useCallback((wsId: string, tabId: string, title?: string, ownerWorkspaceId?: string) => {
    const remote = parseCompositeTabId(tabId);
    const eligibility = remote ? remotePeerActionEligibility(availabilityForPeer(remote.peerId)) : null;
    if (remote && eligibility && !eligibility.allowed && !state.tabs[tabId]?.remote_team_member) {
      createNoticePublisher({ upsertToast })({
        kind: "toast",
        id: `tab-close-unavailable:${tabId}`,
        tabId,
        workspaceId: wsId,
        title: t("Tab close unavailable"),
        detail: t("{title} on {machine} cannot be closed while the machine is {reason}.", {
          title: title || t("This tab"),
          machine: machineNameForPeer(remote.peerId),
          reason: eligibility.reason ? t(eligibility.reason) : t("offline"),
        }),
        severity: "Error",
      });
      return;
    }
    animatedCloseTab(wsId, tabId, title, ownerWorkspaceId);
  }, [animatedCloseTab, availabilityForPeer, machineNameForPeer, upsertToast, state.tabs]);

  const requestTeamClose = useCallback(async (workspaceId: string, teamId: string) => {
    const workspace = state.workspaces.find((candidate) => candidate.id === workspaceId);
    if (!workspace) return;
    const team = state.teams.find((candidate) => candidate.id === teamId);
    const members = flattenSidebarTabs(workspace.tabs, state.tabs)
      .filter((tab) => tab.team_id === teamId)
      .map((tab) => ({
        tabId: tab.id,
        title: tab.title || t("Tab"),
        role: tab.role ?? null,
        roleProfile: tab.role_profile ?? null,
        agentType: tab.agent_type ?? null,
      }));
    await readTeamClosePreview({ id: teamId, workspaceId, name: team?.name?.trim() || "Team", members });
  }, [readTeamClosePreview, state.tabs, state.teams, state.workspaces]);

  const { closingTeamIds, closeTeam: finishTeamClose } = useTeamClose(teamActions?.onCloseTeam, createNoticePublisher({ upsertToast }));
  const confirmTeamClose = useCallback(() => {
    if (pendingTeamClose?.phase !== "ready") return;
    void finishTeamClose(pendingTeamClose.id, pendingTeamClose.workspaceId, dismissTeamClose);
  }, [pendingTeamClose, finishTeamClose, dismissTeamClose]);
  const sortedWorkspaces = useMemo(() => sortByOrder(state.workspaces), [state.workspaces]);
  const { general: generalWorkspace, workspaces: ordinaryWorkspaces } = useMemo(() => {
    const { general, workspaces } = partitionSidebarWorkspaces(sortedWorkspaces);
    const membership = deskWorkspaceMembership(sortedWorkspaces, state.tabs, state.teams);
    return { general, workspaces: workspaces.map(workspace => ({
      ...workspace, tabs: (membership.get(workspace.id) ?? []).map(tab => tab.id),
    })) };
  }, [sortedWorkspaces, state.tabs, state.teams]);
  const [preferredWorkspaceKey, setPreferredWorkspaceKey] = useState<string | null>(() => {
    const workspaceId = loadSelectedWorkspaceId() ?? state.active_workspace_id;
    return workspaceId ? sidebarWorkspaceKey(null, workspaceId) : null;
  });
  const activeWorkspaceId = state.active_workspace_id;
  const activeTabId = resolveSidebarActiveTabId(isWorkspaceMode, workspaceCanvasActive, activeWorkspaceId, state.activeTabIds);
  const currentWorkspaceTabId = activeWorkspaceId ? state.activeTabIds[activeWorkspaceId] ?? null : null;
  const observedGeneralViewerIds = useMemo(() => new Set(
    generalWorkspace ? observedGeneralViewers(generals, state.tabs, generalWorkspace.id).map(({ session }) => session.viewerId) : [],
  ), [generals, state.tabs, generalWorkspace]);
  const observedSelectedViewerId = isGeneralSectionOwningTab(
    activeWorkspaceId,
    generalWorkspace?.id ?? null,
    activeTabId,
    state.tabs,
    observedGeneralViewerIds,
  ) ? null : activeTabId;
  const activeOrdinaryWorkspaceId = ordinaryWorkspaces.find(workspace => workspace.id === activeWorkspaceId)?.id;
  useEffect(() => {
    if (activeOrdinaryWorkspaceId) setPreferredWorkspaceKey(sidebarWorkspaceKey(null, activeOrdinaryWorkspaceId));
  }, [activeOrdinaryWorkspaceId]);
  const localWorkspaceIds = useMemo(() => new Map(ordinaryWorkspaces.map(workspace =>
    [sidebarWorkspaceKey(null, workspace.id), workspace.id])), [ordinaryWorkspaces]);
  const workspaceCandidates = useMemo(() => [
    ...ordinaryWorkspaces.map(workspace => ({
      key: sidebarWorkspaceKey(null, workspace.id), peerId: null, workspace, observed: null, selected: workspace.id === activeOrdinaryWorkspaceId,
    })),
    ...(peerWorkspaces ?? []).filter(observed => !closedRemoteWorkspaceKeys.has(sidebarWorkspaceKey(observed.peerId, observed.workspace.id))).map(observed => ({
      key: sidebarWorkspaceKey(observed.peerId, observed.workspace.id),
      peerId: observed.peerId,
      workspace: { ...observed.workspace, tabs: [...(observed.tabIds ?? observed.tabs.map(tab => tab.viewerId))] },
      observed,
      selected: observed.selected,
    })),
  ], [ordinaryWorkspaces, peerWorkspaces, closedRemoteWorkspaceKeys, activeOrdinaryWorkspaceId]);
  const workspaceInitials = useSidebarWorkspaceInitials(workspaceCandidates, generalWorkspace);
  const workspaceView = useMemo(() => selectSidebarWorkspaceView(workspaceCandidates, preferredWorkspaceKey, machineFilter),
    [workspaceCandidates, preferredWorkspaceKey, machineFilter]);
  const selectedWorkspace = workspaceView.selected?.workspace ?? null;
  const selectedWorkspaceKey = workspaceView.selected?.key ?? null;
  const observedWorkspace = workspaceView.selected?.observed;
  const selectedWorkspaceKeyRef = useRef(selectedWorkspaceKey);
  selectedWorkspaceKeyRef.current = selectedWorkspaceKey;
  const { cancelPendingSwitch } = useSidebarMachineSelection({
    machineFilter,
    activeWorkspaceId,
    activeTabId: currentWorkspaceTabId,
    activeOrdinaryWorkspaceId,
    generalWorkspaceId: generalWorkspace?.id ?? null,
    workspaces: state.workspaces,
    tabs: state.tabs,
    generals,
    peerWorkspaces: peerWorkspaces ?? [],
    browse,
    selectedWorkspaceKey,
    setPreferredWorkspaceKey,
    setActiveTab,
  });
  const onRemoteWorkspaceClosed = useCallback((peerId: string, workspaceId: string) => {
    const key = sidebarWorkspaceKey(peerId, workspaceId);
    setClosedRemoteWorkspaceKeys(previous => new Set(previous).add(key));
    setPreferredWorkspaceKey(previous => previous === key ? null : previous);
    refreshPeerInventory?.(peerId);
  }, [refreshPeerInventory]);
  const remoteWorkspaceClose = useRemoteWorkspaceClose(availabilityForPeer, onRemoteWorkspaceClosed);
  const onRemoteWorkspaceCreated = useCallback((peerId: string, workspace: { id: string; name: string }) => {
    setPreferredWorkspaceKey(sidebarWorkspaceKey(peerId, workspace.id));
    refreshPeerInventory?.(peerId);
  }, [refreshPeerInventory]);
  const remoteWorkspaceCreate = useRemoteWorkspaceCreate(availabilityForPeer, onRemoteWorkspaceCreated);
  const handleNewRemoteWorkspace = useCallback((peerId: string) => {
    const eligibility = remotePeerActionEligibility(availabilityForPeer(peerId));
    const machineName = machineNameForPeer(peerId);
    if (!eligibility.allowed) {
      createNoticePublisher({ upsertToast })(remoteWorkspaceCreateErrorNotice(peerId, machineName, {
        kind: "unavailable", peerId, reason: eligibility.reason ?? "offline",
      }));
      return;
    }
    setFolderPicker({
      title: t("Workspace folder on {machineName}", { machineName }),
      peerId,
      machineName,
      onSelect: (path) => {
        void remoteWorkspaceCreate.create(peerId, path, workspaceNameFromPath(path)).then(result => {
          if (result.kind === "unavailable" || result.kind === "failed") {
            createNoticePublisher({ upsertToast })(remoteWorkspaceCreateErrorNotice(peerId, machineName, result));
          }
        });
      },
    });
  }, [availabilityForPeer, machineNameForPeer, remoteWorkspaceCreate.create, upsertToast]);
  const onRemoteTeamClosed = useCallback((peerId: string) => {
    refreshPeerInventory?.(peerId);
  }, [refreshPeerInventory]);
  const publishSidebarNotice = useMemo(() => createNoticePublisher({ upsertToast }), [upsertToast]);
  const remoteTeamClose = useRemoteTeamClose(availabilityForPeer, onRemoteTeamClosed, publishSidebarNotice);
  const remoteWorkspace = useRemoteWorkspaceManagement({
    availabilityForPeer, machineNameForPeer, generalWorkspaceId: generalWorkspace?.id ?? null, attachRemoteTab, refreshPeerInventory, notify: publishSidebarNotice,
  });
  useEffect(() => {
    const pending = remoteWorkspaceClose.pending;
    if (pending && (
      sidebarWorkspaceKey(pending.peerId, pending.workspaceId) !== selectedWorkspaceKey
      || availabilityForPeer(pending.peerId) !== "online"
    )) {
      remoteWorkspaceClose.cancel();
    }
  }, [remoteWorkspaceClose.pending, remoteWorkspaceClose.cancel, selectedWorkspaceKey, availabilityForPeer]);
  useEffect(() => {
    const pending = remoteTeamClose.pending;
    if (pending && (
      sidebarWorkspaceKey(pending.peerId, pending.workspaceId) !== selectedWorkspaceKey
      || availabilityForPeer(pending.peerId) !== "online"
    )) {
      remoteTeamClose.cancel();
    }
  }, [remoteTeamClose.pending, remoteTeamClose.cancel, selectedWorkspaceKey, availabilityForPeer]);
  const peerWorkspaceKeys = useMemo(() => new Set((peerWorkspaces ?? []).map(workspace => sidebarWorkspaceKey(workspace.peerId, workspace.workspace.id))), [peerWorkspaces]);
  useEffect(() => {
    setClosedRemoteWorkspaceKeys(previous => {
      const next = new Set([...previous].filter(key => peerWorkspaceKeys.has(key)));
      return next.size === previous.size ? previous : next;
    });
  }, [peerWorkspaceKeys]);
  const contentScrollRef = useSidebarScrollAnchor(selectedWorkspaceKey);
  usePrimedWorkspaceGraphs(useMemo(() => ordinaryWorkspaces.map((workspace) => workspace.id), [ordinaryWorkspaces]));
  const workspaceActivity = useMemo(() => Object.fromEntries(workspaceView.visible.map(({ key, workspace, observed }) => {
    const tabs = observed
      ? observed.tabs.map(({ viewerId, tab }) => ({ ...tab, id: viewerId })).filter(isSidebarTabVisible)
      : tabsInWorkspace(workspace.tabs, state.tabs).filter(isSidebarTabVisible);
    const statuses = observed
      ? Object.fromEntries(observed.tabs.flatMap(({ viewerId, status }) => status ? [[viewerId, status]] : []))
      : state.tabStatuses;
    return [key, {
      status: aggregateTabStatuses(tabs.map(tab => tab.id), statuses,
        observed ? Object.fromEntries(tabs.map(tab => [tab.id, tab])) : state.tabs),
      working: countWorkingTabs(tabs, statuses) > 0,
    }];
  })), [workspaceView.visible, state.tabs, state.tabStatuses]);
  const workspaceStatuses = useMemo(() => Object.fromEntries(Object.entries(workspaceActivity).map(([key, activity]) => [key, activity.status])), [workspaceActivity]);
  const workspaceWorking = useMemo(() => Object.fromEntries(Object.entries(workspaceActivity).map(([key, activity]) => [key, activity.working])), [workspaceActivity]);
  const workspaceMachineGroups = useMemo(() => groupSidebarWorkspaceMachines(workspaceView.visible,
    machineFilter === "all" ? [null, ...generals.map(general => general.peerId)]
      : machineFilter === "local" ? [null]
      : [machineFilter.peerId]),
  [workspaceView.visible, machineFilter, generals]);
  const machineGroups = useWorkspaceMachineGroups();
  const workspaceSortIds = useMemo(() => [...localWorkspaceIds.keys()].map(key => `${WS_PREFIX}${key}`), [localWorkspaceIds]);
  const orchestratorTabs = useMemo(() => Object.values(state.tabs).filter((tab) => anchorsTeam(tab)), [state.tabs]);
  const closingTabIds = useMemo(() => new Set(closingTabs.keys()), [closingTabs]);
  const workspaceDetailData = useMemo<SidebarWorkspaceDetailData>(() => ({
    tabs: state.tabs,
    physicalTabsByWorkspace: Object.fromEntries(state.workspaces.map(workspace => [workspace.id, workspace.tabs])),
    tabStatuses: state.tabStatuses,
    attention,
    teams: state.teams,
    planIndex,
    plans: fullPlans.plans,
    providers: visibleProviders,
    providersLoading,
    closingTabIds,
    closingTeamIds,
    activeTabIds: state.activeTabIds,
    activeWorkspaceId: state.active_workspace_id,
    isWorkspaceMode,
    workspaceCanvasActive,
    touchMode,
    uiFontScale,
    compact: isCompact,
    sidebarActionText,
    orchestrators: orchestratorTabs,
    newSessionDisabled: false,
  }), [state.tabs, state.workspaces, state.tabStatuses, attention, state.teams, planIndex, fullPlans.plans, visibleProviders,
    providersLoading, closingTabIds, closingTeamIds, state.activeTabIds, state.active_workspace_id,
    isWorkspaceMode, workspaceCanvasActive, touchMode, uiFontScale, isCompact, sidebarActionText, orchestratorTabs]);
  const requestSelectedWorkspaceClose = useCallback((workspaceId: string) => {
    if (!selectedWorkspace || selectedWorkspace.id !== workspaceId) return;
    if (!observedWorkspace) {
      void requestLocalWorkspaceClose(workspaceId);
      return;
    }
    const targetKey = selectedWorkspaceKey;
    const target = {
      peerId: observedWorkspace.peerId,
      workspaceId: selectedWorkspace.id,
      workspaceName: selectedWorkspace.name,
      machineName: machineNameForPeer(observedWorkspace.peerId),
      availability: generalByPeerId.get(observedWorkspace.peerId)?.availability ?? "offline" as const,
      protected: selectedWorkspace.protected === true,
    };
    void remoteWorkspaceClose.request(target, () => selectedWorkspaceKeyRef.current === targetKey).then(result => {
      if (result.kind === "ready" || result.kind === "stale") return;
      if (result.kind === "closed_immediate") {
        if (result.outcome.kind !== "none") publishSidebarNotice(remoteWorkspaceCloseOutcomeNotice(result.outcome));
        return;
      }
      publishSidebarNotice(remoteWorkspaceCloseInventoryNotice(target, result));
    });
  }, [selectedWorkspace, observedWorkspace, selectedWorkspaceKey, requestLocalWorkspaceClose, machineNameForPeer,
    generalByPeerId, remoteWorkspaceClose.request, publishSidebarNotice]);
  const confirmRemoteWorkspaceClose = useCallback(async () => {
    const pending = remoteWorkspaceClose.pending;
    if (pending && sidebarWorkspaceKey(pending.peerId, pending.workspaceId) !== selectedWorkspaceKey) {
      remoteWorkspaceClose.cancel();
      return;
    }
    const result = await remoteWorkspaceClose.confirm();
    if (result.kind === "none") return;
    publishSidebarNotice(remoteWorkspaceCloseOutcomeNotice(result));
  }, [remoteWorkspaceClose.pending, remoteWorkspaceClose.cancel, remoteWorkspaceClose.confirm, selectedWorkspaceKey, publishSidebarNotice]);
  const workspaceDetailActions = useMemo<SidebarWorkspaceDetailActions>(() => ({
    activateWorkspace: (workspaceId) => { setActiveWorkspace(workspaceId); onNavigateToTab?.(); },
    activateTab: (workspaceId, tabId) => activateSidebarTab(workspaceId, tabId, { cancelPendingSwitch, setActiveTab, setFocusedTab, onNavigateToTab }),
    closeTab: animatedCloseTab,
    closeObservedTab,
    renameTab,
    renameWorkspace: (workspaceId, name) => {
      if (observedWorkspace && observedWorkspace.workspace.id === workspaceId) void remoteWorkspace.renameRemoteWorkspace(observedWorkspace.peerId, workspaceId, name);
      else renameWorkspace(workspaceId, name);
    },
    closeWorkspace: requestSelectedWorkspaceClose,
    newTerminal: (workspaceId, shell) => {
      const created = observedWorkspace && observedWorkspace.workspace.id === workspaceId
        ? remoteWorkspace.createRemoteTerminalTab(observedWorkspace.peerId, workspaceId, observedWorkspace.workspace.cwd, shell)
        : createTab(workspaceId, undefined, shell);
      void created.then((tab) => { if (tab) onNavigateToTab?.(); });
    },
    newSession: (workspaceId, workspaceCwd) => {
      if (observedWorkspace && observedWorkspace.workspace.id === workspaceId) {
        if (firstRunActive) return;
        openNewSessionPicker({ workspaceId: generalWorkspace?.id ?? activeWorkspaceId ?? workspaceId, workspaceCwd: observedWorkspace.workspace.cwd,
          section: "workspace", remotePeerId: observedWorkspace.peerId, remoteWorkspaceId: observedWorkspace.workspace.id, remoteMachineName: machineNameForPeer(observedWorkspace.peerId) });
      } else handleNewSession(workspaceId, workspaceCwd);
    },
    newAgent: handleAgentSpawn,
    openMap: onOpenWorkspaceMap,
    openAutomation: onOpenWorkspaceAutomation,
    renamePlan: handleRenamePlan,
    renameTeam: teamActions?.onRenameTeam,
    addTeamMember: teamActions?.onAddTeamMember,
    closeTeam: teamActions?.onCloseTeam ? requestTeamClose : undefined,
  }), [setActiveWorkspace, onNavigateToTab, cancelPendingSwitch, setActiveTab, setFocusedTab, animatedCloseTab, closeObservedTab, renameTab, renameWorkspace, observedWorkspace,
    remoteWorkspace, requestSelectedWorkspaceClose, createTab, firstRunActive, generalWorkspace?.id, activeWorkspaceId, machineNameForPeer,
    handleNewSession, handleAgentSpawn, onOpenWorkspaceMap, onOpenWorkspaceAutomation, handleRenamePlan,
    teamActions?.onRenameTeam, teamActions?.onAddTeamMember, teamActions?.onCloseTeam, requestTeamClose]);
  const dndHandlers = useMemo(
    () => ({
      reorderTabs,
      reorderDisplay,
      reorderWorkspaces: (keys: string[]) => reorderWorkspaces(keys.flatMap(key => localWorkspaceIds.get(key) ?? [])),
      reorderApps: ({ workspaceId, groupKey, peerId, orderedAppIds, orderedOrderKeys }: { workspaceId: string; groupKey?: string; peerId?: string | null; orderedAppIds: string[]; orderedOrderKeys?: string[] }) => reorderApps(groupKey ?? (peerId ? `${peerId}:${workspaceId}` : workspaceId), orderedOrderKeys ?? orderedAppIds),
      onBindApp: (_workspaceId: string, appId: string, controllerTabId: string | null, scope?: AppScope, peerId?: string | null) => { void bindWorkspaceApp(appId, controllerTabId, scope, peerId).catch(() => undefined); },
      onSidebarAppDrop: (args: Parameters<typeof executeSidebarAppDrop>[0]) => { void executeSidebarAppDrop(args); },
    }),
    [reorderTabs, reorderDisplay, reorderWorkspaces, localWorkspaceIds],
  );
  const compactGroups = useMemo<CompactRailGroup[]>(() => {
    if (!isCompact) return [];
    const railGroup = (workspaceId: string, label: string, tabIds: readonly string[], keep: (tab: Tab) => boolean): CompactRailGroup => {
      const workspaceActive = workspaceId === state.active_workspace_id && isWorkspaceMode;
      const tabs = tabsInWorkspace(tabIds, state.tabs).filter((tab) => isSidebarTabVisible(tab) && !isConciergeTab(tab) && !tab.parent_tab_id && keep(tab));
      const active = tabs.find((tab) => isWorkspaceTabActive(workspaceActive, workspaceCanvasActive, tab.id, state.activeTabIds[workspaceId]));
      const activeTabId = workspaceActive && !workspaceCanvasActive ? state.activeTabIds[workspaceId] ?? active?.id ?? null : active?.id ?? null;
      return { workspaceId, workspaceKey: sidebarWorkspaceKey(null, workspaceId), label, tabs, activeTabId };
    };
    const groups: CompactRailGroup[] = [];
    if (generalWorkspace) {
      const group = railGroup(generalWorkspace.id, generalWorkspace.name, generalWorkspace.tabs, tab => !tab.remote_peer_id && isGeneralSectionTab(tab));
      const peers = [...generals].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }) || a.peerId.localeCompare(b.peerId));
      const viewers = observedGeneralViewers(peers, state.tabs, generalWorkspace.id);
      group.tabs.push(...viewers.map(({ session, attached }) => attached ?? { ...session.tab, id: session.viewerId }));
      group.observed = new Map(viewers.map(({ peer, session, attached }) => [session.viewerId, {
        machine: { peerId: peer.peerId, name: peer.name, availability: peer.availability, cached: peer.cached && !attached },
        status: session.status,
      }]));
      groups.push(group);
    }
    if (observedWorkspace && selectedWorkspace) {
      const { workspace, peerId, tabs } = observedWorkspace;
      const visible = tabs.filter(({ viewerId, tab }) => !isConciergeTab(tab)
        && !groups.some(group => group.tabs.some(visibleTab => visibleTab.id === viewerId)));
      groups.push({
        workspaceId: workspace.id,
        workspaceKey: sidebarWorkspaceKey(peerId, workspace.id),
        label: workspace.name,
        wholeWorkspace: true,
        tabs: visible.map(({ viewerId, tab }) => state.tabs[viewerId] ?? { ...tab, id: viewerId }),
        activeTabId: observedSelectedViewerId,
        observed: new Map(visible.map(({ viewerId, status, peerId: sourcePeer }) => {
          const machine = generals.find(peer => peer.peerId === (sourcePeer ?? peerId));
          return [viewerId, {
            machine: { peerId: sourcePeer ?? peerId, name: machine?.name ?? "Machine", availability: machine?.availability ?? "offline" },
            status,
          }];
        })),
      });
    } else if (selectedWorkspace) {
      groups.push({ ...railGroup(selectedWorkspace.id, selectedWorkspace.name, selectedWorkspace.tabs,
        (tab) => anchorsTeam(tab) || Boolean(tab.remote_peer_id)), wholeWorkspace: true });
    }
    return groups;
  }, [generalWorkspace, generals, observedWorkspace, observedSelectedViewerId, isCompact, isWorkspaceMode, selectedWorkspace, state.activeTabIds, state.active_workspace_id, state.tabs, workspaceCanvasActive]);

  return (
    <FirstRunControls locked={firstRunActive}>
      <div
        className="relative overflow-visible shrink-0 h-full"
        style={{
          width: visibleSidebarWidth,
          transition: sidebarDragging.current ? undefined : "width var(--ct-duration-liquid-toggle) var(--ct-ease-liquid-settle)",
        }}
        >
        <aside
          ref={sidebarRef}
          id={SIDEBAR_REGION_ID}
          aria-label="Sidebar"
          data-testid="sidebar"
          data-touch-mode={touchMode ? "true" : "false"}
          // While the General agent is the open place, the selected workspace steps back so it does not compete.
          data-general-active={generalWorkspace && activeWorkspaceId === generalWorkspace.id ? "true" : undefined}
          data-collapsed={isSidebarCollapsed && !isPeeking ? "true" : "false"}
          data-peek={isPeeking || undefined}
          className="ct-sidebar-panel shrink-0 h-full min-h-0 grid select-none overflow-x-hidden overflow-y-hidden relative"
          style={isPeeking ? { width: "100%", "--ct-sidebar-peek-width": `${peekWidth}px` } as React.CSSProperties : { width: "100%" }}
          onMouseEnter={isPeeking ? holdPeek : undefined}
          onMouseLeave={isPeeking ? releasePeek : undefined}
        >
          {(!isSidebarCollapsed || isPeeking) && (
            <SidebarScrollLayout scrollRef={contentScrollRef} activeTabId={activeTabId}>
            {scrollRef => <>
            <div ref={scrollRef} className="ct-sidebar-content min-w-0 overflow-y-scroll overflow-x-hidden" onMouseDown={keepPressFocusInPlace}>
              {restoring && <SidebarSkeleton compact={isCompact} />}
              {isCompact && !restoring && (
                <SidebarCompactRail
                  groups={compactGroups}
                  initials={workspaceInitials.labels}
                  attentionByTab={attention}
                  tabStatuses={state.tabStatuses}
                  touchMode={touchMode}
                  onActivate={(workspaceId, tabId) => activateSidebarTab(workspaceId, tabId, { cancelPendingSwitch, setActiveTab, setFocusedTab, onNavigateToTab })}
                />
              )}
              {/* One drag context for the whole sidebar; groups keep every drop inside its own list. */}
              <SidebarDnd handlers={dndHandlers}>
              {!isCompact && !restoring && generalWorkspace && (
                <SidebarGeneralSection
                  workspace={generalWorkspace}
                  providerId={config?.general_agent.agent_provider}
                  data={workspaceDetailData}
                  actions={workspaceDetailActions}
                  workspaces={state.workspaces}
                  onOpenJobs={onOpenWorkspaceAutomation}
                  onOpenServices={onOpenMesh}
                />
              )}
              {!isCompact && !restoring && <SidebarStructuralSection label={t("WORKSPACES")} testId="workspaces-section-toggle"
                firstRunMuted={firstRunActive}
>
                {workspaceSectionBodyVisible(isCompact, true) && <>
                  {workspaceMachineGroups.map((group, index) => {
                    const groupKey = JSON.stringify([group.peerId]);
                    const availability = group.peerId ? availabilityForPeer(group.peerId) ?? "offline" : "online";
                    const machineStatus = remotePeerStatusLabel(availability);
                    const createAction = remoteWorkspaceCreateAction(group.peerId, availability);
                    return <WorkspaceCardGrid
                      key={index === 0 ? "workspace-grid-primary" : groupKey}
                      workspaces={group.workspaces.map(({ key, workspace }) => ({ ...workspace, id: key }))}
                      displayInitials={workspaceInitials.labels}
                      onInitialsChange={workspaceInitials.change}
                      selectedWorkspaceId={selectedWorkspaceKey}
                      statuses={workspaceStatuses}
                      workingByWorkspace={workspaceWorking}
                      sortIds={group.peerId === null ? workspaceSortIds : []}
                      fullWorkspaceOrder={[...localWorkspaceIds.keys()]}
                      localWorkspaceIds={localWorkspaceIds}
                      machinePeerId={group.peerId}
                      machineName={group.peerId === null ? undefined : machineNameForPeer(group.peerId)}
                      machineStatus={machineStatus}
                      showMachineHeader={machineFilter === "all"}
                      groupExpanded={machineFilter !== "all" || machineGroups.isGroupExpanded(group.peerId, workspaceMachineGroups.length)}
                      onGroupToggle={machineFilter === "all" ? () => machineGroups.toggleGroupExpanded(group.peerId, workspaceMachineGroups.length) : undefined}
                      touchMode={touchMode}
                      showCreate={createAction.visible}
                      createDisabled={createAction.disabled}
                      createDisabledReason={createAction.reason}
                      expanded={machineGroups.isOverflowExpanded(groupKey)}
                      onExpandedChange={expanded => machineGroups.setOverflowExpanded(group.peerId, expanded)}
                      onSelect={(key) => {
                        setPreferredWorkspaceKey(key);
                        const localId = localWorkspaceIds.get(key);
                        if (localId) {
                          persistSelectedWorkspaceId(localId);
                          setActiveWorkspace(localId);
                        }
                      }}
                      onCreate={group.peerId === null ? handleNewWorkspace : () => handleNewRemoteWorkspace(group.peerId!)}
                    />;
                  })}
                  {selectedWorkspace && (() => {
                    const observedCloseAction = observedWorkspace
                      ? remoteWorkspaceCloseAction(selectedWorkspace.protected === true, availabilityForPeer(observedWorkspace.peerId))
                      : null;
                    return <SidebarWorkspaceDetail
                      key={selectedWorkspaceKey}
                      workspace={selectedWorkspace}
                      status={selectedWorkspaceKey ? workspaceActivity[selectedWorkspaceKey]?.status ?? null : null}
                      data={workspaceDetailData}
                      actions={workspaceDetailActions}
                      observedPeerId={observedWorkspace?.peerId ?? null}
                      observedAvailability={observedWorkspace ? availabilityForPeer(observedWorkspace.peerId) : undefined}
                      allowObservedWorkspaceClose={Boolean(observedCloseAction?.visible && !observedCloseAction.disabled)}
                      observedWorkspaceCloseDisabledReason={observedCloseAction?.visible && observedCloseAction.disabled ? observedCloseAction.reason : null}
                      observedContent={observedWorkspace && <WorkspaceBrowseSection
                        workspace={observedWorkspace}
                        attachedTabs={state.tabs}
                        touchMode={touchMode}
                        closingTeamKeys={remoteTeamClose.closingTeamKeys}
                        onOpenCanvas={onNavigateToTab}
                        onNewSession={() => workspaceDetailActions.newSession(selectedWorkspace.id, selectedWorkspace.cwd ?? null)}
                        newSessionDisabledReason={firstRunActive ? t("Finish Get started before creating another session") : remotePeerActionEligibility(availabilityForPeer(observedWorkspace.peerId)).reason}
                        sidebarActionText={sidebarActionText}
                        onRenameViewer={(tab, title) => renameTab(tab.workspace_id || selectedWorkspace.id, tab.id, title)}
                        onCloseViewer={(tabId, title, ownerWorkspaceId) => closeObservedTab(selectedWorkspace.id, tabId, title, ownerWorkspaceId)}
                        onRenameTeam={remoteWorkspace.renameRemoteTeam}
                        onCloseTeam={(target) => {
                          const targetKey = selectedWorkspaceKey;
                          void remoteTeamClose.request(target, () => selectedWorkspaceKeyRef.current === targetKey);
                        }}
                        selectedViewerId={observedSelectedViewerId}
                        onSelectViewer={tabId => {
                          cancelPendingSwitch();
                          setActiveTab(generalWorkspace?.id ?? activeWorkspaceId ?? "", tabId);
                          onNavigateToTab?.();
                        }}
                      />}
                    />;
                  })()}
                </>}
              </SidebarStructuralSection>}
              </SidebarDnd>
            </div>
            {!isCompact && !restoring && <SidebarNeighborsSection uiFontScale={uiFontScale} touchMode={touchMode} onNavigateToTab={onNavigateToTab} enabled={neighborsSwitch.enabled} activeChat={activeNeighborChat}
              activeTabId={activeTabId} />}
            <div
              role="navigation"
              aria-label="Sidebar views"
              data-first-run-muted={firstRunActive || undefined}
              className={`sidebar-footer ${firstRunActive ? "opacity-70" : ""} ${isCompact ? "px-1 py-2 flex flex-col items-center" : "flex flex-col"}`}
            >
              {/* Memory and the Spinal Cord are the machine's own faculties: the cord sits at Memory's right, in the toggles' column. */}
              <div className={`flex items-center ${isCompact ? "justify-center" : "gap-1 w-full"}`}>
                <SidebarNavButton
                  testId="nav-memory"
                  label={t("Memory")}
                  title="Memory Graph (Ctrl+Shift+M)"
                  icon={<MemoryGraphIcon size={navIconSize} />}
                  current={mainView === "memory"}
                  onClick={onOpenMemory}
                  grow
                  {...navButtonLayout}
                />
                {!isCompact && <SpinalCordButton api={config?.api} />}
              </div>
              <div className={`flex items-center ${isCompact ? "justify-center" : "sidebar-footer-view gap-1 w-full"}`}>
                <SidebarNavButton
                  testId="nav-neighbors"
                  label={t("Neighborhood")}
                  icon={<NeighborsIcon size={navIconSize} />}
                  current={mainView === "neighbors"}
                  onClick={onOpenNeighbors}
                  grow
                  {...navButtonLayout}
                />
                {!isCompact && (
                  <LiquidFlip
                    data-testid="neighbors-toggle"
                    aria-label="Neighbors"
                    className="shrink-0 text-[10px]"
                    checked={neighborsSwitch.enabled}
                    onCheckedChange={neighborsSwitch.setEnabled}
                  />
                )}
              </div>
              <div className={`flex items-center ${isCompact ? "justify-center" : "sidebar-footer-view gap-1 w-full"}`}>
                <SidebarNavButton
                  testId="nav-mesh"
                  label={t("Mesh")}
                  icon={<MeshIcon size={navIconSize} />}
                  current={mainView === "mesh"}
                  onClick={onOpenMesh}
                  grow
                  {...navButtonLayout}
                />
                {!isCompact && (
                  <LiquidFlip
                    data-testid="mesh-presence-toggle"
                    aria-label="Mesh presence"
                    className="shrink-0 text-[10px]"
                    checked={meshPresence === "online"}
                    onCheckedChange={setMeshEnabled}
                  />
                )}
              </div>
            </div>
            </>}
            </SidebarScrollLayout>
        )}
      </aside>
      <button
        type="button"
        aria-controls={SIDEBAR_REGION_ID}
        role="separator"
        aria-label="Resize sidebar"
        aria-orientation="vertical"
        aria-valuemin={SIDEBAR_COLLAPSED_WIDTH}
        aria-valuemax={SIDEBAR_MAX_WIDTH}
        aria-valuenow={isSidebarCollapsed ? SIDEBAR_COLLAPSED_WIDTH : sidebarWidth}
        onPointerDown={handleSidebarDragStart}
        onMouseEnter={isSidebarCollapsed ? edgeEnter : undefined}
        onMouseMove={isSidebarCollapsed ? (event) => setDropY(event.clientY - event.currentTarget.getBoundingClientRect().top) : undefined}
        onMouseLeave={isSidebarCollapsed ? edgeLeave : undefined}
        className={`ct-sidebar-grip shell-narrow:hidden ${isSidebarCollapsed ? "ct-sidebar-grip--collapsed" : ""}`}
        title="Resize sidebar"
        style={{ touchAction: "none" }}
      >
        {isSidebarCollapsed && dropY !== null && <span className="ct-sidebar-drop" style={{ top: dropY }} aria-hidden="true" />}
      </button>
    </div>

      {folderPicker && (
        <RemoteFolderPicker
          title={folderPicker.title}
          initialPath={folderPicker.initialPath}
          peerId={folderPicker.peerId}
          machineName={folderPicker.machineName}
          onCancel={() => setFolderPicker(null)}
          onSelect={(path) => {
            setFolderPicker(null);
            folderPicker.onSelect(path);
          }}
        />
      )}

      {pendingTeamClose && (
        <GroupCloseConfirmDialog
          mode="team"
          orchestratorTitle={pendingTeamClose.name}
          members={pendingTeamClose.members}
          crons={pendingTeamClose.phase === "ready" ? pendingTeamClose.crons : undefined}
          blueprints={pendingTeamClose.phase === "ready" ? pendingTeamClose.blueprints : undefined}
          lanes={pendingTeamClose.phase === "ready" ? pendingTeamClose.lanes : undefined}
          loading={pendingTeamClose.phase === "loading"}
          error={pendingTeamClose.phase === "error" ? pendingTeamClose.error : undefined}
          onRetry={() => { void requestTeamClose(pendingTeamClose.workspaceId, pendingTeamClose.id); }}
          onCancel={dismissTeamClose}
          onConfirm={() => { void confirmTeamClose(); }}
        />
      )}
      {remoteTeamClose.pending && (
        <GroupCloseConfirmDialog
          mode="team"
          orchestratorTitle={remoteTeamClose.pending.teamName}
          machineName={remoteTeamClose.pending.machineName}
          members={remoteTeamClose.pending.members}
          crons={remoteTeamClose.pending.phase === "ready" ? remoteTeamClose.pending.crons : undefined}
          blueprints={remoteTeamClose.pending.phase === "ready" ? remoteTeamClose.pending.blueprints : undefined}
          lanes={remoteTeamClose.pending.phase === "ready" ? remoteTeamClose.pending.lanes : undefined}
          loading={remoteTeamClose.pending.phase === "loading"}
          error={remoteTeamClose.pending.phase === "error" ? remoteTeamClose.pending.error : undefined}
          onRetry={() => {
            const target = remoteTeamClose.pending;
            if (!target) return;
            const targetKey = selectedWorkspaceKey;
            void remoteTeamClose.request(target, () => selectedWorkspaceKeyRef.current === targetKey);
          }}
          onCancel={remoteTeamClose.cancel}
          onConfirm={() => { void remoteTeamClose.confirm(); }}
        />
      )}
      {pendingWorkspaceClose && (
        <WorkspaceCloseConfirmDialog
          workspaceName={pendingWorkspaceClose.name}
          tabCount={pendingWorkspaceClose.tabCount}
          guests={pendingWorkspaceClose.guests}
          agentTitles={pendingWorkspaceClose.agentTitles}
          agents={pendingWorkspaceClose.agents}
          crons={pendingWorkspaceClose.crons}
          blueprints={pendingWorkspaceClose.blueprints}
          teams={pendingWorkspaceClose.teams}
          warnings={pendingWorkspaceClose.warnings}
          onCancel={() => setPendingWorkspaceClose(null)}
          onConfirm={() => {
            const pending = pendingWorkspaceClose;
            setPendingWorkspaceClose(null);
            closeWorkspace(pending.id, true);
          }}
        />
      )}
      {remoteWorkspaceClose.pending && (() => {
        const pending = remoteWorkspaceClose.pending;
        const remoteTabs = observedWorkspace?.workspace.id === pending.workspaceId ? observedWorkspace.tabs : undefined;
        const enriched = enrichWorkspaceCloseTargets(pending.teams, pending.agentTitles, undefined, (remoteTabs ?? []).map((entry) => entry.tab));
        return <WorkspaceCloseConfirmDialog workspaceName={pending.workspaceName} machineName={pending.machineName}
          tabCount={pending.tabCount ?? remoteTabs?.length} guests={pending.guests} agentTitles={pending.agentTitles} agents={enriched.agents} crons={pending.crons}
          blueprints={pending.blueprints} teams={enriched.teams} warnings={pending.warnings}
          onCancel={remoteWorkspaceClose.cancel} onConfirm={() => { void confirmRemoteWorkspaceClose(); }} />;
      })()}
      {memberClose.dialog}
      {pendingTabClose && (
        <BlueprintOwnerCloseDialog
          owner={pendingTabClose.title}
          machineName={(() => { const remote = parseCompositeTabId(pendingTabClose.tabId); return remote ? machineNameForPeer(remote.peerId) : undefined; })()}
          blueprints={pendingTabClose.blueprints}
          onCancel={() => setPendingTabClose(null)}
          onConfirm={() => {
            const pending = pendingTabClose;
            setPendingTabClose(null);
            const remote = parseCompositeTabId(pending.tabId);
            if (remote) {
              const eligibility = remotePeerActionEligibility(availabilityForPeer(remote.peerId));
              if (!eligibility.allowed) {
                publishSidebarNotice({
                  kind: "toast",
                  id: `tab-close-unavailable:${pending.tabId}`,
                  tabId: pending.tabId,
                  workspaceId: pending.workspaceId,
                  title: t("Tab close not sent"),
                  detail: t("{title} on {machine} is {reason}.", {
                    title: pending.title,
                    machine: machineNameForPeer(remote.peerId),
                    reason: eligibility.reason ? t(eligibility.reason) : t("offline"),
                  }),
                  severity: "Error",
                });
                return;
              }
            }
            performCloseTab(pending.workspaceId, pending.tabId);
          }}
        />
      )}
    </FirstRunControls>
  );
});
