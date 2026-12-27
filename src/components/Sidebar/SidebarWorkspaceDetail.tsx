import type { PlanView as Plan } from "../Canvas/planProjection";
import { useCallback, useMemo, type ReactNode } from "react";
import type { ProviderDescriptor, Tab, TabStatus, Team, Workspace } from "../../lib/types";
import type { GeneralAvailability } from "../../store/multiplexer/pairedWorkspaceProjection";
import type { PlanIndexEntry } from "../Canvas/plansApi";
import type { JobsTarget } from "../Jobs/JobsView";
import type { TeamMemberRole } from "../../lib/teamActions";
import { WorkspaceItem } from "./WorkspaceItem";
import { SidebarWorkspaceTabs } from "./SidebarWorkspaceTabs";
import type { TabAttention } from "./tabAttention";
import { tabsInWorkspace } from "./workspaceTabs";
import { useAppearingTabs } from "./useAppearingTabs";
import { SidebarWholeWorkspace } from "./sidebarMachineFilter";
import { t } from "../../i18n";

/** Sidebar-wide data every workspace detail reads; built once per sidebar render. */
export interface SidebarWorkspaceDetailData {
  tabs: Record<string, Tab>;
  physicalTabsByWorkspace?: Readonly<Record<string, readonly string[]>>;
  tabStatuses: Record<string, TabStatus>;
  attention: Readonly<Record<string, TabAttention>>;
  teams: Team[];
  planIndex: PlanIndexEntry[];
  plans: Plan[];
  providers: ProviderDescriptor[];
  providersLoading: boolean;
  closingTabIds: Set<string>;
  closingTeamIds: ReadonlySet<string>;
  activeTabIds: Record<string, string>;
  activeWorkspaceId: string | null;
  isWorkspaceMode: boolean;
  workspaceCanvasActive: boolean;
  touchMode: boolean;
  uiFontScale?: number;
  compact: boolean;
  sidebarActionText: string;
  orchestrators: Tab[];
  newSessionDisabled: boolean;
}

/** Sidebar actions, keyed by workspace id so one stable set serves every workspace. */
export interface SidebarWorkspaceDetailActions {
  activateWorkspace: (workspaceId: string) => void;
  activateTab: (workspaceId: string, tabId: string) => void;
  closeTab: (workspaceId: string, tabId: string, title?: string, ownerWorkspaceId?: string) => void;
  closeObservedTab?: (workspaceId: string, tabId: string, title?: string, ownerWorkspaceId?: string) => void;
  renameTab: (workspaceId: string, tabId: string, title: string) => void;
  renameWorkspace: (workspaceId: string, name: string) => void;
  closeWorkspace: (workspaceId: string) => void;
  newTerminal: (workspaceId: string, shell?: string) => void;
  newSession: (workspaceId: string, cwd: string | null) => void;
  newAgent: (agentId: string, workspaceId: string, cwd: string | null) => void;
  openMap?: (workspaceId: string) => void;
  openAutomation?: (workspaceId: string, target?: JobsTarget) => void;
  renamePlan?: (planId: string, title: string) => Promise<void>;
  renameTeam?: (teamId: string, name: string, managerTabId: string | null) => void | Promise<void>;
  addTeamMember?: (teamId: string, role: TeamMemberRole, providerId: string, managerTabId: string | null, model?: string) => void | Promise<void>;
  closeTeam?: (workspaceId: string, teamId: string) => void;
}

/** The sidebar actions bound to one workspace, stable while the workspace and actions are. */
export function useWorkspaceTabActions(workspaceId: string, cwd: string | null, actions: SidebarWorkspaceDetailActions) {
  const activate = useCallback(() => actions.activateWorkspace(workspaceId), [actions, workspaceId]);
  const activateTab = useCallback((tabId: string) => actions.activateTab(workspaceId, tabId), [actions, workspaceId]);
  const closeTab = useCallback((tabId: string) => actions.closeTab(workspaceId, tabId), [actions, workspaceId]);
  const renameTab = useCallback((tabId: string, title: string) => actions.renameTab(workspaceId, tabId, title), [actions, workspaceId]);
  const newSession = useCallback(() => actions.newSession(workspaceId, cwd), [actions, workspaceId, cwd]);
  const { openAutomation, closeTeam } = actions;
  const openSentinelJob = useMemo(
    () => (openAutomation ? (target: JobsTarget) => openAutomation(workspaceId, target) : undefined),
    [openAutomation, workspaceId],
  );
  const closeTeamInWorkspace = useMemo(
    () => (closeTeam ? (teamId: string) => closeTeam(workspaceId, teamId) : undefined),
    [closeTeam, workspaceId],
  );
  return { activate, activateTab, closeTab, renameTab, newSession, openSentinelJob, closeTeam: closeTeamInWorkspace };
}

