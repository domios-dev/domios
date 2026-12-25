import { isConciergeTab } from "../../lib/tabInputPolicy";
import { useMemo } from "react";
import type { Workspace } from "../../lib/types";
import type { JobsOpenScope } from "../Jobs/jobsLayout";
import type { JobsTarget } from "../Jobs/JobsView";
import { GeneralInventory, RemoteGeneralInventory } from "./GeneralInventory";
import { useNeighborGatewayIds } from "../Neighbors/neighborGateways";
import { GeneralWorkspaceTabs } from "./GeneralWorkspaceTabs";
import {
  useWorkspaceTabActions,
  type SidebarWorkspaceDetailActions,
  type SidebarWorkspaceDetailData,
} from "./SidebarWorkspaceDetail";
import { isGeneralSectionTab, isSidebarTabVisible, tabsInWorkspace } from "./workspaceTabs";
import { isWorkspaceTabActive } from "./sidebarSelection";
import { t } from "../../i18n";
import { useAppearingTabs } from "./useAppearingTabs";
import { projectUtilityShells } from "../General/generalOverviewModel";
import { isSurfaceTab, surfaceOwnerId } from "../../lib/surfaceTab";
import { usePairedWorkspaceInventory } from "../../store/multiplexer/context";
import { GeneralListContext, TabItem } from "./TabItem";
import { observedGeneralViewers } from "../../store/multiplexer/pairedWorkspaceProjection";
import { useSidebarMachineFilter } from "./sidebarMachineFilter";
import { remoteViewerIdentity } from "../../lib/remoteTabPortal";
import { useAppScopeDrop } from "../Apps/useAppScopeDrop";
import { SurfaceOwnerBlock, type ExtraSurfaceAttachment } from "./SurfaceAttachments";
import { attachmentInset, ownerRowInset } from "./surfaceAttachmentModel";
import { APP_PREFIX, SortableRow, TAB_PREFIX } from "./sortable";
import { WorkspaceAppAttachmentRow } from "../Apps/WorkspaceAppAttachmentRow";
import { ScopedAppsSidebarSection } from "../Apps/WorkspaceAppsSidebarList";
import { stopSidebarWorkspaceApp } from "../Apps/sidebarAppMenu";
import {
  filterAppsByScope,
  resolveAppScope,
  surfaceTabIdFromAppId,
  useAllApps,
  useWorkspaceAppsSelection,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
  type SavedWorkspaceApp,
} from "../../lib/workspaceApps";
import { surfaceFocusTabId } from "../../lib/surfaceAppOpenDecision";

const EMPTY_SAVED_APPS: readonly SavedWorkspaceApp[] = [];

