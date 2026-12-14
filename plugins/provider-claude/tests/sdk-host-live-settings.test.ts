import assert from "node:assert/strict";
import { DIRECT_LOCAL_OWNER_ORIGIN } from "../sdk-host/environment.mjs";
import { cleanup, liveTurn, SID } from "./fixtures/live-turn";

/** A finished turn whose process stays up, with one background command still running in it. */
async function idleWithWork({ background = true } = {}) {
  const t = await liveTurn();
  const calls: any[] = [];
  const refuse: Record<string, string> = {};
  for (const name of ["setModel", "applyFlagSettings", "setPermissionMode"]) {
    t.live.query[name] = async (value: any) => {
      calls.push([name, value]);
      if (refuse[name]) throw new Error(refuse[name]);
    };
  }
  await t.acceptUser();
  if (background) {
    t.live.emit({ type: "system", subtype: "task_started", task_id: "b1", tool_use_id: "toolu_1", task_type: "local_bash", description: "npm run dev" });
    t.live.emit({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "b1", task_type: "local_bash", description: "npm run dev", status: "running" }] });
  }
  t.ownResult();
  await t.turn;
  t.events.length = 0;
  const next = async (params = {}) => {
    const received = t.nextUser();
    const turn = t.mgr.handle("turn/start", { prompt: "go on", turnId: "t2", sendId: "s2", hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN, ...params });
    const user: any = await Promise.race([received, turn.then(() => null)]);
    const live = t.queries.at(-1);
    live.emit({ type: "user", isReplay: true, uuid: user.uuid, parent_tool_use_id: null, message: user.message });
    live.emit({ type: "result", subtype: "success", is_error: false, user_message_uuid: user.uuid, user_message_uuids: [user.uuid] });
    return turn;
  };
  return { ...t, calls, refuse, next };
}

// Model, effort and mode change in the running process; its background work goes on.
{
  const t = await idleWithWork();
  const set = await t.mgr.handle("session/setSettings", { model: "sonnet", effort: "high", mode: "auto-accept-edits" });
  assert.deepEqual([set.model, set.effort, set.mode], ["sonnet", "high", "auto-accept-edits"]);
  assert.deepEqual(t.calls, [["setModel", "sonnet"], ["applyFlagSettings", { effortLevel: "high" }], ["setPermissionMode", "acceptEdits"]]);
  await t.next();
  assert.equal(t.queries.length, 1);
  assert.equal(t.live.closed, false);

  // Settings that arrive with a message are taken the same way.
  t.calls.length = 0;
  await t.next({ turnId: "t3", sendId: "s3", effort: "low" });
  assert.deepEqual(t.calls, [["applyFlagSettings", { effortLevel: "low" }]]);
  assert.equal(t.queries.length, 1);
  await t.mgr.close();
}

// Claude's own refusal reaches the person and leaves every setting as it was.
{
  const t = await idleWithWork();
  t.refuse.setPermissionMode = "Auto mode is not available";
  const before = { ...(t.mgr as any).session };
  await assert.rejects(t.mgr.handle("session/setSettings", { model: "sonnet", mode: "auto" }), /Auto mode is not available/);
  assert.deepEqual(t.calls.map(([name]) => name), ["setModel", "setPermissionMode", "setModel"]);
  const { model, permissionMode } = (t.mgr as any).session;
  assert.deepEqual([model, permissionMode], [before.model, before.permissionMode]);
  assert.equal(t.live.closed, false);
  await t.mgr.close();
}

// Full access needs a new process: refused while work runs, done when nothing would be lost.
{
  const busy = await idleWithWork();
  await assert.rejects(busy.mgr.handle("session/setSettings", { mode: "full-access" }), /background work/);
  assert.equal(busy.live.closed, false);
  await busy.next({ mode: "full-access" });
  const notice = busy.events.find((e) => e.method === "session/notice");
  assert.equal(notice?.params.threadId, SID, "a message that needs the new process says what it stopped");
  assert.equal(busy.queries.length, 2);
  await busy.mgr.close();

  const idle = await idleWithWork({ background: false });
  await idle.mgr.handle("session/setSettings", { mode: "full-access" });
  await idle.next();
  assert.equal(idle.queries.length, 2);
  assert.equal(idle.queries[1].options.permissionMode, "bypassPermissions");
  assert.ok(!idle.events.some((e) => e.method === "session/notice"));
  await idle.mgr.close();
}

cleanup();
console.log("live settings: ok");
