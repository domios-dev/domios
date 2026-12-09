import type { EntityCardInfo, EntityCardState, EntityFact, EntityMember, EntityRef } from "@codeterm/chat-ui";
import type { PlanView as Plan } from "../../components/Canvas/planProjection";
import type { PlanIndexEntry } from "../../components/Canvas/plansApi";
import { effectiveTeamId, partitionTeamMembers } from "../../components/Sidebar/workspaceTeamModel";
import type { ActiveAppInstance, SavedWorkspaceApp } from "../workspaceAppsTypes";
import type { Tab, TabStatus, Team, Workspace } from "../types";
import { agentBlockInfo } from "./agentBlockState";

/** Everything an entity card reads; plain snapshots so the decisions stay pure. */
export interface EntitySnapshot {
  tabs: Readonly<Record<string, Tab>>;
  statuses?: Readonly<Record<string, TabStatus>>;
  teams: readonly Team[];
  workspaces: readonly Workspace[];
  plans: readonly Plan[];
  planIndex: readonly PlanIndexEntry[];
  plansLoaded: boolean;
  apps: { active: readonly ActiveAppInstance[]; saved: readonly SavedWorkspaceApp[]; loaded: boolean };
  providerName(agentType: string): string | null;
}

interface PlanFacts { id: string; title: string; status: Plan["status"]; teamId: string | null; goal: string | null; done: number; total: number; updatedAt: number }

const missing: EntityCardState = { kind: "missing" };
const loading: EntityCardState = { kind: "loading" };

function goalOf(plan: Plan | undefined): string | null {
  return plan?.goal?.vector?.trim() || plan?.goal?.vision?.trim() || null;
}

/** A loaded plan counts its own tasks; an index-only plan counts what the index reports. */
export function planFacts(id: string, snapshot: EntitySnapshot): PlanFacts | null {
  const plan = snapshot.plans.find((candidate) => candidate.id === id);
  const entry = snapshot.planIndex.find((candidate) => candidate.plan_id === id);
  if (!plan && !entry) return null;
  const tasks = plan?.tasks.filter((task) => task.status !== "cancelled");
  const total = tasks?.length ? tasks.length : entry?.task_count ?? tasks?.length ?? 0;
  const done = tasks?.length ? tasks.filter((task) => task.status === "done").length : Math.max(0, total - (entry?.open_task_count ?? total));
  return {
    id,
    title: entry?.title.trim() || plan?.title.trim() || id,
    status: (entry && (!plan || entry.updated_at > (plan.updated_at ?? 0)) ? entry.status : plan?.status) ?? "active",
    teamId: plan?.team_id ?? entry?.team_id ?? null,
    goal: goalOf(plan),
    done,
    total,
    updatedAt: Math.max(entry?.updated_at ?? 0, plan?.updated_at ?? 0),
  };
}

/** The Team's newest active plan, as the sidebar Team row shows it. */
export function teamPlan(teamId: string, snapshot: EntitySnapshot): PlanFacts | null {
  const ids = new Set([
    ...snapshot.plans.filter((plan) => plan.team_id === teamId).map((plan) => plan.id),
    ...snapshot.planIndex.filter((entry) => entry.team_id === teamId).map((entry) => entry.plan_id),
  ]);
  return [...ids].map((id) => planFacts(id, snapshot)).filter((plan): plan is PlanFacts => plan?.status === "active")
    .sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null;
}

/** Orchestrators and planners first, then Workers, then plain agents, as the Team row lists them. */
export function teamMembers(teamId: string, snapshot: EntitySnapshot): EntityMember[] {
  const members = Object.values(snapshot.tabs).filter((tab) => effectiveTeamId(tab) === teamId).map((tab, index) => ({ tab, index }));
  const { managers, workers, agents } = partitionTeamMembers(members);
  return [...managers, ...workers, ...agents].map(({ tab }) => ({
    ...agentBlockInfo(tab, snapshot.plans, snapshot.providerName, snapshot.statuses?.[tab.id]),
    providerId: tab.agent_type ?? null,
  }));
}

function workspaceName(id: string | null | undefined, snapshot: EntitySnapshot): string | null {
  return snapshot.workspaces.find((workspace) => workspace.id === id)?.name.trim() || null;
}

function teamTitle(team: Team, plan: PlanFacts | null): string {
  return plan?.title || team.name?.trim() || "Team";
}

