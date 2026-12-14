import assert from "node:assert/strict";
import { idleBackgroundLabel, readableActivityLine, tabActivity, type TabActivityInput, type TabActivity } from "./tabActivity";
import type { BootStage, TabStatus } from "./types";
import { aggregateTabStatuses, countWorkingTabs } from "../components/Sidebar/tabStatuses";
import type { Tab } from "./types";

const agent: TabActivityInput = { tab_type: "Terminal", agent_type: "fixture", agent_session_id: "bound-session" };
const background: TabActivityInput["provider_signals"] = { auth: null, api_error: null, permission_mode: null, background: { running: { shell: "", child: "Inspect" }, kinds: { shell: "shell", child: "subagent" }, overflow: false, history_incomplete: false, history_initialized: true } };
const finishedWithBackground = tabActivity({ ...agent, provider_signals: background, agent_state: { state: "idle" } }, "Idle");
assert.deepEqual([finishedWithBackground.kind, finishedWithBackground.canStop, finishedWithBackground.backgroundTasks], ["idle", false, 2]);
assert.equal(idleBackgroundLabel(finishedWithBackground), "1 background command running · 1 sub-agent running");
const wokenByBackground = tabActivity({ ...agent, provider_signals: background, agent_state: { state: "working" } }, "Working");
assert.deepEqual([wokenByBackground.kind, wokenByBackground.canStop, wokenByBackground.backgroundTasks], ["working", true, 2]);
assert.equal(tabActivity({ ...agent, provider_signals: background, agent_state: { state: "question" } }, "Waiting").status, "Waiting");
const cases: Array<[string, TabActivityInput | null, TabStatus | null, TabActivity["kind"], boolean, boolean]> = [
  ["unknown", null, null, "idle", false, false],
  ["published work without detail", agent, "Working", "working", true, true],
  ["published work with idle detail", { ...agent, agent_state: { state: "idle" } }, "Working", "working", true, true],
  ["published idle retires working detail", { ...agent, agent_state: { state: "working" } }, "Idle", "idle", false, false],
  ["tracker waiting", agent, "Waiting", "waiting-on-user", false, false],
  ["unpublished work stays idle", { ...agent, agent_state: { state: "working" } }, null, "idle", false, false],
  ["unbound provider working", { ...agent, agent_session_id: null, agent_state: { state: "working" } }, "Working", "starting", false, false],
  ["provider work during launch", { ...agent, boot_stage: "launch_written", agent_state: { state: "working" } }, "Working", "starting", false, false],
  ["published question", { ...agent, agent_state: { state: "question" } }, "Waiting", "waiting-on-user", false, false],
  ["agent_ready beats agent_booting", { ...agent, agent_booting: true, boot_stage: "agent_ready" }, "Idle", "idle", false, false],
  ["booting", { ...agent, agent_booting: true }, "Working", "starting", false, false],
  ["launch written", { ...agent, boot_stage: "launch_written" }, null, "starting", false, false],
  ["lazy composer ready before session creation", { ...agent, agent_session_id: null, boot_stage: "agent_ready" }, "Idle", "idle", false, false],
  ["ready stage stays idle", { ...agent, boot_stage: "agent_ready" }, "Idle", "idle", false, false],
  ["reattached stage stays idle", { ...agent, boot_stage: "pty_reattached" }, null, "idle", false, false],
  ["owner prompt", { ...agent, boot_stage: "awaiting_owner_prompt" }, "Working", "waiting-on-user", false, false],
  ["spawn failed", { ...agent, boot_stage: "spawn_failed" }, "Working", "failed", false, false],
  ["dead outranks prompt", { ...agent, boot_stage: "awaiting_owner_prompt" }, "Dead", "failed", false, false],
  ["tracker error", agent, "Error", "failed", false, false],
  ["shell running", { tab_type: "Terminal", shell_command_state: { activity: "running", last_exit_code: null } }, "Idle", "working", true, true],
  ["ready shell command", { tab_type: "Terminal", boot_stage: "shell_ready", shell_command_state: { activity: "running", last_exit_code: null } }, "Working", "working", true, true],
  ["shell idle ignores output churn", { tab_type: "Terminal", shell_command_state: { activity: "idle", last_exit_code: 0 } }, "Working", "idle", false, false],
  ["bound chat backend", { backing: { kind: "chat_backend", plugin_id: "fixture", session_id: "chat-session" }, agent_state: { state: "working" } }, "Working", "working", true, true],
];

