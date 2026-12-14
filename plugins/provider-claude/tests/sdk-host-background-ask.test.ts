import assert from "node:assert/strict";
import { runtimeReduce } from "../src/runtimeReduce";
import { cleanup, SID } from "./fixtures/live-turn";
import { settingsTurn, tick } from "./fixtures/settings-turn";

const cases: Array<[string, () => Promise<void>]> = [];
const test = (name: string, run: () => Promise<void>) => cases.push([name, run]);

async function withBackgroundAgent() {
  const t = await settingsTurn();
  t.live.emit({ type: "system", subtype: "task_started", task_id: "a1", tool_use_id: "toolu_1", task_type: "local_agent", description: "review the diff", is_backgrounded: true });
  await tick();
  t.live.onInterrupt = async () => {
    t.live.emit({ type: "result", subtype: "error_during_execution", is_error: true, user_message_uuid: t.user.uuid, user_message_uuids: [t.user.uuid] });
  };
  const asked: any[] = [];
  const ask = (tool: string, input: object, agentID?: string, signal = new AbortController().signal) => {
    const entry: any = { settled: null };
    const before = t.events.length;
    entry.done = t.live.options.canUseTool(tool, input, { toolUseID: `u${asked.length}`, signal, ...(agentID ? { agentID } : {}) })
      .then((value: any) => { entry.settled = value; return value; });
    entry.request = () => t.events.slice(before).find((e) => e.id !== undefined && e.method?.endsWith("/request"));
    asked.push(entry);
    return entry;
  };
  const resolved = (entry: any) => t.events.some((e) => e.method === "request/resolved" && e.params.requestId === entry.request().id);
  return { ...t, ask, resolved };
}

test("Stop leaves the question of a background agent open", async () => {
  const t = await withBackgroundAgent();
  const main = t.ask("Bash", { command: "npm test" });
  const agent = t.ask("Bash", { command: "rm -rf build" }, "a1");
  const helper = t.ask("Bash", { command: "rm -rf dist" }, "a2");
  await tick();
  await t.mgr.handle("turn/interrupt", { threadId: SID, turnId: "t1" });
  await tick();
  // A sub-agent Claude does not report as background work belongs to the answer.
  for (const entry of [main, helper]) {
    assert.equal(entry.settled.behavior, "deny");
    assert.equal(t.resolved(entry), true);
    assert.deepEqual([entry.request().params.turnId, entry.request().params.outlivesTurn], ["t1", undefined]);
  }
  assert.equal(agent.settled, null);
  assert.equal(t.resolved(agent), false);
  assert.equal(agent.request().params.outlivesTurn, true);
  t.mgr.handleClientResponse(agent.request().id, { decision: "allow_once" });
  assert.equal((await agent.done).behavior, "allow");
  // Stop without a running answer leaves it open too.
  const second = t.ask("Bash", { command: "rm -rf out" }, "a1");
  await tick();
  await t.mgr.handle("turn/interrupt", { threadId: SID });
  assert.equal(second.settled, null);
  await t.mgr.close();
  assert.equal((await second.done).behavior, "deny");
});

test("the end of a task closes its questions", async () => {
  const t = await withBackgroundAgent();
  await t.endFirst();
  const permission = t.ask("Bash", { command: "rm -rf build" }, "a1");
  const form = t.live.options.onElicitation({ serverName: "s", message: "Pick", requestedSchema: {} }, { signal: new AbortController().signal });
  await tick();
  t.live.emit({ type: "system", subtype: "task_notification", task_id: "a1", status: "stopped", summary: "" });
  await tick();
  assert.equal(permission.settled?.behavior, "deny");
  assert.equal(t.resolved(permission), true);
  assert.equal((await form).action, "cancel");
  await t.mgr.close();
});

test("the person is asked when no answer is running", async () => {
  const t = await withBackgroundAgent();
  await t.endFirst();
  const permission = t.ask("Bash", { command: "rm -rf build" }, "a1");
  const question = t.ask("AskUserQuestion", { questions: [{ question: "Which one?", options: [{ label: "A" }, { label: "B" }] }] }, "a1");
  await tick();
  assert.equal(permission.settled, null);
  assert.match(permission.request().params.summary, /sub-agent asks/);
  assert.equal(question.request().method, "question/request");
  // A new message starts and ends without touching them.
  const next = await t.begin();
  await next.end();
  assert.equal(permission.settled, null);
  t.mgr.handleClientResponse(question.request().id, { action: "answer", answers: { "q-1": "B" } });
  assert.deepEqual((await question.done).updatedInput.answers, { "Which one?": "B" });
  const form = t.live.options.onElicitation({ serverName: "s", message: "Pick", requestedSchema: {} }, { signal: new AbortController().signal });
  await tick();
  const asked = t.events.filter((e) => e.method === "elicitation/request").at(-1);
  assert.equal(asked.params.outlivesTurn, true);
  t.mgr.handleClientResponse(asked.id, { action: "accept", content: { a: 1 } });
  assert.equal((await form).action, "accept");
  await t.mgr.close();
});

test("a question ends with the agent that asked it", async () => {
  const t = await withBackgroundAgent();
  await t.endFirst();
  const stopped = new AbortController();
  const entry = t.ask("Bash", { command: "rm -rf build" }, "a1", stopped.signal);
  await tick();
  stopped.abort();
  assert.equal((await entry.done).behavior, "deny");
  assert.equal(t.resolved(entry), true);
  await t.mgr.close();
});

test("without background work nothing outlives the answer", async () => {
  const t = await settingsTurn();
  const asking = t.live.options.canUseTool("Bash", { command: "x" }, { toolUseID: "u1", agentID: "f1", signal: new AbortController().signal });
  await tick();
  await t.endFirst();
  assert.equal((await asking).behavior, "deny");
  const late = await t.live.options.canUseTool("Bash", { command: "x" }, { toolUseID: "u2", signal: new AbortController().signal });
  assert.equal(late.behavior, "deny");
  await t.mgr.close();
});

test("an open background question does not change the state of the answer", async () => {
  const params = { threadId: SID, requestId: "perm-1", toolName: "Bash", action: "command", summary: "Run it?" };
  const kinds = (extra: object) => runtimeReduce({ threadId: SID } as any, null, [{ kind: "request", requestId: "perm-1", method: "permission/request", params: { ...params, ...extra } }] as any).events;
  assert.deepEqual(kinds({ outlivesTurn: true }).map((e: any) => [e.kind, e.outlivesTurn]), [["prompt", true]]);
  assert.deepEqual(kinds({ turnId: "t1" }).map((e: any) => [e.kind, e.outlivesTurn]), [["prompt", undefined], ["turnState", undefined]]);
});

let failed = 0;
for (const [name, run] of cases) {
  try { await run(); } catch (error: any) { failed += 1; console.error(`FAILED: ${name}\n  ${String(error.message).split("\n").slice(0, 6).join("\n  ")}`); }
}
cleanup();
assert.equal(failed, 0, `${failed} of ${cases.length} cases failed`);
console.log("background ask: ok");
