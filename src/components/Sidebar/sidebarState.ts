import type { ExtendedState } from "../../store/multiplexer/tree";
import { sameSidebarAgentState, sameStateSlice } from "../../store/multiplexer/stateRevisions";

const sidebarFields = [
  "tabs", "workspaces", "teams", "active_workspace_id", "activeTabIds",
  "notifications", "tabStatuses",
] as const;

export type SidebarState = Pick<ExtendedState, typeof sidebarFields[number]>;

const sidebarSourceState = new WeakMap<SidebarState, ExtendedState>();

export function selectSidebarState(state: ExtendedState): SidebarState {
  const slice: SidebarState = {
    tabs: state.tabs,
    workspaces: state.workspaces,
    teams: state.teams,
    active_workspace_id: state.active_workspace_id,
    activeTabIds: state.activeTabIds,
    notifications: state.notifications,
    tabStatuses: state.tabStatuses,
  };
  sidebarSourceState.set(slice, state);
  return slice;
}

function equalValue(a: unknown, b: unknown, ...ignoredKeys: string[]): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (ignoredKeys.includes(key)) continue;
    if (!equalValue(left[key], right[key])) return false;
  }
  return true;
}

export function sidebarStateEqual(a: SidebarState, b: SidebarState): boolean {
  if (a === b) return true;
  if (sameStateSlice(sidebarSourceState.get(a), sidebarSourceState.get(b), "sidebar")) return true;
  for (const field of sidebarFields) {
    if (field !== "tabs") {
      if (!equalValue(a[field], b[field])) return false;
      continue;
    }
    const ids = new Set([...Object.keys(a.tabs), ...Object.keys(b.tabs)]);
    for (const id of ids) {
      const left = a.tabs[id];
      const right = b.tabs[id];
      if (left === right) continue;
      if (!left || !right) return false;
      if (!equalValue(left, right, "agent_state", "last_active_at_ms")) return false;
      if (!sameSidebarAgentState(left.agent_state, right.agent_state)) return false;
    }
  }
  return true;
}
