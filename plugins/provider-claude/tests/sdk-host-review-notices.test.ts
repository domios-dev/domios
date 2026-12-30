import assert from "node:assert/strict";
import { announceLostBackgroundWork } from "../sdk-host/liveSettings.mjs";
import { createMidTurnInput } from "../sdk-host/midTurnInput.mjs";
import { readLiveModels } from "../sdk-host/liveModels.mjs";
import { changeSettings } from "../sdk-host/sessionSettings.mjs";
import { processTurnMessage, createTurnStreamState } from "../sdk-host/stream.mjs";
import { runtimeReduce } from "../src/runtimeReduce";
import { cleanup, liveTurn, SID } from "./fixtures/live-turn";
import { settingsTurn, tick } from "./fixtures/settings-turn";

const cases: Array<[string, () => Promise<void>]> = [];
const test = (name: string, run: () => Promise<void>) => cases.push([name, run]);

async function running() {
  const t = await liveTurn();
  await t.acceptUser();
  const system = (subtype: string, fields: object = {}) => t.live.emit({ type: "system", subtype, ...fields });
  return {
    ...t, system,
    notices: () => t.events.filter((e) => e.method === "session/notice").map((e) => e.params.message as string),
    outputs: () => t.events.filter((e) => e.method === "item/completed" && e.params.item.type === "local_command").map((e) => e.params),
  };
}

test("no secret reaches a notice or command output", async () => {
  const t = await running();
  const secrets = ["ghp_abcdefghijklmnop1234", `AKIA${"ABCDEFGHIJKLMNOP"}`, "hunter2hunter2", "npm_abcdefghijklmnop1234", "svc:pa55word"];
  const text = `token ${secrets[0]} key ${secrets[1]} password=${secrets[2]} ${secrets[3]} postgres://${secrets[4]}@db.example/x`;
  t.system("informational", { level: "warning", content: text });
  t.system("local_command_output", { uuid: "o1", content: text });
  await tick();
  for (const shown of [t.notices()[0], t.outputs()[0].item.content]) {
    assert.ok(shown.includes("<redacted>"));
    for (const secret of secrets) assert.ok(!shown.includes(secret), `${secret} is shown`);
  }
  await t.mgr.close();
});

test("a standing warning keeps its row after a restart", async () => {
  const rows = [];
  for (let start = 0; start < 2; start += 1) {
    const t = await running();
    t.system("informational", { level: "warning", content: "Setting x is not valid" });
    await tick();
    const frame = { kind: "notification", method: "session/notice", params: t.events.find((e) => e.method === "session/notice").params };
    const { events } = runtimeReduce({ threadId: SID, epoch: start } as any, null, [frame] as any);
    rows.push((events.find((e: any) => e.kind === "chatItem") as any).item.id);
    await t.mgr.close();
  }
  assert.equal(rows[0], rows[1]);
});

test("a local path is named only where the person has to open the file", async () => {
  const t = await running();
  t.system("informational", { level: "warning", content: "C:\\Users\\Ann\\.claude\\settings.json is not valid JSON" });
  t.system("notification", { priority: "high", text: "Saved to C:\\Users\\Ann\\notes\\plan.md and /home/ann/work/log.txt, see https://example.com/a/b" });
  await tick();
  assert.equal(t.notices()[0], "C:\\Users\\Ann\\.claude\\settings.json is not valid JSON");
  assert.equal(t.notices()[1], "Saved to plan.md and log.txt, see https://example.com/a/b");
  await t.mgr.close();
});

test("a warning is told once, and only what asks for action is told", async () => {
  const t = await running();
  for (let i = 0; i < 2; i += 1) {
    t.system("informational", { level: "warning", content: "Setting x is not valid" });
    t.system("notification", { priority: "high", text: "Update needed" });
  }
  t.system("informational", { level: "notice", content: "grey line" });
  t.system("informational", { level: "suggestion", content: "try this" });
  t.system("informational", { level: "notice", prevent_continuation: true, content: "A hook stopped Claude" });
  await tick();
  assert.deepEqual(t.notices(), ["Setting x is not valid", "Update needed", "A hook stopped Claude"]);
  await t.mgr.close();
});

