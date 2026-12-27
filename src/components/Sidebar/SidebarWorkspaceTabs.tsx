import { isConciergeTab } from "../../lib/tabInputPolicy";
import type { PlanView as Plan } from "../Canvas/planProjection";
import { usePairedWorkspaceInventory } from "../../store/multiplexer/context";
import { countWorkingTabs } from "./tabStatuses";
import { useContext, useMemo, type ReactNode } from "react";
import { Plus } from "lucide-react";
import type {
  Tab,
  TabStatus,
  ProviderDescriptor,
  Team,
  Workspace,
} from "../../lib/types";
import { selectTeamStaffingManager, type TeamMemberRole } from "../../lib/teamActions";
import type { PlanIndexEntry } from "../Canvas/plansApi";
import { usePlanProjectionStatusOptional } from "../Canvas/PlansProvider";
import { resolveTabTabActivity } from "../Canvas/tabTabActivity";
import { openTeamPlanCanvas } from "../Canvas/workspacePlanEntry";
import { SortableContext, SortableRow, verticalListSortingStrategy, TAB_PREFIX, TEAM_PREFIX } from "./sortable";
import { buildSidebarDragModel, localWorkspaceTabIds, unitsInOrder, withSiblingOrder, workspaceTabOrder } from "./sidebarDragModel";
import { isWorkspaceTabActive } from "./sidebarSelection";
import { CursorTooltip } from "../shared/CursorTooltip";
import { TabItem } from "./TabItem";
import { remoteTeamIdentity } from "./remoteOwnership";
import { useWorkspaceCrons } from "../../hooks/useWorkspaceCrons";
import { useLatestCallback } from "../../hooks/useLatestCallback";
import { TeamJobsUnit } from "../Jobs/TeamJobsUnit";
import { isCronRunning } from "../Jobs/jobsModel";
import type { JobsTarget } from "../Jobs/JobsView";
import type { TabAttention } from "./tabAttention";
import { curatorTabAttention, groupAttention, tabAttention } from "./tabAttention";
import { isSurfaceTab, surfaceOwnerTitle } from "../../lib/surfaceTab";
import { SidebarCronRow } from "./SidebarResourceRow";
import { SidebarShellRow, SidebarOwnerTabRow, SidebarSortableBlock } from "./SidebarShellRow";
import { matchesSidebarMachine, SidebarWholeTeam, SidebarWholeWorkspace, useSidebarMachineFilter, wholeSidebarTeam } from "./sidebarMachineFilter";
import { surfaceAttachmentsByOwner } from "./surfaceAttachmentModel";
import { AgentChecklistDisclosure, type ChecklistToggle } from "./AgentChecklist";
import { showsChecklist } from "./agentChecklistModel";
import { useNeighborGatewayIds } from "../Neighbors/neighborGateways";
import {
  applyWorkspaceAppOrder,
  filterAppsByScope,
  partitionWorkspaceAppsByController,
  useAllApps,
  useWorkspaceAppsOrder,
  useWorkspaceAppsSelection,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
} from "../../lib/workspaceApps";
import { ScopedAppsSidebarSection } from "../Apps/WorkspaceAppsSidebarList";
import { stopSidebarWorkspaceApp } from "../Apps/sidebarAppMenu";
import { applyOpenAppPlacementAndFocus } from "../Apps/workspaceAppBridgeOpenApp";
import { shouldShowTabInSidebarStrip } from "../Apps/workspaceAppHostModel";

import {
  addableTeamRoles,
  effectiveTeamId,
  visibleWorkspaceTabs,
  groupWorkspaceTeamMembers,
  partitionSleepingWorkers,
  partitionTeamMembers,
  type TeamTabMember,
} from "./workspaceTeamModel";
export type { TeamTabMember } from "./workspaceTeamModel";

import type { TeamPlanCountMeta } from "./teamTaskStatus";
import { t } from "../../i18n";

const EMPTY_APPS: readonly ActiveAppInstance[] = [];

type TeamPlan = Plan & { team_id?: string | null };
type TeamSection = { teamId: string; index: number };
interface TeamPlanProjection {
  plan: Plan;
  indexOnly: boolean;
  indexTaskCount: number | null;
  indexOpenTaskCount: number | null;
  indexUpdatedAt: number | null;
}

