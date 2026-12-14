import assert from "node:assert/strict";
import { dockedTabFailure, headerRestoreStageView, restoreActivityVisible, restorePanelOwnsBody, restoreStageView, transcriptLoadingStageView } from "./restoreStageView";
import { chatSessionId } from "./tabActivity";
import type { Tab } from "./types";

const tab: Partial<Tab> = { agent_type: "fixture", agent_session_id: "saved", frozen: true,
  boot_stage: "agent_ready", agent_runtime_state: { state: "loaded", epoch: 1 } };
assert.equal(restoreStageView(tab).phase, "sleeping");
for (const frozen of [true, false]) {
  const shell: Partial<Tab> = { backing: { kind: "pty" }, frozen, boot_stage: "pty_starting" };
  assert.equal(restorePanelOwnsBody(shell, { requested: true }, restoreStageView(shell)), false);
}
const queued = restoreStageView(tab, { requested: true });
assert.equal(queued.phase, "restoring");
assert.equal(queued.current, -1);
assert(queued.steps.every(step => step.state === "pending"));
const awake = { ...tab, frozen: false };
const firstTurnTab: Partial<Tab> = {
  agent_type: "lazy-fixture", backing: { kind: "pty" }, agent_session_id: null,
  frozen: false, agent_booting: false, boot_stage: "provider_ready",
  pty_id: "own-pty", session_binding_nonce: "own-nonce",
  provisional_launch: { pty_id: "own-pty", binding_nonce: "own-nonce", reason: "opaque",
    awaiting_binding_ack: true, first_turn_input_ready: true, first_turn_payload_written: false },
};
assert.equal(restoreStageView(firstTurnTab).phase, "ready");
assert.equal(restorePanelOwnsBody(firstTurnTab, { requested: true }, restoreStageView(firstTurnTab)), false);
for (const changed of [
  { ...firstTurnTab, session_binding_nonce: "foreign-nonce" },
  { ...firstTurnTab, pty_id: "foreign-pty" },
  { ...firstTurnTab, agent_booting: true },
]) assert.equal(restoreStageView(changed).phase, "restoring");
assert.equal(restoreStageView({ ...firstTurnTab, frozen: true }).phase, "sleeping");
for (const [boot_stage, current] of [["pty_starting", 0], ["reader_ready", 0], ["agent_launching", 1], ["launch_written", 1], ["provider_ready", 2], ["launch_binding_unconfirmed", 2]] as const) {
  const view = restoreStageView({ ...awake, boot_stage });
  assert.equal(view.phase, "restoring");
  assert.equal(view.current, current);
}
const queuedTab: Partial<Tab> = { agent_type: "fixture", agent_session_id: "saved", backing: { kind: "pty" }, boot_stage: "pty_starting", agent_booting: true };
const queuedChat: Partial<Tab> = { ...queuedTab, backing: { kind: "chat_backend", plugin_id: "fixture", session_id: "saved" }, boot_stage: "agent_launching" };
for (const waiting of [queuedTab, queuedChat, { ...queuedChat, agent_runtime_state: { state: "loaded" as const, epoch: 1 } }]) {
  assert.equal(restoreStageView(waiting).waiting, true);
  assert.equal(transcriptLoadingStageView(waiting).label, restoreStageView(waiting).label);
}
for (const started of [{ ...queuedTab, pty_id: "own-pty" }, { ...queuedTab, boot_stage: "agent_launching" as const },
  { ...queuedChat, agent_runtime_state: { state: "loading" as const, epoch: 1 } }, { ...queuedTab, boot_stage: "spawn_failed" as const }]) {
  assert.equal(restoreStageView(started).waiting, false);
}
assert.equal(restoreStageView(awake).phase, "ready");
const signInTab: Partial<Tab> = { ...awake, agent_runtime_state: { state: "loginPending", epoch: 3, auth: "signedOut", loginMethods: ["browser"] } };
const signInView = restoreStageView(signInTab, { requested: true });
assert.equal(signInView.phase, "attention");
assert.equal(restorePanelOwnsBody(signInTab, { requested: true }, signInView), false);
const transcriptPending = transcriptLoadingStageView(awake);
assert.equal(transcriptPending.phase, "restoring");
assert.equal(transcriptPending.steps[transcriptPending.steps.length - 1]?.state, "pending");
assert.equal(transcriptPending.steps[transcriptPending.current].state, "current");
assert.equal(restoreStageView(awake, { requested: true }).phase, "ready");
assert(restoreStageView(awake).steps.every(step => step.state === "complete"));
assert.equal(restoreStageView({ ...awake, boot_stage: "awaiting_owner_prompt" }).phase, "attention");
const failed = restoreStageView({ ...awake, boot_stage: "spawn_failed", boot_failure_reason: "opaque-error" });
assert.equal(failed.phase, "failed");
assert.equal(failed.detail, "opaque-error");
assert.equal(restorePanelOwnsBody({ ...awake, boot_stage: "spawn_failed" }, { requested: true }, failed), false);
assert.equal(restoreStageView(tab, { refusal: "Wake refused" }).detail, "Wake refused");
assert.equal(restoreStageView({ ...awake, boot_stage: "spawn_failed" }, { pending: true }).phase, "failed");
const workspaceRefusal = JSON.stringify({ code: "workspace_cwd_missing" });
assert.equal(restoreStageView({ ...tab, boot_failure_reason: workspaceRefusal }, { requested: true }).phase, "failed");
assert.equal(restoreStageView({ ...awake, boot_failure_reason: workspaceRefusal }, { requested: true }).detail, workspaceRefusal);
const runtime: Partial<Tab> = { backing: { kind: "chat_backend", plugin_id: "fixture", session_id: "saved" }, agent_runtime_state: { state: "loading", epoch: 2 } };
assert.equal(restoreStageView(runtime).current, 0);
assert.equal(restoreStageView({ ...runtime, boot_stage: "agent_launching" }).current, 0);
assert.equal(restoreStageView({ ...runtime, agent_runtime_state: { state: "loaded", epoch: 2 } }).phase, "ready");
assert.equal(restoreStageView({ ...runtime, agent_runtime_state: { state: "degraded", reason: "native-error", epoch: 2 } }).detail, "native-error");
const deadlineRuntime = { ...runtime, backing: { kind: "chat_backend" as const, plugin_id: "fixture", session_id: "saved" },
  boot_stage: "agent_ready" as const, session_bound: true,
  agent_runtime_state: { state: "degraded" as const, reason: "Deadline: opaque", epoch: 2 } };
