import assert from "node:assert/strict";
import { createMidTurnInput } from "../sdk-host/midTurnInput.mjs";
import { readLiveModels } from "../sdk-host/liveModels.mjs";
import { processTurnMessage, createTurnStreamState } from "../sdk-host/stream.mjs";
import { runtimeReduce } from "../src/runtimeReduce";
import { cleanup, liveTurn, SID } from "./fixtures/live-turn";
import { tick } from "./fixtures/settings-turn";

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
  const secrets = ["ghp_abcdefghijklmnop1234", "AKIAABCDEFGHIJKLMNOP", "hunter2hunter2", "npm_abcdefghijklmnop1234", "svc:pa55word"];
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
  assert.deepEqual(readLiveModels([{ value: "opus", supportedEffortLevels: [" low ", "", 7, "max"] }])![0].effort_levels, ["low", "max"]);
});

let failed = 0;
for (const [name, run] of cases) {
  try { await run(); } catch (error: any) { failed += 1; console.error(`FAILED: ${name}\n  ${String(error.message).split("\n").slice(0, 8).join("\n  ")}`); }
}
cleanup();
assert.equal(failed, 0, `${failed} of ${cases.length} cases failed`);
console.log("review notices: ok");
