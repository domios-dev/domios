import assert from "node:assert/strict";
import type { RuntimeContext } from "@codeterm/plugin-sdk";
import { runtimeReduce } from "../src/runtimeReduce";
import { cleanup, liveTurn, OTHER_SID as NEW, SID as OLD } from "./fixtures/live-turn";

const methods = (events: any[]) => events.map((e) => [e.method, e.params.threadId]);
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** The frames Claude 2.1.346 sends for /clear, in recorded order. */
function clear(t: any, user: any, { echo = true } = {}) {
  t.live.emit({ type: "conversation_reset", trigger: "clear", new_conversation_id: "a third, unrelated id", user_message_uuid: user.uuid });
  t.live.emit({ type: "system", subtype: "background_tasks_changed", tasks: [] });
  t.live.emit({ type: "system", subtype: "init", session_id: NEW, model: "claude-opus-5-5" });
  if (echo) {
    t.live.emit({ type: "user", isReplay: true, uuid: user.uuid, parent_tool_use_id: null, session_id: NEW,
      message: { role: "user", content: "<command-name>/clear</command-name>\n<command-message>clear</command-message>" } });
  }
}
const result = (uuid: string) => ({ type: "result", subtype: "success", is_error: false, session_id: NEW, result: "",
  usage: { input_tokens: 0, output_tokens: 0 }, user_message_uuid: uuid, user_message_uuids: [uuid] });

/** Waits until Claude's move is put to the host, and answers it. */
async function answerMove(t: any, refusal?: string) {
  for (let turns = 0; turns < 100 && !t.events.some((e: any) => e.method === "session/replaced"); turns += 1) await tick();
  const ask = t.events.find((e: any) => e.method === "session/replaced");
  assert.ok(ask?.id, "the host is asked");
  t.mgr.handleClientResponse(ask.id, refusal ? undefined : {}, refusal ? { code: -32000, message: refusal } : undefined);
  return ask;
}

async function afterFirstTurn() {
  const t = await liveTurn();
  await t.acceptUser();
  t.ownResult();
  await t.turn;
  t.events.length = 0;
  const received = t.nextUser();
  const turn = t.mgr.handle("turn/start", { threadId: OLD, prompt: "/clear", turnId: "t2", sendId: "s2", hostTurnOrigin: "direct_local_owner" });
  const user = await Promise.race([received, turn.then(() => { throw new Error("turn ended early"); })]);
  return { t, turn, user };
}

