import type { PlanView as Plan } from "./planProjection";
import type { Tab, Workspace } from "../../lib/types";
import type { PlanIndexEntry } from "./plansApi";
import { assignedTaskIdsForTab } from "./planOpenFocus";
import { canvasFocusStore, type CanvasWorkspaceTarget, type PlanTargetJump } from "./canvasFocusStore";
import type { RemoteTeamPlanTarget } from "./remoteTeamPlanModel";
import { t, tp } from "../../i18n";


export function workspaceTabIds(workspace: Workspace, tabs: Record<string, Tab>): Set<string> {
  return new Set(workspace.tabs.filter((tabId) => tabs[tabId]?.hidden !== true));
}

// Cumulative workspace view: the root's own plans plus nested project roots.
// Deduped by canonical plan id and ordered deterministically across reloads.
export function deriveWorkspacePlanEntries(
  index: PlanIndexEntry[],
  workspace: Workspace,
  _tabs: Record<string, Tab>,
): PlanIndexEntry[] {
  const canonical = new Map<string, PlanIndexEntry>();
  for (const entry of index) {
    if (entry.status !== "active") continue;
    if (!planBelongsToWorkspacePath(entry, workspace) || !hasWorkspacePlanContent(entry)) continue;
    const prev = canonical.get(entry.plan_id);
    if (!prev || isFresherEntry(entry, prev)) canonical.set(entry.plan_id, entry);
  }
  return [...canonical.values()].sort(compareWorkspacePlanEntries);
}

function isFresherEntry(a: PlanIndexEntry, b: PlanIndexEntry): boolean {
  if (a.updated_at !== b.updated_at) return a.updated_at > b.updated_at;
  return normalizePath(a.file_path) < normalizePath(b.file_path);
}

function compareWorkspacePlanEntries(a: PlanIndexEntry, b: PlanIndexEntry): number {
  if (a.updated_at !== b.updated_at) return b.updated_at - a.updated_at;
  return a.plan_id < b.plan_id ? -1 : a.plan_id > b.plan_id ? 1 : 0;
}

function planBelongsToWorkspacePath(entry: PlanIndexEntry, workspace: Workspace): boolean {
  if (!workspace.cwd) return false;
  const canonicalProjectPath = entry.canonical_project_path?.trim();
  if (canonicalProjectPath) {
    return projectPathBelongsToWorkspace(canonicalProjectPath, workspace.cwd);
  }
  return false;
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\/\/\?\//, "").replace(/\/+$/, "");
}

function comparablePath(path: string): string {
  const normalized = normalizePath(path);
  return /^[a-z]:\//i.test(normalized) ? normalized.toLowerCase() : normalized;
}

function projectPathBelongsToWorkspace(projectPath: string, workspacePath: string): boolean {
  const project = comparablePath(projectPath);
  const root = comparablePath(workspacePath);
  return project === root || project.startsWith(`${root}/`);
}

function hasWorkspacePlanContent(entry: PlanIndexEntry): boolean {
  return (entry.task_count ?? 0) > 0
    || (entry.section_count ?? 0) > 0
    || (entry.element_count ?? 0) > 0
    || (entry.loop_count ?? 0) > 0
    || entry.has_goal === true
    || entry.assigned_tab_ids.length > 0;
}

export function workspacePlanEntryKind(_entries: PlanIndexEntry[]): string {
  return "Plan";
}

export function workspacePlanEntryLabel(_entries: PlanIndexEntry[]): string {
  return t("Plan");
}

export function workspacePlanEntryTitle(entries: PlanIndexEntry[]): string {
  if (entries.length === 0) return t("Open workspace plan");
  if (entries.length === 1) {
    const title = entries[0].title.trim();
    return title ? t("Open plan: {title}", { title }) : t("Open workspace plan");
  }
  const lead = entries[0]?.title.trim() || t("Untitled plan");
  const rest = entries.length - 1;
  return tp("Open {lead} (+{count} more plan)", "Open {lead} (+{count} more plans)", rest, { lead });
}

// Freshest plan's name — the row's primary content, not just a tooltip.
export function workspacePlanEntryPrimaryTitle(entries: PlanIndexEntry[]): string {
  return entries[0]?.title.trim() || t("Untitled plan");
}

export function workspacePlanEntryHint(entries: PlanIndexEntry[]): string | null {
  const e = entries[0];
  if (!e) return null;
  const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
  const openTasks = typeof e.open_task_count === "number" ? e.open_task_count : (e.task_count ?? 0);
  if (openTasks > 0) return count(openTasks, "task");
  if ((e.section_count ?? 0) > 0) return count(e.section_count as number, "section");
  if ((e.element_count ?? 0) > 0) return count(e.element_count as number, "item");
  return null;
}

export function workspacePlanEntryExtraCount(entries: PlanIndexEntry[]): number {
  return Math.max(0, entries.length - 1);
}

/** The team view replaces any focus canvas, which would otherwise cover it. */
export function openWorkspacePlanCanvas(target?: CanvasWorkspaceTarget): void {
  if (target?.planId) canvasFocusStore.clearPulse(target.planId);
  canvasFocusStore.close();
  canvasFocusStore.resetWorkspaceDismissed();
  canvasFocusStore.openWorkspace(target ?? undefined);
}

export interface TeamPlanCanvasTarget {
  teamId: string;
  managerTabId: string | null;
  planId?: string;
  jump?: CanvasWorkspaceTarget["jump"];
}

