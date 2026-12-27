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

function started(tabId: string, epoch = 1) {
  const base = { epoch, bindingNonce: `limit-nonce-${epoch}`, tabId, cwd: "/work", hostVersion: "1.25.3",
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
  const forms = [
    ["⚠ 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in ", "1h43m49s", 6229],
    ["⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in ", "21h42m18s", 78138],
    ["⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in ", "19h46m11s", 71171],
    ["⚠ 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in ", "43m49s", 2629],
    ["⚠ 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in ", "49s", 49],
  ] as const;
  for (const [index, [prefix, duration, seconds]] of forms.entries()) {
    Date.now = () => now;
    const message = `${prefix}${duration}.`;
    const f = started(`terminal-${index}`);
    let state: JsonValue = null;
    for (const [index, piece] of [message.slice(0, 27), message.slice(27)].entries()) {
      const reduced = runtimeReduce(atSequence(f.active, index + 1), state, [text(piece)]);
      state = reduced.state;
      assert.equal(reduced.events.some(event => event.kind === "turnState" && event.state === "idle"), false);
      assert.equal(reduced.events.some(event => event.kind === "chatItem" && event.item.systemSubtype === "api_error"), false);
    }
    assert.equal(runtimeReplyEndsTurn(f.active, f.joined, f.joinedPlan.state, ended, 2), false);
    assert.equal(runtimeReplyEndsTurn(f.active, f.first, f.firstPlan.state, cancelled, 2), false);
    assert.equal(runtimeReplyEndsTurn(f.active, f.first, f.firstPlan.state, ended, 2), true);
    Date.now = () => now + 60_000;
    for (let sequence = 3; sequence < 20; sequence++) {
      state = runtimeReduce(atSequence(f.active, sequence), state, [text(`opaque late ${sequence}`, `later-${sequence}`)]).state;
    }
    const settled = runtimeResponse(f.active, f.first, f.firstPlan.state, ended);
    assert.equal(settled.kind, "complete");
    if (settled.kind !== "complete") throw new Error("terminal prompt must settle");
    const error = settled.events?.find(event => event.kind === "chatItem" && event.item.systemSubtype === "api_error");
    assert.ok(error && error.kind === "chatItem");
    assert.deepEqual(error.item.toolInput, {
      retryable: false, retryableKind: "rate_limited_until", retryAtMs: now + seconds * 1000,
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
    Date.now = () => now;
    const before = started("restart-drops-old-terminal-text");
    const message = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 49s.";
    runtimeReduce(before.active, null, [text(message)]);
    assert.equal(runtimeReplyEndsTurn(before.active, before.first, before.firstPlan.state, ended), true);
    const after = started("restart-drops-old-terminal-text", 2);
    assert.equal(runtimeReplyEndsTurn(before.active, before.first, before.firstPlan.state, ended), false);
    assert.equal(runtimeResponse(before.active, before.first, before.firstPlan.state, ended).kind, "refused");
    assert.deepEqual(runtimeReduce(before.active, null, [text("opaque old A"), text("opaque old B")]).events, []);
    runtimeReduce(after.active, null, [text("opaque fresh answer")]);
    assert.equal(runtimeReplyEndsTurn(after.active, after.first, after.firstPlan.state, ended), false);
    const settled = runtimeResponse(after.active, after.first, after.firstPlan.state, ended);
    assert.equal(settled.kind, "complete");
    if (settled.kind === "complete") assert.equal(settled.events?.some(event => event.kind === "chatItem" && event.item.systemSubtype === "api_error"), false);
  }

  for (const [index, message] of [
    'The agent said "⚠ 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 1h43m49s."',
    "⚠ 5-hour third-party usage limit reached. This is an example from the log. Resets in 1h.",
    "⚠ 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. This is an example from the log. Resets in 1h.",
    "⚠ 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 1h. This sentence is quoted from a log.",
    "⚠ Individual quota reached. This is an example from the log. Resets in 1h.",
    "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h. This sentence is quoted from a log.",
    "An unknown quota has ended. Resets in 1h43m49s.",
    "⚠ 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in an unknown time.",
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
