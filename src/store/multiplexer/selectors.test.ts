// Run: npx tsx src/store/multiplexer/selectors.test.ts

import { strict as assert } from "node:assert";
import type { Tab, Team } from "../../lib/types";
import {
  tabFieldsEqual,
  tabTitleMapEqual,
  tabsRecordEqual,
  selectTabTitleMap,
  selectTabCommunicationNameMap,
  selectTeams,
  selectTabAsks,
  teamsEqual,
  workspacesEqualExceptActiveTab,
} from "./selectors";
import type { ExtendedState } from "./tree";

function sampleTab(id: string, elapsed?: number): Tab {
  return {
    id,
    pty_id: "pty-1",
    tab_type: "Terminal",
    title: "Agent",
    cwd: null,
    agent_type: "claude",
    agent_state: elapsed == null
      ? null
      : { state: "working", elapsed_ms: elapsed, status_line: `tick ${elapsed}` },
  };
}

function sampleState(tabs: Record<string, Tab>, teams: Team[] = []): ExtendedState {
  const tabIds = Object.keys(tabs);
  return {
    workspaces: [{
      id: "ws",
      name: "ws",
      tabs: tabIds,
      active_tab_id: tabIds[0] ?? null,
      cwd: null,
    }],
    tabs,
    teams,
    active_workspace_id: "ws",
    focused_tab_id: tabIds[0] ?? null,
    notifications: [],
    tabStatuses: {},
    toasts: [],
    activeTabIds: {},
    generation: 1,
    pendingCloses: [],
  };
}

assert.equal(
  tabFieldsEqual(sampleTab("a", 100), sampleTab("a", 100)),
  true,
  "same Tab fields compare equal",
);
assert.equal(
  tabFieldsEqual(sampleTab("a", 100), sampleTab("a", 200)),
  false,
  "elapsed_ms change is unequal",
);
assert.equal(
  tabFieldsEqual(sampleTab("a"), { ...sampleTab("a"), title: "Renamed" }),
  false,
  "title change is unequal",
);

const tabsA = { a: sampleTab("a", 1), b: sampleTab("b", 5) };
const tabsB = { a: sampleTab("a", 2), b: sampleTab("b", 5) };
assert.equal(tabsRecordEqual(tabsA, tabsB), false, "record differs when one Tab ticks");
assert.equal(
  tabsRecordEqual({ b: sampleTab("b", 5) }, { b: sampleTab("b", 5) }),
  true,
  "unchanged Tab in record compares equal",
);

const titleMap1 = selectTabTitleMap(sampleState({ x: { ...sampleTab("x"), title: "✻ Worker" } }));
const titleMap2 = selectTabTitleMap(sampleState({ x: { ...sampleTab("x"), title: "✻ Worker" } }));
assert.equal(tabTitleMapEqual(titleMap1, titleMap2), true, "title map stable when titles match");

const formingTeam: Team = {
  id: "team-1",
  name: "Launch",
  lifecycle: "forming",
  created_at: 1,
  workspace_id: "ws",
};
const teamNamedTab = sampleState({ x: { ...sampleTab("x"), title: "✻ Courier", team_id: "team-1" } }, [formingTeam]);
assert.equal(selectTabCommunicationNameMap(teamNamedTab).get("x"), "Courier · Launch", "communication recipient includes its Team context");
const ambiguousNames = sampleState({
  "deadbeef-first": sampleTab("deadbeef-first"),
  "deadbeef-second": sampleTab("deadbeef-second"),
});
ambiguousNames.workspaces = [
  { id: "ws-a", name: "A", tabs: ["deadbeef-first"], active_tab_id: null, cwd: null },
  { id: "ws-b", name: "B", tabs: ["deadbeef-second"], active_tab_id: null, cwd: null },
];
assert.equal(selectTabCommunicationNameMap(ambiguousNames).has("deadbeef"), false, "ambiguous live tab prefixes do not resolve to a recipient title");
assert.equal(selectTabCommunicationNameMap(ambiguousNames).get("deadbeef-first"), "Agent", "an exact live id still resolves when its short prefix is ambiguous");
const activeTeam = { ...formingTeam, name: "Launch renamed", lifecycle: "active" as const };
const teamsBefore = selectTeams(sampleState({}, [formingTeam]));
const teamsAfter = selectTeams(sampleState({}, [activeTeam]));
assert.equal(teamsBefore[0].name, "Launch", "teams selector exposes the snapshot name");
assert.equal(teamsAfter[0].lifecycle, "active", "teams selector exposes lifecycle changes");
assert.equal(teamsEqual(teamsBefore, teamsAfter), false, "teams equality does not mask a renamed lifecycle change");

