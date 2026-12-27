import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { JsonValue, Operation, RpcReply, RuntimeContext, RuntimeFrame } from "@codeterm/plugin-sdk";
import { runtimePlan, runtimeReduce, runtimeReplyEndsTurn, runtimeResponse } from "../src/runtime";

const manifest = JSON.parse(readFileSync(new URL("../plugin.json", import.meta.url), "utf8"));
const profile = manifest.capabilities.agentRuntime.launchProfiles.antigravity;
const now = 1_795_280_000_000;
const sessionId = "limit-session";
const turnId = `${sessionId}:turn:1`;
const ended: RpcReply = { kind: "success", value: { stopReason: "end_turn" } };
const cancelled: RpcReply = { kind: "success", value: { stopReason: "cancelled" } };
const submit = (sendId: string, activeTurnId?: string): Operation => ({
  kind: "submitTurn", threadId: sessionId, sendId, input: { text: `opaque ${sendId}`, attachments: [] },
  settings: {}, ...(activeTurnId ? { activeTurnId } : {}),
});
const text = (value: string, messageId?: string): RuntimeFrame => ({ kind: "notification", method: "session/update", params: {
  sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: value }, ...(messageId ? { messageId } : {}) },
} });
const atSequence = (ctx: RuntimeContext, sequence: number): RuntimeContext => ({ ...ctx,
  streamWindow: { frameSequences: [sequence], turnRequests: [{ sendId: "first", turnId, written: true, afterSequence: 0 }] },
} as RuntimeContext);

function started(tabId: string) {
  const base = { epoch: 1, bindingNonce: "limit-nonce", tabId, cwd: "/work", hostVersion: "1.25.2",
    settings: {}, providerSettings: profile, claimedSends: [], activeTurns: [], threadParents: [] } as unknown as RuntimeContext;
  const init: Operation = { kind: "initialize" };
  runtimeResponse(base, init, runtimePlan(base, init).state, { kind: "success", value: {
    protocolVersion: 1, agentCapabilities: {}, authMethods: [], agentInfo: { name: "opaque", version: "1.5.30" },
  } });
  const open: Operation = { kind: "openThread", instructions: "", settings: {} };
  runtimeResponse(base, open, runtimePlan(base, open).state, { kind: "success", value: { sessionId } });
  const own = { ...base, threadId: sessionId };
  const first = submit("first");
  const firstPlan = runtimePlan(own, first);
  const active = { ...own, activeTurnId: turnId, activeTurns: [{ threadId: sessionId, turnId }] };
  const joined = submit("joined", turnId);
  const joinedPlan = runtimePlan(active, joined);
  assert.equal(joinedPlan.action.kind, "request");
  return { own, active, first, firstPlan, joined, joinedPlan };
}

const originalNow = Date.now;
try {
  Date.now = () => now;
  for (const [index, message] of [
    "Individual quota reached. Please upgrade your subscription. Resets in 1h43m49s.",
    "5-hour third-party usage limit reached. Resets in 1h43m49s.",
  ].entries()) {
    const f = started(`terminal-${index}`);
    let state: JsonValue = null;
    for (const [index, piece] of [message.slice(0, 27), message.slice(27)].entries()) {
      const reduced = runtimeReduce(atSequence(f.active, index + 1), state, [text(piece)]);
      state = reduced.state;
      assert.equal(reduced.events.some(event => event.kind === "turnState" && event.state === "idle"), false);
      assert.equal(reduced.events.some(event => event.kind === "chatItem" && event.item.systemSubtype === "api_error"), false);
    }
    state = runtimeReduce(atSequence(f.active, 3), state, [text("opaque late text", "later")]).state;
    assert.equal(runtimeReplyEndsTurn(f.active, f.joined, f.joinedPlan.state, ended, 2), false);
    assert.equal(runtimeReplyEndsTurn(f.active, f.first, f.firstPlan.state, cancelled, 2), false);
    assert.equal(runtimeReplyEndsTurn(f.active, f.first, f.firstPlan.state, ended, 2), true);
    const settled = runtimeResponse(f.active, f.first, f.firstPlan.state, ended);
    assert.equal(settled.kind, "complete");
    if (settled.kind !== "complete") throw new Error("terminal prompt must settle");
    const error = settled.events?.find(event => event.kind === "chatItem" && event.item.systemSubtype === "api_error");
    assert.ok(error && error.kind === "chatItem");
    assert.deepEqual(error.item.toolInput, {
      retryable: false, retryableKind: "rate_limited_until", retryAtMs: now + (3600 + 43 * 60 + 49) * 1000,
    });
    assert.ok(settled.events?.some(event => event.kind === "turnState" && event.state === "idle" && event.detail === "failed"));
    const late = runtimeResponse(f.active, f.joined, f.joinedPlan.state, ended);
    assert.equal(late.kind, "complete");
    if (late.kind === "complete") assert.deepEqual(late.events ?? [], []);
    const lateText = runtimeReduce(f.active, state, [text("opaque late text")]);
    assert.deepEqual(lateText.events, []);
    assert.equal(runtimeReplyEndsTurn(f.active, f.first, f.firstPlan.state, ended), false);
  }

  {
    const f = started("later-limit-is-not-the-original-answer");
    const first = runtimeReduce(atSequence(f.active, 1), null, [text("opaque answer", "original")]);
    runtimeReduce(atSequence(f.active, 2), first.state, [text("5-hour third-party usage limit reached. Resets in 1h43m49s.", "later")]);
    assert.equal(runtimeReplyEndsTurn(f.active, f.first, f.firstPlan.state, ended, 1), false);
  }

  for (const [index, message] of [
    'The agent said "5-hour third-party usage limit reached. Resets in 1h43m49s."',
    "An unknown quota has ended. Resets in 1h43m49s.",
    "5-hour third-party usage limit reached. Resets in an unknown time.",
  ].entries()) {
    const f = started(`ordinary-${index}`);
    runtimeReduce(f.active, null, [text(message)]);
    assert.equal(runtimeReplyEndsTurn(f.active, f.first, f.firstPlan.state, ended), false);
    const stopped = runtimeResponse(f.active, f.first, f.firstPlan.state, cancelled);
    assert.equal(stopped.kind, "complete");
    if (stopped.kind === "complete") {
      assert.ok(stopped.events?.some(event => event.kind === "turnState" && event.state === "idle" && event.detail === "interrupted"));
      assert.equal(stopped.events?.some(event => event.kind === "chatItem" && event.item.systemSubtype === "api_error"), false);
    }
  }
} finally {
  Date.now = originalNow;
}
