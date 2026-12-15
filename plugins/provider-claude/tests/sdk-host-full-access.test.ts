import assert from "node:assert/strict";
import { cleanup, SID } from "./fixtures/live-turn";
import { settingsTurn, tick } from "./fixtures/settings-turn";

const cases: Array<[string, () => Promise<void>]> = [];
const test = (name: string, run: () => Promise<void>) => cases.push([name, run]);

test("the mode Claude reports back is the one that is kept and shown", async () => {
  const t = await settingsTurn();
  await t.endFirst();
  t.answer.setPermissionMode = () => ({ mode: "default" });
  const set = await t.set({ mode: "auto" });
  assert.equal(set.mode, "approval-required");
  assert.equal(t.session().permissionMode, "default");
  assert.equal(t.shown().mode, "approval-required");
  assert.match(t.notices().at(-1), /Auto/);
  const next = await t.begin({ mode: "approval-required" });
  await next.end();
  assert.equal(t.queries.length, 1);
  await t.mgr.close();
});

async function inFullAccess() {
  const t = await settingsTurn();
  await t.endFirst();
  await t.set({ mode: "full-access" });
  const turn = await t.begin();
  assert.equal(await t.asks(turn.live), false);
  return { t, turn };
}

const noProof: Record<string, () => any> = {
  "stays in it": () => ({ mode: "bypassPermissions" }),
  "names no mode": () => undefined,
  "refuses": () => { throw new Error("no"); },
  "does not answer": () => new Promise(() => {}),
};
for (const [how, answer] of Object.entries(noProof)) {
  test(`Claude that ${how} when the person leaves Full access is stopped`, async () => {
    const { t, turn } = await inFullAccess();
    (t.mgr as any).settingsTimeoutMs = 20;
    t.answer.setPermissionMode = answer;
    const leaving = t.set({ mode: "approval-required" });
    await tick();
    if (how === "does not answer") assert.equal(await t.asks(turn.live), true, "Domios allows nothing by itself while it waits");
    assert.equal((await leaving).mode, "approval-required");
    assert.equal(turn.live.closed, true);
    assert.match(t.notices().at(-1), /Full access/);
    await t.mgr.close();
  });
}

test("a process that missed an earlier change is stopped when the person leaves Full access", async () => {
  const { t, turn } = await inFullAccess();
  t.answer.setModel = () => { throw new Error("no"); };
  await assert.rejects(t.set({ model: "sonnet" }), /no/);
  t.calls.length = 0;
  assert.equal((await t.set({ mode: "approval-required" })).mode, "approval-required");
  assert.deepEqual([t.calls, turn.live.closed], [[], true]);
  assert.ok(!t.notices().some((text) => /next message\./.test(text)));
  await t.mgr.close();
});

test("a message that leaves Full access gets a new process when Claude does not confirm it", async () => {
  const { t, turn } = await inFullAccess();
  await turn.end();
  t.answer.setPermissionMode = () => undefined;
  const next = await t.begin({ mode: "approval-required" });
  assert.notEqual(next.live, turn.live);
  assert.equal(next.live.options.permissionMode, "default");
  await next.end();
  await t.mgr.close();
});

test("a permission suggestion never offers Full access", async () => {
  const t = await settingsTurn();
  const asking = t.live.options.canUseTool("Bash", { command: "ls" }, { toolUseID: "u1", signal: new AbortController().signal,
    suggestions: [{ type: "setMode", mode: "bypassPermissions", destination: "session" }] });
  await tick();
  const ask = t.events.find((e) => e.method === "permission/request");
  assert.equal(ask.params.allowAlways, false);
  t.mgr.handleClientResponse(ask.id, { decision: "allow_always" });
  assert.equal((await asking).updatedPermissions, undefined);
  assert.equal(t.session().permissionMode, "default");
  await t.mgr.close();
});

test("planning and any other choice drop a waiting Full access without emitting a notice", async () => {
  const t = await settingsTurn();
  await t.set({ mode: "full-access" });
  await t.set({ mode: "full-access" });
  assert.deepEqual(t.notices(), []);
  t.live.emit({ type: "system", subtype: "status", status: null, permissionMode: "plan" });
  await tick();
  assert.equal(t.session().nextMode, null);
  assert.equal(t.session().allowDangerouslySkipPermissions, false);
  await t.endFirst();
  const next = await t.begin();
  assert.equal(next.live, t.live);
  await t.mgr.close();
});

