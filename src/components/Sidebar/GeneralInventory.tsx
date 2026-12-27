import { useId, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { Tab, Team, Workspace } from "../../lib/types";
import { AppWindow, Circle, Clock3, Server, SquareTerminal } from "lucide-react";
import { SidebarCronRow, SidebarResourceRow } from "./SidebarResourceRow";
import { DropdownMenu } from "../shared/DropdownMenu";
import { RowMenuButton } from "../shared/RowMenuButton";
import { SidebarShellRow, type SidebarOwnerTabRowProps } from "./SidebarShellRow";
import { surfaceAttachmentsByOwner } from "./surfaceAttachmentModel";
import { generalInventorySections, generalWorkspaceJobs, peerInventorySections, projectUtilityShells } from "../General/generalOverviewModel";
import { requestOpenJob } from "../Jobs/openJobEvent";
import { usePeerJobs } from "../Jobs/usePeerJobs";
import { ServiceDrawer, type DrawerState } from "../MeshPanel/ServiceDrawer";
import { useMeshData, type MeshDataResult } from "../MeshPanel/useMeshData";
import { SidebarSectionHeader } from "./SidebarSectionHeader";
import { groupAttention, type GroupAttention } from "./tabAttention";
import { tabActivity } from "../../lib/tabActivity";
import { inventoryGroupVisibility } from "./generalInventoryModel";
import { useGeneralJobs } from "./useGeneralJobs";
import { isJobRunning, jobStateLabel, mergedJobId, type MergedJob } from "../Jobs/jobsModel";
import { openTabJob } from "../Jobs/useTabJobs";
import {
  filterAppsByScope,
  scopeAgentTabIds,
  useAllApps,
  type ActiveAppInstance,
  type SavedWorkspaceApp,
} from "../../lib/workspaceApps";
import { ScopedAppsSidebarSection } from "../Apps/WorkspaceAppsSidebarList";
import { t } from "../../i18n";

const STORAGE_KEY = "codeterm.sidebar.general-disclosures";
type GroupName = "Jobs" | "Services" | "Utility shells";
const EMPTY_ACTIVE_APPS: readonly ActiveAppInstance[] = [];
const EMPTY_SAVED_APPS: readonly SavedWorkspaceApp[] = [];

function readExpanded(name: GroupName): boolean {
  try { return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}")[name] === true; }
  catch { return false; }
}

const SELECTED_TILE_KEY = "codeterm.sidebar.general-selected-tile";
const LEGACY_TILE_KEYS = [
  ["apps", "codeterm.sidebar.general-apps-open"],
  ["jobs", "codeterm.sidebar.general-jobs-open"],
  ["services", "codeterm.sidebar.general-services-open"],
  ["utilities", "codeterm.sidebar.general-inventory-open"],
] as const;
type InventoryTile = typeof LEGACY_TILE_KEYS[number][0];

function readSelectedTile(): InventoryTile | null {
  try {
    const saved = localStorage.getItem(SELECTED_TILE_KEY);
    return LEGACY_TILE_KEYS.find(([tile, legacyKey]) =>
      saved === null ? localStorage.getItem(legacyKey) === "true" : tile === saved,
    )?.[0] ?? null;
  } catch {
    return null;
  }
}

function InventoryGroup({ name, count, working = 0, attention, children, touchMode, onShowAll }: { onShowAll?: () => void; name: GroupName; count: number; working?: number; attention?: GroupAttention | null; children: ReactNode; touchMode: boolean }) {
  const [expanded, setExpanded] = useState(() => readExpanded(name));
  const id = useId();
  const { visible, open, showAll } = inventoryGroupVisibility(count, expanded, !!onShowAll);
  if (!visible) return null;
  return <section aria-label={name} className="sidebar-team-section min-w-0">
    <SidebarSectionHeader kind={name === "Utility shells" ? "utilities" : name === "Jobs" ? "jobs" : "services"} count={count} working={working} attention={attention} expanded={open} aria-controls={id} touchMode={touchMode}
      onClick={() => {
        const next = !expanded;
        setExpanded(next);
        try {
          const states = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");
          localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...states, [name]: next }));
        } catch { /* Storage can be unavailable in a private viewer. */ }
      }} />
    <ul id={id} aria-label={name} hidden={!open} className="sidebar-team-member-list min-w-0">{children}{showAll && onShowAll && <li className="sidebar-team-cron-row"><button type="button" className="sidebar-show-all-link" aria-label="Show all jobs" onClick={onShowAll}>Show all</button></li>}</ul>
  </section>;
}