function indexedPlan(entry: PlanIndexEntry): Plan {
  return {
    id: entry.plan_id,
    title: entry.title,
    sections: [],
    status: entry.status,
    owner: entry.owner,
    team_id: entry.team_id,
    project_path: entry.canonical_project_path ?? "",
    created_at: entry.updated_at,
    updated_at: entry.updated_at,
    milestone_kinds: [],
    loops: [],
    elements: [],
    tasks: [],
    ...(entry.task_count === 0 ? {
      task_counts: {
        total: 0,
        pending: 0,
        in_progress: 0,
        in_review: 0,
        blocked: 0,
        paused: 0,
        done: 0,
        cancelled: 0,
      },
    } : {}),
    canvas: { viewport: null },
    owner_history: [],
  };
}

function newestActivePlansByTeam(
  plans: readonly TeamPlan[],
  planIndex: readonly PlanIndexEntry[],
): Map<string, TeamPlanProjection> {
  const fullById = new Map(plans.map((plan) => [plan.id, plan]));
  const grouped = new Map<string, TeamPlanProjection>();
  const indexedIds = new Set(planIndex.map((entry) => entry.plan_id));
  const candidates: TeamPlanProjection[] = [
    ...planIndex.map((entry): TeamPlanProjection => {
      const full = fullById.get(entry.plan_id);
      if (!full) {
        return {
          plan: indexedPlan(entry),
          indexOnly: true,
          indexTaskCount: entry.task_count ?? null,
          indexOpenTaskCount: entry.open_task_count ?? null,
          indexUpdatedAt: entry.updated_at,
        };
      }
      const preferIndexTitle = Boolean(entry.title.trim())
        && (entry.updated_at >= (full.updated_at ?? 0) || !full.title.trim());
      const mergedStatus = entry.updated_at > (full.updated_at ?? 0) ? entry.status : full.status;
      const plan = preferIndexTitle || mergedStatus !== full.status
        ? { ...full, title: preferIndexTitle ? entry.title : full.title, status: mergedStatus }
        : full;
      return {
        plan,
        indexOnly: false,
        indexTaskCount: entry.task_count ?? null,
        indexOpenTaskCount: entry.open_task_count ?? null,
        indexUpdatedAt: entry.updated_at,
      };
    }),
    ...plans
      .filter((plan) => !indexedIds.has(plan.id))
      .map((plan): TeamPlanProjection => ({
        plan,
        indexOnly: false,
        indexTaskCount: null,
        indexOpenTaskCount: null,
        indexUpdatedAt: null,
      })),
  ];
  for (const candidate of candidates) {
    const { plan } = candidate;
    if (!plan.team_id || plan.status !== "active") continue;
    const current = grouped.get(plan.team_id);
    const currentUpdatedAt = Math.max(current?.plan.updated_at ?? current?.plan.created_at ?? 0, current?.indexUpdatedAt ?? 0);
    const updatedAt = Math.max(plan.updated_at ?? plan.created_at ?? 0, candidate.indexUpdatedAt ?? 0);
    if (!current || updatedAt > currentUpdatedAt || (updatedAt === currentUpdatedAt && plan.id > current.plan.id)) {
      grouped.set(plan.team_id, candidate);
    }
  }
  return grouped;
}

