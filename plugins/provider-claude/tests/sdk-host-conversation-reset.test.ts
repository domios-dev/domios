import assert from "node:assert/strict";
import { cleanup, liveTurn, OTHER_SID as NEW, SID as OLD } from "./fixtures/live-turn";

const tick = () => new Promise((resolve) => setImmediate(resolve));
const reset = (t: any) => {
  t.live.emit({ type: "conversation_reset", trigger: "plan_mode_exit", new_conversation_id: "x" });
  t.live.emit({ type: "system", subtype: "init", session_id: NEW, model: "m" });
  t.live.emit({ type: "assistant", session_id: NEW, uuid: "a1", parent_tool_use_id: null, message: { id: "m1", model: "m", content: [{ type: "text", text: "lost" }] } });
};
async function nextMessageResumes(t: any) {
  const received = t.nextUser();
  const next = t.mgr.handle("turn/start", { threadId: OLD, prompt: "hello", turnId: "t2", sendId: "s2", hostTurnOrigin: "direct_local_owner" });
  await received;
  assert.equal(t.queries.length, 2);
  assert.equal(t.queries.at(-1).options.resume, OLD);
  t.queries.at(-1).end();
  await next.catch(() => {});
  await t.mgr.close();
}

// Claude dropping the conversation ends the answer with a plain line, and the next message goes on in the old one.
{
  const t = await liveTurn();
  await t.acceptUser();
  reset(t);
  await t.turn;
  const ends = t.events.filter((e) => e.method === "turn/completed");
  assert.deepEqual(ends.map((e) => [e.params.threadId, e.params.status]), [[OLD, "failed"]]);
  assert.match(ends[0].params.error, /type \/clear/);
  assert.ok(!t.events.some((e) => e.params?.threadId === NEW));
  await nextMessageResumes(t);
}

// Between two answers the process is dropped as well, so no later message is lost in the new conversation.
{
  const t = await liveTurn();
  await t.acceptUser();
  t.ownResult();
  await t.turn;
  reset(t);
  await tick();
  assert.equal(t.live.closed, true);
  await nextMessageResumes(t);
}

cleanup();
console.log("sdk-host conversation reset tests passed");