for (const [name, tab, status, kind, active, canStop] of cases) {
  const result = tabActivity(tab, status);
  assert.equal(result.kind, kind, name);
  assert.equal(result.active, active, name);
  assert.equal(result.canStop, canStop, name);
  assert.equal(result.status === "Working", kind === "working", name);
}

const startingStages: BootStage[] = ["pty_starting", "pty_spawned", "reader_ready", "shell_ready", "agent_launching", "launch_written", "provider_ready", "preparing_role_instructions", "delivering_instructions", "launch_deadline_elapsed", "launch_binding_unconfirmed"];
for (const boot_stage of startingStages) {
  const activity = tabActivity({ ...agent, boot_stage, agent_state: { state: "working" } }, "Working");
  assert.equal(activity.kind, "starting", boot_stage);
  assert.equal(activity.active, false, boot_stage);
  assert.equal(activity.status, "Idle", boot_stage);
  assert.equal(activity.canStop, false, boot_stage);
}
const tabs = Object.fromEntries(startingStages.map((boot_stage) => [boot_stage, { ...agent, id: boot_stage, boot_stage } as Tab]));
const statuses = Object.fromEntries(startingStages.map((stage) => [stage, "Working" as const]));
assert.equal(aggregateTabStatuses(startingStages, statuses, tabs), "Idle");
assert.equal(Object.values(tabs).filter((tab) => tabActivity(tab, "Working").active).length, 0);
assert.equal(Object.values(tabs).filter((tab) => tabActivity(tab, "Working").status === "Working").length, 0);

assert.equal(tabActivity({ ...agent, agent_state: { state: "question", subtype: "permission" } }, "Waiting").subtype, "permission");
const pending = { question: "question-token", options: [] };
assert.equal(tabActivity({ ...agent, pending_prompt: pending }, "Waiting").label, pending.question);
assert.equal(tabActivity({ ...agent, agent_state: { state: "idle", phase: "thinking" } }, "Working").phase, "work");
assert.equal(tabActivity({ ...agent, agent_state: { state: "question", phase: "thinking" } }, "Waiting").phase, "work");
assert.equal(tabActivity({ ...agent, boot_stage: "agent_launching", agent_state: { state: "working", phase: "thinking" } }, "Working").phase, "work");
assert.equal(tabActivity({ ...agent, agent_state: { state: "working", phase: "thinking" } }, "Working").phase, "thinking");
assert.equal(tabActivity({ ...agent, agent_state: { state: "working", phase: "streaming", status_line: " Writing " } }, "Working").label, "Writing");
assert.equal(tabActivity({ ...agent, agent_state: { state: "working", phase: "streaming" } }, "Working").phase, "streaming");
const compacting = tabActivity({ ...agent, agent_state: { state: "working", phase: "compacting" } }, "Working");
assert.equal(compacting.kind, "working");
assert.equal(compacting.phase, "compacting");
assert.equal(compacting.genericWork, false);
assert.notEqual(compacting.label, tabActivity({ ...agent, agent_state: { state: "working" } }, "Working").label);
assert.equal(tabActivity({ ...agent, agent_state: { state: "working", phase: "compacting", status_line: "Reading" } }, "Working").label, compacting.label);
for (const backing of [undefined, { kind: "chat_backend", plugin_id: "another-fixture", session_id: "thread" }] as const) {
  const input = { ...agent, backing, agent_state: { state: "working", phase: "compacting" } } as const;
  assert.equal(tabActivity(input, "Working").phase, "compacting");
  assert.equal(tabActivity(input, "Working").canStop, true);
  for (const state of ["idle", "question"] as const) {
    assert.equal(tabActivity({ ...input, agent_state: { state, phase: "compacting" } }).phase, "work");
  }
  for (const status of ["Dead", "Error"] as const) {
    assert.equal(tabActivity(input, status).phase, "work");
  }
  assert.equal(tabActivity({ ...input, agent_state: { state: "working" } }, "Working").phase, "work");
}
const interrupted = tabActivity({ ...agent, agent_state: { state: "idle", phase: "interrupted" } }, "Idle");
assert.equal(interrupted.kind, "idle");
assert.notEqual(interrupted.label, tabActivity({ ...agent, agent_state: { state: "idle", phase: "failed" } }, "Idle").label);
assert.equal(tabActivity({ ...agent, agent_state: { state: "question", subtype: "error" } }, "Waiting").kind, "waiting-on-user");
const providerSignals = { auth: null, api_error: "usage_limit" as const, permission_mode: null };
assert.equal(tabActivity({ ...agent, provider_signals: providerSignals }).label, "Usage limit reached");
assert.equal(tabActivity({ ...agent, pending_prompt: pending, provider_signals: providerSignals }, "Waiting").label, pending.question);
assert.equal(tabActivity({ ...agent, agent_state: { state: "working" }, provider_signals: providerSignals }, "Working").label, "Working");
console.log(`tab activity: ${cases.length} table cases, ${startingStages.length} boot stages and working-count checks passed`);