export interface GeneralInventoryProps {
  generalWorkspaceId: string;
  onShowAllJobs?: () => void;
  workspaces: readonly Workspace[];
  teams: readonly Team[];
  tabs: Record<string, Tab>;
  onNavigate: (workspaceId: string, tabId: string) => void;
  touchMode?: boolean;
  onCloseTab: (workspaceId: string, tabId: string) => void;
  onRenameTab: (workspaceId: string, tabId: string, title: string) => void;
  rowState?: Pick<SidebarOwnerTabRowProps, "tabStatuses" | "tabAttentionByTab" | "planIndex" | "closingTabIds" | "appearingTabIds" | "orchestrators" | "uiFontScale">;
  /** Under the General agent: apps as chips, then Jobs, Services and Utilities as small tiles. */
  folded?: boolean;
  /** Opens the machine's services in the main area. */
  onShowServices?: () => void;
  /** A paired machine's General: its own jobs and services, read over the mesh. */
  peer?: { peerId: string; name: string };
}

export interface GeneralInventoryAppsProp {
  active: readonly ActiveAppInstance[];
  saved: readonly SavedWorkspaceApp[];
  allActive?: readonly ActiveAppInstance[];
}

export function GeneralInventorySections({ generalWorkspaceId, onShowAllJobs, workspaces, teams, tabs, onNavigate, touchMode = false, onCloseTab, onRenameTab, rowState, inventory, jobs, apps, folded = false, onShowServices: _onShowServices, peer, onOpenJob = openTabJob, onJobsChanged = () => {} }: GeneralInventoryProps & {
  inventory: MeshDataResult;
  jobs: readonly MergedJob[];
  apps?: GeneralInventoryAppsProp;
  jobsFailed?: boolean;
  onOpenJob?: (job: MergedJob) => void;
  onJobsChanged?: () => void;
}) {
  const [drawer, setDrawer] = useState<DrawerState>(null);
  const [selectedTile, setSelectedTile] = useState(readSelectedTile);
  const toggleTile = (tile: InventoryTile) => {
    const next = selectedTile === tile ? null : tile;
    setSelectedTile(next);
    try { localStorage.setItem(SELECTED_TILE_KEY, next ?? ""); }
    catch { /* Storage can be unavailable in a private viewer. */ }
  };
  const appCount = apps?.active.length ?? 0;
  const foldId = useId();
  const snapshot = { resources: inventory.services, loading: inventory.loading, error: inventory.error };
  const sections = peer ? peerInventorySections(snapshot, peer.peerId, peer.name) : generalInventorySections(snapshot, inventory.thisMachine.name);
  // Another machine's shells are its own tabs; this list only knows this machine's.
  const shells = peer ? [] : projectUtilityShells(workspaces, tabs, teams, generalWorkspaceId);
  const localJobs = generalWorkspaceJobs(jobs, generalWorkspaceId);
  const attachmentsByOwner = surfaceAttachmentsByOwner(Object.values(tabs));
  const resourceRows = (rows: typeof sections.services.rows) => rows.map((row) => <li key={row.resourceKey}>
    <SidebarResourceRow name={row.resource.name} state={row.stateLabel}
      accessibleName={`Open ${row.resource.name}, machine ${row.machineName}`}
      title={`${row.machineName} · ${row.stateLabel} · ${row.freshness}${row.schedule ? ` · ${row.schedule}` : ""}`}
      icon={row.schedule ? <Clock3 size={11} aria-hidden="true" /> : <Circle size={7} fill="currentColor" aria-hidden="true" />}
      onOpen={() => setDrawer({ kind: "service", id: row.resource.id, sourcePeerId: row.resource.source_peer_id ?? row.resource.source_peer })} />
  </li>);
  const liveTabIds = useMemo(() => new Set(Object.keys(tabs)), [tabs]);
  const generalAgentTabIds = scopeAgentTabIds({ kind: "general" }, tabs);
  const appsSection = <>
    <ScopedAppsSidebarSection
      scope={{ kind: "general" }}
      workspaceId={generalWorkspaceId}
      sectionLabel="Apps"
      active={apps?.active ?? EMPTY_ACTIVE_APPS}
      saved={apps?.saved ?? EMPTY_SAVED_APPS}
      allActive={apps?.allActive ?? apps?.active ?? EMPTY_ACTIVE_APPS}
      scopeTabIds={generalAgentTabIds}
      liveTabIds={liveTabIds}
      touchMode={touchMode}
      testId="general-apps-section"
    />
  </>;
  const shellRows = <>
      {shells.map((shell, index) => <li key={shell.tab.id}>
        <SidebarShellRow tab={shell.tab} index={index} tabs={tabs}
          attachments={attachmentsByOwner.get(shell.tab.id) ?? []}
          planIndex={rowState?.planIndex ?? []}
          closingTabIds={rowState?.closingTabIds ?? new Set()} appearingTabIds={rowState?.appearingTabIds ?? new Set()}
          compact={false} sortable={false} group="team" groupKey={shell.tab.team_id ?? shell.workspace.id} pinnedIds={[]}
          workspaceId={shell.workspace.id} activeTabId={null} isActiveVisual={false} workspaceCanvasActive={false}
          tabStatuses={rowState?.tabStatuses ?? {}} tabAttentionByTab={rowState?.tabAttentionByTab}
          orchestrators={rowState?.orchestrators ?? []} touchMode={touchMode} uiFontScale={rowState?.uiFontScale}
          onActivateTab={(tabId) => {
            const workspace = workspaces.find((entry) => entry.tabs.includes(tabId));
            if (workspace) onNavigate(workspace.id, tabId);
          }}
          onCloseTab={(tabId) => onCloseTab(shell.workspace.id, tabId)}
          onRenameTab={(tabId, title) => onRenameTab(shell.workspace.id, tabId, title)} />
      </li>)}
  </>;
  const jobRows = <>
      {localJobs.map((job) => <li key={`${job.kind}:${mergedJobId(job)}`}>
        {peer && job.kind === "cron" ? <SidebarResourceRow name={job.title} state={jobStateLabel(job.state)} icon={<Clock3 size={11} aria-hidden="true" />}
            accessibleName={`Open job ${job.title} on ${peer.name}`}
            onOpen={() => requestOpenJob({ workspaceId: generalWorkspaceId, target: { teamId: null, cronId: job.cron.id }, peerId: peer.peerId, peerName: peer.name })} />
          : job.kind === "cron" ? <SidebarCronRow job={job.cron} tabs={tabs} onDeleted={onJobsChanged} />
          : <SidebarResourceRow name={job.title} state={jobStateLabel(job.state)} icon={<Clock3 size={11} aria-hidden="true" />}
            accessibleName={`Open job ${job.title}`} onOpen={() => onOpenJob(job)}
            actions={<DropdownMenu className="sidebar-team-cron-menu" menuLabel="Job actions"
              items={[{ label: t("System job cannot be changed"), disabled: true, title: t("System job cannot be changed") }]}
              trigger={<RowMenuButton label={t("Job actions for {title}", { title: job.title })} title="Job actions" />} />} />}
      </li>)}
  </>;
  const groups = <>
    {appsSection}
    <InventoryGroup name="Jobs" count={localJobs.length} working={localJobs.filter(isJobRunning).length} touchMode={touchMode} onShowAll={onShowAllJobs}>
      {jobRows}
    </InventoryGroup>
    <InventoryGroup name="Services" count={sections.services.rows.length} working={sections.services.rows.filter(row => row.state === "running").length} touchMode={touchMode}>{resourceRows(sections.services.rows)}</InventoryGroup>
    <InventoryGroup name="Utility shells" count={shells.length} working={shells.filter(shell => tabActivity(shell.tab, rowState?.tabStatuses[shell.tab.id]).active).length}
      attention={groupAttention(shells.map((shell) => shell.tab.id), rowState?.tabAttentionByTab ?? {})} touchMode={touchMode}>
      {shellRows}
    </InventoryGroup>
  </>;
  const tiles = ([
    { key: "apps", label: t("Apps"), icon: <AppWindow size={12} aria-hidden="true" />, count: appCount, testId: "general-tile-apps" },
    { key: "jobs", label: t("Jobs"), icon: <Clock3 size={12} aria-hidden="true" />, count: localJobs.length, testId: "general-tile-jobs" },
    { key: "services", label: t("Services"), icon: <Server size={12} aria-hidden="true" />, count: sections.services.rows.length, testId: "general-tile-services" },
    { key: "utilities", label: t("Utilities"), icon: <SquareTerminal size={12} aria-hidden="true" />, count: shells.length, testId: "general-inventory-fold" },
  ] as const).filter((tile) => tile.count > 0);
  return <div className="min-w-0">
    {folded ? <div className="sidebar-general-fold min-w-0">
      {tiles.length > 0 && <div className="sidebar-general-tiles" role="group" aria-label={peer?.name ?? t("This machine")}>
        {tiles.map((tile) => <button key={tile.key} type="button" data-testid={tile.testId} className="sidebar-general-tile"
          aria-expanded={selectedTile === tile.key} aria-controls={`${foldId}-${tile.key}`} onClick={() => toggleTile(tile.key)}
          title={`${tile.label}: ${tile.count}`} aria-label={`${tile.label}, ${tile.count}`}>{tile.icon}<span className="sidebar-general-tile__count">{tile.count}</span></button>)}
      </div>}
      <div id={`${foldId}-apps`} className="sidebar-general-apps" hidden={selectedTile !== "apps"}>{appsSection}</div>
      <ul id={`${foldId}-jobs`} aria-label="Jobs" hidden={selectedTile !== "jobs"} className="sidebar-team-member-list min-w-0">{jobRows}</ul>
      <ul id={`${foldId}-services`} aria-label="Services" hidden={selectedTile !== "services"} className="sidebar-team-member-list min-w-0">{resourceRows(sections.services.rows)}</ul>
      <ul id={`${foldId}-utilities`} aria-label="Utility shells" hidden={selectedTile !== "utilities"} className="sidebar-team-member-list min-w-0">{shellRows}</ul>
    </div> : groups}
    {drawer && createPortal(<div className="[&_[role=dialog]]:max-w-[calc(100vw-2rem)]"><ServiceDrawer state={drawer} services={inventory.services} peers={inventory.peers} thisMachineName={inventory.thisMachine.name} thisMachineIp={inventory.thisMachine.ip} onClose={() => setDrawer(null)} onActionDone={inventory.refresh} /></div>, document.body)}
  </div>;
}

