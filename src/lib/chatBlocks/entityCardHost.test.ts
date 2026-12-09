import assert from "node:assert/strict";
import test from "node:test";
import { entityKey, type EntityRef } from "@codeterm/chat-ui";
import type { PlanView as Plan } from "../../components/Canvas/planProjection";
import type { BrowsedWorkspace, PairedGeneral } from "../../store/multiplexer/pairedWorkspaceProjection";
import type { MentionPeerInventory } from "../mentionSources/peerTabs";
import type { Tab, Team, Workspace } from "../types";
import { createEntityCardHost, type EntityCardNavigation, type PeerPlansChange } from "./entityCardHost";
import { createValueFeed } from "./valueFeed";

const tab = (id: string, extra: Partial<Tab>): Tab =>
  ({ id, title: `name-${id}`, pty_id: `pty-${id}`, tab_type: "Terminal", cwd: null, agent_type: "claude", ...extra }) as Tab;
const peerTeam: Team = { id: "team_p", name: "team-p", lifecycle: "active", created_at: 1, workspace_id: "pws" };
const peerWorkspace: BrowsedWorkspace = {
  peerId: "peer-1",
  workspace: { id: "pws", name: "peer-ws", tabs: [], active_tab_id: null, cwd: "/repo", cwd_missing: false, protected: false, created_at_ms: 0, sort_order: 0 } as Workspace,
  teams: [peerTeam],
  tabs: [{ viewerId: "mesh:peer-1/o", tab: tab("o", { team_id: "team_p", role: "Manager", role_profile: "orchestrator", workspace_id: "pws" }) }],
};
const online: MentionPeerInventory = {
  generals: [{ peerId: "peer-1", name: "machine-x", availability: "online", sessions: [] } as PairedGeneral],
  peerWorkspaces: [peerWorkspace],
};
const plan = { id: "pl_p", title: "plan-p", status: "active", team_id: "team_p", tasks: [{ id: "t", name: "n", status: "done" }], sections: [], updated_at: 1 } as unknown as Plan;

function setup(initial: MentionPeerInventory = online) {
  const inventory = createValueFeed<MentionPeerInventory>(initial);
  const reads: Array<{ peerId: string; signal: AbortSignal; resolve(plans: readonly Plan[]): void }> = [];
  const planReads: Array<{ peerId: string; planId: string; signal: AbortSignal; resolve(plan: Plan): void }> = [];
  const observers = new Map<string, (change: PeerPlansChange) => void>();
  const stopped: string[] = [];
  const calls: unknown[][] = [];
  const record = (name: string) => (...args: unknown[]) => { calls.push([name, ...args]); };
  const navigate = {
    openTeam: record("openTeam"), openPlan: record("openPlan"), openWorkspace: record("openWorkspace"), openApp: record("openApp"),
    selectTab: record("selectTab"), openPeerTeam: record("openPeerTeam"), openPeerWorkspace: record("openPeerWorkspace"),
  } as EntityCardNavigation;
  const host = createEntityCardHost({
    mux: { getState: () => LOCAL, subscribe: () => () => {} },
    plans: createValueFeed({ plans: [], loaded: true }),
    planIndex: createValueFeed([]),
    apps: { read: () => EMPTY_APPS, subscribe: () => () => {} },
    peers: {
      inventory,
      readPlans: (peerId, signal) => new Promise((resolve) => reads.push({ peerId, signal, resolve })),
      readPlan: (peerId, planId, signal) => new Promise((resolve) => planReads.push({ peerId, planId, signal, resolve })),
      observePlans: (peerId, changed) => {
        observers.set(peerId, changed);
        return () => stopped.push(peerId);
      },
      apps: { read: () => EMPTY_APPS, subscribe: () => () => {} },
    },
    providerName: () => "provider",
    navigate,
  });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  return { host, inventory, reads, planReads, observers, stopped, calls, settle };
}

const EMPTY_APPS = { active: [], saved: [], loaded: true, loading: false, error: null };
const LOCAL = { tabs: {}, workspaces: [], teams: [] };
const teamRef: EntityRef = { kind: "team", id: "team_p", peer: "peer-1" };

