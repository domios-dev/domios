import assert from "node:assert/strict";
import test from "node:test";
import { reducer } from "./reducer";
import type { ExtendedState } from "./tree";
import type { MultiplexerState, Tab } from "../../lib/types";

function base(): ExtendedState {
  return {
    workspaces: [],
    tabs: {},
    teams: [],
    active_workspace_id: null,
    focused_tab_id: null,
    recently_closed: [],
    closed_structures: [],
    notifications: [],
    toasts: [],
    tabStatuses: {},
    activeTabIds: {},
    generation: 0,
    pendingCloses: [],
  };
}

function snap(generation: number, tabs: Record<string, Tab>, tab_statuses?: MultiplexerState["tab_statuses"]): MultiplexerState {
  return {
    workspaces: [{ id: "ws-1", name: "Main", cwd: "/tmp", tabs: Object.keys(tabs), active_tab_id: Object.keys(tabs)[0] ?? null }],
    tabs,
    teams: [],
    active_workspace_id: "ws-1",
    focused_tab_id: null,
    recently_closed: [],
    closed_structures: [],
    generation,
    ...(tab_statuses ? { tab_statuses } : {}),
  };
}

test("SET_STATE prunes tabStatuses for tabs removed from the snapshot", () => {
  const openA = { id: "tab-a", pty_id: "pty-a", title: "A" } as unknown as Tab;
  const closedB = { id: "tab-b", pty_id: "pty-b", title: "B" } as unknown as Tab;
  const prev: ExtendedState = {
    ...base(),
    tabs: { "tab-a": openA, "tab-b": closedB },
    tabStatuses: {
      "tab-a": "Working",
      "tab-b": "Idle",
      "tab-stale": "Working",
    },
  };

  const next = reducer(prev, {
    type: "SET_STATE",
    state: snap(5, { "tab-a": openA }, { "tab-a": "Working" }),
  });

  assert.equal(next.tabStatuses["tab-a"], "Working", "surviving tab keeps its status");
  assert.equal(Object.prototype.hasOwnProperty.call(next.tabStatuses, "tab-b"), false, "closed tab removed from SET_STATE is pruned");
  assert.equal(Object.prototype.hasOwnProperty.call(next.tabStatuses, "tab-stale"), false, "stale live status absent from populated snapshot is pruned");
});

test("SET_STATE prunes the last closed tab even when snapshot tabs becomes empty", () => {
  const lastTab = { id: "tab-last", pty_id: "pty-last", title: "Last" } as unknown as Tab;
  const prev: ExtendedState = {
    ...base(),
    tabs: { "tab-last": lastTab },
    tabStatuses: { "tab-last": "Idle" },
  };

  const next = reducer(prev, {
    type: "SET_STATE",
    state: snap(6, {}, {}),
  });

  assert.equal(Object.prototype.hasOwnProperty.call(next.tabStatuses, "tab-last"), false, "last closed tab is pruned when snapshot empties");
});