assert.equal(tabActivity({ ...agent, frozen: true }, "Working").active, false);
assert.equal(tabActivity({ ...agent, frozen: true }, "Working").launching, false);

const ended = tabActivity({ ...agent, role: "Worker" } as TabActivityInput, "Dead");
assert.equal(ended.label, "Ended", "a dead role tab reads as ended, not as a launch failure");
assert.equal(ended.active, false, "a dead role tab is never a live worker");
assert.equal(ended.status, "Dead");
assert.equal(tabActivity({ ...agent, boot_stage: "spawn_failed" }, "Working").label, "Launch failed");
const degradedLive = tabActivity({ ...agent, backing: { kind: "chat_backend", plugin_id: "fixture", session_id: "bound-session" }, boot_stage: "agent_ready",
  agent_runtime_state: { state: "degraded", epoch: 1, failureCode: "provider_refused", reason: "opaque deadline exceeded; runtime recovery required" } }, "Working");
assert.equal(degradedLive.label, "Runtime needs recovery", "a launched session that degraded is not a launch failure");
assert.equal(degradedLive.failure?.recovery, "restart");
assert.equal(degradedLive.canStop, false, "a degraded runtime owns no stoppable turn");
assert.equal(tabActivity({ ...agent, agent_state: { state: "working" } }, "Working").failure, undefined);

assert.equal(readableActivityLine('"C:\\Users\\User\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe" -Command Get-Content x'), "pwsh -Command Get-Content x", "a quoted escaped program path reads as its name");
assert.equal(readableActivityLine("/opt/homebrew/bin/node script.mjs"), "node script.mjs", "an unquoted absolute program reads as its name");
assert.equal(readableActivityLine("Reading files"), "Reading files", "ordinary status text is unchanged");
const commandQuestion = tabActivity({ ...agent, pending_prompt: { question: '"C:\\Windows\\pwsh.exe" -Command Set-Content x' } } as TabActivityInput, "Waiting");
assert.notEqual(commandQuestion.label.includes("\\"), true, "a raw command approval does not show its path");
assert.equal(tabActivity({ ...agent, pending_prompt: { question: "Which file?" } } as TabActivityInput, "Waiting").label, "Which file?", "a real question keeps its text");
const choices = [{ label: "label-a", value: "value-a" }, { label: "label-b", value: "value-b" }];
const toolApproval = { question: "title-token\ndetail-token\nask-token", options: choices };
const chatBacking = { kind: "chat_backend", plugin_id: "fixture", session_id: "chat-session" } as const;
const chatApproval = tabActivity({ ...agent, backing: chatBacking, pending_prompt_kind: "permission", pending_prompt: {
  ...toolApproval, request_id: "bound-request",
} }, "Waiting").label;
assert.equal(chatApproval, "Waiting for your permission", "a chat runtime approval summarises instead of repeating its question");
assert.ok(!chatApproval.includes("title-token"));
assert.equal(tabActivity({ ...agent, pending_prompt: { question: "short-token", options: choices }, pending_prompt_kind: "permission" } as TabActivityInput, "Waiting").label, "Waiting for your permission");
assert.equal(tabActivity({ ...agent, pending_prompt: toolApproval, agent_state: { state: "question", subtype: "permission" } } as TabActivityInput, "Waiting").label, "Waiting for your permission");
assert.equal(tabActivity({ ...agent, pending_prompt: toolApproval } as TabActivityInput, "Waiting").label, "Waiting for your answer", "a multi-line question is summarised");
assert.equal(tabActivity({ ...agent, pending_prompt: { question: "x".repeat(81), options: choices } } as TabActivityInput, "Waiting").label, "Waiting for your answer", "a long question is summarised");

