import assert from "node:assert/strict";
import type { JsonValue, RuntimeContext, RuntimeFrame } from "@codeterm/plugin-sdk";
import { runtimeReduce } from "../src/runtimeReduce";

// Mirrors MAX_RUNTIME_STATE_BYTES: above it the host rejects every reduction and resyncs the thread.
const HOST_STATE_LIMIT = 256 * 1024;
const THREAD = "55555555-6666-4777-8888-999999999999";

const ctx: RuntimeContext = {
  tabId: "tab-bound",
  cwd: "/work/repo",
  hostVersion: "1.24.7",
  epoch: 1,
  bindingNonce: "nonce-bound",
  threadId: THREAD,
  settings: { model: "haiku", mode: "default" },
  providerSettings: {},
  claimedSends: [],
  activeTurns: [],
  threadParents: [],
};

const frame = (method: string, params: Record<string, unknown>): RuntimeFrame => ({
  kind: "notification",
  method,
  params: { threadId: THREAD, ...params } as JsonValue,
});

const tool = (id: string, turnId: string, extra: Record<string, unknown>) => frame("item/completed", {
  turnId,
  item: { id, type: "tool_call", content: "", toolId: id, toolName: "Bash", toolKind: "command", toolInput: { command: "x".repeat(2000) }, ...extra },
});

function session() {
  let state: JsonValue = null;
  let peak = 0;
  return {
    peak: () => peak,
    send(...frames: RuntimeFrame[]) {
      const reduced = runtimeReduce(ctx, state, frames);
      state = reduced.state;
      const bytes = Buffer.byteLength(JSON.stringify(state));
      peak = Math.max(peak, bytes);
      assert.ok(bytes <= HOST_STATE_LIMIT, `reducer state ${bytes} exceeds the host limit`);
      return reduced.events;
    },
  };
}

// 1. Large parallel results reach Chat whole and leave nothing in the state.
{
  const s = session();
  const ids = Array.from({ length: 300 }, (_, index) => `big-${index}`);
  for (const id of ids) s.send(tool(id, "t1", { toolStatus: "running", toolInput: { command: "я".repeat(30_000) } }));
  for (const id of ids) {
    const toolResult = `${id}:${"я".repeat(32_000)}`;
    const events = s.send(tool(id, "t1", { toolStatus: "completed", toolResult }));
    assert.equal((events[0] as any).item.toolResult, toolResult);
  }
  assert.ok(s.peak() < 1024, `finished and running calls left ${s.peak()} bytes`);
}

// 2. Thousands of rows, replies and turns in one session leave only turn ids behind.
{
  const s = session();
  let half = 0;
  for (let turn = 0; turn < 600; turn++) {
    const turnId = `${THREAD}:turn:${String(turn).padStart(36, "0")}`;
    s.send(frame("turn/started", { turnId }));
    for (let i = 0; i < 8; i++) {
      const id = `toolu_${turn}_${i}_${"i".repeat(20)}`;
      s.send(
        frame("item/completed", { turnId, item: { id: `msg_${turn}_${i}_${"m".repeat(20)}:text:0`, type: "assistant", content: "ok" } }),
        tool(id, turnId, { toolStatus: "running" }),
        tool(id, turnId, { toolStatus: "completed", toolResult: "done" }),
      );
    }
    s.send(frame("turn/completed", { turnId, status: "failed", error: "e".repeat(2000) }));
    if (turn === 299) half = s.peak();
  }
  assert.ok(s.peak() <= half + 256 && s.peak() < 24 * 1024, `state grew from ${half} to ${s.peak()} bytes`);
}

// 3. Background output previews cannot fill the state; running work outlives finished work.
{
  const s = session();
  const task = (taskId: string, status: string) => frame("background/taskUpdated", {
    task: { taskId, kind: "shell", status, runToken: `run-${taskId}`, nativeTaskId: taskId, handleGeneration: 1, startedAtMs: 1, outputTail: "o".repeat(32 * 1024), outputSeq: 1 },
  });
  s.send(task("alive", "running"));
  for (let i = 0; i < 40; i++) s.send(task(`done-${i}`, "completed"));
  const lost = s.send(frame("background/tasksChanged", { tasks: [] }));
  assert.equal(lost.length, 1);
  assert.equal((lost[0] as any).item.toolInput.background_status, "unknown");
  for (let i = 0; i < 64; i++) s.send(task(`live-${i}`, "running"));
}

console.log("runtime-state-bound.test.ts: all assertions passed");
