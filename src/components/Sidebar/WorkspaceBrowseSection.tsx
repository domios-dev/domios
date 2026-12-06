import { Fragment, useState } from "react";
import { Plus } from "lucide-react";
import { usePeerPlanSummaries } from "../Canvas/PlansProvider";
import { usePeerCrons } from "../../lib/peerCrons";
import { projectRemoteWorkspaceCrons, type RemoteProjectedCron } from "../../lib/remoteCronModel";
import { remoteViewerIdentity } from "../../lib/remoteTabPortal";
import { surfaceOwnerTitle } from "../../lib/surfaceTab";
import type { Tab } from "../../lib/types";
import type { BrowsedWorkspace } from "../../store/multiplexer/pairedWorkspaceProjection";
import { usePairedWorkspaceInventory } from "../../store/multiplexer/context";
import { SidebarCronRow } from "./SidebarResourceRow";
import { SidebarSectionHeader } from "./SidebarSectionHeader";
import { TabItem } from "./TabItem";
import { TeamUnit } from "./TeamUnit";
import { remoteTeamIdentity, remoteTeamName } from "./remoteOwnership";
import { remoteTeamMenuActions } from "./remoteSidebarActionsModel";
import { remoteTeamKey, type RemoteTeamCloseTarget } from "./useRemoteTeamClose";
import { selectRemoteTeamPlanProjection } from "./teamTaskStatus";
import { partitionSleepingWorkers, partitionTeamMembers, type TeamTabMember } from "./workspaceTeamModel";
import { groupAttention, tabAttention } from "./tabAttention";
import { countWorkingTabs } from "./tabStatuses";
import { planSidePanelStore } from "../Canvas/planSidePanelStore";
import { openWorkspacePlanCanvas, resolveRemoteTeamEffortAction } from "../Canvas/workspacePlanEntry";
import { browsedWorkspaceRows } from "./browsedWorkspaceRows";
import { resolveObservedWorkspaceSelectedViewerId } from "./sidebarSelection";
import { SurfaceOwnerBlock, type ExtraSurfaceAttachment } from "./SurfaceAttachments";
import { attachmentInset, ownerRowInset, type OwnerRowContext } from "./surfaceAttachmentModel";
import {
  applyWorkspaceAppOrder,
  filterAppsByScope,
  resolveAppScope,
  surfaceTabIdFromAppId,
  useAllApps,
  useWorkspaceAppsOrder,
  useWorkspaceAppsSelection,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
  type SavedWorkspaceApp,
} from "../../lib/workspaceApps";
import { surfaceFocusTabId } from "../../lib/surfaceAppOpenDecision";
import { APP_PREFIX, SortableRow, TAB_PREFIX } from "./sortable";
import { WorkspaceAppAttachmentRow } from "../Apps/WorkspaceAppAttachmentRow";
import { ScopedAppsSidebarSection } from "../Apps/WorkspaceAppsSidebarList";
import { stopSidebarWorkspaceApp } from "../Apps/sidebarAppMenu";

const EMPTY_SAVED_APPS: readonly SavedWorkspaceApp[] = [];

interface WorkspaceBrowseSectionProps {
  workspace: BrowsedWorkspace;
  selectedViewerId: string | null;
  attachedTabs: Readonly<Record<string, Tab>>;
  touchMode: boolean;
  closingTeamKeys?: ReadonlySet<string>;
  onSelectViewer: (viewerId: string) => void;
  onRenameViewer: (tab: Tab, title: string) => void;
  onCloseViewer: (tabId: string, title: string, ownerWorkspaceId?: string) => void;
  onRenameTeam?: (peerId: string, teamId: string, name: string) => void | Promise<void>;
  onCloseTeam?: (target: RemoteTeamCloseTarget) => void;
  onOpenCanvas?: () => void;
  onNewSession?: () => void;
  newSessionDisabledReason?: string | null;
  sidebarActionText?: string;
}