const deadlineView = restoreStageView(deadlineRuntime);
assert.equal(deadlineView.phase, "restoring");
assert.equal(deadlineView.current, 2);
assert(deadlineView.hint);
assert.equal(restoreActivityVisible(deadlineRuntime, {}, deadlineView, true), false);
assert.equal(restoreActivityVisible(deadlineRuntime, {}, deadlineView, false), true);
const attachedWithoutStage = { ...deadlineRuntime, boot_stage: undefined };
assert.equal(restoreActivityVisible(attachedWithoutStage, {}, restoreStageView(attachedWithoutStage), true), false);
for (const changed of [
  { ...deadlineRuntime, frozen: true },
  { ...deadlineRuntime, agent_booting: true },
  { ...deadlineRuntime, boot_stage: "agent_launching" as const },
]) assert.equal(restoreActivityVisible(changed, {}, restoreStageView(changed), true), true);
assert.equal(restoreActivityVisible(deadlineRuntime, { pending: true }, deadlineView, true), true);
assert.equal(restoreActivityVisible(deadlineRuntime, { refusal: "Wake refused" }, restoreStageView(deadlineRuntime, { refusal: "Wake refused" }), true), true);
const recoveredView = restoreStageView({ ...deadlineRuntime, agent_runtime_state: { state: "loaded" as const, epoch: 3 } });
assert.equal(recoveredView.phase, "ready");
assert.equal(recoveredView.hint, null);
const terminalRuntime = restoreStageView({ ...deadlineRuntime,
  agent_runtime_state: { state: "degraded" as const, reason: "ProcessExited: runtime exited", epoch: 3 } });
