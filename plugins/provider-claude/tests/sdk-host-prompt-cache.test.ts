import assert from "node:assert/strict";
import { promptCacheTtlMs } from "../sdk-host/messages.mjs";
import { createTurnStreamState, processTurnMessage } from "../sdk-host/stream.mjs";

const HOUR = 3_600_000;
const written = (hour: number, fiveMinutes: number) => ({
  cache_creation_input_tokens: hour + fiveMinutes,
  cache_creation: { ephemeral_1h_input_tokens: hour, ephemeral_5m_input_tokens: fiveMinutes },
});

// The lifetime comes only from what the provider reported; anything else stays unknown.
assert.equal(promptCacheTtlMs(written(9, 0)), HOUR);
assert.equal(promptCacheTtlMs(written(9, 1)), 300_000);
assert.equal(promptCacheTtlMs({ cache_read_input_tokens: 9 }, HOUR), HOUR);
assert.equal(promptCacheTtlMs({ cache_read_input_tokens: 9 }), null);
assert.equal(promptCacheTtlMs({ cache_read_input_tokens: 9, cache_creation_input_tokens: 4 }, HOUR), null);
assert.equal(promptCacheTtlMs({ input_tokens: 9 }, HOUR), null);

const frames: any[] = [];
const session: any = { sessionId: "own", promptCache: null, knownChildren: new Map() };
const ctx: any = { emit: (frame: any) => frames.push(frame), session, secrets: [], onSessionUpdated: () => {} };
const start = (model: string, usage: object, extra: object = {}) => processTurnMessage(ctx, "own", "turn", {
  type: "stream_event",
  ttft_ms: 750,
  event: { type: "message_start", message: { id: "msg", model, usage } },
  ...extra,
} as any, createTurnStreamState());

start("m1", { input_tokens: 100, cache_read_input_tokens: 20, ...written(10, 0) });
start("m1", { input_tokens: 5 }, { parent_tool_use_id: "child" });
start("m1", { input_tokens: 5 }, { session_id: "foreign" });
start("m1", { cache_read_input_tokens: 130 });
start("m2", { cache_read_input_tokens: 130 });
assert.deepEqual(frames.filter((frame) => frame.method === "cache/updated").map((frame) => frame.params), [
  { threadId: "own", contextTokens: 130, ageMs: 750, ttlMs: HOUR },
  { threadId: "own", contextTokens: 130, ageMs: 750, ttlMs: HOUR },
  { threadId: "own", contextTokens: 130, ageMs: 750 },
]);

console.log("sdk-host-prompt-cache.test.ts: all assertions passed");