export interface SidebarWorkspaceTabsProps {
  workspace: Workspace;
  activeTabId: string | null;
  sortedTabs: Tab[];
  tabs: Record<string, Tab>;
  tabStatuses: Record<string, TabStatus>;
  tabAttentionByTab?: Readonly<Record<string, TabAttention>>;
  teams: Team[];
  planIndex: PlanIndexEntry[];
  plans: Plan[];
  providers: ProviderDescriptor[];
  providersLoading?: boolean;
  closingTabIds: Set<string>;
  appearingTabIds: ReadonlySet<string>;
  isActiveVisual: boolean;
  workspaceCanvasActive: boolean;
  touchMode: boolean;
  uiFontScale?: number;
  compact: boolean;
  sidebarActionText: string;
  orchestrators: Tab[];
  onBeforeOpenPlan: () => void;
  onActivateTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onRenameTab: (tabId: string, title: string) => void;
  onNewSession?: () => void;
  newSessionTitle?: string;
  /** Accessible name of the New session button; defaults to naming the workspace. */
  newSessionLabel?: string;
  newSessionDisabledReason?: string;
  newSessionDisabled?: boolean;
  onRenameTeam?: (teamId: string, name: string, managerTabId: string | null) => void | Promise<void>;
  onRenamePlan?: (planId: string, title: string) => Promise<void>;
  onAddTeamMember?: (
    teamId: string,
    role: TeamMemberRole,
    providerId: string,
    managerTabId: string | null,
    model?: string,
  ) => void | Promise<void>;
  onCloseTeam?: (teamId: string) => void;
  closingTeamIds?: ReadonlySet<string>;
  onOpenSentinelJob?: (target: JobsTarget) => void;
  observedRows?: ReactNode;
}