assert.equal(terminalRuntime.phase, "failed");
assert.equal(restoreActivityVisible(deadlineRuntime, {}, terminalRuntime, true), true);
assert.equal(restoreStageView({ boot_stage: "shell_ready" }).phase, "ready");
assert.equal(restoreStageView({ boot_stage: "pty_spawned" }).phase, "restoring");
assert.equal(restoreStageView({ boot_stage: "launch_deadline_elapsed", boot_failure_reason: "still connecting" }).phase, "restoring");
assert.equal(headerRestoreStageView(tab, {}, restoreStageView(tab)), null);
assert.equal(headerRestoreStageView(tab, { requested: true }, queued)?.label, "Restoring…");
const wakingUnfrozen: Partial<Tab> = { ...awake, slept_at_ms: 1000, boot_stage: "agent_launching" };
assert.equal(headerRestoreStageView(wakingUnfrozen, { requested: true }, restoreStageView(wakingUnfrozen, { requested: true }))?.label, "Restoring…");
const freshLaunch: Partial<Tab> = { ...awake, slept_at_ms: null, boot_stage: "agent_launching", agent_booting: true };
assert.equal(headerRestoreStageView(freshLaunch, {}, restoreStageView(freshLaunch))?.label, "Starting…");
assert.equal(headerRestoreStageView(awake, { pending: true }, restoreStageView(awake)), null);
assert.equal(headerRestoreStageView(awake, {}, restoreStageView(awake)), null);
assert.equal(headerRestoreStageView(awake, {}, failed), null);
assert.equal(headerRestoreStageView(signInTab, {}, signInView), null);
// A failed automatic recovery keeps its session: the transcript stays and the failure docks with Restart.
const failedRecovery: Partial<Tab> = { backing: { kind: "pty" } as Tab["backing"], agent_type: "fixture", agent_session_id: "kept",
  boot_stage: "spawn_failed", boot_failure_reason: "opaque-cause", agent_booting: false };
assert.equal(chatSessionId(failedRecovery), "kept");
assert.equal(dockedTabFailure(failedRecovery)?.recovery, "restart");
assert.equal(restorePanelOwnsBody(failedRecovery, {}, restoreStageView(failedRecovery)), false);
const laterRuntimeFailure = restoreStageView({
  ...awake,
  boot_stage: "agent_ready",
  boot_failure_reason: "stale-old-boot-failure",
  agent_runtime_state: { state: "degraded", reason: "current-runtime-error", epoch: 4 },
});
assert.equal(laterRuntimeFailure.phase, "failed");
assert.equal(laterRuntimeFailure.detail, "current-runtime-error");
assert.equal(restoreStageView({ ...freshLaunch, agent_runtime_state: { state: "loading", epoch: 0, startupNote: "opaque-progress" } }).hint, "opaque-progress");
assert.equal(restoreStageView({ ...awake, boot_stage: "agent_ready", agent_runtime_state: { state: "degraded", epoch: 0, startupNote: "opaque-progress" } }).hint, null);
// A tab stopped quietly during wake is neither restoring nor failed.
const stoppedQuietly: Partial<Tab> = {
  backing: { kind: "chat_backend", plugin_id: "fixture", session_id: "saved" },
  agent_type: "fixture",
  agent_session_id: "saved",
  frozen: false,
  agent_booting: false,
  boot_stage: undefined,
  agent_runtime_state: { state: "unloaded", epoch: 2 },
};
const stoppedView = restoreStageView(stoppedQuietly);
assert.equal(stoppedView.phase, "ready");
assert.equal(headerRestoreStageView(stoppedQuietly, {}, stoppedView), null);
assert.equal(restorePanelOwnsBody(stoppedQuietly, {}, stoppedView), false);
assert.equal(dockedTabFailure(stoppedQuietly), null);
// A degraded wake whose booting flag already cleared never stays stuck in Restoring.
const failedDuringLaunch: Partial<Tab> = {
  ...stoppedQuietly,
  boot_stage: "agent_launching",
  agent_runtime_state: { state: "degraded", reason: "opaque-wake-failure", epoch: 2 },
};
assert.equal(restoreStageView(failedDuringLaunch).phase, "failed");
assert.equal(headerRestoreStageView(failedDuringLaunch, {}, restoreStageView(failedDuringLaunch)), null);
console.log("restore stages: sleeping, requested, backend, session, connection, readiness, prompt and failure passed");
