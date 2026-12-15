import assert from "node:assert/strict";
import type { RuntimeContext, RuntimeFrame } from "@codeterm/plugin-sdk";
import { DIRECT_LOCAL_OWNER_ORIGIN } from "../sdk-host/environment.mjs";
import { RPC_ERROR } from "../sdk-host/protocol.mjs";
import { runtimeReduce } from "../src/runtime";
import { SID, cleanup, liveTurn } from "./fixtures/live-turn";

type Scene = Awaited<ReturnType<typeof liveTurn>>;

const NOTIFICATION = { kind: "task-notification", producer: "session-task" };
const tick = () => new Promise((resolve) => setImmediate(resolve));
const named = (t: Scene, method: string) => t.events.filter((e) => e.method === method).map((e) => e.params);
const cliTurns = (t: Scene) => named(t, "turn/started").map((p) => p.turnId).filter((id) => id !== "t1");
const taskStatus = (t: Scene, id: string) => t.mgr.session.backgroundTasks.tasks.get(id)?.status;

const startTask = (t: Scene, id: string, background = true) => t.live.emit({
  type: "system", subtype: "task_started", task_id: id, tool_use_id: `call-${id}`, task_type: "local_bash", is_backgrounded: background,
});
const finishTask = (t: Scene, id: string) => t.live.emit({
  type: "system", subtype: "task_notification", task_id: id, tool_use_id: `call-${id}`, status: "completed",
});
/** The exact opening the pinned CLI sends before it answers finished background work. */
const openCliTurn = (t: Scene) => {
  t.live.emit({ type: "system", subtype: "init" });
  t.live.emit({ type: "system", subtype: "status", status: "requesting" });
};
const say = (t: Scene, id: string, text: string) => t.live.emit({
  type: "assistant", parent_tool_use_id: null, message: { id, content: [{ type: "text", text }] },
});
const cliResult = (t: Scene, fields = {}) => t.live.emit({
  type: "result", subtype: "success", is_error: false, num_turns: 1, origin: NOTIFICATION,
  usage: { input_tokens: 10, output_tokens: 2 }, modelUsage: { m: { inputTokens: 10, outputTokens: 2, contextWindow: 200000 } }, ...fields,
});
async function settledTurn(taskIds: string[], options = {}) {
  const t = await liveTurn(options);
  await t.acceptUser();
  for (const id of taskIds) startTask(t, id);
  t.ownResult();
  assert.equal((await t.turn).value.status, "completed");
  return t;
}