export function openTeamPlanCanvas(target: TeamPlanCanvasTarget): void {
  openWorkspacePlanCanvas({
    teamId: target.teamId,
    managerTabId: target.managerTabId,
    focusTabId: target.managerTabId ?? undefined,
    planId: target.planId,
    jump: target.jump,
  });
}

export interface RemoteTeamEffortNavigationInput {
  peerId: string;
  teamId: string;
  name: string;
  planId?: string;
  jump?: PlanTargetJump;
}

export type RemoteTeamEffortAction =
  | { kind: "canvas"; target: CanvasWorkspaceTarget & { remoteTeam: RemoteTeamPlanTarget } }
  | { kind: "drawer"; target: { remoteTeam: RemoteTeamPlanTarget; planId: string } };

/** Decides whether a remote Team effort action opens the Plan canvas/Mission Control or the task-status drawer. */
export function resolveRemoteTeamEffortAction(
  input: RemoteTeamEffortNavigationInput,
): RemoteTeamEffortAction {
  const remoteTeam: RemoteTeamPlanTarget = {
    peerId: input.peerId,
    teamId: input.teamId,
    name: input.name,
  };
  if (input.jump) {
    return {
      kind: "canvas",
      target: { remoteTeam, planId: input.planId, jump: input.jump },
    };
  }
  return {
    kind: "drawer",
    target: { remoteTeam, planId: input.planId ?? "" },
  };
}

/** Preserves view-level jumps (e.g. Board) even if the Team's active plan rotated; drops task jumps for a different plan. */
export function resolveRemotePlanCanvasJump(
  requestedPlanId: string | undefined,
  activePlanId: string | null,
  jump: PlanTargetJump | undefined,
): PlanTargetJump | undefined {
  if (!jump) return undefined;
  if (jump.view === "task" && requestedPlanId && requestedPlanId !== activePlanId) return undefined;
  return jump;
}

export interface WorkspaceCanvasVisibilityInput {
  initialReady: boolean;
  mainView: string;
  pluginViewOpen: boolean;
  hasActiveWorkspace: boolean;
  hasActiveTab: boolean;
  workspaceCanvasOpen: boolean;
  workspaceCanvasDismissed: boolean;
  workspaceTarget: CanvasWorkspaceTarget | null;
}

export interface WorkspaceCanvasVisibility {
  inline: boolean;
  overlay: boolean;
  visible: boolean;
}

/** Resolves inline vs overlay workspace canvas visibility; remote Team canvases mount over remote tabs without requiring a local workspace. */
export function resolveWorkspaceCanvasVisibility(
  input: WorkspaceCanvasVisibilityInput,
): WorkspaceCanvasVisibility {
  const workspaceSurfaceReady = input.mainView === "workspace" && !input.pluginViewOpen;
  const remoteTeamCanvas = Boolean(input.workspaceTarget?.remoteTeam);
  const inline =
    !remoteTeamCanvas &&
    input.initialReady &&
    workspaceSurfaceReady &&
    input.hasActiveWorkspace &&
    !input.hasActiveTab &&
    !input.workspaceCanvasDismissed;
  const overlay =
    input.workspaceCanvasOpen &&
    workspaceSurfaceReady &&
    (remoteTeamCanvas || (input.hasActiveTab && input.hasActiveWorkspace));
  return { inline, overlay, visible: inline || overlay };
}

/** Workspace whose cwd owns this plan's canonical project, or null when unknown. */
export function findPlanOwnerWorkspace(
  planId: string,
  index: readonly PlanIndexEntry[],
  workspaces: readonly Workspace[],
  canonicalProjectPath?: string,
): { workspace: Workspace; entry?: PlanIndexEntry } | null {
  const entry = index.find((e) => e.plan_id === planId);
  const authoritativePath = canonicalProjectPath?.trim();
  if (!entry && !authoritativePath) return null;
  let best: { workspace: Workspace; entry?: PlanIndexEntry } | null = null;
  let bestLen = -1;
  for (const workspace of workspaces) {
    const belongs = authoritativePath
      ? workspace.cwd != null && projectPathBelongsToWorkspace(authoritativePath, workspace.cwd)
      : entry != null && planBelongsToWorkspacePath(entry, workspace);
    if (!belongs) continue;
    const len = workspace.cwd ? normalizePath(workspace.cwd).length : 0;
    if (len > bestLen) {
      best = { workspace, entry };
      bestLen = len;
    }
  }
  return best;
}

export function resolveWorkspaceFocusNodeIds(
  mode: "workspace" | "focus",
  target: CanvasWorkspaceTarget | null | undefined,
  plans: readonly Plan[],
): string[] {
  if (mode !== "workspace" || !target) return [];
  if (target.jump?.view === "task") return [target.jump.taskId];
  if (target.focusTabId) {
    const taskIds = assignedTaskIdsForTab(plans, target.focusTabId);
    if (taskIds.length) return taskIds;
  }
  if (target.planId) return [target.planId];
  return [];
}

export function canvasFitContextKey(
  mode: string,
  focusTabId: string | null | undefined,
  workspaceTarget: CanvasWorkspaceTarget | null | undefined,
): string {
  const ws = workspaceTarget;
  const jumpTaskId = ws?.jump?.view === "task" ? ws.jump.taskId : "";
  return `${mode}:${focusTabId ?? ""}:${ws?.focusTabId ?? ""}:${ws?.planId ?? ""}:${jumpTaskId}`;
}
