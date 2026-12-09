import assert from "node:assert/strict";
import test from "node:test";
import type { EntityRef } from "@codeterm/chat-ui";
import type { PlanView as Plan } from "../../components/Canvas/planProjection";
import type { PlanIndexEntry } from "../../components/Canvas/plansApi";
import type { ActiveAppInstance, SavedWorkspaceApp } from "../workspaceAppsTypes";
import type { Tab, Team, Workspace } from "../types";
import type { BrowsedWorkspace, PairedGeneral } from "../../store/multiplexer/pairedWorkspaceProjection";
import type { MentionPeerInventory } from "../mentionSources/peerTabs";
import { closedTeamName, entityCardState, peerEntityCardState, scopeEntityRef, type EntitySnapshot, type PeerEntityData } from "./entityCardState";

const tab = (id: string, extra: Partial<Tab>): Tab =>
  ({ id, title: `name-${id}`, pty_id: `pty-${id}`, tab_type: "Terminal", cwd: null, agent_type: "claude", ...extra }) as Tab;
const team = (id: string, extra: Partial<Team> = {}): Team => ({ id, name: `team-${id}`, lifecycle: "active", created_at: 1, workspace_id: "ws1", ...extra });
const workspace = { id: "ws1", name: "ws-name", tabs: ["a", "b"], active_tab_id: null, cwd: "/repo", cwd_missing: false, protected: false, created_at_ms: 0, sort_order: 0 } as Workspace;
const plan = (id: string, extra: Partial<Plan>): Plan => ({ id, title: `plan-${id}`, status: "active", tasks: [], sections: [], updated_at: 1, ...extra }) as Plan;
const tasks = (...statuses: string[]) => statuses.map((status, index) => ({ id: `t${index}`, name: "n", status })) as Plan["tasks"];
const entry = (planId: string, extra: Partial<PlanIndexEntry>): PlanIndexEntry =>
  ({ plan_id: planId, file_path: "", title: `index-${planId}`, status: "active", updated_at: 1, assigned_tab_ids: [], ...extra }) as PlanIndexEntry;

function snapshot(extra: Partial<EntitySnapshot> = {}): EntitySnapshot {
  return {
    tabs: {}, teams: [], workspaces: [workspace], plans: [], planIndex: [], plansLoaded: true,
    apps: { active: [], saved: [], loaded: true }, providerName: () => "provider", ...extra,
  };
}
const read = (ref: EntityRef, extra: Partial<EntitySnapshot> = {}) => entityCardState(ref, snapshot(extra));

test("a Team lists managers before Workers and plain agents, with its active plan's progress", () => {
  const state = read({ kind: "team", id: "team_a" }, {
    teams: [team("team_a")],
    tabs: {
      w: tab("w", { team_id: "team_a", role: "Worker", role_profile: "worker" }),
      o: tab("o", { team_id: "team_a", role: "Manager", role_profile: "orchestrator" }),
      g: tab("g", { team_id: "team_a" }),
      other: tab("other", { team_id: "team_b", role: "Worker" }),
    },
    plans: [plan("pl_old", { team_id: "team_a", status: "archived", updated_at: 9 }), plan("pl_a", { team_id: "team_a", tasks: tasks("done", "done", "pending", "cancelled"), goal: { vector: "goal-a", vision: "", constraints: [], postulates: [] } })],
  });
  assert.equal(state.kind, "ready");
  if (state.kind !== "ready") return;
  assert.deepEqual(state.info.members.map((member) => [member.tabId, member.role]), [["o", "Orchestrator"], ["w", "Worker"], ["g", null]]);
  assert.equal(state.info.members[0].providerId, "claude");
  assert.deepEqual(state.info.progress, { label: "plan-pl_a", done: 2, total: 3 });
  assert.equal(state.info.goal, "goal-a");
  assert.equal(state.info.board, true);
  assert.equal(state.info.state, "active");
  assert.ok(state.info.facts.some((fact) => fact.value === "ws-name"));
});

test("a Team without a plan has no board, and a closing Team keeps its lifecycle", () => {
  const state = read({ kind: "team", id: "team_a" }, { teams: [team("team_a", { lifecycle: "closing" })] });
  assert.ok(state.kind === "ready" && !state.info.board && state.info.progress === null && state.info.state === "closing");
  assert.ok(state.kind === "ready" && !state.info.facts.some((fact) => fact.label === "Plan"), "no placeholder Plan fact");
});

test("a closed or unknown Team is missing, and a peer Team degrades to unavailable", () => {
  assert.equal(read({ kind: "team", id: "team_gone" }).kind, "missing");
  assert.equal(read({ kind: "team", id: "team_a", peer: "Mac" }, { teams: [team("team_a")] }).kind, "unavailable");
});