test("command output loses its tags, keeps apart, and is shown between answers too", async () => {
  const t = await running();
  t.system("local_command_output", { content: "<local-command-stdout>ok</local-command-stdout>\n<local-command-stderr>err</local-command-stderr>" });
  t.system("local_command_output", { content: "second" });
  await tick();
  assert.deepEqual(t.outputs().map((p) => p.item.content), ["ok\nerr", "second"]);
  assert.notEqual(t.outputs()[0].item.id, t.outputs()[1].item.id);
  t.ownResult();
  await t.turn;
  t.system("local_command_output", { uuid: "late", content: "late" });
  await tick();
  assert.equal(t.outputs().at(-1)!.item.content, "late");
  await t.mgr.close();
});

test("notices are rows of the conversation, so one does not replace another", async () => {
  const ctx = { tabId: "tab", epoch: 1, bindingNonce: "n", threadId: SID, claimedSends: [], threadParents: [], activeTurns: [] } as any;
  const frame = (message: string) => ({ kind: "notification", method: "session/notice", params: { threadId: SID, message } });
  const { events } = runtimeReduce(ctx, null, [frame("background work was stopped"), frame("docs did not start"), frame("é".repeat(4000))] as any);
  const rows = events.filter((e: any) => e.kind === "chatItem").map((e: any) => e.item);
  assert.deepEqual(rows.slice(0, 2).map((row: any) => [row.type, row.systemSubtype, row.content]), [
    ["system", "runtime_warning", "background work was stopped"],
    ["system", "runtime_warning", "docs did not start"],
  ]);
  assert.equal(new Set(rows.map((row: any) => row.id)).size, 3);
  for (const event of events as any[]) {
    if (event.kind === "notice") assert.ok(Buffer.byteLength(event.message) <= 4096);
  }
});

test("what a sub-agent streams does not count as an answer to the message", async () => {
  const state = createTurnStreamState({ midTurn: createMidTurnInput() } as any);
  const ctx = { emit: () => {}, session: { sessionId: SID }, secrets: [] } as any;
  processTurnMessage(ctx, SID, "t1", { type: "stream_event", session_id: SID, parent_tool_use_id: "toolu_1", event: { type: "ping" } }, state);
  assert.equal(Boolean(state.sawSubstantiveOutput), false);
  processTurnMessage(ctx, SID, "t1", { type: "stream_event", session_id: SID, parent_tool_use_id: null, event: { type: "ping" } }, state);
  assert.equal(state.sawSubstantiveOutput, true);
});

test("effort levels are trimmed like the other model fields", async () => {
  assert.deepEqual(readLiveModels([{ value: "opus", resolvedModel: "claude-opus-5-6", supportedEffortLevels: [" low ", "", 7, "max"] }])![0].effort_levels, ["low", "max"]);
});

