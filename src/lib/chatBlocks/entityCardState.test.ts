import assert from "node:assert/strict";
import test from "node:test";
import type { EntityRef } from "@codeterm/chat-ui";
import type { PlanView as Plan } from "../../components/Canvas/planProjection";
import type { PlanIndexEntry } from "../../components/Canvas/plansApi";
import type { ActiveAppInstance, SavedWorkspaceApp } from "../workspaceAppsTypes";
import type { Tab, Team, Workspace } from "../types";
import { entityCardState, type EntitySnapshot } from "./entityCardState";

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