test("a plan counts index tasks when only the index has it, and waits for plans to load before missing", () => {
  const state = read({ kind: "plan", id: "pl_i" }, { planIndex: [entry("pl_i", { task_count: 5, open_task_count: 2, team_id: "team_a" })], teams: [team("team_a")] });
  assert.ok(state.kind === "ready");
  if (state.kind !== "ready") return;
  assert.deepEqual(state.info.progress, { label: "Tasks", done: 3, total: 5 });
  assert.equal(state.info.title, "index-pl_i");
  assert.equal(read({ kind: "plan", id: "pl_x" }, { plansLoaded: false }).kind, "loading");
  assert.equal(read({ kind: "plan", id: "pl_x" }).kind, "missing");
  const archived = read({ kind: "plan", id: "pl_a" }, { plans: [plan("pl_a", { status: "archived" })] });
  assert.ok(archived.kind === "ready" && archived.info.state === "archived");
});

test("a workspace reports its folder, and a closed one is missing", () => {
  const state = read({ kind: "workspace", id: "ws1" }, { teams: [team("team_a")] });
  assert.ok(state.kind === "ready" && state.info.facts.some((fact) => fact.value === "/repo") && !state.info.board);
  assert.equal(read({ kind: "workspace", id: "ws_gone" }).kind, "missing");
});

test("an app resolves by id or slug, prefers the running instance, and waits for the app list", () => {
  const active = { app_id: "app_1", slug: "dash", workspace_id: "ws1", title: "running-title", saved: true, controller_tab_title: "driver" } as ActiveAppInstance;
  const saved = { id: "saved_1", slug: "dash", title: "saved-title", workspace_id: "ws1" } as SavedWorkspaceApp;
  const running = read({ kind: "app", id: "dash" }, { apps: { active: [active], saved: [saved], loaded: true } });
  assert.ok(running.kind === "ready" && running.info.state === "running" && running.info.title === "running-title");
  const idle = read({ kind: "app", id: "saved_1" }, { apps: { active: [], saved: [saved], loaded: true } });
  assert.ok(idle.kind === "ready" && idle.info.state === "saved");
  assert.equal(read({ kind: "app", id: "nope" }, { apps: { active: [], saved: [], loaded: false } }).kind, "loading");
  assert.equal(read({ kind: "app", id: "nope" }).kind, "missing");
});

const general = (extra: Partial<PairedGeneral> = {}): PairedGeneral => ({ peerId: "peer-1", name: "machine-x", availability: "online", sessions: [], ...extra });
const peerWorkspace = (): BrowsedWorkspace => ({
  peerId: "peer-1",
  workspace: { ...workspace, id: "pws", name: "peer-ws" },
  teams: [team("team_p", { workspace_id: "pws" })],
  tabs: [
    { viewerId: "mesh:peer-1/o", tab: tab("o", { team_id: "team_p", role: "Manager", role_profile: "orchestrator", workspace_id: "pws" }), status: "Running" as never },
    { viewerId: "mesh:peer-1/w", tab: tab("w", { team_id: "team_p", role: "Worker", role_profile: "worker", workspace_id: "pws" }) },
  ],
});
const inventory = (extra: Partial<PairedGeneral> = {}, workspaces = [peerWorkspace()]): MentionPeerInventory => ({ generals: [general(extra)], peerWorkspaces: workspaces });
const peerData = (extra: Partial<PeerEntityData["plans"]> = {}) => (): PeerEntityData => ({
  plans: { plans: [plan("pl_p", { team_id: "team_p", tasks: tasks("done", "pending") })], loaded: true, error: null, ...extra },
  apps: { active: [], saved: [], loaded: true },
});
const readPeer = (ref: EntityRef, peers = inventory(), data = peerData()) => peerEntityCardState(ref, peers, data, () => "provider");

test("a Team on an online paired machine resolves by machine id or name, with that machine's members, plan and label", () => {
  for (const peer of ["peer-1", "machine-x"]) {
    const state = readPeer({ kind: "team", id: "team_p", peer });
    assert.ok(state.kind === "ready");
    if (state.kind !== "ready") return;
    assert.deepEqual(state.info.members.map((member) => member.tabId), ["mesh:peer-1/o", "mesh:peer-1/w"]);
    assert.deepEqual([state.info.progress?.done, state.info.progress?.total, state.info.board], [1, 2, true]);
    assert.equal(state.info.machine, "machine-x");
  }
  const workspaceCard = readPeer({ kind: "workspace", id: "pws", peer: "peer-1" });
  assert.ok(workspaceCard.kind === "ready" && workspaceCard.info.machine === "machine-x");
});

test("a bare marker in a remote tab's chat is scoped to that tab's machine; a local chat or an explicit peer is kept", () => {
  assert.deepEqual(scopeEntityRef({ kind: "team", id: "team_p" }, "mesh:peer-1/tab9"), { kind: "team", id: "team_p", peer: "peer-1" });
  assert.deepEqual(scopeEntityRef({ kind: "team", id: "team_p" }, "local-tab"), { kind: "team", id: "team_p" });
  assert.deepEqual(scopeEntityRef({ kind: "team", id: "team_p", peer: "other" }, "mesh:peer-1/tab9"), { kind: "team", id: "team_p", peer: "other" });
  assert.deepEqual(scopeEntityRef({ kind: "plan", id: "pl_p" }, undefined), { kind: "plan", id: "pl_p" });
});