/** The selected workspace's header and tab tree. */
export function SidebarWorkspaceDetail({ workspace, status, data, actions, observedContent, observedPeerId, observedAvailability, allowObservedWorkspaceClose, observedWorkspaceCloseDisabledReason }: {
  workspace: Workspace;
  status: TabStatus | null;
  data: SidebarWorkspaceDetailData;
  actions: SidebarWorkspaceDetailActions;
  observedContent?: ReactNode;
  observedPeerId?: string | null;
  observedAvailability?: GeneralAvailability;
  allowObservedWorkspaceClose?: boolean;
  observedWorkspaceCloseDisabledReason?: string | null;
}) {
  const readOnly = observedContent != null;
  const workspaceId = workspace.id;
  const physicalTabs = data.physicalTabsByWorkspace?.[workspaceId];
  const guests = readOnly ? [] : (physicalTabs ?? []).flatMap(id => {
    const tab = data.tabs[id];
    const team = tab?.team_id ? data.teams.find(team => team.id === tab.team_id) : undefined;
    return tab && team && team.workspace_id !== workspaceId && !tab.remote_peer_id
      ? [{ tab, team }] : [];
  });
  const canCloseObservedWorkspace = Boolean(readOnly && allowObservedWorkspaceClose && !workspace.protected);
  const cwd = workspace.cwd ?? null;
  const isActiveVisual = !readOnly && workspaceId === data.activeWorkspaceId && data.isWorkspaceMode;
  const sortedTabs = useMemo(() => tabsInWorkspace(workspace.tabs, data.tabs), [workspace.tabs, data.tabs]);
  const appearingTabIds = useAppearingTabs(workspace.tabs);
  const { activate, activateTab, closeTab, renameTab, newSession, openSentinelJob, closeTeam } =
    useWorkspaceTabActions(workspaceId, cwd, actions);
  const { openMap, openAutomation } = actions;
  const openWorkspaceMap = useCallback(() => openMap?.(workspaceId), [openMap, workspaceId]);
  const openWorkspaceAutomation = useCallback(() => openAutomation?.(workspaceId), [openAutomation, workspaceId]);

  return (
    <div className="sidebar-workspace-detail" data-testid="workspace-detail" data-workspace-id={workspaceId} role="region" aria-label={t("{name} workspace contents", { name: workspace.name })}>
      <WorkspaceItem
        workspace={workspace}
        physicalTabCount={readOnly ? undefined : physicalTabs?.length}
        isActive={isActiveVisual}
        isExpanded
        onClick={readOnly ? () => undefined : activate}
        onToggleExpand={() => {}}
        onClose={() => actions.closeWorkspace(workspaceId)}
        onRename={(name) => actions.renameWorkspace(workspaceId, name)}
        onNewTerminal={(shell) => actions.newTerminal(workspaceId, shell)}
        onNewSession={newSession}
        onOpenMap={readOnly ? undefined : openWorkspaceMap}
        onOpenAutomation={readOnly ? undefined : openWorkspaceAutomation}
        newSessionDisabled={data.newSessionDisabled}
        onNewAgent={(agentId) => actions.newAgent(agentId, workspaceId, cwd)}
        canClose={!readOnly || canCloseObservedWorkspace}
        allowReadOnlyClose={canCloseObservedWorkspace}
        readOnlyCloseDisabledReason={readOnly && !workspace.protected ? observedWorkspaceCloseDisabledReason ?? null : null}
        observedPeerId={readOnly ? observedPeerId ?? null : null}
        observedAvailability={readOnly ? observedAvailability : undefined}
        readOnly={readOnly}
        status={status}
        showDisclosure={false}
        detailHeader
        touchMode={data.touchMode}
        countActiveJobs
        uiFontScale={data.uiFontScale}
      />
      {guests.map(({ tab, team }) => <button key={tab.id} type="button"
        className="block w-full truncate px-3 py-1 text-left text-xs text-[var(--ct-muted-fg)] hover:bg-[var(--ct-hover)] hover:text-[var(--ct-fg)]"
        title={tab.title}
        onClick={() => actions.activateTab(workspaceId, tab.id)}>
        {t("1 agent of {team} is here", { team: team.name || "Team" })}
      </button>)}
      <SidebarWholeWorkspace.Provider value>
      {readOnly ? observedContent : <SidebarWorkspaceTabs
        workspace={workspace}
        activeTabId={data.activeTabIds[workspaceId] ?? null}
        sortedTabs={sortedTabs}
        tabs={data.tabs}
        tabStatuses={data.tabStatuses}
        tabAttentionByTab={data.attention}
        teams={data.teams}
        planIndex={data.planIndex}
        plans={data.plans}
        providers={data.providers}
        providersLoading={data.providersLoading}
        closingTabIds={data.closingTabIds}
        appearingTabIds={appearingTabIds}
        isActiveVisual={isActiveVisual}
        workspaceCanvasActive={data.workspaceCanvasActive}
        touchMode={data.touchMode}
        uiFontScale={data.uiFontScale}
        compact={data.compact}
        sidebarActionText={data.sidebarActionText}
        orchestrators={data.orchestrators}
        onBeforeOpenPlan={activate}
        onActivateTab={activateTab}
        onCloseTab={closeTab}
        onRenameTab={renameTab}
        onNewSession={newSession}
        newSessionDisabled={data.newSessionDisabled}
        onRenameTeam={actions.renameTeam}
        onRenamePlan={actions.renamePlan}
        onAddTeamMember={actions.addTeamMember}
        closingTeamIds={data.closingTeamIds}
        onCloseTeam={closeTeam}
        onOpenSentinelJob={openSentinelJob}
      />}
      </SidebarWholeWorkspace.Provider>
    </div>
  );
}
