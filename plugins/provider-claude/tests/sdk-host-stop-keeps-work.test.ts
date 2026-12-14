import assert from "node:assert/strict";
import { DIRECT_LOCAL_OWNER_ORIGIN } from "../sdk-host/environment.mjs";
import { cleanup, liveTurn, SID } from "./fixtures/live-turn";

// Stop ends the answer; a background agent goes on, stays listed, and can be stopped on its own.
const t = await liveTurn();
const stopped: string[] = [];
t.live.query.stopTask = async (id: string) => { stopped.push(id); };
t.live.onInterrupt = async () => {
  t.live.emit({ type: "result", subtype: "error_during_execution", is_error: true, user_message_uuid: t.user.uuid, user_message_uuids: [t.user.uuid] });
};
assert.equal(t.live.options.perTaskStopAffordance, true);

await t.acceptUser();
t.live.emit({ type: "system", subtype: "task_started", task_id: "a1", tool_use_id: "toolu_1", task_type: "local_agent", description: "review the diff", is_backgrounded: true });
await new Promise((resolve) => setImmediate(resolve));
await t.mgr.handle("turn/interrupt", { threadId: SID, turnId: "t1" });
assert.equal((await t.turn).value.status, "interrupted");
assert.equal(t.live.closed, false);

const task = () => [...(t.mgr as any).session.backgroundTasks.tasks.values()].find((entry: any) => entry.nativeTaskId === "a1" || entry.taskId === "a1") as any;
assert.equal(task().status, "running");
assert.equal(t.events.filter((e) => e.method === "user/delivered").length, 1);

const received = t.nextUser();
const next = t.mgr.handle("turn/start", { prompt: "go on", turnId: "t2", sendId: "s2", hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN });
const user = await received;
t.live.emit({ type: "user", isReplay: true, uuid: user.uuid, parent_tool_use_id: null, message: user.message });
t.live.emit({ type: "result", subtype: "success", is_error: false, user_message_uuid: user.uuid, user_message_uuids: [user.uuid] });
assert.equal(((await next) as any).status, "completed");
assert.equal(t.queries.length, 1);
assert.deepEqual(t.events.filter((e) => e.method === "user/delivered").map((e) => e.params.sendId), ["s1", "s2"]);

const { taskId, runToken, handleGeneration } = task();
const stopping = t.mgr.handle("session/stopTask", {
  threadId: SID, taskId, runToken, expectedGeneration: handleGeneration, hostControlOrigin: DIRECT_LOCAL_OWNER_ORIGIN,
});
t.live.emit({ type: "system", subtype: "task_notification", task_id: "a1", status: "stopped", summary: "" });
await stopping;
assert.deepEqual(stopped, ["a1"]);
assert.equal(task().status, "stopped");

await t.mgr.close();
cleanup();
console.log("stop keeps work: ok");