/** The protected General workspace: its agents and the machine-wide inventory below them. */
export function SidebarGeneralSection({ workspace, providerId, data, actions, workspaces, onOpenJobs, onOpenServices }: {
  workspace: Workspace;
  providerId?: string;
  data: SidebarWorkspaceDetailData;
  actions: SidebarWorkspaceDetailActions;
  workspaces: Workspace[];
  onOpenJobs?: (workspaceId: string, target?: JobsTarget, scope?: JobsOpenScope) => void;
  /** Opens the machine's services (the Mesh view). */
  onOpenServices?: () => void;
}) {
  const { generals } = usePairedWorkspaceInventory();
  const machineFilter = useSidebarMachineFilter();
  const pairedGenerals = useMemo(() => [...generals].sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }) || a.peerId.localeCompare(b.peerId)), [generals]);
  const viewers = useMemo(() => observedGeneralViewers(pairedGenerals, data.tabs, workspace.id), [pairedGenerals, data.tabs, workspace.id]);
  const workspaceId = workspace.id;
  const selectedPeerId = typeof machineFilter === "object" ? machineFilter.peerId : null;
  const selectedPeer = selectedPeerId
    ? pairedGenerals.find((peer) => peer.peerId === selectedPeerId)
    : undefined;
  const selectedPeerReachable = selectedPeer?.availability === "online";
  const selectedPeerGeneralWorkspaceId = selectedPeer?.sessions[0]?.tab.workspace_id ?? "";
  const appDrop = useAppScopeDrop(
    { kind: "general" },
    selectedPeerId ? selectedPeerGeneralWorkspaceId : workspaceId,
    Boolean(selectedPeerId && !selectedPeerReachable),
    () => {},
    selectedPeerId,
  );
  const sortedTabs = useMemo(() => tabsInWorkspace(workspace.tabs, data.tabs), [workspace.tabs, data.tabs]);
  const conciergeIds = useNeighborGatewayIds();
  const sessionTabs = useMemo(() => {
    const utilityIds = new Set(projectUtilityShells(workspaces, data.tabs, data.teams, workspaceId).map(({ tab }) => tab.id));
    const sessions = sortedTabs.filter((tab) => !utilityIds.has(tab.id)
      && (tab.team_id || !remoteViewerIdentity(tab))
      && !(isSurfaceTab(tab) && utilityIds.has(surfaceOwnerId(tab) ?? "")) && !isConciergeTab(tab) && !conciergeIds.has(tab.id));
    return [...sessions.filter(isGeneralSectionTab), ...sessions.filter((tab) => !isGeneralSectionTab(tab))];
  }, [sortedTabs, workspaces, data.tabs, data.teams, workspaceId, conciergeIds]);
  const generalCwd = workspace.cwd ?? sortedTabs.find((tab) => tab.protected)?.cwd ?? null;
  const isActiveVisual = workspaceId === data.activeWorkspaceId && data.isWorkspaceMode;
  const { activate, activateTab, closeTab, renameTab, openSentinelJob, closeTeam } =
    useWorkspaceTabActions(workspaceId, generalCwd, actions);
  // The inventory lists shells of every workspace, so its entrances follow all of them.
  const machineTabIds = useMemo(() => workspaces.flatMap((candidate) => candidate.tabs), [workspaces]);
  const appearingTabIds = useAppearingTabs(machineTabIds);
  const inventoryRowState = useMemo(() => ({
    tabStatuses: data.tabStatuses,
    tabAttentionByTab: data.attention,
    planIndex: data.planIndex,
    closingTabIds: data.closingTabIds,
    appearingTabIds,
    orchestrators: data.orchestrators,
    uiFontScale: data.uiFontScale,
  }), [data, appearingTabIds]);

  const selectedPeerApps = useAllApps(Boolean(selectedPeerId && selectedPeerReachable), selectedPeerId);
  const appSelection = useWorkspaceAppsSelection();
  const selectedPeerActiveAppId =
    selectedPeerId && (appSelection.activeAppPeerId ?? null) === selectedPeerId
      ? appSelection.activeAppId
      : null;
  const selectedPeerGeneralApps = useMemo(
    () =>
      selectedPeerId
        ? filterAppsByScope(selectedPeerApps.active, selectedPeerApps.saved, { kind: "general" })
        : null,
    [selectedPeerId, selectedPeerApps.active, selectedPeerApps.saved],
  );
  const selectedPeerBoundByViewer = useMemo(() => {
    const bound = new Map<string, ActiveAppInstance[]>();
    if (!selectedPeerId || selectedPeerApps.active.length === 0) return bound;
    const rawToViewerId = new Map<string, string>();
    for (const { peer, session } of viewers) {
      if (peer.peerId !== selectedPeerId) continue;
      rawToViewerId.set(session.viewerId, session.viewerId);
      rawToViewerId.set(session.tab.id, session.viewerId);
    }
    for (const app of selectedPeerApps.active) {
      if (app.source?.kind === "surface") continue;
      const scope = resolveAppScope(app);
      const targetViewerId = scope.kind === "tab" ? rawToViewerId.get(scope.tab_id) : undefined;
      if (!targetViewerId) continue;
      const list = bound.get(targetViewerId);
      if (list) list.push(app);
      else bound.set(targetViewerId, [app]);
    }
    return bound;
  }, [selectedPeerId, selectedPeerApps.active, viewers]);

  if (typeof machineFilter === "object"
    && !selectedPeerReachable
    && !viewers.some(({ peer }) => peer.peerId === machineFilter.peerId)
    && !sessionTabs.some(tab => tab.remote_peer_id === machineFilter.peerId && isSidebarTabVisible(tab))) return null;

  const closeObserved = actions.closeObservedTab ?? actions.closeTab;

  return (
    <section data-testid="general-section" className="sidebar-general-section" role="region" aria-label={t("{name} workspace contents", { name: workspace.name })}>
      {/* One General agent, on the same backing as a workspace's team card, with what the machine runs folded under it. */}
      <div {...appDrop} data-testid="general-unit" className="sidebar-team-unit sidebar-general-unit">
      <GeneralListContext.Provider value><GeneralWorkspaceTabs
        workspace={workspace}
        providerId={providerId}
        generalCwd={generalCwd}
        observedRows={viewers.map(({ peer, session, attached }, index) => {
          const isSelectedPeer = peer.peerId === selectedPeerId;
          const isActive = isWorkspaceTabActive(
            isActiveVisual,
            data.workspaceCanvasActive,
            session.viewerId,
            data.activeTabIds[workspaceId],
          );
          const displayTab = attached ?? { ...session.tab, id: session.viewerId };
          const rowHidden = typeof machineFilter === "object" ? !isSelectedPeer : !isActive;
          const boundApps = isSelectedPeer ? selectedPeerBoundByViewer.get(session.viewerId) ?? [] : [];
          const renderOwner = () => (
            <SortableRow
              key={session.viewerId}
              id={`${TAB_PREFIX}${session.viewerId}`}
              disabled
              hidden={rowHidden}
              data={{
                group: "tab",
                groupKey: `${peer.peerId}:general`,
                workspaceId: session.tab.workspace_id || selectedPeerGeneralWorkspaceId,
                peerId: peer.peerId,
                bindTabId: session.tab.id,
                canBindApp: peer.availability === "online",
              }}
            >
              <TabItem
                tab={displayTab}
                index={index}
                isActive={isActive}
                onClick={() => activateTab(session.viewerId)}
                onClose={() => (attached ? actions.closeTab : closeObserved)(
                  workspaceId,
                  session.viewerId,
                  session.tab.title,
                  attached?.remote_workspace_id ?? session.tab.workspace_id ?? undefined,
                )}
                onRename={!session.tab.protected ? title => renameTab(session.viewerId, title) : undefined}
                canClose={!session.tab.protected}
                readOnly={!attached}
                workspaceId={workspaceId}
                hasAgent={Boolean(displayTab.agent_type)}
                status={data.tabStatuses[session.viewerId] ?? session.status ?? null}
                attention={attached ? data.attention[session.viewerId] : null}
                observedMachine={{ peerId: peer.peerId, name: peer.name, availability: peer.availability, cached: peer.cached && !attached }}
              />
            </SortableRow>
          );
          if (boundApps.length === 0) return renderOwner();
          const insetPx = attachmentInset(ownerRowInset("loose", data.touchMode));
          const extraAttachments: ExtraSurfaceAttachment[] = boundApps.map((app) => ({
            id: `${APP_PREFIX}${app.app_id}`,
            node: (
              <WorkspaceAppAttachmentRow
                app={app}
                workspaceId={app.workspace_id || selectedPeerGeneralWorkspaceId}
                peerId={peer.peerId}
                isActive={selectedPeerActiveAppId === app.app_id}
                insetPx={insetPx}
                touchMode={data.touchMode}
                uiFontScale={data.uiFontScale}
                sortable={selectedPeerReachable}
                onOpen={(wsId, appId) => workspaceAppsSelectionStore.openApp(wsId, appId, peer.peerId)}
                onClose={(appId) => { void stopSidebarWorkspaceApp(appId, app.title, peer.peerId); }}
              />
            ),
          }));
          return (
            <SurfaceOwnerBlock
              key={session.viewerId}
              ownerId={session.viewerId}
              attachments={[]}
              extraAttachments={extraAttachments}
              compact={false}
              renderOwner={renderOwner}
              renderAttachment={() => null}
            />
          );
        })}
        activeTabId={data.activeTabIds[workspaceId] ?? null}
        sortedTabs={sessionTabs}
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
        compact={false}
        sidebarActionText={data.sidebarActionText}
        orchestrators={data.orchestrators}
        onBeforeOpenPlan={activate}
        onActivateTab={activateTab}
        onCloseTab={closeTab}
        onRenameTab={renameTab}
        newSessionDisabled={data.newSessionDisabled}
        onRenameTeam={actions.renameTeam}
        onRenamePlan={actions.renamePlan}
        onAddTeamMember={actions.addTeamMember}
        closingTeamIds={data.closingTeamIds}
        onCloseTeam={closeTeam}
        onOpenSentinelJob={openSentinelJob}
      /></GeneralListContext.Provider>
      {selectedPeerId && selectedPeerReachable && selectedPeerGeneralApps && (
        <ScopedAppsSidebarSection
          scope={{ kind: "general" }}
          workspaceId={selectedPeerGeneralWorkspaceId}
          peerId={selectedPeerId}
          sectionLabel="Apps"
          active={selectedPeerGeneralApps.active}
          saved={EMPTY_SAVED_APPS}
          allActive={selectedPeerApps.active}
          touchMode={data.touchMode}
          testId="general-apps-section"
          onOpenApp={(wsId, appId) => {
            const surfaceTabId = surfaceTabIdFromAppId(appId);
            if (surfaceTabId) {
              activateTab(surfaceFocusTabId(surfaceTabId, selectedPeerId));
              return;
            }
            workspaceAppsSelectionStore.openApp(wsId, appId, selectedPeerId);
          }}
        />
      )}
      <div hidden={typeof machineFilter === "object"}><GeneralInventory
        folded
        onShowServices={onOpenServices}
        generalWorkspaceId={workspaceId}
        onShowAllJobs={() => onOpenJobs?.(workspaceId, undefined, "machine")}
        workspaces={workspaces}
        teams={data.teams}
        tabs={data.tabs}
        touchMode={data.touchMode}
        rowState={inventoryRowState}
        onCloseTab={actions.closeTab}
        onRenameTab={actions.renameTab}
        onNavigate={actions.activateTab}
      /></div>
      {selectedPeer && <RemoteGeneralInventory
        key={selectedPeer.peerId}
        folded
        peerId={selectedPeer.peerId}
        name={selectedPeer.name}
        online={selectedPeerReachable}
        generalWorkspaceId={selectedPeerGeneralWorkspaceId}
        workspaces={workspaces}
        teams={data.teams}
        tabs={data.tabs}
        touchMode={data.touchMode}
        onCloseTab={actions.closeTab}
        onRenameTab={actions.renameTab}
        onNavigate={actions.activateTab}
      />}
      </div>
    </section>
  );
}
