import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DIRECT_LOCAL_OWNER_ORIGIN, LOCAL_OWNER_GENERAL_SCOPE, PINNED_SDK_VERSION } from "../sdk-host/environment.mjs";
import { executeLiveStopTask } from "../sdk-host/backgroundTasks.mjs";
import { RPC_ERROR } from "../sdk-host/protocol.mjs";
import { ClaudeSdkSessionManager } from "../sdk-host/sessionManager.mjs";
import { withTimeout } from "../sdk-host/stream.mjs";

function makeProbeQuery(accountInfo: Record<string, unknown>) {
  const gen: any = (async function* () {})();
  gen.initializationResult = async () => ({ commands: [] });
  gen.accountInfo = async () => accountInfo;
  gen.supportedCommands = async () => [];
  gen.close = async () => {};
  return gen;
}

function createPushStream() {
  const queue: unknown[] = [];
  const waiters: Array<(res: IteratorResult<unknown>) => void> = [];
  let done = false;
  const gen: any = {
    push(msg: unknown) {
      if (done) return;
      const waiter = waiters.shift();
      if (waiter) waiter({ value: msg, done: false });
      else queue.push(msg);
    },
    end() {
      done = true;
      while (waiters.length) waiters.shift()!({ value: undefined, done: true });
    },
    [Symbol.asyncIterator]() { return this; },
    async next() {
      if (queue.length) return { value: queue.shift(), done: false };
      if (done) return { value: undefined, done: true };
      return new Promise((resolve) => waiters.push(resolve));
    },
    async return() {
      this.end();
      return { value: undefined, done: true };
    },
    async close() { this.end(); },
  };
  return gen;
}