export function GeneralInventory(props: GeneralInventoryProps) {
  const inventory = useMeshData(0);
  const { jobs, failed, refresh } = useGeneralJobs(props.workspaces, props.generalWorkspaceId);
  const allApps = useAllApps();
  const generalApps = filterAppsByScope(allApps.active, allApps.saved, { kind: "general" });
  return <GeneralInventorySections {...props} inventory={inventory} jobs={jobs} apps={{ active: generalApps.active, saved: generalApps.saved, allActive: allApps.active }} jobsFailed={failed} onJobsChanged={refresh} />;
}

/** The same tiles for a paired machine: its General's scheduled jobs (each opens on that machine) and its services. */
export function RemoteGeneralInventory({ peerId, name, online, ...props }: GeneralInventoryProps & { peerId: string; name: string; online: boolean }) {
  const inventory = useMeshData(0);
  const remote = usePeerJobs(peerId, online);
  // Only scheduled jobs: they are the ones another machine can open from here.
  const jobs = useMemo(() => (remote.data?.jobs ?? []).filter((job) => job.kind === "cron"), [remote.data]);
  const peer = useMemo(() => ({ peerId, name }), [peerId, name]);
  // Without an open General session the sidebar has no id for that machine's General; its own snapshot does.
  const generalWorkspaceId = props.generalWorkspaceId || remote.data?.workspaces.find((workspace) => workspace.protected)?.id || "";
  return <GeneralInventorySections {...props} generalWorkspaceId={generalWorkspaceId} peer={peer} inventory={inventory} jobs={jobs} jobsFailed={remote.failed} onJobsChanged={remote.refresh} />;
}