test("no frame brings Full access back after the person left it", async () => {
  const { t, turn } = await inFullAccess();
  await t.set({ mode: "approval-required" });
  for (const frame of [
    { subtype: "status", status: null, permissionMode: "bypassPermissions" },
    { subtype: "init", model: "m", permissionMode: "bypassPermissions" },
  ]) {
    t.calls.length = 0;
    turn.live.emit({ type: "system", ...frame });
    await tick();
    assert.equal(t.session().permissionMode, "default", frame.subtype);
    assert.equal(t.shown().mode, "approval-required");
    assert.deepEqual(t.calls, [["setPermissionMode", "default"]], "Claude is told to leave it again");
    assert.equal(await t.asks(turn.live), true);
  }
  // A frame may take a right away, so another mode is followed.
  turn.live.emit({ type: "system", subtype: "status", status: null, permissionMode: "acceptEdits" });
  await tick();
  assert.equal(t.shown().mode, "auto-accept-edits");
  await t.mgr.close();
});

test("Claude that will not leave Full access is stopped", async () => {
  const { t, turn } = await inFullAccess();
  await t.set({ mode: "approval-required" });
  t.answer.setPermissionMode = () => ({ mode: "bypassPermissions" });
  turn.live.emit({ type: "system", subtype: "status", status: null, permissionMode: "bypassPermissions" });
  await tick();
  assert.equal(turn.live.closed, true);
  assert.match(t.notices().at(-1), /Full access/);
  assert.equal(t.session().permissionMode, "default");
  await t.mgr.close();
});

test("Claude cannot answer a change with Full access nobody chose", async () => {
  const t = await settingsTurn();
  await t.endFirst();
  t.answer.setPermissionMode = () => ({ mode: "bypassPermissions" });
  const set = await t.set({ mode: "auto-accept-edits" });
  assert.equal(set.mode, "auto-accept-edits");
  assert.equal(t.live.closed, true);
  await t.mgr.close();
});

test("Full access chosen during an answer emits no false still-asks notice and starts the next message in Full access", async () => {
  const t = await settingsTurn();
  const set = await t.set({ mode: "full-access", effort: "high" });
  assert.equal(set.mode, "full-access");
  assert.deepEqual(t.calls, [["applyFlagSettings", { effortLevel: "high" }]]);
  assert.deepEqual(t.notices(), []);
  t.live.emit({ type: "system", subtype: "status", status: "requesting", permissionMode: "default" });
  await tick();
  assert.equal(await t.asks(t.live), true, "the running answer still asks");
  assert.equal(t.shown().mode, "full-access");
  await t.endFirst();
  const next = await t.begin();
  assert.equal(next.live.options.permissionMode, "bypassPermissions");
  assert.equal(await t.asks(next.live), false);
  await t.mgr.close();
});

test("a process that was started with Full access also waits for the next message", async () => {
  const { t, turn } = await inFullAccess();
  await t.set({ mode: "approval-required" });
  await t.set({ mode: "full-access" });
  assert.equal(await t.asks(turn.live), true);
  await turn.end();
  const next = await t.begin();
  assert.equal(next.live, turn.live);
  assert.equal(await t.asks(next.live), false);
  await t.mgr.close();
});

test("a choice that waits is dropped by the next choice", async () => {
  const t = await settingsTurn();
  await t.set({ mode: "full-access" });
  assert.equal((await t.set({ mode: "approval-required" })).mode, "approval-required");
  await t.endFirst();
  const next = await t.begin();
  assert.equal(next.live, t.live);
  assert.equal(await t.asks(next.live), true);
  await t.mgr.close();
});

test("a refusal for background work comes before anything is changed", async () => {
  const t = await settingsTurn({ background: true });
  await tick();
  const before = { ...t.session() };
  await assert.rejects(t.set({ mode: "full-access", model: "sonnet", effort: "high" }), /background work/);
  assert.deepEqual(t.calls, []);
  assert.deepEqual([t.session().model, t.session().effort, t.session().permissionMode], [before.model, before.effort, before.permissionMode]);
  await t.endFirst();
  await t.mgr.close();
});

test("a Worker's answer takes model, effort and mode, but never Full access", async () => {
  const t = await settingsTurn();
  await t.endFirst();
  const worker = await t.begin({ hostTurnOrigin: "agent_send" });
  assert.notEqual(worker.live, t.live);
  t.calls.length = 0;
  await t.set({ model: "sonnet", effort: "high", mode: "full-access" });
  assert.deepEqual(t.calls, [["setModel", "sonnet"], ["applyFlagSettings", { effortLevel: "high" }]]);
  assert.equal(await t.asks(worker.live), true);
  await t.mgr.close();
});

let failed = 0;
for (const [name, run] of cases) {
  try { await run(); } catch (error: any) { failed += 1; console.error(`FAILED: ${name}\n  ${String(error.message).split("\n").slice(0, 6).join("\n  ")}`); }
}
cleanup();
assert.equal(failed, 0, `${failed} of ${cases.length} cases failed`);
assert.ok(SID);
console.log("full access: ok");