try {
  // 1. One finished task: a whole turn of its own, visible through the reducer, claiming no user message.
  {
    const t = await settledTurn(["one"]);
    const before = t.events.length;
    finishTask(t, "one");
    openCliTurn(t);
    await tick();
    const [turnId] = cliTurns(t);
    assert.ok(turnId);
    assert.equal(t.mgr.activeTurn.turnId, turnId);
    await assert.rejects(
      () => t.mgr.handle("turn/start", { prompt: "meanwhile", sendId: "s2", hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN }),
      (error: any) => error.rpcCode === RPC_ERROR.BACKPRESSURE,
    );
    t.live.emit({ type: "assistant", parent_tool_use_id: null, message: { id: "m1", content: [{ type: "tool_use", id: "call-read", name: "Read", input: { file_path: "a.txt" } }] } });
    t.live.emit({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "call-read", content: "12345" }] } });
    say(t, "m2", "It printed 12345.");
    cliResult(t);
    await tick();

    const ctx = {
      tabId: "tab", cwd: "/repo", hostVersion: "1.24.7", epoch: 1, bindingNonce: "nonce", threadId: SID,
      settings: {}, activeTurns: [], claimedSends: [], threadParents: [],
    } as RuntimeContext;
    const frames = t.events.slice(before).map((e) => ({ kind: "notification", method: e.method, params: e.params })) as RuntimeFrame[];
    const { events } = runtimeReduce(ctx, null, frames) as { events: any[] };
    assert.deepEqual(events.filter((e) => e.kind === "turnState").map((e) => [e.turnId, e.state]), [[turnId, "working"], [turnId, "idle"]]);
    const rows = events.filter((e) => e.kind === "chatItem").map((e) => e.item);
    assert.ok(rows.some((row) => row.type === "assistant" && row.content === "It printed 12345."));
    assert.ok(rows.some((row) => row.id === "call-read" && row.toolStatus === "completed"));
    assert.equal(events.filter((e) => e.kind === "sendEvidence").length, 0);
    assert.equal(named(t, "usage/updated").at(-1).turnId, turnId);
    assert.equal(named(t, "user/delivered").length, 1);

    // The same query then takes the next owner message.
    const next = t.nextUser();
    const turn2 = t.mgr.handle("turn/start", { prompt: "next", turnId: "t2", sendId: "s3", hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
    const user = await next;
    t.live.emit({ type: "user", isReplay: true, uuid: user.uuid, parent_tool_use_id: null, message: user.message });
    t.live.emit({ type: "result", subtype: "success", is_error: false, user_message_uuid: user.uuid });
    assert.equal((await turn2).status, "completed");
    assert.equal(t.live.closed, false);
    await t.mgr.close();
  }

  // 2. Two tasks finishing together give two separate turns, even when every frame arrives at once.
  {
    const t = await settledTurn(["a", "b"]);
    finishTask(t, "a");
    finishTask(t, "b");
    openCliTurn(t); say(t, "ma", "first"); cliResult(t);
    openCliTurn(t); say(t, "mb", "second"); cliResult(t);
    await tick();
    const ids = cliTurns(t);
    assert.equal(new Set(ids).size, 2);
    assert.deepEqual(named(t, "turn/completed").slice(1).map((p) => [p.turnId, p.status]), ids.map((id) => [id, "completed"]));
    const texts = named(t, "item/completed").filter((p) => p.item.type === "assistant").map((p) => [p.turnId, p.item.content]);
    assert.deepEqual(texts, [[ids[0], "first"], [ids[1], "second"]]);
    await t.mgr.close();
  }

  // 3. A task that finishes during the user's turn is answered in its own turn right behind it.
  {
    const t = await liveTurn();
    await t.acceptUser();
    startTask(t, "a");
    finishTask(t, "a");
    say(t, "mu", "user answer");
    t.ownResult();
    openCliTurn(t); say(t, "ma", "task answer"); cliResult(t);
    assert.equal((await t.turn).value.status, "completed");
    await tick();
    const [id] = cliTurns(t);
    const texts = named(t, "item/completed").filter((p) => p.item.type === "assistant").map((p) => [p.turnId, p.item.content]);
    assert.deepEqual(texts, [["t1", "user answer"], [id, "task answer"]]);
    await t.mgr.close();
  }

  // 4. Stale work after a restart, a background subagent and another session's frames open no turn.
  {
    const t = await settledTurn([]);
    t.live.emit({ type: "system", subtype: "task_notification", task_id: "stale", task_type: "local_bash", status: "stopped" });
    t.live.emit({ type: "system", subtype: "init" });
    cliResult(t, { num_turns: 0 });
    t.live.emit({ type: "assistant", parent_tool_use_id: "call-agent", message: { id: "ms", content: [{ type: "text", text: "child" }] } });
    t.live.emit({ type: "system", subtype: "status", status: "requesting", session_id: "99999999-0000-4000-8000-000000000000" });
    await tick();
    assert.deepEqual(cliTurns(t), []);
    assert.equal(t.mgr.activeTurn, null);
    assert.equal(named(t, "item/completed").length, 0);
    await t.mgr.close();
  }

  // 5. Approvals work inside a CLI turn, and Stop ends only that turn.
  {
    const t = await settledTurn(["a", "b"]);
    finishTask(t, "a");
    openCliTurn(t);
    await tick();
    const [turnId] = cliTurns(t);
    const answer = t.live.options.canUseTool("Bash", { command: "opaque" }, { toolUseID: "call-x" });
    await tick();
    const request = t.events.find((e) => e.method === "permission/request");
    assert.equal(request.params.turnId, turnId);
    t.live.onInterrupt = async () => { cliResult(t, { subtype: "error_during_execution", is_error: true }); };
    const stopped = await t.mgr.handle("turn/interrupt", {});
    assert.deepEqual(stopped, { interrupted: true, turnId });
    assert.equal((await answer).behavior, "deny");
    const done = named(t, "turn/completed").at(-1);
    assert.deepEqual([done.turnId, done.status, done.error], [turnId, "interrupted", undefined]);
    assert.equal(named(t, "error").length, 0);
    assert.equal(t.live.closed, false);
    assert.equal(taskStatus(t, "b"), "running");

    // The task that survived the Stop still reports, and a Stop with nothing running leaves it alone.
    await t.mgr.handle("turn/interrupt", {});
    assert.equal(t.live.closed, false);
    finishTask(t, "b");
    openCliTurn(t); say(t, "mb", "b is done"); cliResult(t);
    await tick();
    assert.equal(cliTurns(t).length, 2);
    await t.mgr.close();
  }

  // 6. Stop during a foreground command: it ends as interrupted, the background one keeps running.
  {
    const t = await liveTurn();
    await t.acceptUser();
    startTask(t, "bg");
    t.live.emit({ type: "assistant", parent_tool_use_id: null, message: { id: "m1", content: [{ type: "tool_use", id: "call-fg", name: "Bash", input: { command: "opaque" } }] } });
    startTask(t, "fg", false);
    await tick();
    t.live.onInterrupt = async () => {
      t.live.emit({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "call-fg", is_error: true, content: "rejected" }] } });
      t.live.emit({ type: "result", subtype: "error_during_execution", is_error: true });
    };
    await t.mgr.handle("turn/interrupt", {});
    assert.equal((await t.turn).value.status, "interrupted");
    const row = named(t, "item/completed").at(-1).item;
    assert.deepEqual([row.id, row.toolStatus, row.toolInterrupted, row.toolResult], ["call-fg", "interrupted", true, undefined]);
    assert.equal(taskStatus(t, "fg"), "stopped");
    assert.equal(taskStatus(t, "bg"), "running");
    assert.equal(t.live.closed, false);

    // A later turn of the same process proves nothing about the running command.
    t.live.emit({ type: "system", subtype: "init" });
    await tick();
    assert.equal(taskStatus(t, "bg"), "running");
    await t.mgr.close();
  }

  // 7. An interrupt that never settles closes the query and says what else ended.
  for (const onInterrupt of [() => new Promise<void>(() => {}), async () => {}, async () => { throw new Error("refused"); }]) {
    const t = await liveTurn({ interruptSettleTimeoutMs: 20 });
    await t.acceptUser();
    startTask(t, "bg");
    await tick();
    t.live.onInterrupt = onInterrupt;
    await t.mgr.handle("turn/interrupt", {});
    const { value } = await t.turn;
    assert.equal(value.status, "interrupted");
    assert.match(value.error, /1 background task ended too/);
    assert.equal(t.live.closed, true);
    assert.equal(taskStatus(t, "bg"), "stopped");
    assert.equal(named(t, "turn/completed").length, 1);
    await t.mgr.close();
  }

  // 8. The idle limit waits for background work and for a CLI turn, then still applies.
  {
    const t = await settledTurn(["a"], { idleQueryTtlMs: 5 });
    const pastIdleLimit = () => new Promise((resolve) => setTimeout(resolve, 25));
    await pastIdleLimit();
    assert.equal(t.live.closed, false);
    finishTask(t, "a");
    openCliTurn(t);
    await pastIdleLimit();
    assert.equal(t.live.closed, false);
    cliResult(t);
    await pastIdleLimit();
    assert.equal(t.live.closed, true);
    await t.mgr.close();
  }

  // 9. Claude exiting mid-answer ends the turn as failed instead of leaving the tab busy.
  {
    const t = await settledTurn(["a"]);
    finishTask(t, "a");
    openCliTurn(t);
    await tick();
    t.live.end();
    await tick();
    assert.equal(named(t, "turn/completed").at(-1).status, "failed");
    assert.equal(t.mgr.activeTurn, null);
    await t.mgr.close();
  }

  // 10. Stop at any moment of one own turn leaves the next own turn and the next message whole.
  for (const moment of ["early", "mid-stream", "last moment"]) {
    const t = await settledTurn(["a", "b"]);
    finishTask(t, "a");
    openCliTurn(t);
    if (moment !== "early") say(t, "ma", "partial");
    await tick();
    const [first] = cliTurns(t);
    t.live.onInterrupt = async () => { cliResult(t, { subtype: "error_during_execution", is_error: true }); };
    if (moment === "last moment") { cliResult(t); t.live.onInterrupt = async () => {}; }
    await t.mgr.handle("turn/interrupt", {});
    await tick();
    assert.deepEqual(named(t, "turn/completed").filter((p) => p.turnId === first).length, 1, moment);
    assert.equal(t.mgr.activeTurn, null, moment);
    assert.equal(t.live.closed, false, moment);

    finishTask(t, "b");
    openCliTurn(t); say(t, "mb", "second"); cliResult(t);
    await tick();
    const second = cliTurns(t)[1];
    assert.equal(named(t, "turn/completed").find((p) => p.turnId === second)?.status, "completed", moment);

    const next = t.nextUser();
    const turn2 = t.mgr.handle("turn/start", { prompt: "next", turnId: "t2", sendId: "s3", hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
    const user = await next;
    t.live.emit({ type: "user", isReplay: true, uuid: user.uuid, parent_tool_use_id: null, message: user.message });
    t.live.emit({ type: "result", subtype: "success", is_error: false, user_message_uuid: user.uuid });
    assert.equal((await turn2).status, "completed", moment);
    assert.equal(named(t, "user/delivered").filter((p) => p.sendId === "s3").length, 1, moment);
    await t.mgr.close();
  }

  console.log("sdk-host-cli-turns.test.ts: all assertions passed");
} finally {
  cleanup();
}