const shown = [
  { id: "ws-a", name: "A", tabs: ["one", "two"], active_tab_id: "one", cwd: "/a" },
  { id: "ws-b", name: "B", tabs: ["three"], active_tab_id: "three", cwd: null },
];
const switched = [{ ...shown[0], tabs: [...shown[0].tabs], active_tab_id: "two" }, shown[1]];
assert.equal(workspacesEqualExceptActiveTab(shown, switched), true, "a tab switch alone keeps the workspaces a membership reader sees");
assert.equal(workspacesEqualExceptActiveTab(shown, [{ ...switched[0], tabs: ["one"] }, shown[1]]), false, "a closed tab changes membership");
assert.equal(workspacesEqualExceptActiveTab(shown, [{ ...switched[0], tabs: ["one", "four"] }, shown[1]]), false, "a replaced tab changes membership");
assert.equal(workspacesEqualExceptActiveTab(shown, [{ ...shown[0], cwd: "/moved" }, shown[1]]), false, "a moved workspace changes");
assert.equal(workspacesEqualExceptActiveTab(shown, [{ ...shown[0], name: "Renamed" }, shown[1]]), false, "a renamed workspace changes");
assert.equal(workspacesEqualExceptActiveTab(shown, [shown[1], shown[0]]), false, "reordered workspaces change");
assert.equal(workspacesEqualExceptActiveTab(shown, shown.slice(0, 1)), false, "a closed workspace changes");

console.log("selectors.test.ts: all passed");

const promptTab: Tab = { ...sampleTab("prompt"), pending_prompt_kind: "provider",
  pending_prompt: { question: "Choose", options: [{ label: "One", value: "1" }] } };
const promptState = sampleState({ prompt: promptTab });
promptState.notifications = [{ id: "notice", tab_id: "prompt", workspace_id: null, title: "Choose", body: null,
  severity: "Warning", level: "action_needed", timestamp: 1, read: false,
  answer: { asked_from_tab: "prompt", answered: null, delivered: false },
  actions: [{ type: "respond_prompt_option", label: "One", value: "1",
    identity: { kind: "provider", options: [{ label: "One", value: "1" }] } }] }];
assert.equal(selectTabAsks(promptState, "prompt").length, 1);
assert.equal(selectTabAsks({ ...promptState, notifications: [{ ...promptState.notifications[0], resolved: true }] }, "prompt").length, 0);
assert.equal(selectTabAsks({ ...promptState, tabs: { prompt: { ...promptTab, agent_type: "codex", pending_prompt: null, pending_prompt_kind: null } } }, "prompt").length, 0);
const turnErrorState = sampleState({ prompt: sampleTab("prompt") });
turnErrorState.notifications = [{
  id: "turn-err", tab_id: "prompt", workspace_id: null, title: "Agent stopped",
  body: "The agent stopped: the model service reported an error. Press Retry to continue.",
  severity: "Error", level: "failure", timestamp: 2, read: false,
  condition: "provider_turn_error",
  answer: { asked_from_tab: "prompt", answered: null, delivered: false },
  actions: [{ type: "answer", label: "Retry" }],
}];
assert.equal(selectTabAsks(turnErrorState, "prompt").length, 0);
const billingState = sampleState({ prompt: sampleTab("prompt") });
billingState.notifications = [{
  id: "billing-err", tab_id: "prompt", workspace_id: null, title: "Provider stopped: billing problem",
  body: "Payment problem. Check billing, then try again.",
  severity: "Error", level: "action_needed", timestamp: 3, read: false,
  condition: "provider_access_lost",
  answer: { asked_from_tab: "prompt", answered: null, delivered: false },
  actions: [{ type: "answer", label: "Try again" }],
}];
assert.equal(selectTabAsks(billingState, "prompt").length, 0);
const runtimeQuestionState = sampleState({ prompt: sampleTab("prompt") });
runtimeQuestionState.notifications = [
  {
    id: "rt-perm-open", tab_id: "prompt", workspace_id: null, title: "Agent needs permission",
    body: "Change this file?", severity: "Warning", level: "action_needed", timestamp: 4, read: false,
    condition: "agent_question",
    answer: { asked_from_tab: "prompt", answered: null, delivered: false },
    actions: [{ type: "url", label: "Open tab", value: "domios://tab/prompt" }],
  },
  {
    id: "rt-perm-resolved", tab_id: "prompt", workspace_id: null, title: "Agent needs permission",
    body: "Change this file?", severity: "Warning", level: "action_needed", timestamp: 5, read: true,
    condition: "agent_question", resolved: true,
    answer: { asked_from_tab: "prompt", answered: null, delivered: false },
    actions: [],
  },
  {
    id: "pty-prompt-resolved", tab_id: "prompt", workspace_id: null, title: "Agent needs input",
    body: "Continue?", severity: "Warning", level: "action_needed", timestamp: 6, read: true,
    condition: "pending_prompt", resolved: true,
    answer: { asked_from_tab: "prompt", answered: null, delivered: false },
    actions: [],
  },
  {
    id: "explicit-agent-ask", tab_id: "prompt", workspace_id: null, title: "Need your decision",
    body: "Ship now?", severity: "Info", level: "action_needed", timestamp: 7, read: false,
    answer: { asked_from_tab: "prompt", answered: null, delivered: false },
    actions: [{ type: "answer", label: "Yes" }],
  },
];
assert.deepEqual(
  selectTabAsks(runtimeQuestionState, "prompt").map((n) => n.id),
  ["explicit-agent-ask"],
  "runtime permission/question notices stay out of the asking chat while explicit agent asks remain",
);