test("an away, unknown or not yet synced machine never guesses: offline is named, reconnecting and syncing wait", () => {
  const ref: EntityRef = { kind: "team", id: "team_p", peer: "peer-1" };
  for (const availability of ["offline", "unreachable", "signed-out", "update-required"] as const) {
    assert.equal(readPeer(ref, inventory({ availability })).kind, "unavailable", availability);
  }
  assert.equal(readPeer(ref, inventory({ cached: true })).kind, "unavailable");
  assert.equal(readPeer({ ...ref, peer: "unknown-machine" }).kind, "unavailable");
  assert.equal(readPeer(ref, inventory({ availability: "reconnecting" })).kind, "loading");
  assert.equal(readPeer(ref, inventory({}, [])).kind, "loading");
  const gone = readPeer({ ...ref, id: "team_gone" });
  assert.ok(gone.kind === "missing" && gone.reason?.includes("team") && !gone.reason.includes("team_gone"));
});

test("a paired machine's plan waits for its plans, and a failed read is unavailable rather than missing", () => {
  const ref: EntityRef = { kind: "plan", id: "pl_p", peer: "peer-1" };
  const ready = readPeer(ref);
  assert.ok(ready.kind === "ready" && ready.info.facts.some((fact) => fact.value === "team-team_p"));
  assert.equal(readPeer(ref, inventory(), peerData({ plans: [], loaded: false })).kind, "loading");
  assert.equal(readPeer(ref, inventory(), peerData({ plans: [], error: "error-x" })).kind, "unavailable");
  assert.equal(readPeer({ ...ref, id: "pl_gone" }).kind, "missing");
});

test("an app slug resolves only when one workspace and scope has it; an exact id always wins", () => {
  const here = { app_id: "app_1", slug: "dash", workspace_id: "ws1", title: "here", saved: true } as ActiveAppInstance;
  const there = { id: "saved_2", slug: "dash", title: "there", workspace_id: "ws2" } as SavedWorkspaceApp;
  const apps = { active: [here], saved: [there], loaded: true };
  assert.equal(read({ kind: "app", id: "dash" }, { apps }).kind, "unavailable");
  const exact = read({ kind: "app", id: "saved_2" }, { apps });
  assert.ok(exact.kind === "ready" && exact.info.title === "there" && exact.info.state === "saved");
  const running = read({ kind: "app", id: "app_1" }, { apps });
  assert.ok(running.kind === "ready" && running.info.state === "running");
});

test("a synced paired machine with no workspaces shows the entity missing instead of waiting", () => {
  const synced = inventory({ teamNames: new Map() }, []);
  assert.equal(readPeer({ kind: "team", id: "team_p", peer: "peer-1" }, synced).kind, "missing");
  assert.equal(readPeer({ kind: "workspace", id: "pws", peer: "peer-1" }, synced).kind, "missing");
});

test("a Team closed here is named by its archived plan's closed_team_id, in the shape team close leaves it", () => {
  // What `domios team close` leaves: unbound, ownerless, archived, the Team kept only as `closed_team_id`.
  const closedPlan = plan("pl_e9", {
    title: "plan-title", status: "archived", team_id: null as never, planner: null as never, updated_at: 7,
    owner: { tab_id: null, session_id: null, title: null }, tasks: tasks("done"),
    ...({ closed_team_id: "team_d1" } as Partial<Plan>),
  });
  const closed = { plans: [closedPlan], planIndex: [entry("pl_e9", { title: "plan-title", status: "archived", team_id: null, updated_at: 7 })] };
  assert.equal(closedTeamName("team_d1", snapshot(closed)), "plan-title");
  const state = read({ kind: "team", id: "team_d1" }, closed);
  assert.ok(state.kind === "missing" && state.reason?.includes("plan-title") && state.closed === "plan-title");
  const unknown = read({ kind: "team", id: "team_never" }, closed);
  assert.ok(unknown.kind === "missing" && unknown.reason === undefined && unknown.closed === undefined);
  assert.equal(closedTeamName("team_live", snapshot({ teams: [team("team_live")], plans: [plan("pl_l", { team_id: "team_live" })] })), null);
});

test("a dangling Team whose plans still carry its team_id is closed too, named by the newest plan", () => {
  const dangling = { plans: [plan("pl_old", { team_id: "team_c", status: "archived", updated_at: 1 })],
    planIndex: [entry("pl_new", { team_id: "team_c", status: "archived", updated_at: 5 })] };
  assert.equal(closedTeamName("team_c", snapshot(dangling)), "index-pl_new");
});