test("standing notices carry timestamps and keep one stable row across restarts, while later real restarts keep their own row", async () => {
  const reduceNotice = (epoch: number, params: Record<string, unknown>, seq = 0) => {
    const { events } = runtimeReduce({ threadId: SID, epoch } as any, null, [{ kind: "notification", method: "session/notice", params }] as any);
    void seq;
    return (events.find((e: any) => e.kind === "chatItem") as any).item;
  };

  // 1. Failed MCP servers produce the same stable row id across restarts (even in different order) and carry ISO timestamps.
  const mcpRows: any[] = [];
  for (let start = 0; start < 2; start += 1) {
    const t = await running();
    const servers = start === 0
      ? [{ name: "docs", status: "failed" }, { name: "github", status: "failed" }]
      : [{ name: "github", status: "failed" }, { name: "docs", status: "failed" }];
    t.system("init", { model: "m", permissionMode: "default", mcp_servers: servers });
    await tick();
    const frame = t.events.find((e) => e.method === "session/notice");
    assert.ok(typeof frame?.params?.timestamp === "string" && Number.isFinite(Date.parse(frame.params.timestamp)), "MCP notice must carry ISO timestamp");
    mcpRows.push(reduceNotice(start + 1, frame.params));
    await t.mgr.close();
  }
  assert.equal(mcpRows[0].id, mcpRows[1].id, "standing failed MCP notice must keep one row across restarts");
  assert.ok(typeof mcpRows[0].timestamp === "string" && Number.isFinite(Date.parse(mcpRows[0].timestamp)), "reduced notice row must keep timestamp");

  // 2. Standing Full access org restriction keeps one stable row across restarts and carries a timestamp.
  const fullAccessRows: any[] = [];
  for (let start = 0; start < 2; start += 1) {
    const t = await settingsTurn();
    await t.endFirst();
    await t.set({ mode: "full-access" });
    const next = await t.begin();
    next.live.emit({ type: "system", subtype: "init", model: "m", permissionMode: "default" });
    await tick();
    const frame = t.events.find((e) => e.method === "session/notice");
    assert.ok(typeof frame?.params?.timestamp === "string" && Number.isFinite(Date.parse(frame.params.timestamp)), "Full access notice must carry ISO timestamp");
    fullAccessRows.push(reduceNotice(start + 1, frame.params));
    await t.mgr.close();
  }
  assert.equal(fullAccessRows[0].id, fullAccessRows[1].id, "standing Full access notice must keep one row across restarts");

  // 3. Repeated mid-turn setting deferrals within one turn share one key; a later turn gets its own key.
  const deferredFrames: any[] = [];
  const makeHost = (turnId: string) => ({
    session: { sessionId: SID, model: "sonnet", effort: "medium", permissionMode: "default", allowDangerouslySkipPermissions: false },
    reusableQuery: null,
    activeTurn: { turnId, reusable: { isDead: () => false, isDistrusted: () => false, runsModel: () => false, liveSettings: () => ({ model: "sonnet", effort: "medium", permissionMode: "default", allowDangerouslySkipPermissions: false }), queryHandle: {} } },
    emit: (frame: any) => deferredFrames.push(frame),
    onChanged: () => {},
    dropQuery: () => {},
    fail: (_code: number, msg: string) => { throw new Error(msg); },
  });
  await changeSettings({ model: "opus" }, makeHost("turn-1"));
  await changeSettings({ effort: "high" }, makeHost("turn-1"));
  await changeSettings({ model: "haiku" }, makeHost("turn-2"));
  const deferredNotices = deferredFrames.filter((e) => e.method === "session/notice");
  assert.equal(deferredNotices.length, 3);
  assert.ok(deferredNotices[0].params.key, "mid-turn deferral must set a per-turn key");
  assert.equal(deferredNotices[0].params.key, deferredNotices[1].params.key, "multiple deferrals in one turn share one key");
  assert.notEqual(deferredNotices[0].params.key, deferredNotices[2].params.key, "a later turn gets its own deferral row");

  // 4. announceLostBackgroundWork emits at most once per restarted process, while a second real restart later emits a new row.
  const restartFrames: any[] = [];
  const session = {
    sessionId: SID,
    backgroundTasks: {
      handleGeneration: 1,
      tasks: new Map([["bg-1", { status: "running", isBackgrounded: true, handleGeneration: 1 }]]),
    },
  };
  const proc1 = { isDead: () => false };
  const proc2 = { isDead: () => false };
  announceLostBackgroundWork((f: any) => restartFrames.push(f), session, proc1, "auth");
  announceLostBackgroundWork((f: any) => restartFrames.push(f), session, proc1, "auth");
  announceLostBackgroundWork((f: any) => restartFrames.push(f), session, proc2, "auth");
  assert.equal(restartFrames.length, 2, "duplicate announcement on same process is suppressed; second real restart emits a new notice");
  const { events: reducedRestarts } = runtimeReduce(
    { threadId: SID, epoch: 1 } as any,
    null,
    restartFrames.map((f) => ({ kind: "notification", method: f.method, params: f.params })) as any,
  );
  const restartRows = reducedRestarts.filter((e: any) => e.kind === "chatItem").map((e: any) => e.item);
  assert.equal(restartRows.length, 2);
  assert.notEqual(restartRows[0].id, restartRows[1].id, "two separate real restarts must keep distinct row ids");
  assert.ok(typeof restartRows[0].timestamp === "string" && typeof restartRows[1].timestamp === "string", "restart notices must carry timestamps");
});

let failed = 0;
for (const [name, run] of cases) {
  try { await run(); } catch (error: any) { failed += 1; console.error(`FAILED: ${name}\n  ${String(error.message).split("\n").slice(0, 8).join("\n  ")}`); }
}
cleanup();
assert.equal(failed, 0, `${failed} of ${cases.length} cases failed`);
console.log("review notices: ok");
