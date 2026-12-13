import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DIRECT_LOCAL_OWNER_ORIGIN, LOCAL_OWNER_GENERAL_SCOPE, PINNED_SDK_VERSION } from "../sdk-host/environment.mjs";
import {
  createBackgroundTaskLedger,
  executeLiveStopTask,
  reconcileToolResultBackgroundWork,
} from "../sdk-host/backgroundTasks.mjs";
import { RPC_ERROR } from "../sdk-host/protocol.mjs";
import { ClaudeSdkSessionManager } from "../sdk-host/sessionManager.mjs";
import { withTimeout } from "../sdk-host/stream.mjs";

const FAIL_BOUND_MS = 2_000;

function bound<T>(promise: Promise<T>, label: string): Promise<T> {
  return withTimeout(promise, FAIL_BOUND_MS, label);
}

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeProbeQuery(accountInfo: Record<string, unknown>) {
  const gen: any = (async function* () {})();
  gen.initializationResult = async () => ({ commands: [] });
  gen.accountInfo = async () => accountInfo;
  gen.supportedCommands = async () => [];
  gen.close = async () => {};
  return gen;
}

function createPushStream() {
  const queue: Array<{ msg: unknown; ack: () => void }> = [];
  const waiters: Array<(res: IteratorResult<unknown>) => void> = [];
  let done = false;
  let pendingAck: (() => void) | null = null;
  const closed = createDeferred<void>();

  const flushAck = () => {
    if (pendingAck) {
      const fn = pendingAck;
      pendingAck = null;
      fn();
    }
  };

  const gen: any = {
    push(msg: unknown) {
      if (done) return;
      const waiter = waiters.shift();
      if (waiter) waiter({ value: msg, done: false });
      else queue.push({ msg, ack: () => {} });
    },
    pushAndDrain(msg: unknown): Promise<void> {
      if (done) return Promise.resolve();
      const ack = createDeferred<void>();
      const waiter = waiters.shift();
      if (waiter) {
        pendingAck = () => ack.resolve();
        waiter({ value: msg, done: false });
      } else {
        queue.push({ msg, ack: () => ack.resolve() });
      }
      return bound(ack.promise, "pushAndDrain");
    },
    end() {
      if (done) return;
      done = true;
      flushAck();
      while (waiters.length) waiters.shift()!({ value: undefined, done: true });
    },
    async endAndDrain(): Promise<void> {
      this.end();
      await bound(closed.promise, "endAndDrain");
    },
    [Symbol.asyncIterator]() { return this; },
    async next() {
      flushAck();
      if (queue.length) {
        const entry = queue.shift()!;
        pendingAck = entry.ack;
        return { value: entry.msg, done: false };
      }
      if (done) return { value: undefined, done: true };
      return new Promise((resolve) => waiters.push(resolve));
    },
    async return() {
      this.end();
      return { value: undefined, done: true };
    },
    async close() {
      this.end();
      closed.resolve();
    },
  };
  return gen;
}

