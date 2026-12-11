import assert from "node:assert/strict";
import fs from "node:fs";
import type { JsonValue, Operation, RuntimeContext, RuntimeFrame, RuntimePlan, RuntimeStep } from "@codeterm/plugin-sdk";
import { runtimePlan, runtimeResponse, runtimeReduce } from "../src/runtime";
import { v2History } from "../src/runtimeV2Projection";

const fixture = JSON.parse(
  fs.readFileSync(new URL("../../../tests/fixtures/runtime-http-sse.json", import.meta.url), "utf8"),
) as { context: RuntimeContext; health: JsonValue; providers: JsonValue; integrations: JsonValue };

const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value));
const call = (plan: RuntimePlan) => {
  assert.equal(plan.action.kind, "request");
  if (plan.action.kind !== "request") throw new Error("request required");
  return plan.action.call;
};
const response = (ctx: RuntimeContext, op: Operation, plan: RuntimePlan, body: unknown) =>
  runtimeResponse(ctx, op, plan.state, { kind: "success", value: { body, headers: {} } as JsonValue });
const continued = (step: RuntimeStep) => {
  assert.equal(step.kind, "continue");
  if (step.kind !== "continue") throw new Error("continuation required");
  return step.plan;
};

let count = 0;
function check(name: string, fn: () => void) {
  fn();
  count += 1;
  console.log(`  ✓ OpenCode v2 compact: ${name}`);
}