export function SidebarWorkspaceTabs({
  workspace: ws,
  activeTabId: wsActiveTabId,
  sortedTabs: allSortedTabs,
  tabs,
  tabStatuses,
  tabAttentionByTab = {},
  teams,
  planIndex,
  plans,
  providers,
  providersLoading,
  closingTabIds,
  appearingTabIds,
  isActiveVisual,
  workspaceCanvasActive,
  touchMode,
  uiFontScale,
  compact,
  sidebarActionText,
  orchestrators,
  onBeforeOpenPlan,
  onActivateTab,
  onCloseTab,
  onRenameTab,
  onNewSession,
  newSessionTitle,
  newSessionLabel,
  newSessionDisabledReason,
  newSessionDisabled = false,
  onRenameTeam,
  onRenamePlan,
  onAddTeamMember,
  onCloseTeam,
  closingTeamIds,
  onOpenSentinelJob,
  observedRows,
}: SidebarWorkspaceTabsProps) {
  const configuredFilter = useSidebarMachineFilter();
  const filter = useContext(SidebarWholeWorkspace) ? "all" : configuredFilter;
  const { jobs: workspaceCrons, refresh: refreshCrons } = useWorkspaceCrons(ws.id);
  const { active: activeApps, saved: savedApps } = useAllApps();
  const liveTabIds = useMemo(() => new Set(Object.keys(tabs)), [tabs]);
  const appOrder = useWorkspaceAppsOrder(ws.id);
  const appSelection = useWorkspaceAppsSelection();
  const activeAppId = appSelection.activeAppId;
  const conciergeIds = useNeighborGatewayIds();
  // A tab bound to a Neighbor lives under that Neighbor, wherever it was created.
  // Owner-opened (unowned) surfaces live in the Apps host rather than as loose tabs in the strip.
  const sortedTabs = useMemo(
    () =>
      visibleWorkspaceTabs(allSortedTabs, tabs).filter(
        (tab) => !isConciergeTab(tab) && !conciergeIds.has(tab.id) && shouldShowTabInSidebarStrip(tab),
      ),
    [allSortedTabs, tabs, conciergeIds],
  );
  const membersByTeam = useMemo(() => groupWorkspaceTeamMembers(sortedTabs), [sortedTabs]);
  // Workspace-wide so a surface follows its owner into a Team card even when the surface carries no team.
  const attachmentsByOwner = useMemo(() => surfaceAttachmentsByOwner(sortedTabs), [sortedTabs]);
  const dragModel = useMemo(
    () => buildSidebarDragModel(sortedTabs, attachmentsByOwner),
    [sortedTabs, attachmentsByOwner],
  );
  const { attachedIds, looseTabs, looseChildIds } = dragModel;
  const boundAppsByTab = useMemo(() => {
    if (activeApps.length === 0) return new Map<string, ActiveAppInstance[]>();
    const ownerTabIds = new Set(sortedTabs.filter((tab) => !attachedIds.has(tab.id) && !isSurfaceTab(tab)).map((tab) => tab.id));
    const { boundByTab } = partitionWorkspaceAppsByController(activeApps, ownerTabIds);
    const ordered = new Map<string, ActiveAppInstance[]>();
    for (const [tabId, apps] of boundByTab) {
      ordered.set(tabId, applyWorkspaceAppOrder(apps, appOrder));
    }
    return ordered;
  }, [activeApps, sortedTabs, attachedIds, appOrder]);
  const visibleTree = useMemo(() => {
    if (filter === "all") return null;
    const visible = new Set<string>();
    for (const member of sortedTabs) {
      if (!matchesSidebarMachine(filter, member.remote_peer_id)) continue;
      let tab: Tab | undefined = member;
      while (tab && !visible.has(tab.id)) {
        visible.add(tab.id);
        tab = tab.parent_tab_id ? tabs[tab.parent_tab_id] : undefined;
      }
    }
    return visible;
  }, [filter, sortedTabs, tabs]);

  const { generals } = usePairedWorkspaceInventory();
  const remoteTeams = useMemo(() => {
    const map = new Map<string, Team>();
    for (const tab of sortedTabs) {
      const identity = remoteTeamIdentity(tab, generals);
      if (identity && !map.has(identity.id)) {
        map.set(identity.id, {
          id: identity.id,
          name: identity.title ?? null,
          lifecycle: "active",
          created_at: 0,
          workspace_id: ws.id,
          remote_peer_name: identity.peerName,
          remote_peer_id: tab.ownership?.peer_id,
        });
      }
    }
    return map;
  }, [sortedTabs, ws.id, generals]);

  const teamById = useMemo(
    () => new Map(teams.filter((team) => team.workspace_id === ws.id).map((team) => [team.id, team])),
    [teams, ws.id],
  );
  const planProjectionStatus = usePlanProjectionStatusOptional();
  const plansByTeam = useMemo(
    () => newestActivePlansByTeam(plans as TeamPlan[], planIndex),
    [plans, planIndex],
  );
  const displayedAttention = useMemo(() => Object.fromEntries(sortedTabs.map(tab => {
    const attention = tabAttentionByTab?.[tab.id] ?? tabAttention(tab, tabStatuses[tab.id], []);
    const loop = tab.team_id ? plansByTeam.get(tab.team_id)?.plan.control_loop : undefined;
    return [tab.id, tab.role_profile === "curator" ? curatorTabAttention(attention, loop) : attention];
  })), [sortedTabs, tabAttentionByTab, tabStatuses, plansByTeam]);

  // Memoized rows compare handlers by identity; these always reach the current props.
  const activateRowTab = useLatestCallback(onActivateTab, []);
  const closeRowTab = useLatestCallback(onCloseTab, []);
  const renameRowTab = useLatestCallback(onRenameTab, []);
  const openBoundApp = useLatestCallback((workspaceId: string, appId: string) => {
    const matched = activeApps.find((item) => item.app_id === appId);
    if (matched) {
      applyOpenAppPlacementAndFocus({ ...matched, workspace_id: matched.workspace_id || workspaceId });
      return;
    }
    workspaceAppsSelectionStore.openApp(workspaceId, appId);
  }, [activeApps]);
  const closeBoundApp = useLatestCallback((appId: string) => {
    const title = activeApps.find((item) => item.app_id === appId)?.title;
    void stopSidebarWorkspaceApp(appId, title);
  }, [activeApps]);
  const sharedRow = {
    workspaceId: ws.id,
    activeTabId: wsActiveTabId,
    isActiveVisual,
    workspaceCanvasActive,
    tabStatuses,
    tabAttentionByTab: displayedAttention,
    orchestrators,
    touchMode,
    uiFontScale,
    onActivateTab: activateRowTab,
    onCloseTab: closeRowTab,
    onRenameTab: renameRowTab,
  };

  const sectionAttention = (members: readonly TeamTabMember[]) => groupAttention(
    members.map((member) => member.tab.id), displayedAttention,
    (tabId) => isWorkspaceTabActive(isActiveVisual, workspaceCanvasActive, tabId, wsActiveTabId ?? undefined),
  );

  const renderMemberShellRow = (
    member: TeamTabMember,
    section: TeamSection,
    shell: boolean,
    checklist?: { toggle: ChecklistToggle; detail: ReactNode },
  ): ReactNode => (
    <SidebarShellRow key={member.tab.id}
      tab={member.tab} index={member.index} showStartedBy={shell}
      checklistToggle={checklist?.toggle} detail={checklist?.detail}
      attachments={attachmentsByOwner.get(member.tab.id) ?? []}
      boundApps={boundAppsByTab.get(member.tab.id) ?? EMPTY_APPS}
      activeAppId={activeAppId}
      onOpenApp={openBoundApp}
      onCloseApp={closeBoundApp}
      tabs={tabs} planIndex={planIndex}
      closingTabIds={closingTabIds} appearingTabIds={appearingTabIds}
      compact={compact} group="team" groupKey={`${section.teamId}:${section.index}`}
      pinnedIds={[]} toWorkspaceOrder={reorderSiblings} {...sharedRow}
    />
  );

  // One element shape whether or not a checklist exists, so its first todo never remounts the row.
  const renderMemberRow = (member: TeamTabMember, section: TeamSection, shell = false): ReactNode => (
    <AgentChecklistDisclosure plans={plans} key={member.tab.id} tabId={member.tab.id} title={member.tab.title}>
      {(toggle, detail) => renderMemberShellRow(member, section, shell, showsChecklist(member.tab) ? { toggle, detail } : undefined)}
    </AgentChecklistDisclosure>
  );

  const renderTerminalRow = (member: TeamTabMember, section: TeamSection): ReactNode => renderMemberRow(member, section, true);

  const renderedTeamIds = new Set<string>();
  const rows: ReactNode[] = [];
  const workspaceTabIds = localWorkspaceTabIds(allSortedTabs);
  const unitItems = dragModel.units.map((unit) => `${unit.kind === "team" ? TEAM_PREFIX : TAB_PREFIX}${unit.key}`);
  const reorderUnits = useLatestCallback((orderedKeys: string[]) => ({
    workspaceId: ws.id,
    orderedTabIds: workspaceTabOrder(workspaceTabIds, unitsInOrder(dragModel.units, orderedKeys)),
  }), []);
  const reorderSiblings = useLatestCallback((ordered: string[]) => ({
    workspaceId: ws.id,
    orderedTabIds: workspaceTabOrder(workspaceTabIds, withSiblingOrder(dragModel.units, ordered, dragModel.blockOf)),
  }), []);

  const pinnedLooseItems = looseTabs
    .filter(
      (tab) =>
        !looseChildIds.has(tab.id) && tab.protected,
    )
    .map((tab) => `${TAB_PREFIX}${tab.id}`);

  const renderLooseTabTree = (
    tab: Tab,
    index: number,
    group: "tab" | "child",
    groupKey: string,
    pinnedIds: string[],
  ): ReactNode => {
    const children = looseTabs.filter((candidate) => candidate.parent_tab_id === tab.id);
    const childItems = children.map((child) => `${TAB_PREFIX}${child.id}`);
    const toWorkspaceOrder = group === "tab" ? reorderUnits : reorderSiblings;
    const renderOwner = (checklistToggle?: ChecklistToggle) => (
      <SidebarOwnerTabRow
        tab={tab} index={index} attachments={attachmentsByOwner.get(tab.id) ?? []} context="loose"
        boundApps={boundAppsByTab.get(tab.id) ?? EMPTY_APPS}
        activeAppId={activeAppId}
        onOpenApp={openBoundApp}
        onCloseApp={closeBoundApp}
        tabs={tabs} planIndex={planIndex}
        closingTabIds={closingTabIds} appearingTabIds={appearingTabIds}
        compact={compact} group="team" groupKey={tab.id} pinnedIds={[]}
        toWorkspaceOrder={reorderSiblings} ownerSortable={false} checklistToggle={checklistToggle} {...sharedRow}
      />
    );
    return (
      <SidebarSortableBlock key={tab.id} hidden={visibleTree !== null && !visibleTree.has(tab.id)} tab={tab} workspaceId={ws.id} group={group} groupKey={groupKey} pinnedIds={pinnedIds}
        toWorkspaceOrder={toWorkspaceOrder} className="sidebar-tab-tree-row">
        <AgentChecklistDisclosure plans={plans} tabId={tab.id} title={tab.title}>
          {(toggle, detail) => <>{renderOwner(showsChecklist(tab) ? toggle : undefined)}{showsChecklist(tab) && detail}</>}
        </AgentChecklistDisclosure>
        {children.length > 0 && (
          <SortableContext items={childItems} strategy={verticalListSortingStrategy}>
            {children.map((child, childIndex) =>
              renderLooseTabTree(child, childIndex, "child", tab.id, []),
            )}
          </SortableContext>
        )}
      </SidebarSortableBlock>
    );
  };

  for (const [index, tab] of sortedTabs.entries()) {
    if (attachedIds.has(tab.id)) continue;
    const teamId = effectiveTeamId(tab);
    if (!teamId) {
      if (!looseChildIds.has(tab.id)) {
        rows.push(renderLooseTabTree(tab, index, "tab", ws.id, pinnedLooseItems));
      }
      continue;
    }
    if (renderedTeamIds.has(teamId)) continue;
    renderedTeamIds.add(teamId);

    const members = (membersByTeam.get(teamId) ?? []).filter((member) => !attachedIds.has(member.tab.id));
    const { managers, terminals, workers, agents } = partitionTeamMembers(members);
    const { awakeWorkers, sleepingWorkers } = partitionSleepingWorkers(workers);
    const managerItems = managers.map((member) => `${TAB_PREFIX}${member.tab.id}`);
    const awakeWorkerItems = awakeWorkers.map((member) => `${TAB_PREFIX}${member.tab.id}`);
    const sleepingWorkerItems = sleepingWorkers.map((member) => `${TAB_PREFIX}${member.tab.id}`);
    const agentItems = agents.map((member) => `${TAB_PREFIX}${member.tab.id}`);
    const terminalItems = terminals.map((member) => `${TAB_PREFIX}${member.tab.id}`);
    const workingLocal = countWorkingTabs(awakeWorkers.map((member) => member.tab), tabStatuses);
    const team = teamById.get(teamId) ?? remoteTeams.get(teamId) ?? {
      id: teamId,
      name: null,
      lifecycle: "forming" as const,
      created_at: 0,
      workspace_id: ws.id,
    };
    const managerTabId = selectTeamStaffingManager(managers.map((member) => member.tab));
    const planEntry = plansByTeam.get(teamId) ?? null;
    const plan = planEntry?.plan ?? null;
    const planCountMeta: TeamPlanCountMeta | undefined = team.remote_peer_id && !plan
      ? { unavailable: true, loading: false }
      : planEntry || planProjectionStatus
      ? {
          indexOnly: planEntry?.indexOnly ?? false,
          indexTaskCount: planEntry?.indexTaskCount ?? null,
          indexOpenTaskCount: planEntry?.indexOpenTaskCount ?? null,
          indexUpdatedAt: planEntry?.indexUpdatedAt ?? null,
          loading: Boolean(
            planProjectionStatus && (
              !planProjectionStatus.ready
              || planProjectionStatus.indexLoading
              || (planProjectionStatus.summariesActive && planProjectionStatus.summariesLoading)
            ),
          ),
          unavailable: Boolean(
            planProjectionStatus && (
              !planProjectionStatus.ready
              || Boolean(planProjectionStatus.indexError)
              || (planProjectionStatus.summariesActive && Boolean(planProjectionStatus.summariesError))
            ),
          ),
          stale: Boolean(
            planProjectionStatus && (
              planProjectionStatus.indexReconnecting
              || (planProjectionStatus.summariesActive && planProjectionStatus.summariesReconnecting)
            ),
          ),
        }
      : undefined;
    const teamCrons = workspaceCrons.filter((job) => job.team_id === teamId);
    const teamApps = filterAppsByScope(activeApps, savedApps, { kind: "team", team_id: teamId });
    const teamAgentTabIds = members.map((member) => member.tab.id);
    const teamAppsLabel = t("{name} apps", { name: plan?.title.trim() || team.name?.trim() || t("Team") });

    rows.push(
      <SortableRow
        hidden={!wholeSidebarTeam(filter, membersByTeam.get(teamId) ?? members, ({ tab }) => tab.remote_peer_id).length}
        key={teamId}
        id={`${TEAM_PREFIX}${teamId}`}
        data={{ group: "tab", groupKey: ws.id, pinnedIds: pinnedLooseItems, toWorkspaceOrder: reorderUnits }}
      >
      <SidebarWholeTeam.Provider value>
      <TeamJobsUnit
        sentinelScope={onOpenSentinelJob && teamById.has(teamId) ? { workspace_id: ws.id, team_id: teamId } : undefined}
        onOpenSentinel={onOpenSentinelJob ? (scenarioId) => onOpenSentinelJob({ teamId, scenarioId }) : undefined}
        team={team}
        workspaceName={ws.name}
        plan={plan}
        planCountMeta={planCountMeta}
        tabs={tabs}
        appsSection={
          <ScopedAppsSidebarSection
            scope={{ kind: "team", team_id: teamId }}
            workspaceId={ws.id}
            sectionLabel={teamAppsLabel}
            active={teamApps.active}
            saved={teamApps.saved}
            allActive={activeApps}
            scopeTabIds={teamAgentTabIds}
            liveTabIds={liveTabIds}
            touchMode={touchMode}
            testId="team-apps-section"
          />
        }
        workingManagerCount={countWorkingTabs(managers.map((member) => member.tab), tabStatuses)}
        workingAgentCount={countWorkingTabs(agents.map((member) => member.tab), tabStatuses)}
        workingTerminalCount={countWorkingTabs(terminals.map((member) => member.tab), tabStatuses)}
        workingCronCount={teamCrons.filter(isCronRunning).length}
        managerCount={managers.length}
        managers={
          <SortableContext items={managerItems} strategy={verticalListSortingStrategy}>
            {managers.map((member) => renderMemberRow(member, { teamId, index: 0 }))}
          </SortableContext>
        }
        workerCount={workers.length}
        workingWorkerCount={workingLocal}
        workers={
          <>
            <SortableContext items={awakeWorkerItems} strategy={verticalListSortingStrategy}>
              {awakeWorkers.map((member) => renderMemberRow(member, { teamId, index: 1 }))}
            </SortableContext>
          </>
        }
        sleepingWorkerCount={sleepingWorkers.length}
        sleepingWorkers={
          sleepingWorkers.length > 0 ? (
            <SortableContext items={sleepingWorkerItems} strategy={verticalListSortingStrategy}>
              {sleepingWorkers.map((member) => renderMemberRow(member, { teamId, index: 1 }))}
            </SortableContext>
          ) : undefined
        }
        agentCount={agents.length}
        agents={
          <SortableContext items={agentItems} strategy={verticalListSortingStrategy}>
            {agents.map((member) => renderMemberRow(member, { teamId, index: 3 }))}
          </SortableContext>
        }
        terminalCount={terminals.length}
        terminals={
          <SortableContext items={terminalItems} strategy={verticalListSortingStrategy}>
            {terminals.map((member) => renderTerminalRow(member, { teamId, index: 2 }))}
          </SortableContext>
        }
        cronCount={teamCrons.length}
        crons={teamCrons.map((job) => (
          <SidebarCronRow key={job.id} job={job} tabs={tabs}
            onBeforeOpen={onBeforeOpenPlan} onDeleted={refreshCrons} />
        ))}
        providers={providers}
        providersLoading={providersLoading}
        onRenameTeam={plan
          ? onRenamePlan ? (_teamId, name) => onRenamePlan(plan.id, name) : undefined
          : onRenameTeam ? (teamId, name) => onRenameTeam(teamId, name, managerTabId) : undefined}
        onOpenEffort={(target) => {
          onBeforeOpenPlan();
          openTeamPlanCanvas({ ...target, managerTabId });
        }}
        addableRoles={addableTeamRoles(members, managerTabId)}
        onAddMember={onAddTeamMember
          ? (role, providerId, model) => onAddTeamMember(teamId, role, providerId, managerTabId, model)
          : undefined}
        closing={closingTeamIds?.has(teamId)}
        onCloseTeam={onCloseTeam}
        attention={{
          managers: sectionAttention(managers),
          workers: sectionAttention(workers),
          sleepingWorkers: sectionAttention(sleepingWorkers),
          agents: sectionAttention(agents),
          utilities: sectionAttention(terminals),
        }}
      />
      </SidebarWholeTeam.Provider>
      </SortableRow>,
    );
  }

  return (
    <>
      <SortableContext items={unitItems} strategy={verticalListSortingStrategy}>
        <div className="sidebar-session-list">
          {rows}
          {observedRows}
        </div>
      </SortableContext>
      {onNewSession && (typeof filter === "object" || !ws.cwd_missing) && (
        <div className="mx-2 mt-1 mb-0.5 flex min-w-0 items-center gap-1">
          <CursorTooltip
            active={newSessionDisabled}
            content={newSessionDisabledReason ?? t("Finish Get started first")}
            className="flex min-w-0 flex-1"
          >
            <button
              type="button"
              data-testid="sidebar-new-session"
              aria-label={newSessionLabel ?? t("New session in {name}", { name: ws.name })}
              onClick={onNewSession}
              disabled={newSessionDisabled}
              aria-disabled={newSessionDisabled}
              // An empty workspace makes its first session the one clear action: a wide dashed tile.
              data-empty={rows.length === 0 && !observedRows ? "true" : undefined}
              className={`sidebar-new-session flex min-w-0 flex-1 items-center gap-2 px-3 ${touchMode ? "min-h-[44px] py-2" : "py-1"} rounded-md text-[var(--ct-muted)] hover:text-[var(--ct-muted-fg)] hover:bg-[var(--ct-hover)] disabled:opacity-40 disabled:hover:bg-transparent transition-colors`}
              // The cursor tip is the visual affordance; the control still carries
              // its own explanation, which is what a reader and a test can see.
              title={
                newSessionTitle ?? (
                  newSessionDisabled
                    ? t("Finish Get started before creating another session")
                    : t("New session in this workspace")
                )
              }
            >
              <Plus size={10} strokeWidth={1.5} className="shrink-0" />
              <span className={`${sidebarActionText} min-w-0 truncate`}>New session</span>
            </button>
          </CursorTooltip>
        </div>
      )}
    </>
  );
}

