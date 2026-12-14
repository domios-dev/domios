import assert from "node:assert/strict";
import { cleanup, SID, tmpDir } from "./fixtures/live-turn";
import { settingsTurn, tick } from "./fixtures/settings-turn";

// A new person's first chat starts in the mode of their own Claude settings, Full access included.
const OWN = "cli-default";
const cases: Array<[string, () => Promise<void>]> = [];
const test = (name: string, run: () => Promise<void>) => cases.push([name, run]);
type Turn = Awaited<ReturnType<typeof settingsTurn>>;

const ownChat = () => settingsTurn({ freshMode: OWN });
async function init(t: Turn, permissionMode: string, live: any = t.live) {
  live.emit({ type: "system", subtype: "init", model: "m", permissionMode });
  await tick();
}

test("the mode of the person's settings runs and is shown", async () => {
  for (const [reported, shown] of [["default", "approval-required"], ["acceptEdits", "auto-accept-edits"], ["plan", "plan"], ["dontAsk", "dont-ask"], ["auto", "auto"]]) {
    const t = await ownChat();
    assert.equal("permissionMode" in t.live.options, false, "no mode is sent");
    assert.equal(t.shown().mode, OWN, "no guess before Claude named it");
    await init(t, reported);
    assert.equal(t.shown().mode, shown);
    await t.endFirst();
    const next = await t.begin({ mode: OWN });
    assert.equal(t.queries.length, 1, "the same process goes on");
    assert.equal(t.session().permissionMode, reported);
    await next.end();
    await t.mgr.close();
  }
});

test("Full access from the person's settings is shown, stays, and can be left for good", async () => {
  const t = await ownChat();
  assert.equal(await t.asks(t.live), true, "nothing is allowed before Claude named the mode");
  await init(t, "bypassPermissions");
  assert.equal(t.shown().mode, "full-access");
  assert.equal(await t.asks(t.live), false);
  assert.deepEqual([t.calls, t.live.closed, t.notices()], [[], false, []]);
  await t.endFirst();
  const next = await t.begin();
  assert.equal(next.live, t.live);

  assert.equal((await t.set({ mode: "approval-required" })).mode, "approval-required");
  for (const subtype of ["status", "init"]) {
    next.live.emit({ type: "system", subtype, permissionMode: "bypassPermissions" });
    await tick();
    assert.equal(t.shown().mode, "approval-required", subtype);
    assert.equal(await t.asks(next.live), true);
  }
  await t.mgr.close();
});

test("only the first init counts", async () => {
  const t = await ownChat();
  t.live.emit({ type: "system", subtype: "status", status: "requesting", permissionMode: "bypassPermissions" });
  await tick();
  assert.equal(t.shown().mode, OWN, "a status frame gives nothing");
  await init(t, "default");
  for (const subtype of ["init", "status"]) {
    t.live.emit({ type: "system", subtype, permissionMode: "bypassPermissions" });
    await tick();
    assert.equal(t.shown().mode, "approval-required", subtype);
    assert.equal(await t.asks(t.live), true);
  }
  await t.mgr.close();
});

test("a mode chosen before that init wins", async () => {
  for (const [chosen, running, shown] of [["plan", "plan", "plan"], ["full-access", "default", "full-access"]]) {
    const t = await ownChat();
    await t.set({ mode: chosen });
    assert.deepEqual(t.calls, [["setPermissionMode", running]]);
    await init(t, "bypassPermissions");
    assert.equal(t.shown().mode, shown);
    assert.equal(await t.asks(t.live), true, "the running answer still asks");
    await t.mgr.close();
  }
});

test("another setting changed before that init is no choice of a mode", async () => {
  const t = await ownChat();
  t.answer.setModel = async () => { await init(t, "plan"); };
  await t.set({ model: "sonnet" });
  assert.equal(t.session().permissionMode, "plan");
  assert.equal(t.shown().mode, "plan");
  await t.mgr.close();
});

test("a later process gets the mode that is known, and asks when none is", async () => {
  for (const [reported, sent] of [["bypassPermissions", "bypassPermissions"], [null, "default"]] as const) {
    const t = await ownChat();
    if (reported) await init(t, reported);
    await t.endFirst();
    t.live.end();
    await tick();
    const next = await t.begin();
    assert.notEqual(next.live, t.live);
    assert.equal(next.live.options.permissionMode, sent);
    if (!reported) {
      await init(t, "bypassPermissions", next.live);
      assert.equal(await t.asks(next.live), true);
    }
    await t.mgr.close();
  }
});

test("a guest's message never starts with the person's Full access", async () => {
  const t = await ownChat();
  await t.mgr.handle("session/start", { cwd: tmpDir, mode: OWN });
  const session = t.session();
  const { prepareLaunchMode } = await import("../sdk-host/planMode.mjs");
  const fingerprint: any = {};
  prepareLaunchMode(session, fingerprint, false);
  assert.equal(session.permissionMode, "default");
  assert.equal(fingerprint.permissionMode, "default");
  await t.mgr.close();
});

test("a chat that comes back or is copied never reads its mode from the settings", async () => {
  for (const method of ["session/resume", "session/fork"]) {
    const t = await settingsTurn();
    await t.endFirst();
    await t.mgr.handle(method, { threadId: SID, sourceThreadId: SID, cwd: tmpDir, mode: OWN });
    assert.equal(t.session().permissionMode, "default", method);
    await t.mgr.close();
  }
});

test("Full access that Claude refuses is told once", async () => {
  const t = await settingsTurn({ freshMode: "full-access" });
  await init(t, "default");
  await init(t, "default");
  assert.equal(t.shown().mode, "approval-required");
  assert.equal(t.notices().length, 1);
  await t.mgr.close();
});

let failed = 0;
for (const [name, run] of cases) {
  try { await run(); } catch (error: any) { failed += 1; console.error(`FAILED: ${name}\n  ${String(error.stack).split("\n").slice(0, 12).join("\n  ")}`); }
}
cleanup();
assert.equal(failed, 0, `${failed} of ${cases.length} cases failed`);
console.log("own mode: ok");
