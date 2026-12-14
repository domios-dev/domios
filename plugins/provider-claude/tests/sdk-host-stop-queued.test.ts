import assert from "node:assert/strict";
import { DIRECT_LOCAL_OWNER_ORIGIN } from "../sdk-host/environment.mjs";
import { cleanup, liveTurn, SID } from "./fixtures/live-turn";
import { tick } from "./fixtures/settings-turn";

const cases: Array<[string, () => Promise<void>]> = [];
const test = (name: string, run: () => Promise<void>) => cases.push([name, run]);

/** The answer is over, a message written into it waits, and a background agent works on. */
async function heldTurn(interruptSettleTimeoutMs: number) {
  const t = await liveTurn({ interruptSettleTimeoutMs });
  t.live.emit({ type: "system", subtype: "init", capabilities: ["msg_lifecycle_v1"] });
  await t.acceptUser();
  t.live.emit({ type: "system", subtype: "task_started", task_id: "a1", tool_use_id: "toolu_1", task_type: "local_agent", description: "review the diff", is_backgrounded: true });
  await tick();
  await t.mgr.handle("turn/steer", { threadId: SID, turnId: "t1", sendId: "a", prompt: "and this", hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
  await tick();
  const queued = t.written[1];
  t.ownResult();
  await tick();
  return {
    ...t, queued,
    echo: () => t.live.emit({ type: "user", isReplay: true, uuid: queued.uuid, parent_tool_use_id: null, message: queued.message }),
    stopped: (uuid: string) => t.live.emit({ type: "result", subtype: "error_during_execution", is_error: true, user_message_uuid: uuid, user_message_uuids: [uuid] }),
    stop: () => t.mgr.handle("turn/interrupt", { threadId: SID, turnId: "t1" }),
    task: () => [...(t.mgr as any).session.backgroundTasks.tasks.values()].find((entry: any) => [entry.nativeTaskId, entry.taskId].includes("a1")) as any,
  };
}

for (const receipt of [(uuid: string) => ({ still_queued: [uuid], cancelled: [] }), () => undefined]) {
  test("a queued message that starts after Stop is stopped too", async () => {
    const t = await heldTurn(5_000);
    t.live.onInterrupt = async () => {
      if (t.live.interrupts === 1) { setImmediate(t.echo); return receipt(t.queued.uuid); }
      t.stopped(t.queued.uuid);
    };
    await t.stop();
    assert.equal((await t.turn).value.status, "interrupted");
    assert.equal(t.live.interrupts, 2);
    assert.equal(t.live.closed, false);
    assert.equal(t.task().status, "running");
    await t.mgr.close();
  });
}

test("a message that never starts does not cost the background work, and is stopped if it comes later", async () => {
  const t = await heldTurn(20);
  t.live.onInterrupt = async () => ({ still_queued: [t.queued.uuid], cancelled: [] });
  await t.stop();
  assert.equal((await t.turn).value.status, "interrupted");
  assert.equal(t.live.closed, false);
  assert.equal(t.task().status, "running");
  assert.equal(t.events.filter((e) => e.method === "user/withdrawn").length, 0);

  t.live.onInterrupt = async () => t.stopped(t.queued.uuid);
  t.echo();
  for (let i = 0; i < 10; i += 1) await tick();
  assert.equal(t.live.interrupts, 2);
  assert.equal(t.events.filter((e) => e.method === "turn/completed").at(-1)!.params.status, "interrupted");
  assert.equal(t.events.filter((e) => e.method === "error").length, 0);

  const received = t.nextUser();
  const next = t.mgr.handle("turn/start", { prompt: "go on", turnId: "t2", sendId: "s2", hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
  const user = await received;
  t.live.emit({ type: "user", isReplay: true, uuid: user.uuid, parent_tool_use_id: null, message: user.message });
  t.live.emit({ type: "result", subtype: "success", is_error: false, user_message_uuid: user.uuid, user_message_uuids: [user.uuid] });
  assert.equal(((await next) as any).status, "completed");
  assert.equal(t.queries.length, 1);
  await t.mgr.close();
});

test("background work is spared by Stop only where the process stays", async () => {
  const t = await liveTurn();
  assert.equal(t.live.options.perTaskStopAffordance, true);
  await t.acceptUser();
  t.ownResult();
  await t.turn;
  const received = t.nextUser();
  const turn = t.mgr.handle("turn/start", { prompt: "go on", turnId: "t2", sendId: "s2" });
  const user = await received;
  const live = t.queries.at(-1);
  assert.notEqual(live, t.live);
  assert.equal(live.options.perTaskStopAffordance, false);
  live.emit({ type: "user", isReplay: true, uuid: user.uuid, parent_tool_use_id: null, message: user.message });
  live.emit({ type: "result", subtype: "success", is_error: false, user_message_uuid: user.uuid, user_message_uuids: [user.uuid] });
  live.end();
  await turn;
  await t.mgr.close();
});

let failed = 0;
for (const [name, run] of cases) {
  let timer: any;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("did not end")), 8_000); });
  try { await Promise.race([run(), late]); } catch (error: any) { failed += 1; console.error(`FAILED: ${name}\n  ${String(error.message).split("\n").slice(0, 6).join("\n  ")}`); }
  clearTimeout(timer);
}
cleanup();
assert.equal(failed, 0, `${failed} of ${cases.length} cases failed`);
console.log("stop with a queued message: ok");