const runtimeBgBase: Tab = {
  id: "rt-bg",
  title: "Runtime",
  tab_type: "Terminal",
  pty_id: null,
  cwd: "/work",
  agent_type: "fixture-runtime",
  agent_session_id: "root-session",
  session_binding_nonce: "nonce-1",
  backing: { kind: "chat_backend", plugin_id: "fixture-runtime", session_id: "root-session" },
  boot_stage: "agent_ready",
  agent_state: { state: "idle" },
  agent_runtime_state: {
    state: "loaded",
    epoch: 3,
    backgroundProcesses: {
      rootThreadId: "root-session",
      bindingNonce: "nonce-1",
      epoch: 3,
      processes: [{
        threadId: "root-session",
        processId: "os:5000:100",
        itemId: "os-bg:5000:100",
        command: "cargo nextest run",
        cwd: "/work",
        osPid: 5000,
      }],
    },
  },
};
const idleWithRuntimeBg = tabActivity(runtimeBgBase, "Idle");
assert.equal(idleWithRuntimeBg.kind, "idle", "runtime background process preserves idle turn send readiness");
assert.equal(idleWithRuntimeBg.active, false);
assert.equal(idleWithRuntimeBg.canStop, false);
assert.equal(idleWithRuntimeBg.backgroundTasks, 1);
assert.equal(aggregateTabStatuses(["rt-bg"], { "rt-bg": "Idle" }, { "rt-bg": runtimeBgBase }), "Idle");
assert.equal(countWorkingTabs([runtimeBgBase], { "rt-bg": "Idle" }), 0);

const staleEpochBg: Tab = {
  ...runtimeBgBase,
  agent_runtime_state: { ...runtimeBgBase.agent_runtime_state!, epoch: 4 },
};
assert.equal(tabActivity(staleEpochBg, "Idle").backgroundTasks, 0, "stale background process epoch is ignored");
const clearedRuntimeBg: Tab = {
  ...runtimeBgBase,
  agent_runtime_state: { state: "loaded", epoch: 3 },
};
assert.equal(tabActivity(clearedRuntimeBg, "Idle").backgroundTasks, 0);
assert.equal(aggregateTabStatuses(["rt-bg"], { "rt-bg": "Idle" }, { "rt-bg": clearedRuntimeBg }), "Idle");
assert.equal(countWorkingTabs([clearedRuntimeBg], { "rt-bg": "Idle" }), 0);

const groupedRuntimeBg: Tab = {
  ...runtimeBgBase,
  agent_runtime_state: {
    state: "loaded",
    epoch: 3,
    backgroundProcesses: {
      rootThreadId: "root-session",
      bindingNonce: "nonce-1",
      epoch: 3,
      processes: [
        { threadId: "root-session", processId: "p-main", itemId: "i-main", command: "bash scripts/build.sh check", cwd: "/repo", osPid: 41208, parentOsPid: 41200 },
        { threadId: "root-session", processId: "p-sub", itemId: "i-sub", command: "bash scripts/build.sh check", cwd: "/repo", osPid: 41231, parentOsPid: 41208 },
        { threadId: "root-session", processId: "p-tee", itemId: "i-tee", command: "tee -a /tmp/build.log", cwd: "/repo", osPid: 41209, parentOsPid: 41200 },
        { threadId: "root-session", processId: "p-sc", itemId: "i-sc", command: "sccache", cwd: "/repo", osPid: 40977, parentOsPid: 41231 },
      ],
    },
  },
};
const groupedActivity = tabActivity(groupedRuntimeBg, "Idle");
assert.equal(groupedActivity.backgroundProcesses, 1, "grouped process tree counts as one top-level command");
assert.equal(groupedActivity.backgroundTasks, 1, "grouped process tree never inflates backgroundTasks");

const observed = (pid: number, command: string) => ({
  threadId: "root-session", processId: `os:${pid}:1`, itemId: `os-bg:${pid}:1`, command, cwd: "/work", osPid: pid,
});
const twoCommands = tabActivity({
  ...runtimeBgBase,
  provider_signals: { auth: null, api_error: null, permission_mode: null, background: { running: { a: "sleep 600", b: "npm run dev" }, kinds: { a: "shell", b: "shell" }, overflow: false, history_incomplete: false, history_initialized: true } },
  agent_runtime_state: {
    state: "loaded", epoch: 3,
    backgroundProcesses: { rootThreadId: "root-session", bindingNonce: "nonce-1", epoch: 3,
      processes: [observed(1, "sleep 600"), observed(2, "bash"), observed(3, "npm run dev"), observed(4, "node server.js")] },
  },
}, "Idle");
assert.deepEqual([twoCommands.backgroundTasks, twoCommands.backgroundProcesses], [2, 2], "observed processes are not counted beside the provider's commands");
