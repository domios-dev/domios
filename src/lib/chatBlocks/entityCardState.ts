import { entityMissingText, type EntityCardInfo, type EntityCardState, type EntityFact, type EntityMember, type EntityRef } from "@codeterm/chat-ui";
import type { PlanView as Plan } from "../../components/Canvas/planProjection";
import type { PlanIndexEntry } from "../../components/Canvas/plansApi";
import { effectiveTeamId, partitionTeamMembers } from "../../components/Sidebar/workspaceTeamModel";
import type { GeneralAvailability, PairedGeneral } from "../../store/multiplexer/pairedWorkspaceProjection";
import type { ActiveAppInstance, SavedWorkspaceApp } from "../workspaceAppsTypes";
import type { Tab, TabStatus, Team, Workspace } from "../types";
import { cleanMachineName } from "../machineIdentity";
import { matchingPeers, peerMentionTabs, type MentionPeerInventory } from "../mentionSources/peerTabs";
import { parseCompositeTabId } from "../remoteTabTransport";
import { agentBlockInfo } from "./agentBlockState";
import { t } from "../../i18n";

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

function teamTitle(team: Team, plan: PlanFacts | null): { title: string; askTitle?: string } {
  const named = plan?.title || team.name?.trim();
  // i18n-ignore: askTitle is sent to an agent and must stay English
  return named ? { title: named } : { title: t("Team"), askTitle: "Team" };
}

function facts(...rows: Array<[string, string | null | undefined]>): EntityFact[] {
  return rows.flatMap(([label, value]) => (value?.trim() ? [{ label, value: value.trim() }] : []));
}

function ready(info: EntityCardInfo): EntityCardState {
  return { kind: "ready", info };
}

/** A Team no longer live whose plans still name it was closed here; its newest plan carries its name. */
export function closedTeamName(teamId: string, snapshot: EntitySnapshot): string | null {
  if (snapshot.teams.some((team) => team.id === teamId)) return null;
  const ids = new Set([
    ...snapshot.plans.filter((plan) => plan.team_id === teamId || plan.closed_team_id === teamId).map((plan) => plan.id),
    ...snapshot.planIndex.filter((entry) => entry.team_id === teamId).map((entry) => entry.plan_id),
  ]);
  const newest = [...ids].map((id) => planFacts(id, snapshot)).filter((plan): plan is PlanFacts => plan !== null)
    .sort((a, b) => b.updatedAt - a.updatedAt)[0];
  return newest ? newest.title : null;
}

function teamState(ref: EntityRef, snapshot: EntitySnapshot): EntityCardState {
  const team = snapshot.teams.find((candidate) => candidate.id === ref.id);
  if (!team) {
    const closed = closedTeamName(ref.id, snapshot);
    return closed ? { kind: "missing", reason: `${closed} was closed.`, closed } : missing;
  }
  const plan = teamPlan(team.id, snapshot);
  return ready({
    ...teamTitle(team, plan),
    goal: plan?.goal ?? null,
    state: team.lifecycle,
    members: teamMembers(team.id, snapshot),
    progress: plan ? { label: plan.title, done: plan.done, total: plan.total } : null,
    facts: facts(["Workspace", workspaceName(team.workspace_id, snapshot)]),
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
    progress: { label: t("Tasks"), done: plan.done, total: plan.total },
    facts: facts(["Team", team ? team.name?.trim() || "Team" : null], ["Workspace", workspaceName(team?.workspace_id, snapshot)]),
    board: true,
  });
}

