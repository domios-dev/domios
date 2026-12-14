import assert from "node:assert/strict";
import { createTurnStreamState, processTurnMessage } from "../sdk-host/stream.mjs";

const SID = "44444444-5555-4666-8777-888888888888";
const zero = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const spent = { haiku: { inputTokens: 900, outputTokens: 60, costUSD: 0.01, contextWindow: 200_000 } };

const reply = (input: number) => ({ type: "assistant", message: { id: "m1", model: "haiku", usage: { ...zero, input_tokens: input }, content: [] } });
const synthetic = { type: "assistant", message: { id: "m2", model: "<synthetic>", usage: zero, content: [{ type: "text", text: "Total cost" }] } };
const compacted = (tokens: number) => ({ type: "system", subtype: "compact_boundary", uuid: "c1", compact_metadata: { post_tokens: tokens } });
const result = (usage: object) => ({ type: "result", subtype: "success", usage, modelUsage: spent, total_cost_usd: 0.01 });

function turn(userText: string, messages: object[]) {
  const frames: any[] = [];
  const ctx = { emit: (frame: any) => frames.push(frame), session: { model: "haiku", lastContextWindow: 200_000 }, secrets: [], setCommands() {}, onSessionUpdated() {} };
  const state = createTurnStreamState({ userText } as any);
  for (const message of messages) processTurnMessage(ctx as any, SID, "t1", { session_id: SID, ...message } as any, state);
  return {
    context: frames.filter((frame) => frame.method === "context/updated").map((frame) => frame.params.used_tokens),
    usage: frames.find((frame) => frame.method === "usage/updated").params,
  };
}

const cost = turn("/cost", [synthetic, result(zero)]);
assert.deepEqual(cost.context, [], "a command no model answered leaves the last known context alone");
assert.equal("used_tokens" in cost.usage, false);
assert.deepEqual([cost.usage.usage.input_tokens, cost.usage.usage.output_tokens, cost.usage.totalCostUsd], [900, 60, 0.01], "totals and cost still arrive");

assert.deepEqual(turn("hello", [reply(5000), result({ ...zero, input_tokens: 5000 })]).context, [5000, 5000]);
assert.deepEqual(turn("/clear", [result(zero)]).context, [0], "a new conversation resets the meter");
assert.deepEqual(turn("hello", [reply(90), result({ ...zero, input_tokens: 90 })]).context.at(-1), 90, "its first answer sets a lower value");

assert.equal(turn("/compact", [compacted(1200), result(zero)]).context.at(-1), 1200, "a compaction lowers the meter");
assert.equal(turn("hello", [reply(150_000), compacted(1200), result({ ...zero, input_tokens: 150_000 })]).context.at(-1), 1200,
  "the end of the turn does not bring back the size from before the compaction");
console.log("sdk host context: passed");
