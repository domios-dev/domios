import type { Notification, Tab, Team } from "../../lib/types";
import { sameJson } from "../../lib/sameJson";
import type { ExtendedState } from "./tree";
import { cachedLineageValue, sameStateSlice } from "./stateRevisions";

const TITLE_SPINNER_PREFIX = /^[✻✳✴✵✶✷✸✹✺✻✼✽✾✿❀❁❂❃❇❈❉❊❋*]\s*/u;

export function stripTabTitleSpinner(title: string | undefined): string | undefined {
  return title?.replace(TITLE_SPINNER_PREFIX, "").trim();
}

export function selectTab(state: ExtendedState, tabId: string): Tab | undefined {
  return state.tabs[tabId];
}

export function selectActiveWorkspaceId(state: ExtendedState): string | null {
  return state.active_workspace_id ?? null;
}

const APP_SHELL_FIELDS = [
  "workspaces", "teams", "activeTabIds", "active_workspace_id", "focused_tab_id", "selectionNavigated",
  "notifications", "notificationsLoaded", "toasts", "storageUnavailable",
] as const satisfies ReadonlyArray<keyof ExtendedState>;

/** Live agent telemetry; each mounted tab and sidebar row selects it for itself. */
const TAB_TELEMETRY_FIELDS: ReadonlySet<keyof Tab> = new Set(["last_active_at_ms", "agent_state"]);

// A streamed snapshot rebuilds the whole tab, so unchanged nested fields arrive as new objects.
function sameShellTab(a: Tab | undefined, b: Tab | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)] as (keyof Tab)[]);
  for (const key of keys) {
    if (!TAB_TELEMETRY_FIELDS.has(key) && !sameJson(a[key], b[key])) return false;
  }
  return true;
}

/** The tab structure the app shell reads: ids and every field except live telemetry. */
export function shellTabsEqual(a: Record<string, Tab>, b: Record<string, Tab>): boolean {
  if (a === b) return true;
  const ids = Object.keys(a);
  if (ids.length !== Object.keys(b).length) return false;
  return ids.every((id) => id in b && sameShellTab(a[id], b[id]));
}

/** The app shell reads the generation only as route readiness, so a snapshot that changed nothing else keeps it still. */
export function appShellStateEqual(a: ExtendedState, b: ExtendedState): boolean {
  if (a === b) return true;
  if (sameStateSlice(a, b, "shell")) return true;
  if (Math.min(a.generation, 1) !== Math.min(b.generation, 1)) return false;
  return APP_SHELL_FIELDS.every((field) => a[field] === b[field]) && shellTabsEqual(a.tabs, b.tabs);
}

export function selectTeams(state: ExtendedState): Team[] {
  return state.teams;
}

export function teamsEqual(a: Team[], b: Team[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((team, index) => {
    const other = b[index];
    return team.id === other.id
      && team.name === other.name
      && team.lifecycle === other.lifecycle
      && team.created_at === other.created_at
      && team.workspace_id === other.workspace_id;
  });
}

export function tabFieldsEqual(a: Tab | undefined, b: Tab | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return !a && !b;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)] as (keyof Tab)[]);
  for (const key of keys) {
    if (key === "last_active_at_ms") continue;
    const av = a[key];
    const bv = b[key];
    if (av === bv) continue;
    if (key === "managed" || key === "agent_state") {
      if (!shallowRecordEqual(av as Record<string, unknown> | null | undefined, bv as Record<string, unknown> | null | undefined)) {
        return false;
      }
      continue;
    }
    if (key === "pending_prompt" || key === "lost_turn") {
      if (!shallowRecordEqual(av as Record<string, unknown> | null | undefined, bv as Record<string, unknown> | null | undefined)) {
        return false;
      }
      continue;
    }
    if (key === "backing") {
      if (!shallowRecordEqual(av as Record<string, unknown> | null | undefined, bv as Record<string, unknown> | null | undefined)) {
        return false;
      }
      continue;
    }
    if (key === "watcher") {
      if (!shallowRecordEqual(av as Record<string, unknown> | null | undefined, bv as Record<string, unknown> | null | undefined)) {
        return false;
      }
      continue;
    }
    return false;
  }
  return true;
}

function shallowRecordEqual(
  a: Record<string, unknown> | null | undefined,
  b: Record<string, unknown> | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return !a && !b;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

export function selectTabTitleMap(state: ExtendedState): Map<string, string> {
  return cachedLineageValue(state, "titles", "titleMap", () => {
    const byShort = new Map<string, string>();
    for (const ws of state.workspaces) {
      for (const tabId of ws.tabs) {
        const tab = state.tabs[tabId];
        const name = stripTabTitleSpinner(tab?.title);
        if (name) byShort.set(tabId.slice(0, 8), name);
      }
    }
    return byShort;
  });
}

export function selectTabCommunicationNameMap(state: ExtendedState): Map<string, string> {
  return cachedLineageValue(state, "titles", "commNameMap", () => {
    const teams = new Map(state.teams.map((team) => [team.id, team.name?.trim() || "Team"]));
    const teamWorkspaces = new Map(state.teams.map((team) => [team.id, team.workspace_id]));
    const refs = new Map<string, number>();
    const tabIds = new Map<string, number>();
    for (const workspace of state.workspaces) {
      for (const tabId of workspace.tabs) {
        tabIds.set(tabId, (tabIds.get(tabId) ?? 0) + 1);
        const ref = tabId.slice(0, 8);
        refs.set(ref, (refs.get(ref) ?? 0) + 1);
      }
    }
    const byShort = new Map<string, string>();
    for (const workspace of state.workspaces) {
      for (const tabId of workspace.tabs) {
        const ref = tabId.slice(0, 8);
        if (tabIds.get(tabId) !== 1) continue;
        const tab = state.tabs[tabId];
        const name = stripTabTitleSpinner(tab?.title);
        if (!name) continue;
        const teamName = tab?.team_id ? teams.get(tab.team_id) : undefined;
        const teamWorkspace = tab?.team_id ? teamWorkspaces.get(tab.team_id) : undefined;
        const title = teamName && teamWorkspace === workspace.id ? `${name} · ${teamName}` : name;
        byShort.set(tabId, title);
        if (refs.get(ref) === 1) byShort.set(ref, title);
      }
    }
    return byShort;
  });
}

export function tabTitleMapEqual(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    if (b.get(key) !== value) return false;
  }
  return true;
}

