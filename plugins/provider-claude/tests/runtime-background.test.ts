import assert from "node:assert/strict";
import type { RuntimeContext } from "@codeterm/plugin-sdk";
import { runtimePlan, runtimeReduce, runtimeResponse } from "../src/runtime";

function makeCtx(overrides: Partial<RuntimeContext> = {}): RuntimeContext {
  return {
    tabId: "tab-bg",
    cwd: "/repo",
    hostVersion: "1.24.3",
    epoch: 3,
    bindingNonce: "nonce-bg",
    threadId: "sess-bg",
    settings: {},
    activeTurns: [],
    claimedSends: [],
    threadParents: [],
    ...overrides,
  };
}

const ctx = makeCtx();

// 1. stopTask and taskOutput require exact taskId, runToken, and expectedGeneration (no ID-only fallback).
const stopPlan = runtimePlan(ctx, {
  kind: "control",
  threadId: "sess-bg",
  action: "stopTask",
  value: { taskId: "task-1", runToken: "bg_host1_2_1", expectedGeneration: 2 },
});
assert.equal(stopPlan.action.kind, "request");
if (stopPlan.action.kind === "request") {
  assert.equal(stopPlan.action.call.method, "session/stopTask");
  assert.deepEqual(stopPlan.action.call.params, {
    threadId: "sess-bg",
    taskId: "task-1",
    runToken: "bg_host1_2_1",
    expectedGeneration: 2,
  });
}
assert.throws(() => runtimePlan(ctx, {
  kind: "control",
  threadId: "sess-bg",
  action: "stopTask",
  value: { taskId: "task-1", expectedGeneration: 2 },
}));
assert.throws(() => runtimePlan(ctx, {
  kind: "control",
  threadId: "sess-bg",
  action: "taskOutput",
  value: { taskId: "task-1", runToken: "bg_host1_2_1" },
}));

const okStop = runtimeResponse(ctx, {
  kind: "control",
  threadId: "sess-bg",
  action: "stopTask",
  value: { taskId: "task-1", runToken: "bg_host1_2_1", expectedGeneration: 2 },
}, stopPlan.state, {
  kind: "success",
  value: { threadId: "sess-bg", taskId: "task-1", runToken: "bg_host1_2_1", generation: 2, status: "pending" },
});
assert.equal(okStop.kind, "complete");

const mismatchRunToken = runtimeResponse(ctx, {
  kind: "control",
  threadId: "sess-bg",
  action: "stopTask",
  value: { taskId: "task-1", runToken: "bg_host1_2_1", expectedGeneration: 2 },
}, stopPlan.state, {
  kind: "success",
  value: { threadId: "sess-bg", taskId: "task-1", runToken: "bg_host1_2_2", generation: 2, status: "pending" },
});
assert.equal(mismatchRunToken.kind, "refused");

const outPlan = runtimePlan(ctx, {
  kind: "control",
  threadId: "sess-bg",
  action: "taskOutput",
  value: { taskId: "task-1", runToken: "bg_host1_2_1", expectedGeneration: 2 },
});
const missingOutput = runtimeResponse(ctx, {
  kind: "control",
  threadId: "sess-bg",
  action: "taskOutput",
  value: { taskId: "task-1", runToken: "bg_host1_2_1", expectedGeneration: 2 },
}, outPlan.state, {
  kind: "success",
  value: { threadId: "sess-bg", taskId: "task-1", runToken: "bg_host1_2_1", generation: 2 },
});
assert.equal(missingOutput.kind, "refused");

const staleStop = runtimeResponse(ctx, {
  kind: "control",
  threadId: "sess-bg",
  action: "stopTask",
  value: { taskId: "task-1", runToken: "bg_host1_2_1", expectedGeneration: 2 },
}, stopPlan.state, { kind: "error", error: { code: -32012, message: "stale handle" } });
assert.equal(staleStop.kind, "refused");
if (staleStop.kind === "refused") assert.equal(staleStop.reason.code, "binding_mismatch");