async function run() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-bg-host-"));
  const fakeCli = path.join(tmpDir, process.platform === "win32" ? "claude.cmd" : "claude");
  fs.writeFileSync(fakeCli, "echo ok\n");
  fs.chmodSync(fakeCli, 0o755);

  const notifications: Array<{ method: string; params: Record<string, any> }> = [];
  const stopCalls: Array<{ queryIndex: number; taskId: string }> = [];
  const interruptCalls: number[] = [];
  let liveStream: any = null;
  let queryIndex = 0;
  let deferredOutput: { resolve: (val: unknown) => void } | null = null;
  let deferNextOutput = false;
  let deferredStop: { reject: (err: unknown) => void } | null = null;
  const authoritativeRefuseOnce = new Set(["task-refuse", "task-sub-1"]);

  const mgr = new ClaudeSdkSessionManager({
    env: {
      DOMIOS_CLAUDE_EXECUTABLE: fakeCli,
      DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE: LOCAL_OWNER_GENERAL_SCOPE,
      DOMIOS_RUNTIME_SUBSCRIBER_APPROVAL: "approved_verified",
      CODETERM_API_TOKEN: "opaque-configured-secret-999",
      SECRET_TOKEN: "top-secret-xyz",
    },
    nodeVersion: "v22.14.0",
    allocateSessionId: (() => {
      let i = 0;
      return () => `00000000-0000-4000-8000-${String(++i).padStart(12, "0")}`;
    })(),
    emit: (frame: any) => {
      if (frame?.method) notifications.push({ method: frame.method, params: frame.params });
    },
    sdkLoader: async () => ({
      version: PINNED_SDK_VERSION,
      module: {
        query: ({ prompt, options }: any) => {
          if (options?.persistSession === false) {
            return makeProbeQuery({ subscriptionType: "max", email: "owner@example.com" });
          }
          queryIndex += 1;
          const myIndex = queryIndex;
          const stream = createPushStream();
          liveStream = stream;
          stream.initializationResult = async () => ({ commands: [] });
          stream.interrupt = async () => { interruptCalls.push(myIndex); };
          stream.stopTask = async (taskId: string) => {
            stopCalls.push({ queryIndex: myIndex, taskId });
            if (authoritativeRefuseOnce.delete(taskId)) {
              throw Object.assign(new Error("Task busy token=top-secret-xyz"), {
                telemetryMessage: "Claude Code control request failed (stop_task)",
                errorClass: "control_request_failed",
                errorCode: "task_busy",
              });
            }
            if (taskId === "task-transport-err") {
              throw new Error("transport broken");
            }
            if (taskId === "task-nested" && !deferredStop) {
              return new Promise((_, reject) => {
                deferredStop = { reject };
              });
            }
          };
          stream.getTaskOutput = async (taskId: string) => {
            if (deferNextOutput) {
              deferNextOutput = false;
              return new Promise((resolve) => { deferredOutput = { resolve }; });
            }
            return {
              output: `${"x".repeat(33 * 1024)}boundary api_key="quoted-boundary-secret"\nhandle-${myIndex} line 1 for ${taskId} token=top-secret-xyz --token cli-secret-42 configured=opaque-configured-secret-999\nline 2`,
            };
          };

          void (async () => {
            for await (const userMsg of prompt) {
              const sid = userMsg.session_id;
              stream.push({ type: "system", subtype: "init", session_id: sid, model: "haiku", permissionMode: "default" });
              stream.push({ type: "user", session_id: sid, uuid: userMsg.uuid, parent_tool_use_id: null, message: { role: "user", content: "go" } });
              if (myIndex === 1) {
                stream.push({
                  type: "assistant",
                  session_id: sid,
                  message: {
                    id: `msg-${myIndex}`,
                    content: [
                      { type: "tool_use", id: "tu-fg", name: "Bash", input: { command: "echo fg" } },
                      { type: "tool_use", id: "tu-bg-1", name: "Bash", input: { command: "sleep 30 --api-key cmd-leak-77", description: "Wait thirty", run_in_background: true } },
                      { type: "tool_use", id: "tu-bg-2", name: "Bash", input: { command: "sleep 45", description: "Sibling wait", run_in_background: true } },
                      { type: "tool_use", id: "tu-refuse", name: "Bash", input: { command: "sleep 60", description: "Refuse stop", run_in_background: true } },
                      { type: "tool_use", id: "tu-transport", name: "Bash", input: { command: "sleep 65", description: "Transport fail", run_in_background: true } },
                      { type: "tool_use", id: "tu-nested", name: "Bash", input: { command: "sleep 70", description: "Nested stop", run_in_background: true } },
                      { type: "tool_use", id: "tu-sub", name: "Agent", input: { description: "Audit callers", prompt: "inspect", run_in_background: true } },
                    ],
                  },
                });
                stream.push({ type: "system", subtype: "task_started", session_id: sid, task_id: "task-fg", tool_use_id: "tu-fg", task_type: "local_bash", is_backgrounded: false });
                stream.push({ type: "system", subtype: "task_started", session_id: sid, task_id: "task-shell-1", tool_use_id: "tu-bg-1", task_type: "local_bash", is_backgrounded: true });
                stream.push({ type: "system", subtype: "task_started", session_id: sid, task_id: "task-shell-2", tool_use_id: "tu-bg-2", task_type: "local_bash", is_backgrounded: true });
                stream.push({ type: "system", subtype: "task_started", session_id: sid, task_id: "task-refuse", tool_use_id: "tu-refuse", task_type: "local_bash", is_backgrounded: true });
                stream.push({ type: "system", subtype: "task_started", session_id: sid, task_id: "task-transport-err", tool_use_id: "tu-transport", task_type: "local_bash", is_backgrounded: true });
                stream.push({ type: "system", subtype: "task_started", session_id: sid, task_id: "task-nested", tool_use_id: "tu-nested", task_type: "local_bash", is_backgrounded: true });
                stream.push({ type: "system", subtype: "task_started", session_id: sid, task_id: "task-sub-1", agent_id: "agent-sub-1", tool_use_id: "tu-sub", task_type: "local_agent", description: "Audit callers", is_backgrounded: true });
                stream.push({ type: "system", subtype: "task_progress", session_id: sid, task_id: "task-shell-1", summary: "10 of 20 done" });
              } else {
                // Replacement handle reuses task_id "task-shell-1" with a fresh launch.
                stream.push({ type: "system", subtype: "task_started", session_id: sid, task_id: "task-shell-1", tool_use_id: "tu-bg-1-h2", task_type: "local_bash", command: "sleep 99", is_backgrounded: true });
              }
              stream.push({ type: "result", session_id: sid, subtype: "success", is_error: false, usage: { input_tokens: 10, output_tokens: 5 } });
              break;
            }
          })();
          return stream;
        },
      },
    }),
  });

  const latestTask = (taskId: string) =>
    [...notifications].reverse().find((n) => n.method === "background/taskUpdated" && n.params.task?.taskId === taskId)?.params.task;

  try {
    await mgr.handle("initialize", { cwd: tmpDir });
    const started = await mgr.handle("session/start", { cwd: tmpDir, model: "haiku", mode: "approval-required" });
    const threadId = started.threadId;

    await mgr.handle("turn/start", {
      threadId,
      turnId: `${threadId}:turn:1`,
      sendId: "s1",
      prompt: "run tasks",
      hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });

    const shell1RunA = latestTask("task-shell-1");
    assert.ok(shell1RunA?.runToken && shell1RunA?.handleGeneration > 0);
    const refuseTask = latestTask("task-refuse");
    assert.ok(refuseTask?.runToken && refuseTask?.handleGeneration > 0);
    const transportTask = latestTask("task-transport-err");
    assert.ok(transportTask?.runToken && transportTask?.handleGeneration > 0);
    const nestedTaskA = latestTask("task-nested");
    assert.ok(nestedTaskA?.runToken && nestedTaskA?.handleGeneration > 0);
    const subTask = latestTask("task-sub-1");
    assert.ok(subTask?.runToken && subTask?.handleGeneration > 0);

    // Shell tasks never collapse into subagent/updated.
    const subagentUpdates = notifications.filter((n) => n.method === "subagent/updated");
    assert.ok(subagentUpdates.every((n) => n.params.agentId === "agent-sub-1"));
    assert.equal(subagentUpdates[0].params.taskId, "task-sub-1");
    assert.ok(subagentUpdates[0].params.runToken);

    // ID-only stopTask and taskOutput (missing runToken or expectedGeneration) are strictly refused.
    await assert.rejects(
      () => mgr.handle("session/stopTask", { threadId, taskId: "task-shell-1" }),
      (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
    );
    await assert.rejects(
      () => mgr.handle("session/taskOutput", { threadId, taskId: "task-shell-1", runToken: shell1RunA.runToken }),
      (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
    );

    // Foreground task_fg is NOT emitted as live background work and stopTask refuses it.
    assert.ok(!notifications.some((n) => n.method === "background/taskUpdated" && n.params.task?.taskId === "task-fg"));
    await assert.rejects(
      () => mgr.handle("session/stopTask", { threadId, taskId: "task-fg", runToken: shell1RunA.runToken, expectedGeneration: shell1RunA.handleGeneration }),
      (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
    );

    // Stopping by agent_id or tool_use_id is refused; only exact native task_id + runToken is accepted.
    await assert.rejects(
      () => mgr.handle("session/stopTask", { threadId, taskId: "agent-sub-1", runToken: shell1RunA.runToken, expectedGeneration: shell1RunA.handleGeneration }),
      (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
    );
    await assert.rejects(
      () => mgr.handle("session/stopTask", { threadId, taskId: "tu-bg-1", runToken: shell1RunA.runToken, expectedGeneration: shell1RunA.handleGeneration }),
      (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
    );

    // Projected command notifications redact CLI flag secrets before emission.
    assert.ok(!shell1RunA.command?.includes("cmd-leak-77"), "command notification must redact CLI secrets");

    // On-demand bounded redacted preview redacts token-style values, configured secrets, and boundary secrets before slicing.
    const outRes = await mgr.handle("session/taskOutput", {
      threadId,
      taskId: "task-shell-1",
      runToken: shell1RunA.runToken,
      expectedGeneration: shell1RunA.handleGeneration,
      hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    assert.ok(outRes.output.includes("handle-1 line 1 for task-shell-1"));
    assert.ok(!outRes.output.includes("top-secret-xyz"));
    assert.ok(!outRes.output.includes("cli-secret-42"));
    assert.ok(!outRes.output.includes("opaque-configured-secret-999"));
    assert.ok(!outRes.output.includes("quoted-boundary-secret"));
    assert.ok(Buffer.byteLength(outRes.output, "utf8") <= 32 * 1024);
    assert.equal(outRes.runToken, shell1RunA.runToken);
    assert.equal(outRes.outputSeq, 1);

    // Explicit stopTask succeeds on exact run A, never calls interrupt(), preserves sibling, and refuses duplicate stop while pending.
    const stopRes = await mgr.handle("session/stopTask", {
      threadId,
      taskId: "task-shell-1",
      runToken: shell1RunA.runToken,
      expectedGeneration: shell1RunA.handleGeneration,
      hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    assert.equal(stopRes.status, "pending");
    assert.equal(stopRes.runToken, shell1RunA.runToken);
    assert.deepEqual(stopCalls, [{ queryIndex: 1, taskId: "task-shell-1" }]);
    assert.deepEqual(interruptCalls, []);

    // Double stop while stopping is explicitly refused.
    await assert.rejects(
      () => mgr.handle("session/stopTask", {
        threadId,
        taskId: "task-shell-1",
        runToken: shell1RunA.runToken,
        expectedGeneration: shell1RunA.handleGeneration,
        hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
      }),
      (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
    );

    // Authoritative SDK control_request_failed clears stopping/uncertainty, republishes canStop=true,
    // redacts secrets from the refusal message, does not auto-resend, and permits one explicit manual retry.
    const refuseCallsBefore = stopCalls.filter((c) => c.taskId === "task-refuse").length;
    await assert.rejects(
      () => mgr.handle("session/stopTask", {
        threadId,
        taskId: "task-refuse",
        runToken: refuseTask.runToken,
        expectedGeneration: refuseTask.handleGeneration,
        hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
      }),
      (e: any) =>
        e.rpcCode === RPC_ERROR.INTERNAL_ERROR
        && e.message.startsWith("Stop task request was refused by the live runtime:")
        && e.message.includes("Task busy")
        && !e.message.includes("top-secret-xyz"),
    );
    const afterRefuse = latestTask("task-refuse");
    assert.equal(afterRefuse?.stopping, false);
    assert.equal(afterRefuse?.stopUnconfirmed, undefined);
    assert.equal(afterRefuse?.canStop, true);
    assert.equal(stopCalls.filter((c) => c.taskId === "task-refuse").length, refuseCallsBefore + 1);
    assert.deepEqual(interruptCalls, []);

    const retryRefuse = await mgr.handle("session/stopTask", {
      threadId,
      taskId: "task-refuse",
      runToken: refuseTask.runToken,
      expectedGeneration: refuseTask.handleGeneration,
      hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    assert.equal(retryRefuse.status, "pending");
    assert.equal(stopCalls.filter((c) => c.taskId === "task-refuse").length, refuseCallsBefore + 2);
    assert.equal(latestTask("task-shell-2")?.status, "running");

    // Authoritative refusal on a subagent republishes canStop=true on BOTH background/taskUpdated and subagent/updated.
    await assert.rejects(
      () => mgr.handle("session/stopTask", {
        threadId,
        taskId: "task-sub-1",
        runToken: subTask.runToken,
        expectedGeneration: subTask.handleGeneration,
        hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
      }),
      (e: any) => e.rpcCode === RPC_ERROR.INTERNAL_ERROR && e.message.startsWith("Stop task request was refused by the live runtime:"),
    );
    const latestSubTask = latestTask("task-sub-1");
    const latestSubagent = [...notifications].reverse().find((n) => n.method === "subagent/updated" && n.params.agentId === "agent-sub-1")?.params;
    assert.equal(latestSubTask?.stopping, false);
    assert.equal(latestSubTask?.stopUnconfirmed, undefined);
    assert.equal(latestSubTask?.canStop, true);
    assert.equal(latestSubagent?.stopping, false);
    assert.equal(latestSubagent?.stopUnconfirmed, undefined);
    assert.equal(latestSubagent?.canStop, true);
    const retrySub = await mgr.handle("session/stopTask", {
      threadId,
      taskId: "task-sub-1",
      runToken: subTask.runToken,
      expectedGeneration: subTask.handleGeneration,
      hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    assert.equal(retrySub.status, "pending");
    assert.equal(stopCalls.filter((c) => c.taskId === "task-sub-1").length, 2);

    // Generic transport failure (without SDK errorClass="control_request_failed") marks stopUnconfirmed,
    // disables canStop, blocks duplicate stop, and is NOT unblocked by progress or stale membership.
    await assert.rejects(
      () => mgr.handle("session/stopTask", {
        threadId,
        taskId: "task-transport-err",
        runToken: transportTask.runToken,
        expectedGeneration: transportTask.handleGeneration,
        hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
      }),
      (e: any) => e.rpcCode === RPC_ERROR.INTERNAL_ERROR && /unconfirmed/i.test(e.message),
    );
    assert.equal(latestTask("task-transport-err")?.stopUnconfirmed, true);
    assert.equal(latestTask("task-transport-err")?.canStop, false);
    const transportStopCount = stopCalls.filter((c) => c.taskId === "task-transport-err").length;
    await assert.rejects(
      () => mgr.handle("session/stopTask", {
        threadId,
        taskId: "task-transport-err",
        runToken: transportTask.runToken,
        expectedGeneration: transportTask.handleGeneration,
        hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
      }),
      (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
    );
    assert.equal(stopCalls.filter((c) => c.taskId === "task-transport-err").length, transportStopCount);

    // Late progress and stale membership drop + re-list must NOT unblock an unconfirmed stop.
    liveStream.push({ type: "system", subtype: "task_progress", session_id: threadId, task_id: "task-transport-err", summary: "still printing" });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(latestTask("task-transport-err")?.stopUnconfirmed, true);
    assert.equal(latestTask("task-transport-err")?.canStop, false);
    liveStream.push({
      type: "system",
      subtype: "background_tasks_changed",
      session_id: threadId,
      tasks: [{ task_id: "task-shell-2", task_type: "local_bash" }, { task_id: "task-nested", task_type: "local_bash" }],
    });
    await new Promise((r) => setTimeout(r, 15));
    liveStream.push({
      type: "system",
      subtype: "background_tasks_changed",
      session_id: threadId,
      tasks: [
        { task_id: "task-shell-2", task_type: "local_bash" },
        { task_id: "task-nested", task_type: "local_bash" },
        { task_id: "task-transport-err", task_type: "local_bash" },
      ],
    });
    await new Promise((r) => setTimeout(r, 15));
    const reListedSnap = [...notifications].reverse().find((n) => n.method === "background/tasksChanged");
    const reListedTransport = reListedSnap?.params.tasks.find((t: any) => t.taskId === "task-transport-err");
    assert.equal(reListedTransport?.stopUnconfirmed, true);
    assert.equal(reListedTransport?.canStop, false);

    // Nested pending stop for same task is rejected; replacing the run while stop #1 is in flight
    // prevents #1's late control_request_failed from mutating or publishing into the replacement run.
    const nestedStop1 = mgr.handle("session/stopTask", {
      threadId,
      taskId: "task-nested",
      runToken: nestedTaskA.runToken,
      expectedGeneration: nestedTaskA.handleGeneration,
      hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(deferredStop, "nested stop #1 should be in flight");
    await assert.rejects(
      () => mgr.handle("session/stopTask", {
        threadId,
        taskId: "task-nested",
        runToken: nestedTaskA.runToken,
        expectedGeneration: nestedTaskA.handleGeneration,
        hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
      }),
      (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
    );
    assert.equal(stopCalls.filter((c) => c.taskId === "task-nested").length, 1);

    liveStream.push({
      type: "system",
      subtype: "task_started",
      session_id: threadId,
      task_id: "task-nested",
      tool_use_id: "tu-nested-b",
      task_type: "local_bash",
      command: "sleep 71",
      is_backgrounded: true,
    });
    await new Promise((r) => setTimeout(r, 15));
    const nestedTaskB = latestTask("task-nested");
    assert.ok(nestedTaskB?.runToken && nestedTaskB.runToken !== nestedTaskA.runToken);
    const notesBeforeLateNestedReject = notifications.length;
    deferredStop!.reject(Object.assign(new Error("late refusal for replaced run A"), {
      telemetryMessage: "Claude Code control request failed (stop_task)",
      errorClass: "control_request_failed",
    }));
    await assert.rejects(() => nestedStop1, (e: any) => e.rpcCode === RPC_ERROR.INTERNAL_ERROR);
    assert.equal(notifications.length, notesBeforeLateNestedReject, "replaced run A late refusal must not emit into run B");
    assert.equal(latestTask("task-nested")?.runToken, nestedTaskB.runToken);
    assert.equal(latestTask("task-nested")?.canStop, true);

    // Real withTimeout rejection on executeLiveStopTask stays unconfirmed and suppresses duplicate stop.
    const timeoutEvents: any[] = [];
    let timeoutStopInvocations = 0;
    const timeoutTask: any = {
      taskId: "task-timeout",
      nativeTaskId: "task-timeout",
      runToken: "bg_timeout_1_1",
      kind: "shell",
      status: "running",
      isBackgrounded: true,
      stopping: false,
      stopUnconfirmed: false,
      handleGeneration: 1,
    };
    const timeoutSession = {
      sessionId: threadId,
      knownChildren: new Map(),
      backgroundTasks: { handleGeneration: 1, tasks: new Map([["task-timeout", timeoutTask]]) },
    };
    const timeoutHandle = {
      stopTask: () => {
        timeoutStopInvocations += 1;
        return new Promise(() => {});
      },
    };
    const timeoutState = () => ({
      closed: false,
      initialized: true,
      session: timeoutSession,
      liveHandle: { queryHandle: timeoutHandle, generation: 1 },
      reusableQuery: null,
      secrets: [],
    });
    const timeoutFail = (code: number, message: string) => {
      const err: any = new Error(message);
      err.rpcCode = code;
      throw err;
    };
    await assert.rejects(
      () => executeLiveStopTask({
        params: { threadId, taskId: "task-timeout", runToken: "bg_timeout_1_1", expectedGeneration: 1 },
        getState: timeoutState,
        emit: (frame: any) => timeoutEvents.push(frame),
        withTimeout,
        timeoutMs: 25,
        fail: timeoutFail,
      }),
      (e: any) => e.rpcCode === RPC_ERROR.INTERNAL_ERROR && /timed out.*unconfirmed/i.test(e.message),
    );
    assert.equal(timeoutTask.stopping, false);
    assert.equal(timeoutTask.stopUnconfirmed, true);
    assert.equal(timeoutEvents.at(-1)?.params?.task?.canStop, false);
    assert.equal(timeoutEvents.at(-1)?.params?.task?.stopUnconfirmed, true);
    await assert.rejects(
      () => executeLiveStopTask({
        params: { threadId, taskId: "task-timeout", runToken: "bg_timeout_1_1", expectedGeneration: 1 },
        getState: timeoutState,
        emit: (frame: any) => timeoutEvents.push(frame),
        withTimeout,
        timeoutMs: 25,
        fail: timeoutFail,
      }),
      (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
    );
    assert.equal(timeoutStopInvocations, 1);

    // Idle stream delivers task_notification(stopped); terminal stop is refused and late progress cannot revive.
    liveStream.push({ type: "system", subtype: "task_notification", session_id: threadId, task_id: "task-shell-1", task_type: "local_bash", status: "stopped" });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(latestTask("task-shell-1")?.status, "stopped");
    await assert.rejects(
      () => mgr.handle("session/stopTask", {
        threadId,
        taskId: "task-shell-1",
        runToken: shell1RunA.runToken,
        expectedGeneration: shell1RunA.handleGeneration,
        hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
      }),
      (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
    );

    const countBeforeLateProgress = notifications.length;
    liveStream.push({ type: "system", subtype: "task_progress", session_id: threadId, task_id: "task-shell-1", summary: "late progress" });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(notifications.length, countBeforeLateProgress, "late progress cannot revive stopped task");

    // Same-handle same-ID replacement (run B replaces run A with same task_id "task-shell-1"):
    // mints a distinct runToken, rejects stale A actions without hitting SDK, and drops late A output after B starts.
    liveStream.push({ type: "system", subtype: "task_started", session_id: threadId, task_id: "task-shell-1", tool_use_id: "tu-bg-1-b", task_type: "local_bash", command: "sleep 77", is_backgrounded: true });
    await new Promise((r) => setTimeout(r, 15));
    const shell1RunB = latestTask("task-shell-1");
    assert.ok(shell1RunB?.runToken && shell1RunB.runToken !== shell1RunA.runToken);
    assert.equal(shell1RunB.handleGeneration, shell1RunA.handleGeneration);

    const stopCountBeforeStale = stopCalls.length;
    await assert.rejects(
      () => mgr.handle("session/stopTask", {
        threadId,
        taskId: "task-shell-1",
        runToken: shell1RunA.runToken,
        expectedGeneration: shell1RunA.handleGeneration,
        hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
      }),
      (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
    );
    assert.equal(stopCalls.length, stopCountBeforeStale, "stale run A stop must never target run B");

    // Start output read for run B, then replace B with run C on the SAME handle before B's output resolves.
    deferNextOutput = true;
    const inflightB = mgr.handle("session/taskOutput", {
      threadId,
      taskId: "task-shell-1",
      runToken: shell1RunB.runToken,
      expectedGeneration: shell1RunB.handleGeneration,
      hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    await new Promise((r) => setTimeout(r, 10));
    liveStream.push({ type: "system", subtype: "task_started", session_id: threadId, task_id: "task-shell-1", tool_use_id: "tu-bg-1-c", task_type: "local_bash", command: "sleep 88", is_backgrounded: true });
    await new Promise((r) => setTimeout(r, 15));
    const shell1RunC = latestTask("task-shell-1");
    assert.ok(shell1RunC?.runToken && shell1RunC.runToken !== shell1RunB.runToken);
    deferredOutput!.resolve({ output: "stale-B-output-must-not-leak" });
    await assert.rejects(() => inflightB, (e: any) => e.rpcCode === RPC_ERROR.ACCOUNT_MISMATCH);
    assert.equal(latestTask("task-shell-1")?.outputTail, undefined, "late output from replaced run B must never publish into run C");

    // background_tasks_changed empty membership alone marks unknown (never completed), then out-of-order failed reconciles.
    liveStream.push({ type: "system", subtype: "background_tasks_changed", session_id: threadId, tasks: [] });
    await new Promise((r) => setTimeout(r, 15));
    const snapshotNote = [...notifications].reverse().find((n) => n.method === "background/tasksChanged");
    const siblingAfterEmpty = snapshotNote?.params.tasks.find((t: any) => t.taskId === "task-shell-2");
    assert.equal(siblingAfterEmpty?.status, "unknown");
    assert.equal(siblingAfterEmpty?.canStop, false);

    liveStream.push({ type: "system", subtype: "task_notification", session_id: threadId, task_id: "task-shell-2", task_type: "local_bash", status: "failed", exit_code: 101 });
    await new Promise((r) => setTimeout(r, 15));
    const failedNote = latestTask("task-shell-2");
    assert.equal(failedNote?.status, "failed");
    assert.equal(failedNote?.exitCode, 101);

    // Foreground task promoted via task_updated.patch.is_backgrounded becomes live background work.
    liveStream.push({ type: "system", subtype: "task_updated", session_id: threadId, task_id: "task-fg", patch: { is_backgrounded: true } });
    await new Promise((r) => setTimeout(r, 15));
    const promotedNote = latestTask("task-fg");
    assert.equal(promotedNote?.status, "running");
    assert.equal(promotedNote?.isBackgrounded, true);
    assert.equal(promotedNote?.command, "echo fg");

    // Replacing handle (handle 1 exits, handle 2 starts with same task_id "task-shell-1"):
    // old handle 1 run C token/generation is rejected; new handle 2 run D stop succeeds on handle 2.
    liveStream.end();
    await new Promise((r) => setTimeout(r, 20));
    await mgr.handle("turn/start", {
      threadId,
      turnId: `${threadId}:turn:2`,
      sendId: "s2",
      prompt: "second handle",
      hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    const shell1RunD = latestTask("task-shell-1");
    assert.ok(shell1RunD?.handleGeneration > shell1RunC.handleGeneration);
    assert.notEqual(shell1RunD.runToken, shell1RunC.runToken);

    const stopCountBeforeOldHandle = stopCalls.length;
    await assert.rejects(
      () => mgr.handle("session/stopTask", {
        threadId,
        taskId: "task-shell-1",
        runToken: shell1RunC.runToken,
        expectedGeneration: shell1RunC.handleGeneration,
        hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
      }),
      (e: any) => e.rpcCode === RPC_ERROR.ACCOUNT_MISMATCH,
    );
    await assert.rejects(
      () => mgr.handle("session/taskOutput", {
        threadId,
        taskId: "task-shell-1",
        runToken: shell1RunC.runToken,
        expectedGeneration: shell1RunC.handleGeneration,
        hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
      }),
      (e: any) => e.rpcCode === RPC_ERROR.ACCOUNT_MISMATCH,
    );
    assert.equal(stopCalls.length, stopCountBeforeOldHandle, "stale handle generation must never target replacement handle");

    const stopRunD = await mgr.handle("session/stopTask", {
      threadId,
      taskId: "task-shell-1",
      runToken: shell1RunD.runToken,
      expectedGeneration: shell1RunD.handleGeneration,
      hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    assert.equal(stopRunD.status, "pending");
    assert.deepEqual(stopCalls.at(-1), { queryIndex: 2, taskId: "task-shell-1" });

    await mgr.close();
    console.log("Claude SDK host background tests passed");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

void run();