export function selectTabAgentTypes(state: ExtendedState): Record<string, string | null | undefined> {
  return cachedLineageValue(state, "agentTypes", "agentTypes", () => {
    const out: Record<string, string | null | undefined> = {};
    for (const [id, tab] of Object.entries(state.tabs)) {
      out[id] = tab.agent_type;
    }
    return out;
  });
}

export function tabAgentTypesEqual(
  a: Record<string, string | null | undefined>,
  b: Record<string, string | null | undefined>,
): boolean {
  if (a === b) return true;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

export interface PlanNavContext {
  workspaces: ExtendedState["workspaces"];
  activeWorkspaceId: ExtendedState["active_workspace_id"];
}

export function selectPlanNavContext(state: ExtendedState): PlanNavContext {
  return {
    workspaces: state.workspaces,
    activeWorkspaceId: state.active_workspace_id,
  };
}

export function selectWorkspaces(state: ExtendedState): ExtendedState["workspaces"] {
  return state.workspaces;
}

// For readers that resolve membership, paths or names: a tab switch only moves `active_tab_id`.
export function workspacesEqualExceptActiveTab(
  a: ExtendedState["workspaces"],
  b: ExtendedState["workspaces"],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((workspace, index) => sameWorkspaceExceptActiveTab(workspace, b[index]));
}

function sameWorkspaceExceptActiveTab(a: ExtendedState["workspaces"][number], b: ExtendedState["workspaces"][number]): boolean {
  if (a === b) return true;
  const left = a as Record<string, unknown>, right = b as Record<string, unknown>;
  for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
    if (key === "active_tab_id" || left[key] === right[key]) continue;
    const l = left[key], r = right[key];
    if (Array.isArray(l) && Array.isArray(r) && l.length === r.length && l.every((value, i) => value === r[i])) continue;
    return false;
  }
  return true;
}

export function tabsRecordEqual(
  a: Record<string, Tab>,
  b: Record<string, Tab>,
): boolean {
  if (a === b) return true;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (!tabFieldsEqual(a[key], b[key])) return false;
  }
  return true;
}

export function planNavContextEqual(a: PlanNavContext, b: PlanNavContext): boolean {
  if (a.activeWorkspaceId !== b.activeWorkspaceId) return false;
  if (a.workspaces.length !== b.workspaces.length) return false;
  for (let i = 0; i < a.workspaces.length; i += 1) {
    const aw = a.workspaces[i];
    const bw = b.workspaces[i];
    if (aw.id !== bw.id || aw.active_tab_id !== bw.active_tab_id || aw.tabs.length !== bw.tabs.length) {
      return false;
    }
    for (let j = 0; j < aw.tabs.length; j += 1) {
      if (aw.tabs[j] !== bw.tabs[j]) {
        return false;
      }
    }
  }
  return true;
}

/** The questions this tab asked. The transcript card and the bell panel both
 *  read these records, so neither surface holds an answer of its own. */
export function selectTabAsks(state: ExtendedState, tabId: string): Notification[] {
  const tab = state.tabs[tabId];
  return state.notifications.filter((notification) => {
    if (notification.answer?.asked_from_tab !== tabId) return false;
    // Runtime stops and billing refusals already render in the chat transcript; the bell keeps the card.
    if (notification.condition === "provider_turn_error" || notification.condition === "provider_access_lost") return false;
    // Runtime permissions and questions show above the composer while open, then stay as their tool row.
    if (notification.condition === "agent_question") return false;
    if (notification.condition === "pending_prompt" && notification.resolved) return false;
    const action = notification.actions?.find((item) => item.type === "respond_prompt_option");
    if (!action || action.type !== "respond_prompt_option") return true;
    // A request with its own id is already shown above the composer.
    if (action.identity.request_id) return false;
    return !notification.resolved && tab?.pending_prompt_kind === action.identity.kind
      && !tab.pending_prompt?.request_id
      && sameJson(tab.pending_prompt?.options, action.identity.options);
  });
}

export function tabAsksEqual(a: Notification[], b: Notification[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((ask, index) => {
    const other = b[index];
    return ask.id === other.id
      && ask.timestamp === other.timestamp
      && ask.title === other.title
      && ask.body === other.body
      && ask.severity === other.severity
      && ask.level === other.level
      && ask.condition === other.condition
      && ask.actions === other.actions
      && ask.resolved === other.resolved
      && ask.answer_pending === other.answer_pending
      && ask.answer_unconfirmed === other.answer_unconfirmed
      && ask.answer_error === other.answer_error
      && ask.answer?.answered === other.answer?.answered
      && ask.answer?.delivered === other.answer?.delivered
      && ask.answer?.asked_from_tab === other.answer?.asked_from_tab;
  });
}