// 2. runtimeReduce projects runToken + outputSeq, isolates replacement runs (same taskId), and blocks late progress revival.
const step1 = runtimeReduce(ctx, null, [
  {
    kind: "notification",
    method: "background/taskUpdated",
    params: {
      threadId: "sess-bg",
      task: {
        taskId: "t-1",
        nativeTaskId: "t-1",
        runToken: "bg_host1_1_1",
        toolUseId: "tu-1",
        kind: "shell",
        status: "running",
        isBackgrounded: true,
        canStop: true,
        command: "sleep 30",
        outputTail: "very long output from run A",
        outputSeq: 2,
        startedAtMs: 1_700_000_000_000,
        handleGeneration: 1,
      },
    },
  },
  {
    kind: "notification",
    method: "subagent/updated",
    params: {
      threadId: "sess-bg",
      agentId: "agent-1",
      taskId: "t-sub-1",
      runToken: "bg_host1_1_2",
      handleGeneration: 1,
      toolUseId: "tu-sub-1",
      parentThreadId: "sess-bg",
      ordinal: 1,
      state: "stopped",
      isBackgrounded: true,
    },
  },
]);
const shellEvent = step1.events.find((e) => e.kind === "chatItem" && e.item.id === "bg:task:t-1");
assert.ok(shellEvent && shellEvent.kind === "chatItem");
assert.equal(shellEvent.item.type, "custom");
assert.equal((shellEvent.item.toolInput as Record<string, unknown>).background_run_token, "bg_host1_1_1");
const subTurn = step1.events.find((e) => e.kind === "turnState" && e.threadId === "agent-1");
assert.ok(subTurn && subTurn.kind === "turnState" && subTurn.detail === "interrupted");

// Empty background/tasksChanged replaces membership -> marks t-1 unknown (never completed).
const step2 = runtimeReduce(ctx, step1.state, [
  { kind: "notification", method: "background/tasksChanged", params: { threadId: "sess-bg", tasks: [] } },
]);
const unknownEvent = step2.events.find((e) => e.kind === "chatItem" && e.item.id === "bg:task:t-1");
assert.ok(unknownEvent && unknownEvent.kind === "chatItem");
assert.equal((unknownEvent.item.toolInput as Record<string, unknown>).background_status, "unknown");
assert.equal((unknownEvent.item.toolInput as Record<string, unknown>).background_can_stop, false);

// Stopped outcome followed by late running update for same run cannot revive.
const step3 = runtimeReduce(ctx, step2.state, [
  {
    kind: "notification",
    method: "background/taskUpdated",
    params: {
      threadId: "sess-bg",
      task: { taskId: "t-1", nativeTaskId: "t-1", runToken: "bg_host1_1_1", toolUseId: "tu-1", kind: "shell", status: "stopped", isBackgrounded: true, startedAtMs: 1_700_000_000_000, handleGeneration: 1 },
    },
  },
  {
    kind: "notification",
    method: "background/taskUpdated",
    params: {
      threadId: "sess-bg",
      task: { taskId: "t-1", nativeTaskId: "t-1", runToken: "bg_host1_1_1", toolUseId: "tu-1", kind: "shell", status: "running", isBackgrounded: true, startedAtMs: 1_700_000_000_000, handleGeneration: 1 },
    },
  },
]);
const t1Events = step3.events.filter((e) => e.kind === "chatItem" && e.item.id === "bg:task:t-1");
assert.equal(t1Events.length, 1);
assert.equal(((t1Events[0] as any).item.toolInput as Record<string, unknown>).background_status, "stopped");

// Replacement run B with same taskId and new runToken clears old outputTail and toolUseId from run A.
const step4 = runtimeReduce(ctx, step3.state, [
  {
    kind: "notification",
    method: "background/taskUpdated",
    params: {
      threadId: "sess-bg",
      task: { taskId: "t-1", nativeTaskId: "t-1", runToken: "bg_host1_1_3", toolUseId: "tu-2", kind: "shell", status: "running", isBackgrounded: true, canStop: true, command: "sleep 10", handleGeneration: 1 },
    },
  },
]);
const runBEvent = step4.events.find((e) => e.kind === "chatItem" && e.item.id === "bg:task:t-1");
assert.ok(runBEvent && runBEvent.kind === "chatItem");
const runBInput = runBEvent.item.toolInput as Record<string, unknown>;
assert.equal(runBInput.background_run_token, "bg_host1_1_3");
assert.equal(runBInput.background_tool_use_id, "tu-2");
assert.equal(runBInput.background_output_tail, undefined, "replacement run B must not inherit run A outputTail");

console.log("Claude runtime background tests passed");