export interface SidebarCollapsedActiveTabProps {
  workspace: Workspace;
  activeTabId: string | null;
  tabs: Record<string, Tab>;
  tabStatuses: Record<string, TabStatus>;
  tabAttentionByTab?: Readonly<Record<string, TabAttention>>;
  planIndex: PlanIndexEntry[];
  isActiveVisual: boolean;
  workspaceCanvasActive: boolean;
  orchestrators: Tab[];
  touchMode: boolean;
  uiFontScale?: number;
  onActivateTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onRenameTab: (tabId: string, title: string) => void;
}

export function SidebarCollapsedActiveTab({
  workspace: ws,
  activeTabId,
  tabs,
  tabStatuses,
  tabAttentionByTab = {},
  planIndex,
  isActiveVisual,
  workspaceCanvasActive,
  orchestrators,
  touchMode,
  uiFontScale,
  onActivateTab,
  onCloseTab,
  onRenameTab,
}: SidebarCollapsedActiveTabProps) {
  if (!activeTabId) return null;
  if (!ws.tabs.includes(activeTabId)) return null;
  const activeTab = tabs[activeTabId];
  if (!activeTab) return null;
  const activity = resolveTabTabActivity(planIndex, activeTab.id, tabs);

  return (
    <TabItem
      tab={activeTab}
      ownerTitle={surfaceOwnerTitle(activeTab, tabs)}
      index={0}
      isActive={isWorkspaceTabActive(
        isActiveVisual,
        workspaceCanvasActive,
        activeTab.id,
        activeTabId ?? undefined,
      )}
      onClick={() => onActivateTab(activeTab.id)}
      onClose={() => onCloseTab(activeTab.id)}
      canClose={true}
      workspaceId={ws.id}
      hasAgent={Boolean(activeTab.agent_type)}
      status={tabStatuses[activeTab.id] ?? null}
      attention={tabAttentionByTab[activeTab.id] ?? null}
      onRename={(title) => onRenameTab(activeTab.id, title)}
      orchestrators={orchestrators}
      touchMode={touchMode}
      uiFontScale={uiFontScale}
      activity={activity}
    />
  );
}