check("v2.3.0 compact control request, live SSE compaction, context drop, and truthful failure across execution.succeeded", () => {
  const ctx: RuntimeContext = {
    ...copy(fixture.context),
    tabId: "v2-compact-230-isolated",
    settings: { model: "local/qwen" },
  };
  const initOp: Operation = { kind: "initialize" };
  let initPlan = runtimePlan(ctx, initOp);
  initPlan = continued(response(ctx, initOp, initPlan, fixture.health));
  initPlan = continued(response(ctx, initOp, initPlan, fixture.providers));
  initPlan = continued(response(ctx, initOp, initPlan, fixture.integrations));
  const initDone = response(ctx, initOp, initPlan, {
    data: [{ id: "qwen", providerID: "local", capabilities: { input: ["text"] }, limit: { context: 160_000, output: 16_384 } }],
  });
  assert.equal(initDone.kind, "complete");
  if (initDone.kind === "complete" && initDone.result.kind === "initialized") {
    assert.deepEqual(initDone.result.sessionCapabilities, { compact: true });
  } else {
    assert.fail("expected initialized result with sessionCapabilities.compact");
  }

  const op: Operation = { kind: "control", threadId: ctx.threadId, action: "compact", value: null };
  const plan = runtimePlan(ctx, op);
  assert.deepEqual(call(plan), { method: "v2.session.compact", params: { path: { sessionID: ctx.threadId }, body: {} } });
  const receipt = response(ctx, op, plan, {
    data: { id: "msg_compact_1", sessionID: ctx.threadId, time: { created: 100 }, type: "compaction", payload: {}, delivery: "steer" },
  });
  assert.equal(receipt.kind, "complete");
  assert.equal(
    response(ctx, op, plan, { data: { id: "msg_compact_1", sessionID: "foreign", type: "compaction" } }).kind,
    "refused",
  );

  const durableFrame = (type: string, id: string, seq: number, data: Record<string, JsonValue>): RuntimeFrame => ({
    kind: "notification",
    method: "http/event",
    params: { id, created: 100 + seq, type, data: { sessionID: ctx.threadId!, ...data }, durable: { aggregateID: ctx.threadId!, seq, version: 1 } },
  });

  // Real OpenCode v2.3.0 SSE ordering on manual compaction success:
  // inbox.enqueued -> execution.started -> inbox.delivered -> compaction.started -> compaction.ended -> execution.succeeded
  const okStep = runtimeReduce(ctx, null, [
    durableFrame("session.inbox.enqueued", "evt_1", 1, { inboxID: "msg_compact_1", item: { type: "compaction", payload: {}, delivery: "steer" } }),
    durableFrame("session.execution.started", "evt_2", 2, {}),
    durableFrame("session.inbox.delivered", "evt_3", 3, { inboxID: "msg_compact_1" }),
    durableFrame("session.compaction.started", "evt_4", 4, { reason: "manual", inputID: "msg_compact_1" }),
    durableFrame("session.compaction.ended", "evt_5", 5, {
      reason: "manual",
      model: { providerID: "local", id: "qwen" },
      text: "summary",
      tokens: { input: 15_000, output: 420, reasoning: 0, cache: { read: 0, write: 0 } },
    }),
    durableFrame("session.execution.succeeded", "evt_6", 6, {}),
  ]);
  assert.ok(okStep.events.some((e) => e.kind === "turnState" && e.state === "working" && e.detail === "compacting"));
  assert.deepEqual(okStep.events.find((e) => e.kind === "context"), {
    kind: "context",
    threadId: ctx.threadId,
    used_tokens: 420,
    window_tokens: 160_000,
    compaction_threshold_tokens: 143_616,
  });
  const marker = okStep.events.find((e) => e.kind === "chatItem" && e.item.timelineMarker?.kind === "context_compaction");
  assert.ok(marker?.kind === "chatItem" && marker.item.id === "msg_compact_1");
  assert.equal(
    okStep.events.filter((e) => e.kind === "turnState" && e.state === "idle").length,
    1,
    "trailing execution.succeeded must not emit a duplicate idle transition",
  );

  // Real OpenCode v2.3.0 SSE ordering on manual compaction failure (e.g. empty session):
  const failStep = runtimeReduce(ctx, okStep.state, [
    durableFrame("session.inbox.enqueued", "evt_7", 7, { inboxID: "msg_compact_2", item: { type: "compaction", payload: {}, delivery: "steer" } }),
    durableFrame("session.execution.started", "evt_8", 8, {}),
    durableFrame("session.inbox.delivered", "evt_9", 9, { inboxID: "msg_compact_2" }),
    durableFrame("session.compaction.started", "evt_10", 10, { reason: "manual", inputID: "msg_compact_2" }),
    durableFrame("session.compaction.failed", "evt_11", 11, {
      reason: "manual",
      inputID: "msg_compact_2",
      error: { type: "compaction.unavailable", message: "Nothing to compact yet" },
    }),
    durableFrame("session.execution.succeeded", "evt_12", 12, {}),
  ]);
  const errRow = failStep.events.find((e) => e.kind === "chatItem");
  assert.ok(errRow?.kind === "chatItem");
  if (errRow?.kind === "chatItem") {
    assert.equal(errRow.item.id, "msg_compact_2");
    assert.equal(errRow.item.systemSubtype, "api_error");
    assert.equal(errRow.item.content, "Nothing to compact yet");
  }
  assert.deepEqual(
    failStep.events.filter((e) => e.kind === "turnState" && e.state === "idle"),
    [{ kind: "turnState", threadId: ctx.threadId, state: "idle", detail: "failed" }],
    "trailing execution.succeeded must not clobber failed compaction state with plain idle",
  );

  // History projection matches live failure message.
  const failedHistory = v2History([
    {
      id: "msg_compact_2",
      type: "compaction",
      status: "failed",
      time: { created: 111 },
      error: { type: "compaction.unavailable", message: "Nothing to compact yet" },
    },
  ]);
  assert.equal(failedHistory.length, 1);
  assert.equal(failedHistory[0].id, "msg_compact_2");
  assert.equal(failedHistory[0].systemSubtype, "api_error");
  assert.equal(failedHistory[0].content, "Nothing to compact yet");
});

console.log(`${count} OpenCode v2 compact case(s) passed`);
