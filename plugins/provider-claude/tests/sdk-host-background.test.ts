import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DIRECT_LOCAL_OWNER_ORIGIN, LOCAL_OWNER_GENERAL_SCOPE, PINNED_SDK_VERSION } from "../sdk-host/environment.mjs";
import { RPC_ERROR } from "../sdk-host/protocol.mjs";
import { ClaudeSdkSessionManager } from "../sdk-host/sessionManager.mjs";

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
  const stopCalls: string[] = [];
  const interruptCalls: number[] = [];
  let liveStream: any = null;
  let queryIndex = 0;

  const mgr = new ClaudeSdkSessionManager({
    env: {
      DOMIOS_CLAUDE_EXECUTABLE: fakeCli,
      DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE: LOCAL_OWNER_GENERAL_SCOPE,
      DOMIOS_RUNTIME_SUBSCRIBER_APPROVAL: "approved_verified",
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
            stopCalls.push(taskId);
            if (taskId === "task-refuse") throw new Error("refused by runner");
          };
          stream.getTaskOutput = async (taskId: string) => ({
            output: `line 1 for ${taskId} token=top-secret-xyz\nline 2`,
          });

          void (async () => {
            for await (const userMsg of prompt) {
              const sid = userMsg.session_id;
              stream.push({ type: "system", subtype: "init", session_id: sid, model: "haiku", permissionMode: "default" });
              stream.push({ type: "user", session_id: sid, uuid: userMsg.uuid, parent_tool_use_id: null, message: { role: "user", content: "go" } });
              stream.push({
                type: "assistant",
                session_id: sid,
                message: {
                  id: `msg-${myIndex}`,
                  content: [
                    { type: "tool_use", id: "tu-fg", name: "Bash", input: { command: "echo fg" } },
                    { type: "tool_use", id: "tu-bg-1", name: "Bash", input: { command: "sleep 30", description: "Wait thirty", run_in_background: true } },
                    { type: "tool_use", id: "tu-bg-2", name: "Bash", input: { command: "sleep 45", description: "Sibling wait", run_in_background: true } },
                    { type: "tool_use", id: "tu-sub", name: "Agent", input: { description: "Audit callers", prompt: "inspect", run_in_background: true } },
                  ],
                },
              });
              // Foreground task_started must NOT count or enable stop.
              stream.push({ type: "system", subtype: "task_started", session_id: sid, task_id: "task-fg", tool_use_id: "tu-fg", task_type: "local_bash", is_backgrounded: false });
              // Background shell 1 + shell 2 + background subagent (distinct task_id vs agent_id vs tool_use_id).
              stream.push({ type: "system", subtype: "task_started", session_id: sid, task_id: "task-shell-1", tool_use_id: "tu-bg-1", task_type: "local_bash", is_backgrounded: true });
              stream.push({ type: "system", subtype: "task_started", session_id: sid, task_id: "task-shell-2", tool_use_id: "tu-bg-2", task_type: "local_bash", is_backgrounded: true });
              stream.push({ type: "system", subtype: "task_started", session_id: sid, task_id: "task-sub-1", agent_id: "agent-sub-1", tool_use_id: "tu-sub", task_type: "local_agent", description: "Audit callers", is_backgrounded: true });
              stream.push({ type: "system", subtype: "task_progress", session_id: sid, task_id: "task-shell-1", summary: "10 of 20 done" });
              stream.push({ type: "result", session_id: sid, subtype: "success", is_error: false, usage: { input_tokens: 10, output_tokens: 5 } });
              break;
            }
          })();
          return stream;
        },
      },
    }),
  });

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

    // Shell tasks never collapse into subagent/updated.
    const subagentUpdates = notifications.filter((n) => n.method === "subagent/updated");
    assert.ok(subagentUpdates.every((n) => n.params.agentId === "agent-sub-1"));
    assert.equal(subagentUpdates[0].params.taskId, "task-sub-1");

    // Foreground task_fg is NOT emitted as live background work and stopTask refuses it.
    assert.ok(!notifications.some((n) => n.method === "background/taskUpdated" && n.params.task?.taskId === "task-fg"));
    await assert.rejects(
      () => mgr.handle("session/stopTask", { threadId, taskId: "task-fg" }),
      (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
    );

    // Stopping by agent_id or tool_use_id is refused; only native task_id is accepted.
    await assert.rejects(
      () => mgr.handle("session/stopTask", { threadId, taskId: "agent-sub-1" }),
      (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
    );
    await assert.rejects(
      () => mgr.handle("session/stopTask", { threadId, taskId: "tu-bg-1" }),
      (e: any) => e.rpcCode === RPC_ERROR.INVALID_PARAMS,
    );

    // On-demand bounded redacted preview redacts SECRET_TOKEN.
    const outRes = await mgr.handle("session/taskOutput", { threadId, taskId: "task-shell-1" });
    assert.equal(outRes.available, true);
    const outEvent = [...notifications].reverse().find((n) => n.method === "background/taskUpdated" && n.params.task?.taskId === "task-shell-1");
    assert.ok(outEvent?.params.task.outputTail.includes("line 1 for task-shell-1"));
    assert.ok(!outEvent?.params.task.outputTail.includes("top-secret-xyz"));

    // Explicit stopTask uses prior live reusable handle, never calls interrupt(), preserves sibling.
    const stopRes = await mgr.handle("session/stopTask", { threadId, taskId: "task-shell-1" });
    assert.equal(stopRes.status, "pending");
    assert.deepEqual(stopCalls, ["task-shell-1"]);
    assert.deepEqual(interruptCalls, []);

    // Idle stream delivers task_notification(stopped) and late task_progress cannot revive it.
    liveStream.push({ type: "system", subtype: "task_notification", session_id: threadId, task_id: "task-shell-1", task_type: "local_bash", status: "stopped" });
    await new Promise((r) => setTimeout(r, 15));
    const stoppedNote = [...notifications].reverse().find((n) => n.method === "background/taskUpdated" && n.params.task?.taskId === "task-shell-1");
    assert.equal(stoppedNote?.params.task.status, "stopped");

    const countBeforeLateProgress = notifications.length;
    liveStream.push({ type: "system", subtype: "task_progress", session_id: threadId, task_id: "task-shell-1", summary: "late progress" });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(notifications.length, countBeforeLateProgress, "late progress cannot revive stopped task");

    // background_tasks_changed full membership replaces; empty membership alone marks unknown (never completed).
    liveStream.push({ type: "system", subtype: "background_tasks_changed", session_id: threadId, tasks: [] });
    await new Promise((r) => setTimeout(r, 15));
    const snapshotNote = [...notifications].reverse().find((n) => n.method === "background/tasksChanged");
    const siblingAfterEmpty = snapshotNote?.params.tasks.find((t: any) => t.taskId === "task-shell-2");
    assert.equal(siblingAfterEmpty?.status, "unknown");
    assert.equal(siblingAfterEmpty?.canStop, false);

    // Out-of-order terminal notification after membership removal reconciles unknown -> failed.
    liveStream.push({ type: "system", subtype: "task_notification", session_id: threadId, task_id: "task-shell-2", task_type: "local_bash", status: "failed", exit_code: 101 });
    await new Promise((r) => setTimeout(r, 15));
    const failedNote = [...notifications].reverse().find((n) => n.method === "background/taskUpdated" && n.params.task?.taskId === "task-shell-2");
    assert.equal(failedNote?.params.task.status, "failed");
    assert.equal(failedNote?.params.task.exitCode, 101);

    // Foreground task promoted via task_updated.patch.is_backgrounded becomes live background work.
    liveStream.push({ type: "system", subtype: "task_updated", session_id: threadId, task_id: "task-fg", patch: { is_backgrounded: true } });
    await new Promise((r) => setTimeout(r, 15));
    const promotedNote = [...notifications].reverse().find((n) => n.method === "background/taskUpdated" && n.params.task?.taskId === "task-fg");
    assert.equal(promotedNote?.params.task.status, "running");
    assert.equal(promotedNote?.params.task.isBackgrounded, true);
    assert.equal(promotedNote?.params.task.command, "echo fg");

    await mgr.close();
    console.log("Claude SDK host background tests passed");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

void run();