// /clear ends its turn on the old thread, proves its delivery there, and only then names the new one.
{
  const { t, turn, user } = await afterFirstTurn();
  clear(t, user);
  await tick();
  await assert.rejects(t.mgr.handle("turn/steer", { threadId: OLD, turnId: "t2", sendId: "s3", prompt: "hello" }), /being cleared/);
  t.live.emit(result(user.uuid));
  await tick();
  assert.equal((t.mgr as any).session.sessionId, OLD, "nothing moves before the host agreed");
  await answerMove(t);
  const reply: any = await turn;
  assert.deepEqual([reply.threadId, reply.status], [OLD, "completed"]);
  const seen = t.events.filter((e) => /^(turn|user|session|context)\//.test(e.method));
  const at = seen.findIndex((e) => e.method === "session/replaced");
  assert.deepEqual(seen.slice(0, at).filter((e) => /^(turn|user)\//.test(e.method)).map((e) => [e.method, e.params.threadId]),
    [["turn/started", OLD], ["user/delivered", OLD]]);
  assert.deepEqual(seen[at].params, { threadId: OLD, newThreadId: NEW, turnId: "t2", status: "completed" });
  const later = seen.slice(at + 1);
  assert.ok(later.every((e) => (e.params.threadId ?? e.params.sessionId) === NEW), JSON.stringify(methods(later)));
  assert.ok(!later.some((e) => e.method.startsWith("turn/")), "the new thread starts without a turn");
  assert.equal(later.find((e) => e.method === "context/updated")?.params.used_tokens, 0);

  // The next message goes to the same process and is answered in the new session.
  t.events.length = 0;
  const received = t.nextUser();
  const next = t.mgr.handle("turn/start", { threadId: NEW, prompt: "hello", turnId: "t3", sendId: "s3", hostTurnOrigin: "direct_local_owner" });
  const message = await received;
  assert.equal(message.session_id, NEW);
  assert.equal(t.queries.length, 1);
  t.live.emit({ type: "user", isReplay: true, uuid: message.uuid, parent_tool_use_id: null, session_id: NEW, message: message.message });
  t.live.emit({ type: "assistant", session_id: NEW, uuid: "a1", parent_tool_use_id: null, message: { id: "m1", model: "claude-opus-5-5", content: [{ type: "text", text: "hi" }] } });
  t.live.emit(result(message.uuid));
  assert.equal(((await next) as any).threadId, NEW);
  const answer = t.events.find((e) => e.method === "item/completed");
  assert.deepEqual([answer.params.threadId, answer.params.item.content], [NEW, "hi"]);
  await t.mgr.close();
}

// Without Claude's own signal a foreign init changes nothing.
{
  const { t, turn, user } = await afterFirstTurn();
  t.live.emit({ type: "system", subtype: "init", session_id: NEW, model: "claude-opus-5-5" });
  t.live.emit(result(user.uuid));
  await tick();
  assert.ok(!t.events.some((e) => e.method === "session/replaced" || e.params.threadId === NEW));
  t.live.end();
  await turn.catch(() => {});
  await t.mgr.close();
}

// The reducer ends the turn on the old thread first, so it can only finish once.
{
  const ctx = { tabId: "tab", epoch: 1, bindingNonce: "n", threadId: OLD, activeTurnId: "t2", claimedSends: [], threadParents: [], activeTurns: [] } as unknown as RuntimeContext;
  const frame = { kind: "request", requestId: "move-1", method: "session/replaced", params: { threadId: OLD, newThreadId: NEW, turnId: "t2", status: "completed" } } as any;
  const reduced = runtimeReduce(ctx, null, [frame]);
  assert.deepEqual(reduced.events, [
    { kind: "turnState", threadId: OLD, turnId: "t2", state: "idle" },
    { kind: "threadReplaced", threadId: OLD, newThreadId: NEW, requestId: "move-1" },
  ]);
  assert.deepEqual(runtimeReduce({ ...ctx, threadId: NEW }, reduced.state, [frame]).events, []);
}

// A retry line and an error of the old conversation end with it.
{
  const ctx = { tabId: "tab", epoch: 1, bindingNonce: "n", threadId: OLD, activeTurnId: "t2", claimedSends: [], threadParents: [], activeTurns: [] } as unknown as RuntimeContext;
  const note = (method: string, params: object) => ({ kind: "notification", method, params: { threadId: OLD, turnId: "t2", ...params } }) as any;
  const before = runtimeReduce(ctx, null, [note("error", { message: "old failure" }), note("api/retry", { attempt: 1, maxRetries: 3 })]);
  const line = (before.events.at(-1) as any).item;
  const after = runtimeReduce(ctx, before.state, [{ ...note("session/replaced", { newThreadId: NEW, status: "failed", error: "old failure" }), kind: "request", requestId: "move-1" }]);
  const rows = after.events.filter((e) => e.kind === "chatItem").map((e: any) => [e.threadId, e.item.id, e.item.content]);
  assert.deepEqual(rows, [[OLD, line.id, ""]], "the retry line goes away and the failure is not told twice");
  assert.equal(after.events.at(-1)!.kind, "threadReplaced");
  const fresh: any = runtimeReduce({ ...ctx, threadId: NEW, activeTurnId: "t3" }, after.state, [
    { kind: "notification", method: "error", params: { threadId: NEW, turnId: "t3", message: "old failure" } } as any,
  ]);
  assert.equal(fresh.events.length, 1, "the new conversation reports its own failure");
  assert.deepEqual([fresh.state.retryRow, fresh.state.turnErrors.turnId], [undefined, "t3"]);
}

// Trouble after the switch is told with the turn's end on the old thread, never in the new one.
{
  const { t, turn, user } = await afterFirstTurn();
  clear(t, user);
  t.live.emit({ type: "system", subtype: "api_retry", session_id: NEW, attempt: 1, max_retries: 3, error: "overloaded" });
  t.live.emit({ ...result(user.uuid), subtype: "error_during_execution", is_error: true, errors: ["clear failed"] });
  await answerMove(t);
  await turn;
  const end = t.events.find((e) => e.method === "session/replaced");
  assert.deepEqual([end.params.status, end.params.error], ["failed", "clear failed"]);
  assert.ok(!t.events.some((e) => e.method === "error" || e.method === "api/retry"));
  await t.mgr.close();
}

// A refusal keeps both sides on the old conversation, and the chat says why.
{
  const { t, turn, user } = await afterFirstTurn();
  clear(t, user);
  t.live.emit(result(user.uuid));
  await answerMove(t, "This tab works on a task.");
  const reply: any = await turn;
  assert.equal(reply.threadId, OLD);
  assert.equal((t.mgr as any).session.sessionId, OLD);
  const notice = t.events.filter((e) => e.method === "session/notice").at(-1);
  assert.equal(notice.params.threadId, OLD);
  assert.match(notice.params.message, /stays open. This tab works on a task\./);
  assert.ok(!t.events.some((e) => (e.params.threadId ?? e.params.sessionId) === NEW));
  assert.equal(t.live.closed, true, "the process that left the conversation is not used again");
  const received = t.nextUser();
  const next = t.mgr.handle("turn/start", { threadId: OLD, prompt: "hello", turnId: "t3", sendId: "s3", hostTurnOrigin: "direct_local_owner" });
  await received;
  assert.equal(t.queries.at(-1).options.resume, OLD);
  t.queries.at(-1).end();
  await next.catch(() => {});
  await t.mgr.close();
}

// Only the first init after the reset counts, and only with a real session id.
{
  const { t, turn, user } = await afterFirstTurn();
  t.live.emit({ type: "conversation_reset", trigger: "clear", new_conversation_id: NEW, user_message_uuid: user.uuid });
  t.live.emit({ type: "system", subtype: "init", session_id: "not a session", model: "m" });
  t.live.emit({ type: "system", subtype: "init", session_id: NEW, model: "m" });
  t.live.emit({ type: "user", isReplay: true, uuid: user.uuid, parent_tool_use_id: null, message: user.message });
  t.live.emit({ ...result(user.uuid), session_id: OLD });
  await turn;
  assert.ok(!t.events.some((e) => e.method === "session/replaced"));
  await t.mgr.close();
}

// A reset inside an answer ends its old turn; the rest of the answer is a turn of the new conversation.
{
  const c = await liveTurn();
  await c.acceptUser();
  c.events.length = 0;
  c.live.emit({ type: "conversation_reset", trigger: "plan_mode_exit", new_conversation_id: "x" });
  c.live.emit({ type: "system", subtype: "init", session_id: NEW, model: "m" });
  c.live.emit({ type: "assistant", session_id: NEW, uuid: "a1", parent_tool_use_id: null, message: { id: "m1", model: "m", content: [{ type: "text", text: "working" }] } });
  await tick();
  const asking = c.live.options.canUseTool("Bash", { command: "npm test" }, { toolUseID: "u1", signal: new AbortController().signal });
  await tick();
  await assert.rejects(c.mgr.handle("turn/steer", { threadId: OLD, turnId: "t1", sendId: "s3", prompt: "hello" }), /new conversation/);
  assert.ok(!c.events.some((e) => e.method === "item/completed" || e.method === "permission/request"));
  await answerMove(c);
  await tick();
  const started = c.events.find((e) => e.method === "turn/started");
  assert.equal(started.params.threadId, NEW);
  assert.notEqual(started.params.turnId, "t1", "the old turn has ended, so its id cannot run again");
  const answer = c.events.find((e) => e.method === "item/completed");
  const permission = c.events.find((e) => e.method === "permission/request");
  for (const e of [answer, permission]) assert.deepEqual([e.params.threadId, e.params.turnId], [NEW, started.params.turnId]);
  c.mgr.handleClientResponse(permission.id, { decision: "allow_once" });
  assert.equal((await asking).behavior, "allow");
  c.live.emit({ ...result(c.user.uuid), result: "done" });
  assert.equal((await c.turn).value.threadId, NEW);
  const end = c.events.find((e) => e.method === "turn/completed");
  assert.deepEqual([end.params.threadId, end.params.turnId], [NEW, started.params.turnId]);
  await c.mgr.close();
}

// Work that outlives /clear is still followed, whichever conversation it reports under.
{
  const { t, turn, user } = await afterFirstTurn();
  t.live.emit({ type: "system", subtype: "task_started", task_id: "a1", tool_use_id: "toolu_1", task_type: "local_agent", description: "review the diff", is_backgrounded: true });
  clear(t, user);
  t.live.emit({ type: "system", subtype: "task_started", task_id: "a1", tool_use_id: "toolu_1", task_type: "local_agent", description: "review the diff", is_backgrounded: true });
  t.live.emit(result(user.uuid));
  await answerMove(t);
  await turn;
  const session = (t.mgr as any).session;
  const child = [...session.knownChildren.values()][0] as any;
  assert.deepEqual([child.sessionId, child.parentThreadId], [OLD, NEW], "its history is read where it was written");
  t.live.emit({ type: "system", subtype: "task_notification", session_id: OLD, task_id: "a1", status: "completed", summary: "fine" });
  t.live.emit({ type: "system", subtype: "task_notification", session_id: OLD, task_id: "foreign", status: "completed", summary: "x" });
  await tick();
  const tasks = [...session.backgroundTasks.tasks.values()] as any[];
  assert.deepEqual(tasks.map((task) => task.status), ["completed"]);
  await t.mgr.close();
}

cleanup();
console.log("conversation reset: ok");