function workspaceState(ref: EntityRef, snapshot: EntitySnapshot): EntityCardState {
  const workspace = snapshot.workspaces.find((candidate) => candidate.id === ref.id);
  if (!workspace) return missing;
  const teams = snapshot.teams.filter((team) => team.workspace_id === workspace.id).length;
  const named = workspace.name.trim();
  return ready({
    title: named || t("Workspace"),
    // i18n-ignore: askTitle is sent to an agent and must stay English
    ...(named ? {} : { askTitle: "Workspace" }),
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

type FoundApp = { active?: ActiveAppInstance; saved?: SavedWorkspaceApp };

/** Where an app runs; a running instance and its saved definition share one. */
function appPlace(app: { workspace_id?: string | null; scope?: unknown }): string {
  return JSON.stringify([app.workspace_id ?? null, app.scope ?? null]);
}

/** An exact app id, else a slug only when one workspace and scope has it; a running instance wins over its saved definition. */
export function findApp(id: string, apps: EntitySnapshot["apps"]): FoundApp | "ambiguous" | null {
  const exactActive = apps.active.find((app) => app.app_id === id);
  const exactSaved = apps.saved.find((app) => app.id === id);
  if (exactActive || exactSaved) {
    const slug = exactActive?.slug ?? exactSaved?.slug;
    const place = appPlace(exactActive ?? exactSaved!);
    return {
      active: exactActive ?? apps.active.find((app) => app.slug === slug && appPlace(app) === place),
      saved: exactSaved ?? apps.saved.find((app) => app.slug === slug && appPlace(app) === place),
    };
  }
  const active = apps.active.filter((app) => app.slug === id);
  const saved = apps.saved.filter((app) => app.slug === id);
  const places = new Set([...active, ...saved].map(appPlace));
  if (places.size > 1) return "ambiguous";
  return active.length || saved.length ? { active: active[0], saved: saved[0] } : null;
}

function appState(ref: EntityRef, snapshot: EntitySnapshot): EntityCardState {
  const found = findApp(ref.id, snapshot.apps);
  if (found === "ambiguous") return { kind: "unavailable", reason: `More than one app is called ${ref.id}. Post its app id instead.` };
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

/** This machine's entity; a marker naming another machine resolves through `peerEntityCardState`. */
export function entityCardState(ref: EntityRef, snapshot: EntitySnapshot): EntityCardState {
  if (ref.peer) return { kind: "unavailable", reason: `This card lives on ${ref.peer}, which this view cannot reach.` };
  switch (ref.kind) {
    case "team": return teamState(ref, snapshot);
    case "plan": return planState(ref, snapshot);
    case "workspace": return workspaceState(ref, snapshot);
    case "app": return appState(ref, snapshot);
  }
}

/** A marker without `peer` in a remote tab's chat names that peer's entity. */
export function scopeEntityRef(ref: EntityRef, chatTabId: string | undefined): EntityRef {
  if (ref.peer) return ref;
  const peer = parseCompositeTabId(chatTabId)?.peerId;
  return peer ? { ...ref, peer } : ref;
}

/** What one paired machine's own daemon reports, read through its mesh route. */
export interface PeerEntityData {
  plans: { plans: readonly Plan[]; loaded: boolean; error: string | null };
  apps: EntitySnapshot["apps"];
}

export type EntityPeer = { peer: PairedGeneral; name: string } | { reason: string };

/** The paired machine a marker names, by id, installation or machine name. */
export function resolveEntityPeer(inventory: MentionPeerInventory, ref: string): EntityPeer {
  const peers = matchingPeers(inventory.generals, ref);
  if (peers.length > 1) return { reason: `${ref} matches more than one paired machine.` };
  const peer = peers[0];
  if (!peer) return { reason: `${ref} is not a machine paired with this one.` };
  return { peer, name: cleanMachineName(peer.name, peer.peerId) ?? peer.name };
}

const AWAY: Record<Exclude<GeneralAvailability, "online" | "reconnecting">, string> = {
  unreachable: "unreachable",
  offline: "offline",
  "signed-out": "signed out",
  "update-required": "waiting for an update",
};

/** A paired machine's Teams, tabs and workspaces as the browsed inventory shows them, in the local snapshot shape. */
export function peerEntitySnapshot(
  peerId: string,
  inventory: MentionPeerInventory,
  data: PeerEntityData,
  providerName: EntitySnapshot["providerName"],
): EntitySnapshot {
  const tabs = [...peerMentionTabs(inventory, peerId)];
  const workspaces = (inventory.peerWorkspaces ?? []).filter((row) => row.peerId === peerId);
  return {
    // An attached projection keeps the peer's own Team id aside; membership reads it back.
    tabs: Object.fromEntries(tabs.map(([id, row]) => [id, { ...row.tab, team_id: row.tab.remote_team_id ?? null }])),
    statuses: Object.fromEntries(tabs.flatMap(([id, row]) => (row.status ? [[id, row.status]] : []))),
    teams: workspaces.flatMap((row) => row.teams),
    workspaces: workspaces.map((row) => row.workspace),
    plans: data.plans.plans,
    planIndex: [],
    plansLoaded: data.plans.loaded,
    apps: data.apps,
    providerName,
  };
}

/** The same card for an entity on a paired machine; an away machine is named, never guessed at. */
export function peerEntityCardState(
  ref: EntityRef,
  inventory: MentionPeerInventory,
  data: (peerId: string) => PeerEntityData,
  providerName: EntitySnapshot["providerName"],
): EntityCardState {
  const found = resolveEntityPeer(inventory, ref.peer ?? "");
  if ("reason" in found) return { kind: "unavailable", reason: found.reason };
  const { peer, name } = found;
  const label = ref.kind === "app" ? t("app") : ref.kind === "team" ? t("Team") : ref.kind;
  if (peer.availability === "reconnecting") return loading;
  if (peer.availability !== "online" || peer.cached) {
    const away = peer.availability === "online" ? "not connected yet" : AWAY[peer.availability];
    return { kind: "unavailable", reason: `${name} is ${away}. This ${label} shows here when it is back.` };
  }
  // `teamNames` exists once the machine's own snapshot was read, so no workspaces then means it has none.
  if (!peer.teamNames && !inventory.peerWorkspaces?.some((row) => row.peerId === peer.peerId)) return loading;
  const peerData = data(peer.peerId);
  if (ref.kind === "plan" && peerData.plans.error) return { kind: "unavailable", reason: `Plans on ${name} could not be read: ${peerData.plans.error}` };
  const state = entityCardState({ ...ref, peer: undefined }, peerEntitySnapshot(peer.peerId, inventory, peerData, providerName));
  if (state.kind === "missing") return { ...state, reason: state.reason ?? entityMissingText(ref.kind, name) };
  return state.kind === "ready" ? { kind: "ready", info: { ...state.info, machine: name } } : state;
}
