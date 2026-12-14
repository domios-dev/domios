import assert from "node:assert/strict";
import fs from "node:fs";
import type { JsonValue, RuntimeContext, RuntimeFrame } from "@codeterm/plugin-sdk";
import { runtimeReduce } from "../src/runtime";
import { SID, cleanup, liveTurn } from "./fixtures/live-turn";

const ctx = {
  tabId: "tab", cwd: "/repo", hostVersion: "1.24.7", epoch: 1, bindingNonce: "nonce", threadId: SID,
  settings: {}, activeTurns: [], claimedSends: [], threadParents: [],
} as RuntimeContext;

/** Reduces one frame at a time, so the retry line also has to survive in the stored state. */
function reducer() {
  let state: JsonValue = null;
  return (method: string, params: Record<string, unknown>) => {
    const frame = { kind: "notification", method, params: { threadId: SID, ...params } } as RuntimeFrame;
    const reduced = runtimeReduce(ctx, state, [frame]) as { state: JsonValue; events: any[] };
    state = reduced.state;
    return reduced.events.filter((event) => event.kind === "chatItem").map((event) => event.item);
  };
}

try {
  const t = await liveTurn();
  await t.acceptUser();
  const retry = { type: "system", subtype: "api_retry", session_id: SID, error: "overloaded", error_status: 529, max_retries: 10 };
  t.live.emit({ ...retry, attempt: 1, retry_delay_ms: 600 });
  t.live.emit({ ...retry, attempt: 2, retry_delay_ms: 4000 });
  t.ownResult();
  await t.turn;
  const sent = t.events.filter((event) => event.method === "api/retry").map((event) => event.params as Record<string, unknown>);
  assert.equal(sent.length, 2);
  assert.equal(t.events.some((event) => event.method === "error"), false, "a retry is not a failure");
  const manifest = JSON.parse(fs.readFileSync(new URL("../plugin.json", import.meta.url), "utf8"));
  assert.ok(JSON.stringify(manifest).includes('"api/retry"'), "the host drops frames the manifest does not name");
  await t.mgr.close();

  const turnId = String(sent[0]!.turnId);
  const reduce = reducer();
  reduce("turn/started", { turnId });
  const [first] = reduce("api/retry", sent[0]!);
  const [second] = reduce("api/retry", sent[1]!);
  assert.equal(first.systemSubtype, "provider_retry");
  assert.equal(first.content, "Claude is overloaded, trying again in 1 s, 1 of 10");
  assert.equal(second.content, "Claude is overloaded, trying again in 4 s, 2 of 10");
  assert.equal(second.id, first.id, "one line updates in place");

  const answer = reduce("item/completed", { turnId, item: { id: "m1", type: "assistant", content: "opaque answer" } });
  assert.deepEqual(answer.map((row) => [row.id, row.content]), [[first.id, ""], ["m1", "opaque answer"]]);
  const [later] = reduce("api/retry", { turnId, error: "server_error", errorStatus: null, attempt: null, maxRetries: null, retryDelayMs: null });
  assert.notEqual(later.id, first.id, "a later retry stands at its own place");
  assert.equal(later.content, "Claude did not answer, trying again");
  assert.deepEqual(reduce("turn/completed", { turnId, status: "completed" }).map((row) => [row.id, row.content]), [[later.id, ""]]);
  assert.deepEqual(reduce("api/retry", sent[1]!), [], "an ended turn shows no retry");

  const failing = reducer();
  failing("turn/started", { turnId: "failed" });
  const [limit] = failing("error", { turnId: "failed", message: "first reason", errorKind: "rate_limit" });
  const [other] = failing("error", { turnId: "failed", message: "second reason" });
  assert.notEqual(other.id, limit.id, "a second reason does not replace the first");
  assert.deepEqual(failing("error", { turnId: "failed", message: "first reason" }), []);
  assert.deepEqual(
    failing("turn/completed", { turnId: "failed", status: "failed", error: "second reason\nopaque stderr" }),
    [],
    "the end of the turn repeats no reason and drops no class",
  );
  console.log("sdk host retry: passed");
} finally {
  await cleanup();
}
