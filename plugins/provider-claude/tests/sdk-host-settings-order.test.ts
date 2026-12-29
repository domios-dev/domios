import assert from "node:assert/strict";
import { cleanup } from "./fixtures/live-turn";
import { settingsTurn, tick } from "./fixtures/settings-turn";

const cases: Array<[string, () => Promise<void>]> = [];
const test = (name: string, run: () => Promise<void>) => cases.push([name, run]);
const settings = (t: any) => [t.session().model, t.session().effort, t.session().permissionMode];

test("exact picker models and saved aliases reach Claude unchanged", async () => {
  const t = await settingsTurn();
  try {
    await t.endFirst();
    for (const model of ["claude-opus-5-6", "opus"]) {
      assert.equal((await t.set({ model })).model, model);
      assert.deepEqual(t.calls.at(-1), ["setModel", model]);
    }
  } finally { await t.mgr.close(); }
});

test("settings Claude refuses with a message change nothing", async () => {
  const t = await settingsTurn();
  await t.endFirst();
  const before = settings(t);
  t.answer.setPermissionMode = () => { throw new Error("Auto mode is not available"); };
  await assert.rejects(t.mgr.handle("turn/start", { prompt: "x", turnId: "t9", sendId: "s9", hostTurnOrigin: "owner", model: "sonnet", mode: "auto" }), /Auto mode is not available/);
  assert.deepEqual(settings(t), before);
  assert.deepEqual(t.calls.map(([name]) => name), ["setModel", "setPermissionMode"]);
  // Half of the change reached the old process, so the next message gets a new one with the stored settings.
  const next = await t.begin();
  assert.equal(next.live.options.model, before[0] || undefined);
  await next.end();
  assert.equal(t.queries.length, 2);
  await t.mgr.close();
});

test("two quick changes are made one after the other", async () => {
  const t = await settingsTurn();
  await t.endFirst();
  const waiting: Array<() => void> = [];
  t.answer.setModel = () => new Promise<void>((resolve) => waiting.push(resolve));
  const first = t.set({ model: "sonnet" });
  const second = t.set({ model: "haiku" });
  await tick();
  assert.deepEqual(t.calls, [["setModel", "sonnet"]]);
  waiting[0]();
  await first;
  await tick();
  assert.deepEqual(t.calls, [["setModel", "sonnet"], ["setModel", "haiku"]]);
  waiting[1]();
  assert.equal((await second).model, "haiku");
  assert.equal(t.session().model, "haiku");
  await t.mgr.close();
});

test("an account check waits until the message before it has started", async () => {
  const t = await settingsTurn();
  await t.endFirst();
  let finish = () => {};
  t.answer.setModel = () => new Promise<void>((resolve) => { finish = resolve; });
  const starting = t.begin({ model: "sonnet" });
  await tick();
  let checked = false;
  const check = t.mgr.handle("account/read").then(() => { checked = true; });
  await tick();
  assert.equal(checked, false);
  finish();
  const next = await starting;
  await check;
  await next.end();
  assert.equal(t.queries.length, 1);
  await t.mgr.close();
});

test("a message waits for the change made just before it", async () => {
  const t = await settingsTurn();
  await t.endFirst();
  let finish = () => {};
  t.answer.setModel = () => new Promise<void>((resolve) => { finish = resolve; });
  const change = t.set({ model: "sonnet" });
  const starting = t.begin();
  await tick();
  assert.equal(t.written.length, 1);
  finish();
  await change;
  const next = await starting;
  assert.equal(t.written.length, 2);
  await next.end();
  assert.equal(t.queries.length, 1);
  await t.mgr.close();
});

test("Claude that does not answer a change holds nothing up", async () => {
  const t = await settingsTurn();
  await t.endFirst();
  (t.mgr as any).settingsTimeoutMs = 20;
  t.answer.setModel = () => new Promise<void>(() => {});
  await assert.rejects(t.set({ model: "sonnet" }), /did not answer/);
  // What the old process made of it is unknown, so the next message gets a new one.
  const next = await t.begin();
  await next.end();
  assert.equal(t.queries.length, 2);
  await t.mgr.close();
});

test("all steps of one change share one time limit, and nothing is sent after it", async () => {
  const t = await settingsTurn();
  await t.endFirst();
  (t.mgr as any).settingsTimeoutMs = 60;
  let late = () => {};
  t.answer.setModel = () => new Promise<void>((resolve) => { late = resolve; });
  await assert.rejects(t.set({ model: "sonnet", mode: "auto" }), /not made/);
  late();
  await tick();
  assert.deepEqual(t.calls, [["setModel", "sonnet"]]);
  await t.mgr.close();
});

let failed = 0;
for (const [name, run] of cases) {
  try { await run(); } catch (error: any) { failed += 1; console.error(`FAILED: ${name}\n  ${String(error.message).split("\n").slice(0, 6).join("\n  ")}`); }
}
cleanup();
assert.equal(failed, 0, `${failed} of ${cases.length} cases failed`);
console.log("settings order: ok");