function facts(...rows: Array<[string, string | null | undefined]>): EntityFact[] {
  return rows.flatMap(([label, value]) => (value?.trim() ? [{ label, value: value.trim() }] : []));
}

function ready(info: EntityCardInfo): EntityCardState {
  return { kind: "ready", info };
}

function teamState(ref: EntityRef, snapshot: EntitySnapshot): EntityCardState {
  if (ref.peer) return { kind: "unavailable", reason: `This Team runs on ${ref.peer}. Open it from that machine's workspace.` };
  const team = snapshot.teams.find((candidate) => candidate.id === ref.id);
  if (!team) return missing;
  const plan = teamPlan(team.id, snapshot);
  return ready({
    title: teamTitle(team, plan),
    goal: plan?.goal ?? null,
    state: team.lifecycle,
    members: teamMembers(team.id, snapshot),
    progress: plan ? { label: plan.title, done: plan.done, total: plan.total } : null,
    facts: facts(["Workspace", workspaceName(team.workspace_id, snapshot)], ["Plan", plan ? null : "None yet"]),
    board: plan !== null,
  });
}

function planState(ref: EntityRef, snapshot: EntitySnapshot): EntityCardState {
  const plan = planFacts(ref.id, snapshot);
  if (!plan) return snapshot.plansLoaded ? missing : loading;
  const team = plan.teamId ? snapshot.teams.find((candidate) => candidate.id === plan.teamId) : undefined;
  return ready({
    title: plan.title,
    goal: plan.goal,
    state: plan.status === "archived" ? "archived" : "active",
    members: [],
    progress: { label: "Tasks", done: plan.done, total: plan.total },
    facts: facts(["Team", team ? team.name?.trim() || "Team" : null], ["Workspace", workspaceName(team?.workspace_id, snapshot)]),
    board: true,
  });
}

function workspaceState(ref: EntityRef, snapshot: EntitySnapshot): EntityCardState {
  const workspace = snapshot.workspaces.find((candidate) => candidate.id === ref.id);
  if (!workspace) return missing;
  const teams = snapshot.teams.filter((team) => team.workspace_id === workspace.id).length;
  return ready({
    title: workspace.name.trim() || "Workspace",
    goal: null,
    state: "open",
    members: [],
    progress: null,
    facts: facts(
      ["Folder", workspace.cwd_missing ? "Folder missing" : workspace.cwd],
      ["Tabs", String(workspace.tabs.length)],
      ["Teams", teams ? String(teams) : null],
    ),
    board: false,
  });
}

/** An app id or slug; a running instance wins over its saved definition. */
export function findApp(id: string, apps: EntitySnapshot["apps"]): { active?: ActiveAppInstance; saved?: SavedWorkspaceApp } | null {
  const active = apps.active.find((app) => app.app_id === id) ?? apps.active.find((app) => app.slug === id);
  const saved = apps.saved.find((app) => app.id === id || app.slug === id) ?? (active?.slug ? apps.saved.find((app) => app.slug === active.slug) : undefined);
  return active || saved ? { active, saved } : null;
}

function appState(ref: EntityRef, snapshot: EntitySnapshot): EntityCardState {
  const found = findApp(ref.id, snapshot.apps);
  if (!found) return snapshot.apps.loaded ? missing : loading;
  const app = found.active ?? found.saved!;
  const scope = app.scope;
  const team = scope?.kind === "team" ? snapshot.teams.find((candidate) => candidate.id === scope.team_id) : undefined;
  return ready({
    title: app.title.trim() || ref.id,
    goal: app.description?.trim() || null,
    state: found.active ? "running" : "saved",
    members: [],
    progress: null,
    facts: facts(
      ["Team", team ? team.name?.trim() || "Team" : null],
      ["Workspace", workspaceName(found.active?.workspace_id ?? found.saved?.workspace_id, snapshot)],
      ["Driven by", found.active?.controller_tab_title],
    ),
    board: false,
  });
}

export function entityCardState(ref: EntityRef, snapshot: EntitySnapshot): EntityCardState {
  switch (ref.kind) {
    case "team": return teamState(ref, snapshot);
    case "plan": return planState(ref, snapshot);
    case "workspace": return workspaceState(ref, snapshot);
    case "app": return appState(ref, snapshot);
  }
}