test("cards for one paired machine share a single plan read, refresh on its changes and stop when the last card goes", async () => {
  const { host, reads, observers, stopped, settle } = setup();
  const key = entityKey(teamRef);
  const releaseA = host.binding.retain!(key);
  const releaseB = host.binding.retain!(entityKey({ kind: "plan", id: "pl_p", peer: "peer-1" }));
  assert.equal(reads.length, 1);
  reads[0].resolve([plan]);
  await settle();
  const state = host.binding.read(key);
  assert.ok(state.kind === "ready" && state.info.progress?.total === 1 && state.info.machine === "machine-x");
  assert.equal(host.binding.read(key), state, "an unchanged read keeps its reference");

  observers.get("peer-1")!({ kind: "reload" });
  assert.equal(reads.length, 2);
  observers.get("peer-1")!({ kind: "invalidated" });
  assert.ok(reads[1].signal.aborted, "a replaced connection drops the read in flight");
  const reset = host.binding.read(key);
  assert.ok(reset.kind === "ready" && reset.info.progress === null);

  releaseA();
  assert.deepEqual(stopped, []);
  releaseB();
  assert.deepEqual(stopped, ["peer-1"]);
});

test("a machine named before the paired inventory arrives starts reading once it is known", () => {
  const { host, inventory, reads } = setup({ generals: [] });
  const release = host.binding.retain!(entityKey({ ...teamRef, peer: "machine-x" }));
  assert.equal(reads.length, 0);
  assert.equal(host.binding.read(entityKey({ ...teamRef, peer: "machine-x" })).kind, "unavailable");
  inventory.set(online);
  assert.deepEqual(reads.map((read) => read.peerId), ["peer-1"]);
  release();
});

test("Open on a paired machine uses its remote Team, desk and tab routes", async () => {
  const { host, reads, calls, settle } = setup();
  const release = host.binding.retain!(entityKey(teamRef));
  reads[0].resolve([plan]);
  await settle();
  host.open(entityKey(teamRef), "board");
  host.open(entityKey({ kind: "workspace", id: "pws", peer: "peer-1" }), "entity");
  host.openMember("mesh:peer-1/o");
  assert.deepEqual(calls, [
    ["openPeerTeam", { peerId: "peer-1", teamId: "team_p", name: "team-p", planId: "pl_p", board: true }],
    ["openPeerWorkspace", "peer-1", "machine-x"],
    ["selectTab", "pws", "mesh:peer-1/o"],
  ]);
  await assert.rejects(Promise.resolve(host.open(entityKey({ ...teamRef, peer: "unknown-machine" }), "entity")));
  release();
});

test("a remote tab's chat scopes bare markers to its machine", () => {
  const { host } = setup();
  assert.deepEqual(host.scope!({ kind: "team", id: "team_p" }, "mesh:peer-1/tab9"), teamRef);
});

test("a single plan change patches only that plan, and only when a mounted card can show it", async () => {
  const { host, reads, planReads, observers, settle } = setup();
  const release = host.binding.retain!(entityKey({ kind: "plan", id: "pl_p", peer: "peer-1" }));
  reads[0].resolve([plan]);
  await settle();
  observers.get("peer-1")!({ kind: "plan", planId: "pl_unrelated", deleted: false });
  assert.equal(planReads.length, 0, "a plan no card shows is not read");
  observers.get("peer-1")!({ kind: "plan", planId: "pl_p", deleted: false });
  assert.deepEqual(planReads.map((read) => read.planId), ["pl_p"]);
  assert.equal(reads.length, 1, "no full list read for one plan's change");
  planReads[0].resolve({ ...plan, tasks: [...plan.tasks, { id: "t2", name: "n", status: "pending" }] } as Plan);
  await settle();
  const patched = host.binding.read(entityKey({ kind: "plan", id: "pl_p", peer: "peer-1" }));
  assert.ok(patched.kind === "ready" && patched.info.progress?.total === 2);
  observers.get("peer-1")!({ kind: "plan", planId: "pl_p", deleted: true });
  assert.equal(host.binding.read(entityKey({ kind: "plan", id: "pl_p", peer: "peer-1" })).kind, "missing");
  release();
});