export function WorkspaceBrowseSection({
  workspace: { workspace, peerId, teams, tabs, hiddenTabs, planTitles },
  selectedViewerId, attachedTabs, touchMode, closingTeamKeys, onSelectViewer, onRenameViewer, onCloseViewer, onRenameTeam, onCloseTeam, onOpenCanvas, onNewSession, newSessionDisabledReason = null, sidebarActionText = "text-[11px]",
}: WorkspaceBrowseSectionProps) {
  const { generals, peerWorkspaces } = usePairedWorkspaceInventory();
  const machines = new Map(generals.map(machine => [machine.peerId, machine]));
  const viewedMachine = machines.get(peerId);
  const remoteOnline = !viewedMachine || viewedMachine.availability === "online";
  const remotePlans = usePeerPlanSummaries(peerId, {
    enabled: remoteOnline,
  });
  const peerCrons = usePeerCrons(peerId, remoteOnline);
  const [workspaceCronsExpanded, setWorkspaceCronsExpanded] = useState(true);
  const { active: activeApps } = useAllApps(remoteOnline, peerId);
  const appOrder = useWorkspaceAppsOrder(`${peerId}:${workspace.id}`);
  const appSelection = useWorkspaceAppsSelection();
  const activeAppId = (appSelection.activeAppPeerId ?? null) === peerId ? appSelection.activeAppId : null;
  const verifiedViewers = new Set([
    ...generals.filter(machine => !machine.cached).flatMap(machine => machine.sessions.map(session => session.viewerId)),
    ...(peerWorkspaces ?? []).flatMap(source => source.tabs.filter(session => !session.peerId).map(session => session.viewerId)),
  ]);
  const { byViewer, rowsById, drag, attachmentsByOwner, membersByTeam } = browsedWorkspaceRows(tabs);
  const ownedTeamIds = new Set(teams.map(team => team.id));
  const remoteCronProjection = projectRemoteWorkspaceCrons({
    peerId,
    peerName: viewedMachine?.name,
    workspaceId: workspace.id,
    crons: peerCrons.crons,
    inventoryResources: peerCrons.resources,
    visibleTabs: tabs,
    hiddenTabs: hiddenTabs ?? [],
    teamIds: ownedTeamIds,
    peerOnline: remoteOnline,
  });
  const rawTabsById: Record<string, Tab> = Object.fromEntries(
    [...tabs, ...(hiddenTabs ?? [])].filter(session => !session.peerId).map(session => [session.tab.id, session.tab]),
  );
  const renderRemoteCronRow = (entry: RemoteProjectedCron) => (
    <SidebarCronRow
      key={entry.job.id}
      job={entry.job}
      tabs={rawTabsById}
      peerId={peerId}
      peerName={viewedMachine?.name}
      meta={entry.meta}
      canToggle={entry.authority.canToggle}
      canDelete={entry.authority.canDelete}
      runningTab={entry.runningTab && !entry.runningTabVisible ? {
        viewerId: entry.runningTab.viewerId,
        title: entry.runningTab.tab.title || entry.job.name,
        status: entry.runningTab.status,
        onOpen: () => onSelectViewer(entry.runningTab!.viewerId),
      } : null}
      onBeforeOpen={onOpenCanvas}
      onDeleted={() => { void peerCrons.refresh(); }}
    />
  );
  const boundAppsByViewer = new Map<string, ActiveAppInstance[]>();
  if (activeApps.length > 0) {
    const rawToViewerId = new Map<string, string>();
    for (const [viewerId, session] of byViewer) {
      if (drag.attachedIds.has(viewerId)) continue;
      rawToViewerId.set(viewerId, viewerId);
      rawToViewerId.set(session.tab.id, viewerId);
    }
    for (const app of applyWorkspaceAppOrder(activeApps, appOrder)) {
      if (app.source?.kind === "surface") continue;
      const scope = resolveAppScope(app);
      const targetViewerId = scope.kind === "tab" ? rawToViewerId.get(scope.tab_id) : undefined;
      if (!targetViewerId) continue;
      const list = boundAppsByViewer.get(targetViewerId);
      if (list) list.push(app);
      else boundAppsByViewer.set(targetViewerId, [app]);
    }
  }
  const statuses = Object.fromEntries([...byViewer].flatMap(([id, session]) => session.status ? [[id, session.status]] : []));
  const selected = resolveObservedWorkspaceSelectedViewerId(selectedViewerId, byViewer);
  const row = (tab: Tab, index: number, context: OwnerRowContext, teamName?: string, attachment = false) => {
    const session = byViewer.get(tab.id);
    if (!session) return null;
    const physicalPeer = session.peerId ?? peerId;
    const machine = machines.get(physicalPeer);
    const candidate = attachedTabs[tab.id];
    const attached = candidate && remoteViewerIdentity(candidate)?.peerId === physicalPeer ? candidate : null;
    const canOpen = Boolean(attached) || (machine?.availability === "online" && (!session.peerId || verifiedViewers.has(tab.id)));
    const displayTab = attached ? { ...tab, remote_peer_id: attached.remote_peer_id, remote_tab_id: attached.remote_tab_id,
      remote_peer_name: attached.remote_peer_name } : tab;
    const item = <TabItem key={tab.id} tab={displayTab} index={index}
      isActive={selected === tab.id} onClick={() => onSelectViewer(tab.id)}
      onClose={() => onCloseViewer(tab.id, tab.title, session.peerId ? (attached?.remote_workspace_id ?? tab.remote_workspace_id ?? undefined) : workspace.id)}
      onRename={!tab.protected ? title => onRenameViewer(attached ?? { ...tab, workspace_id: workspace.id }, title) : undefined}
      canClose={!tab.protected} readOnly={!attached} workspaceId={workspace.id} hasAgent={Boolean(tab.agent_type)}
      ownerTitle={surfaceOwnerTitle(tab, rowsById)} variant={attachment ? "attachment" : undefined}
      insetPx={attachment ? attachmentInset(ownerRowInset(context, touchMode)) : undefined}
      status={session.status ?? null} touchMode={touchMode}
      observedMachine={{ peerId: physicalPeer, name: machine?.name ?? "Machine", availability: machine?.availability ?? "offline", cached: !canOpen, teamName }} />;
    if (attachment) return item;
    return <SortableRow
      key={tab.id}
      id={`${TAB_PREFIX}${tab.id}`}
      disabled
      data={{
        group: "tab",
        groupKey: `${peerId}:${workspace.id}`,
        workspaceId: workspace.id,
        peerId,
        bindTabId: session.tab.id,
        canBindApp: remoteOnline && !session.peerId,
      }}
    >
      {item}
    </SortableRow>;
  };
  const withSurfaces = ({ tab, index }: TeamTabMember, context: OwnerRowContext, name?: string) => {
    const boundApps = boundAppsByViewer.get(tab.id) ?? [];
    const insetPx = attachmentInset(ownerRowInset(context, touchMode));
    const extraAttachments: ExtraSurfaceAttachment[] = boundApps.map((app) => ({
      id: `${APP_PREFIX}${app.app_id}`,
      node: (
        <WorkspaceAppAttachmentRow
          app={app}
          workspaceId={workspace.id}
          peerId={peerId}
          isActive={activeAppId === app.app_id}
          insetPx={insetPx}
          touchMode={touchMode}
          sortable={remoteOnline}
          onOpen={(wsId, appId) => workspaceAppsSelectionStore.openApp(wsId, appId, peerId)}
          onClose={(appId) => { void stopSidebarWorkspaceApp(appId, app.title, peerId); }}
        />
      ),
    }));
    return (
      <SurfaceOwnerBlock key={tab.id} ownerId={tab.id} attachments={attachmentsByOwner.get(tab.id) ?? []} extraAttachments={extraAttachments} compact={false}
        renderOwner={() => row(tab, index, context, name)}
        renderAttachment={(surface, index) => row(surface, index, context, name, true)} />
    );
  };
  const looseTree = (tab: Tab, index: number, rendered: ReadonlySet<string>) => {
    const visited = new Set([...rendered, tab.id]);
    return <div className="sidebar-tab-tree-row" key={tab.id}>
      {withSurfaces({ tab, index }, "loose")}
      {drag.looseTabs.filter(child => child.parent_tab_id === tab.id && !visited.has(child.id))
        .map((child, index) => looseTree(child, index, visited))}
    </div>;
  };
  return <div className="sidebar-session-list">
    {drag.units.map(({ key, kind }, index) => {
      if (kind === "tab") return looseTree(rowsById[key], index, new Set());
      const members = (membersByTeam.get(key) ?? []).filter(({ tab }) => !drag.attachedIds.has(tab.id));
      if (!members.length) return null;
      const team = teams.find(candidate => candidate.id === key);
      const foreign = remoteTeamIdentity(members[0].tab, generals);
      const hostPeer = foreign ? members[0].tab.ownership?.peer_id ?? peerId : peerId;
      const host = machines.get(hostPeer);
      const remoteProjection = selectRemoteTeamPlanProjection({
        teamId: team?.id,
        owningPeerId: hostPeer,
        viewedPeerId: peerId,
        plans: remotePlans.plans,
        available: remotePlans.available,
        loading: remotePlans.loading,
        reconnecting: remotePlans.reconnecting,
        error: remotePlans.error,
      });
      const name = remoteTeamName(key, team?.name, foreign?.title, remoteProjection.plan?.title, planTitles?.get(key), workspace.name);
      const { managers, workers, agents, terminals } = partitionTeamMembers(members);
      const { awakeWorkers, sleepingWorkers } = partitionSleepingWorkers(workers);
      const remoteAttention = Object.fromEntries(
        members.map(({ tab }) => [tab.id, tabAttention(tab, statuses[tab.id], [])]),
      );
      const sectionAttention = (items: readonly TeamTabMember[]) => groupAttention(
        items.map((member) => member.tab.id),
        remoteAttention,
        (tabId) => selected === tabId,
      );
      const teamMenu = remoteTeamMenuActions({
        hasTeam: Boolean(team),
        ownedByPeer: Boolean(team && !foreign),
        availability: viewedMachine?.availability,
      });
      const teamCloseTarget: RemoteTeamCloseTarget | null = team && teamMenu.closeTeam.visible
        ? {
            peerId,
            workspaceId: workspace.id,
            teamId: team.id,
            teamName: name ?? team.name?.trim() ?? "Team",
            machineName: viewedMachine?.name ?? host?.name ?? "Machine",
            availability: viewedMachine?.availability ?? "offline",
            members: members.map(({ tab }) => ({
              tabId: tab.id,
              title: tab.title || "Tab",
              role: tab.role ?? null,
              roleProfile: tab.role_profile ?? null,
              agentType: tab.agent_type ?? null,
            })),
          }
        : null;
      const section = (items: readonly TeamTabMember[]) => items.map(member => withSurfaces(member, "team", name));
      const working = (items: readonly TeamTabMember[]) => countWorkingTabs(items.map(member => member.tab), statuses);
      const teamApps = team && !foreign
        ? filterAppsByScope(activeApps, EMPTY_SAVED_APPS, { kind: "team", team_id: team.id })
        : null;
      const teamCrons = team && !foreign ? remoteCronProjection.byTeam.get(team.id) ?? [] : [];
      const teamAppsLabel = `${name ?? team?.name?.trim() ?? "Team"} apps`;
      return <Fragment key={key}>
        <TeamUnit team={{
          ...team,
          id: JSON.stringify([peerId, workspace.id, key]),
          name: name ?? null,
          lifecycle: team?.lifecycle ?? "forming",
          created_at: team?.created_at ?? 0,
          workspace_id: workspace.id,
          remote_peer_id: hostPeer,
          remote_peer_name: host?.name ?? foreign?.peerName,
        }} workspaceName={workspace.name} plan={remoteProjection.plan} planCountMeta={remoteProjection.meta} tabs={rowsById}
          appsSection={team && teamApps ? (
            <ScopedAppsSidebarSection
              scope={{ kind: "team", team_id: team.id }}
              workspaceId={workspace.id}
              peerId={peerId}
              sectionLabel={teamAppsLabel}
              active={teamApps.active}
              saved={EMPTY_SAVED_APPS}
              allActive={activeApps}
              touchMode={touchMode}
              testId="team-apps-section"
              onOpenApp={(wsId, appId) => {
                const surfaceTabId = surfaceTabIdFromAppId(appId);
                if (surfaceTabId) {
                  onSelectViewer(surfaceFocusTabId(surfaceTabId, peerId));
                  return;
                }
                workspaceAppsSelectionStore.openApp(wsId, appId, peerId);
              }}
            />
          ) : undefined}
          appDropScope={team && !foreign && remoteOnline ? { kind: "team", team_id: team.id } : undefined}
          appDropPeerId={team && !foreign && remoteOnline ? peerId : undefined}
          onOpenEffort={team ? ({ jump, planId }) => {
            const action = resolveRemoteTeamEffortAction({
              peerId: hostPeer,
              teamId: team.id,
              name: name ?? workspace.name,
              planId,
              jump,
            });
            if (action.kind === "canvas") {
              planSidePanelStore.close();
              onOpenCanvas?.();
              openWorkspacePlanCanvas(action.target);
            } else {
              workspaceAppsSelectionStore.close();
              planSidePanelStore.open(action.target);
            }
          } : undefined}
          onRenameTeam={team && teamMenu.renameTeam.visible && !teamMenu.renameTeam.disabled && onRenameTeam
            ? (_displayId, nextName) => onRenameTeam(peerId, team.id, nextName)
            : undefined}
          renameTeamDisabledReason={teamMenu.renameTeam.visible && teamMenu.renameTeam.disabled ? teamMenu.renameTeam.reason : null}
          onCloseTeam={teamCloseTarget && !teamMenu.closeTeam.disabled && onCloseTeam
            ? () => onCloseTeam(teamCloseTarget)
            : undefined}
          closeTeamDisabledReason={teamMenu.closeTeam.visible && teamMenu.closeTeam.disabled ? teamMenu.closeTeam.reason : null}
          closing={Boolean(team && closingTeamKeys?.has(remoteTeamKey(peerId, team.id)))}
          managers={section(managers)} managerCount={managers.length} workingManagerCount={working(managers)}
          workers={section(awakeWorkers)} workerCount={workers.length} workingWorkerCount={working(awakeWorkers)}
          sleepingWorkers={sleepingWorkers.length > 0 ? section(sleepingWorkers) : undefined}
          sleepingWorkerCount={sleepingWorkers.length}
          agents={section(agents)} agentCount={agents.length} workingAgentCount={working(agents)}
          terminals={section(terminals)} terminalCount={terminals.length}
          workingTerminalCount={working(terminals)}
          cronCount={teamCrons.length}
          workingCronCount={teamCrons.filter(entry => entry.running).length}
          crons={teamCrons.map(renderRemoteCronRow)}
          attention={{
            managers: sectionAttention(managers),
            workers: sectionAttention(workers),
            sleepingWorkers: sectionAttention(sleepingWorkers),
            agents: sectionAttention(agents),
            utilities: sectionAttention(terminals),
          }}
          providers={[]} />
      </Fragment>;
    })}
    {remoteCronProjection.workspaceCrons.length > 0 && (
      <div
        role="group"
        aria-label={`${workspace.name} jobs`}
        data-testid="remote-workspace-crons-section"
        className="sidebar-team-section"
      >
        <SidebarSectionHeader
          kind="jobs"
          count={remoteCronProjection.workspaceCrons.length}
          working={remoteCronProjection.workspaceCrons.filter(entry => entry.running).length}
          expanded={workspaceCronsExpanded}
          data-testid="remote-workspace-crons-toggle"
          onClick={() => setWorkspaceCronsExpanded(open => !open)}
        />
        {workspaceCronsExpanded && (
          <div className="sidebar-team-member-list">
            {remoteCronProjection.workspaceCrons.map(renderRemoteCronRow)}
          </div>
        )}
      </div>
    )}
    {onNewSession && !workspace.cwd_missing && (
      <div className="mx-2 mt-1 mb-0.5 flex min-w-0 items-center gap-1">
        <button
          type="button"
          data-testid="sidebar-new-session"
          aria-label={`New session in ${workspace.name}`}
          onClick={newSessionDisabledReason ? undefined : onNewSession}
          disabled={Boolean(newSessionDisabledReason)}
          aria-disabled={Boolean(newSessionDisabledReason)}
          title={newSessionDisabledReason
            ? `New session unavailable: ${newSessionDisabledReason}`
            : `New session in ${workspace.name}`}
          className={`sidebar-new-session flex min-w-0 flex-1 items-center gap-2 px-3 ${touchMode ? "min-h-[44px] py-2" : "py-1"} rounded-md text-[var(--ct-muted)] hover:text-[var(--ct-muted-fg)] hover:bg-[var(--ct-hover)] disabled:opacity-40 disabled:hover:bg-transparent transition-colors`}
        >
          <Plus size={10} strokeWidth={1.5} className="shrink-0" />
          <span className={`${sidebarActionText} min-w-0 truncate`}>New session</span>
        </button>
      </div>
    )}
  </div>;
}
