import { useId, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { Tab, Team, Workspace } from "../../lib/types";
import { AppWindow, Circle, Clock3, Server, SquareTerminal } from "lucide-react";
import { SidebarCronRow, SidebarResourceRow } from "./SidebarResourceRow";
import { DropdownMenu } from "../shared/DropdownMenu";
import { RowMenuButton } from "../shared/RowMenuButton";
import { SidebarShellRow, type SidebarOwnerTabRowProps } from "./SidebarShellRow";
import { surfaceAttachmentsByOwner } from "./surfaceAttachmentModel";
import { generalInventorySections, generalWorkspaceJobs, projectUtilityShells } from "../General/generalOverviewModel";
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

const STORAGE_KEY = "codeterm.sidebar.general-disclosures";
type GroupName = "Jobs" | "Services" | "Utility shells";
const EMPTY_ACTIVE_APPS: readonly ActiveAppInstance[] = [];
const EMPTY_SAVED_APPS: readonly SavedWorkspaceApp[] = [];

function readExpanded(name: GroupName): boolean {
  try { return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}")[name] === true; }
  catch { return false; }
}

const FOLD_KEY = "codeterm.sidebar.general-inventory-open";

function readFoldOpen(): boolean {
  try { return localStorage.getItem(FOLD_KEY) === "true"; }
  catch { return false; }
}

const APPS_KEY = "codeterm.sidebar.general-apps-open";
const JOBS_KEY = "codeterm.sidebar.general-jobs-open";
const SERVICES_KEY = "codeterm.sidebar.general-services-open";

function readOpen(key: string): boolean {
  try { return localStorage.getItem(key) === "true"; }
  catch { return false; }
}

function writeOpen(key: string, open: boolean) {
  try { localStorage.setItem(key, String(open)); }
  catch { /* Storage can be unavailable in a private viewer. */ }
}

function writeFoldOpen(open: boolean) {
  try { localStorage.setItem(FOLD_KEY, String(open)); }
  catch { /* Storage can be unavailable in a private viewer. */ }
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
}

export interface GeneralInventoryAppsProp {
  active: readonly ActiveAppInstance[];
  saved: readonly SavedWorkspaceApp[];
  allActive?: readonly ActiveAppInstance[];
}

export function GeneralInventorySections({ generalWorkspaceId, onShowAllJobs, workspaces, teams, tabs, onNavigate, touchMode = false, onCloseTab, onRenameTab, rowState, inventory, jobs, apps, folded = false, onShowServices: _onShowServices, onOpenJob = openTabJob, onJobsChanged = () => {} }: GeneralInventoryProps & {
  inventory: MeshDataResult;
  jobs: readonly MergedJob[];
  apps?: GeneralInventoryAppsProp;
  jobsFailed?: boolean;
  onOpenJob?: (job: MergedJob) => void;
  onJobsChanged?: () => void;
}) {
  const [drawer, setDrawer] = useState<DrawerState>(null);
  const [foldOpen, setFoldOpen] = useState(readFoldOpen);
  const [appsOpen, setAppsOpen] = useState(() => readOpen(APPS_KEY));
  const [jobsOpen, setJobsOpen] = useState(() => readOpen(JOBS_KEY));
  const [servicesOpen, setServicesOpen] = useState(() => readOpen(SERVICES_KEY));
  const appCount = apps?.active.length ?? 0;
  const foldId = useId();
  const sections = generalInventorySections({ resources: inventory.services, loading: inventory.loading, error: inventory.error }, inventory.thisMachine.name);
  const shells = projectUtilityShells(workspaces, tabs, teams, generalWorkspaceId);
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
        {job.kind === "cron" ? <SidebarCronRow job={job.cron} tabs={tabs} onDeleted={onJobsChanged} />
          : <SidebarResourceRow name={job.title} state={jobStateLabel(job.state)} icon={<Clock3 size={11} aria-hidden="true" />}
            accessibleName={`Open job ${job.title}`} onOpen={() => onOpenJob(job)}
            actions={<DropdownMenu className="sidebar-team-cron-menu" menuLabel="Job actions"
              items={[{ label: "System job cannot be changed", disabled: true, title: "System job cannot be changed" }]}
              trigger={<RowMenuButton label={`Job actions for ${job.title}`} title="Job actions" />} />} />}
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
  // Folded under the General agent, the machine's inventory is a row of small toggle tiles. Each opens its own rows
  // right below, in place (apps as chips, jobs, services, utility shells); nothing switches the main view.
  const tiles = [
    { key: "apps", label: "Apps", icon: <AppWindow size={12} aria-hidden="true" />, count: appCount, open: appsOpen, toggle: () => setAppsOpen((open) => { writeOpen(APPS_KEY, !open); return !open; }), testId: "general-tile-apps" },
    { key: "jobs", label: "Jobs", icon: <Clock3 size={12} aria-hidden="true" />, count: localJobs.length, open: jobsOpen, toggle: () => setJobsOpen((open) => { writeOpen(JOBS_KEY, !open); return !open; }), testId: "general-tile-jobs" },
    { key: "services", label: "Services", icon: <Server size={12} aria-hidden="true" />, count: sections.services.rows.length, open: servicesOpen, toggle: () => setServicesOpen((open) => { writeOpen(SERVICES_KEY, !open); return !open; }), testId: "general-tile-services" },
    { key: "utilities", label: "Utilities", icon: <SquareTerminal size={12} aria-hidden="true" />, count: shells.length, open: foldOpen, toggle: () => setFoldOpen((open) => { writeFoldOpen(!open); return !open; }), testId: "general-inventory-fold" },
  ].filter((tile) => tile.count > 0);
  return <div className="min-w-0">
    {folded ? <div className="sidebar-general-fold min-w-0">
      {tiles.length > 0 && <div className="sidebar-general-tiles" role="group" aria-label="This machine">
        {tiles.map((tile) => <button key={tile.key} type="button" data-testid={tile.testId} className="sidebar-general-tile"
          aria-expanded={tile.open} aria-controls={`${foldId}-${tile.key}`} onClick={tile.toggle}
          title={`${tile.label}: ${tile.count}`} aria-label={`${tile.label}, ${tile.count}`}>{tile.icon}<span className="sidebar-general-tile__count">{tile.count}</span></button>)}
      </div>}
      <div id={`${foldId}-apps`} className="sidebar-general-apps" hidden={!appsOpen}>{appsSection}</div>
      <ul id={`${foldId}-jobs`} aria-label="Jobs" hidden={!jobsOpen} className="sidebar-team-member-list min-w-0">{jobRows}</ul>
      <ul id={`${foldId}-services`} aria-label="Services" hidden={!servicesOpen} className="sidebar-team-member-list min-w-0">{resourceRows(sections.services.rows)}</ul>
      <ul id={`${foldId}-utilities`} aria-label="Utility shells" hidden={!foldOpen} className="sidebar-team-member-list min-w-0">{shellRows}</ul>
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