function makeControlRefusal(message: string, errorCode = "task_busy"): Error {
  return Object.assign(new Error(message), {
    telemetryMessage: "Claude Code control request failed (stop_task)",
    errorClass: "control_request_failed",
    errorCode,
  });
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

  let nextOutputGate: { started: Deferred<void>; reply: Deferred<unknown> } | null = null;
  const deferredStopByTask = new Map<string, { started: Deferred<void>; reply: Deferred<void> }>();
  const authoritativeRefuseOnce = new Set(["task-refuse", "task-sub-1"]);

  const armDeferredStop = (taskId: string) => {
    const gate = { started: createDeferred<void>(), reply: createDeferred<void>() };
    deferredStopByTask.set(taskId, gate);
    return gate;
  };
  const armDeferredOutput = () => {
    const gate = { started: createDeferred<void>(), reply: createDeferred<unknown>() };
    nextOutputGate = gate;
    return gate;
  };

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
            const gate = deferredStopByTask.get(taskId);
            if (gate) {
              deferredStopByTask.delete(taskId);
              gate.started.resolve();
              return gate.reply.promise;
            }
            if (authoritativeRefuseOnce.delete(taskId)) {
              throw makeControlRefusal("Task busy token=top-secret-xyz");
            }
            if (taskId === "task-transport-err") {
              throw new Error("transport broken");
            }
          };
          stream.getTaskOutput = async (taskId: string) => {
            if (nextOutputGate) {
              const gate = nextOutputGate;
              nextOutputGate = null;
              gate.started.resolve();
              return gate.reply.promise;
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
                      { type: "tool_use", id: "tu-gap-pending", name: "Bash", input: { command: "sleep 72", description: "Gap pending", run_in_background: true } },
                      { type: "tool_use", id: "tu-gap-generic", name: "Bash", input: { command: "sleep 73", description: "Gap generic", run_in_background: true } },
                      { type: "tool_use", id: "tu-gap-refuse", name: "Bash", input: { command: "sleep 74", description: "Gap refuse", run_in_background: true } },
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
                stream.push({ type: "system", subtype: "task_started", session_id: sid, task_id: "task-gap-pending", tool_use_id: "tu-gap-pending", task_type: "local_bash", is_backgrounded: true });
                stream.push({ type: "system", subtype: "task_started", session_id: sid, task_id: "task-gap-generic", tool_use_id: "tu-gap-generic", task_type: "local_bash", is_backgrounded: true });
                stream.push({ type: "system", subtype: "task_started", session_id: sid, task_id: "task-gap-refuse", tool_use_id: "tu-gap-refuse", task_type: "local_bash", is_backgrounded: true });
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
  const latestSnapshotTask = (taskId: string) =>
    [...notifications].reverse().find((n) => n.method === "background/tasksChanged")?.params.tasks.find((t: any) => t.taskId === taskId);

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
    const transportTask = latestTask("task-transport-err");
    const nestedTaskA = latestTask("task-nested");
    const gapPendingTask = latestTask("task-gap-pending");
    const gapGenericTask = latestTask("task-gap-generic");
    const gapRefuseTask = latestTask("task-gap-refuse");
    const subTask = latestTask("task-sub-1");
    for (const t of [refuseTask, transportTask, nestedTaskA, gapPendingTask, gapGenericTask, gapRefuseTask, subTask]) {
      assert.ok(t?.runToken && t?.handleGeneration > 0);
    }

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

    await liveStream.pushAndDrain({
      type: "system",
      subtype: "task_progress",
      session_id: threadId,
      task_id: "task-transport-err",
      summary: "still printing",
    });
    assert.equal(latestTask("task-transport-err")?.stopUnconfirmed, true);
    assert.equal(latestTask("task-transport-err")?.canStop, false);
    await liveStream.pushAndDrain({
      type: "system",
      subtype: "background_tasks_changed",
      session_id: threadId,
      tasks: [
        { task_id: "task-shell-2", task_type: "local_bash" },
        { task_id: "task-nested", task_type: "local_bash" },
        { task_id: "task-gap-pending", task_type: "local_bash" },
        { task_id: "task-gap-generic", task_type: "local_bash" },
        { task_id: "task-gap-refuse", task_type: "local_bash" },
      ],
    });
    assert.equal(latestSnapshotTask("task-transport-err")?.status, "unknown");
    assert.equal(latestSnapshotTask("task-transport-err")?.stopUnconfirmed, undefined);
    await liveStream.pushAndDrain({
      type: "system",
      subtype: "background_tasks_changed",
      session_id: threadId,
      tasks: [
        { task_id: "task-shell-2", task_type: "local_bash" },
        { task_id: "task-nested", task_type: "local_bash" },
        { task_id: "task-gap-pending", task_type: "local_bash" },
        { task_id: "task-gap-generic", task_type: "local_bash" },
        { task_id: "task-gap-refuse", task_type: "local_bash" },
        { task_id: "task-transport-err", task_type: "local_bash" },
      ],
    });
    const reListedTransport = latestSnapshotTask("task-transport-err");
    assert.equal(reListedTransport?.stopUnconfirmed, true);
    assert.equal(reListedTransport?.canStop, false);

    // Membership gap DURING in-flight stop + re-list of same run preserves pending protection
    // both while in-flight AND after request resolves pending terminal (zero duplicate SDK calls).
    const gapPendingGate = armDeferredStop("task-gap-pending");
    const gapPendingStop1 = mgr.handle("session/stopTask", {
      threadId,
      taskId: "task-gap-pending",
      runToken: gapPendingTask.runToken,
      expectedGeneration: gapPendingTask.handleGeneration,
      hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    await bound(gapPendingGate.started.promise, "gap-pending stop started");
    assert.equal(stopCalls.filter((c) => c.taskId === "task-gap-pending").length, 1);

    await liveStream.pushAndDrain({
      type: "system",
      subtype: "background_tasks_changed",
      session_id: threadId,
      tasks: [],
    });
    const gapPendingUnknown = latestSnapshotTask("task-gap-pending");
    assert.equal(gapPendingUnknown?.status, "unknown");
    assert.equal(gapPendingUnknown?.canStop, false);
    assert.equal(gapPendingUnknown?.stopping, false);

    await liveStream.pushAndDrain({
      type: "system",
      subtype: "background_tasks_changed",
      session_id: threadId,
      tasks: [
        { task_id: "task-shell-2", task_type: "local_bash" },
        { task_id: "task-nested", task_type: "local_bash" },
        { task_id: "task-gap-pending", task_type: "local_bash" },
        { task_id: "task-gap-generic", task_type: "local_bash" },
        { task_id: "task-gap-refuse", task_type: "local_bash" },
      ],
    });
    const gapPendingRelisted = latestSnapshotTask("task-gap-pending");
    assert.equal(gapPendingRelisted?.runToken, gapPendingTask.runToken);
    assert.equal(gapPendingRelisted?.status, "running");
    assert.equal(gapPendingRelisted?.stopping, true);
    assert.equal(gapPendingRelisted?.canStop, false);

    await assert.rejects(
      () => mgr.handle("session/stopTask", {
        threadId,
        taskId: "task-gap-pending",
        runToken: gapPendingTask.runToken,
        expectedGeneration: gapPendingTask.handleGeneration,
        hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
      }),
      (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
    );
    assert.equal(stopCalls.filter((c) => c.taskId === "task-gap-pending").length, 1);

    gapPendingGate.reply.resolve();
    const gapPendingRes = await gapPendingStop1;
    assert.equal(gapPendingRes.status, "pending");

    // Another membership drop + re-list AFTER stop #1 resolved pending terminal still blocks duplicate stop.
    await liveStream.pushAndDrain({
      type: "system",
      subtype: "background_tasks_changed",
      session_id: threadId,
      tasks: [],
    });
    await liveStream.pushAndDrain({
      type: "system",
      subtype: "background_tasks_changed",
      session_id: threadId,
      tasks: [
        { task_id: "task-shell-2", task_type: "local_bash" },
        { task_id: "task-nested", task_type: "local_bash" },
        { task_id: "task-gap-pending", task_type: "local_bash" },
        { task_id: "task-gap-generic", task_type: "local_bash" },
        { task_id: "task-gap-refuse", task_type: "local_bash" },
      ],
    });
    assert.equal(latestSnapshotTask("task-gap-pending")?.stopping, true);
    assert.equal(latestSnapshotTask("task-gap-pending")?.canStop, false);
    await assert.rejects(
      () => mgr.handle("session/stopTask", {
        threadId,
        taskId: "task-gap-pending",
        runToken: gapPendingTask.runToken,
        expectedGeneration: gapPendingTask.handleGeneration,
        hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
      }),
      (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
    );
    assert.equal(stopCalls.filter((c) => c.taskId === "task-gap-pending").length, 1);

    // Generic failure arriving while task is absent (unknown) marks stopUnconfirmed without emitting running;
    // when same run reappears, it stays blocked and rejects duplicate stop.
    const gapGenericGate = armDeferredStop("task-gap-generic");
    const gapGenericStop1 = mgr.handle("session/stopTask", {
      threadId,
      taskId: "task-gap-generic",
      runToken: gapGenericTask.runToken,
      expectedGeneration: gapGenericTask.handleGeneration,
      hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    await bound(gapGenericGate.started.promise, "gap-generic stop started");
    await liveStream.pushAndDrain({
      type: "system",
      subtype: "background_tasks_changed",
      session_id: threadId,
      tasks: [],
    });
    const notesBeforeGenericAbsentReject = notifications.length;
    gapGenericGate.reply.reject(new Error("transport reset while absent"));
    await assert.rejects(
      () => gapGenericStop1,
      (e: any) => e.rpcCode === RPC_ERROR.INTERNAL_ERROR && /unconfirmed/i.test(e.message),
    );
    assert.equal(notifications.length, notesBeforeGenericAbsentReject, "error while absent must not emit running/canStop");
    await liveStream.pushAndDrain({
      type: "system",
      subtype: "background_tasks_changed",
      session_id: threadId,
      tasks: [
        { task_id: "task-shell-2", task_type: "local_bash" },
        { task_id: "task-nested", task_type: "local_bash" },
        { task_id: "task-gap-generic", task_type: "local_bash" },
        { task_id: "task-gap-refuse", task_type: "local_bash" },
      ],
    });
    const gapGenericRelisted = latestSnapshotTask("task-gap-generic");
    assert.equal(gapGenericRelisted?.status, "running");
    assert.equal(gapGenericRelisted?.stopping, false);
    assert.equal(gapGenericRelisted?.stopUnconfirmed, true);
    assert.equal(gapGenericRelisted?.canStop, false);
    await assert.rejects(
      () => mgr.handle("session/stopTask", {
        threadId,
        taskId: "task-gap-generic",
        runToken: gapGenericTask.runToken,
        expectedGeneration: gapGenericTask.handleGeneration,
        hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
      }),
      (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
    );
    assert.equal(stopCalls.filter((c) => c.taskId === "task-gap-generic").length, 1);

    // Authoritative refusal while task is absent (unknown) clears stopping without enabling Stop while unknown;
    // once same run reappears live, explicit manual retry succeeds once.
    const gapRefuseGate = armDeferredStop("task-gap-refuse");
    const gapRefuseStop1 = mgr.handle("session/stopTask", {
      threadId,
      taskId: "task-gap-refuse",
      runToken: gapRefuseTask.runToken,
      expectedGeneration: gapRefuseTask.handleGeneration,
      hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    await bound(gapRefuseGate.started.promise, "gap-refuse stop started");
    await liveStream.pushAndDrain({
      type: "system",
      subtype: "background_tasks_changed",
      session_id: threadId,
      tasks: [],
    });
    const notesBeforeRefuseAbsentReject = notifications.length;
    gapRefuseGate.reply.reject(makeControlRefusal("Task temporarily uninterruptible"));
    await assert.rejects(
      () => gapRefuseStop1,
      (e: any) => e.rpcCode === RPC_ERROR.INTERNAL_ERROR && e.message.includes("Task temporarily uninterruptible"),
    );
    assert.equal(notifications.length, notesBeforeRefuseAbsentReject, "refusal while absent must not enable Stop on unknown");
    await assert.rejects(
      () => mgr.handle("session/stopTask", {
        threadId,
        taskId: "task-gap-refuse",
        runToken: gapRefuseTask.runToken,
        expectedGeneration: gapRefuseTask.handleGeneration,
        hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
      }),
      (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
    );
    assert.equal(stopCalls.filter((c) => c.taskId === "task-gap-refuse").length, 1);

    await liveStream.pushAndDrain({
      type: "system",
      subtype: "background_tasks_changed",
      session_id: threadId,
      tasks: [
        { task_id: "task-shell-2", task_type: "local_bash" },
        { task_id: "task-nested", task_type: "local_bash" },
        { task_id: "task-gap-refuse", task_type: "local_bash" },
      ],
    });
    const gapRefuseRelisted = latestSnapshotTask("task-gap-refuse");
    assert.equal(gapRefuseRelisted?.status, "running");
    assert.equal(gapRefuseRelisted?.stopping, false);
    assert.equal(gapRefuseRelisted?.stopUnconfirmed, undefined);
    assert.equal(gapRefuseRelisted?.canStop, true);
    const gapRefuseRetry = await mgr.handle("session/stopTask", {
      threadId,
      taskId: "task-gap-refuse",
      runToken: gapRefuseTask.runToken,
      expectedGeneration: gapRefuseTask.handleGeneration,
      hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    assert.equal(gapRefuseRetry.status, "pending");
    assert.equal(stopCalls.filter((c) => c.taskId === "task-gap-refuse").length, 2);

    // Nested pending stop for same task is rejected; replacing the run while stop #1 is in flight
    // prevents #1's late control_request_failed from mutating or publishing into the replacement run.
    const nestedGate = armDeferredStop("task-nested");
    const nestedStop1 = mgr.handle("session/stopTask", {
      threadId,
      taskId: "task-nested",
      runToken: nestedTaskA.runToken,
      expectedGeneration: nestedTaskA.handleGeneration,
      hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    await bound(nestedGate.started.promise, "nested stop #1 started");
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

    await liveStream.pushAndDrain({
      type: "system",
      subtype: "task_started",
      session_id: threadId,
      task_id: "task-nested",
      tool_use_id: "tu-nested-b",
      task_type: "local_bash",
      command: "sleep 71",
      is_backgrounded: true,
    });
    const nestedTaskB = latestTask("task-nested");
    assert.ok(nestedTaskB?.runToken && nestedTaskB.runToken !== nestedTaskA.runToken);
    const notesBeforeLateNestedReject = notifications.length;
    nestedGate.reply.reject(makeControlRefusal("late refusal for replaced run A"));
    await assert.rejects(() => nestedStop1, (e: any) => e.rpcCode === RPC_ERROR.INTERNAL_ERROR);
    assert.equal(notifications.length, notesBeforeLateNestedReject, "replaced run A late refusal must not emit into run B");
    assert.equal(latestTask("task-nested")?.runToken, nestedTaskB.runToken);
    assert.equal(latestTask("task-nested")?.canStop, true);

    // Real withTimeout rejection while task is temporarily unknown (absent during stop) marks stopUnconfirmed,
    // emits nothing while unknown, and suppresses duplicate stop even after re-list restores status="running".
    const timeoutEvents: any[] = [];
    let timeoutStopInvocations = 0;
    const timeoutStarted = createDeferred<void>();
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
        timeoutStarted.resolve();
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
    const timeoutStopPromise = executeLiveStopTask({
      params: { threadId, taskId: "task-timeout", runToken: "bg_timeout_1_1", expectedGeneration: 1 },
      getState: timeoutState,
      emit: (frame: any) => timeoutEvents.push(frame),
      withTimeout,
      timeoutMs: 25,
      fail: timeoutFail,
    });
    await bound(timeoutStarted.promise, "timeout stop started");
    const eventsBeforeAbsentTimeout = timeoutEvents.length;
    timeoutTask.status = "unknown";
    await assert.rejects(
      () => timeoutStopPromise,
      (e: any) => e.rpcCode === RPC_ERROR.INTERNAL_ERROR && /timed out.*unconfirmed/i.test(e.message),
    );
    assert.equal(timeoutEvents.length, eventsBeforeAbsentTimeout, "timeout while unknown must not emit running update");
    assert.equal(timeoutTask.stopping, false);
    assert.equal(timeoutTask.stopUnconfirmed, true);
    timeoutTask.status = "running";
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

    // Late tool_result audit: same-run shell/subagent launch tool_result must not revive unknown status,
    // and terminal subagent tool_result clears both stopping and stopUnconfirmed.
    const auditEvents: any[] = [];
    const auditSession: any = {
      sessionId: threadId,
      knownChildren: new Map(),
      backgroundTasks: createBackgroundTaskLedger(),
    };
    auditSession.backgroundTasks.handleGeneration = 1;
    auditSession.backgroundTasks.tasks.set("sh-unknown", {
      taskId: "sh-unknown",
      nativeTaskId: "sh-unknown",
      runToken: "bg_audit_1_1",
      agentId: null,
      toolUseId: "tu-audit-sh",
      kind: "shell",
      status: "unknown",
      isBackgrounded: true,
      stopping: true,
      stopUnconfirmed: false,
      handleGeneration: 1,
    });
    reconcileToolResultBackgroundWork(
      { emit: (f: any) => auditEvents.push(f), session: auditSession, secrets: [] },
      threadId,
      null,
      "tu-audit-sh",
      { content: "" },
      { backgroundTaskId: "sh-unknown", command: "sleep 90" },
      1,
    );
    assert.equal(auditSession.backgroundTasks.tasks.get("sh-unknown")?.status, "unknown");
    assert.equal(auditEvents.length, 0, "late launch tool_result must not revive unknown shell");

    auditSession.backgroundTasks.tasks.set("ag-unc", {
      taskId: "ag-unc",
      nativeTaskId: "ag-unc",
      runToken: "bg_audit_1_2",
      agentId: "agent-unc",
      toolUseId: "tu-audit-ag",
      kind: "subagent",
      status: "running",
      isBackgrounded: true,
      stopping: false,
      stopUnconfirmed: true,
      handleGeneration: 1,
    });
    reconcileToolResultBackgroundWork(
      { emit: (f: any) => auditEvents.push(f), session: auditSession, secrets: [] },
      threadId,
      null,
      "tu-audit-ag",
      { content: "" },
      { agentId: "agent-unc", status: "completed" },
      1,
    );
    assert.equal(auditSession.backgroundTasks.tasks.get("ag-unc")?.status, "completed");
    assert.equal(auditSession.backgroundTasks.tasks.get("ag-unc")?.stopUnconfirmed, false);

    // Idle stream delivers task_notification(stopped); terminal stop is refused and late progress cannot revive.
    await liveStream.pushAndDrain({
      type: "system",
      subtype: "task_notification",
      session_id: threadId,
      task_id: "task-shell-1",
      task_type: "local_bash",
      status: "stopped",
    });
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
    await liveStream.pushAndDrain({
      type: "system",
      subtype: "task_progress",
      session_id: threadId,
      task_id: "task-shell-1",
      summary: "late progress",
    });
    assert.equal(notifications.length, countBeforeLateProgress, "late progress cannot revive stopped task");

    // Same-handle same-ID replacement (run B replaces run A with same task_id "task-shell-1"):
    // mints a distinct runToken, rejects stale A actions without hitting SDK, and drops late A output after B starts.
    await liveStream.pushAndDrain({
      type: "system",
      subtype: "task_started",
      session_id: threadId,
      task_id: "task-shell-1",
      tool_use_id: "tu-bg-1-b",
      task_type: "local_bash",
      command: "sleep 77",
      is_backgrounded: true,
    });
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
    const outputGate = armDeferredOutput();
    const inflightB = mgr.handle("session/taskOutput", {
      threadId,
      taskId: "task-shell-1",
      runToken: shell1RunB.runToken,
      expectedGeneration: shell1RunB.handleGeneration,
      hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
    });
    await bound(outputGate.started.promise, "deferred output started");
    await liveStream.pushAndDrain({
      type: "system",
      subtype: "task_started",
      session_id: threadId,
      task_id: "task-shell-1",
      tool_use_id: "tu-bg-1-c",
      task_type: "local_bash",
      command: "sleep 88",
      is_backgrounded: true,
    });
    const shell1RunC = latestTask("task-shell-1");
    assert.ok(shell1RunC?.runToken && shell1RunC.runToken !== shell1RunB.runToken);
    outputGate.reply.resolve({ output: "stale-B-output-must-not-leak" });
    await assert.rejects(() => inflightB, (e: any) => e.rpcCode === RPC_ERROR.ACCOUNT_MISMATCH);
    assert.equal(latestTask("task-shell-1")?.outputTail, undefined, "late output from replaced run B must never publish into run C");

    // background_tasks_changed empty membership alone marks unknown (never completed), then out-of-order failed reconciles.
    await liveStream.pushAndDrain({ type: "system", subtype: "background_tasks_changed", session_id: threadId, tasks: [] });
    const siblingAfterEmpty = latestSnapshotTask("task-shell-2");
    assert.equal(siblingAfterEmpty?.status, "unknown");
    assert.equal(siblingAfterEmpty?.canStop, false);

    await liveStream.pushAndDrain({
      type: "system",
      subtype: "task_notification",
      session_id: threadId,
      task_id: "task-shell-2",
      task_type: "local_bash",
      status: "failed",
      exit_code: 101,
    });
    const failedNote = latestTask("task-shell-2");
    assert.equal(failedNote?.status, "failed");
    assert.equal(failedNote?.exitCode, 101);

    // Foreground task promoted via task_updated.patch.is_backgrounded becomes live background work.
    await liveStream.pushAndDrain({
      type: "system",
      subtype: "task_updated",
      session_id: threadId,
      task_id: "task-fg",
      patch: { is_backgrounded: true },
    });
    const promotedNote = latestTask("task-fg");
    assert.equal(promotedNote?.status, "running");
    assert.equal(promotedNote?.isBackgrounded, true);
    assert.equal(promotedNote?.command, "echo fg");

    // Replacing handle (handle 1 exits, handle 2 starts with same task_id "task-shell-1"):
    // old handle 1 run C token/generation is rejected; new handle 2 run D stop succeeds on handle 2.
    await liveStream.endAndDrain();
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
