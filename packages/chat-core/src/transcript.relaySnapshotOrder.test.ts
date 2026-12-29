import assert from "node:assert/strict";
import { test } from "node:test";
import { createTranscriptState, projectTranscript, reduceTranscript, type TranscriptBatch, type TranscriptState } from "./transcript";
import type { NormalizedChatMessage } from "./types";

const authority = { sourceSessionId: "relay-session", sessionBindingNonce: "relay-binding" };
const prompt: NormalizedChatMessage = { id: "prompt", type: "user", content: "prompt", timestamp: "2026-12-29T10:42:00Z" };
const route = (n: number, twin: boolean): NormalizedChatMessage => ({
  id: `send-${n}`, type: "user", content: `relay ${n}`, inboundKind: "tab", seq: n * 3,
  timestamp: `2026-12-29T10:${48 + n}:00Z`, ...(twin ? { runtimeSourceItemId: `provider-${n}` } : {}),
});
const reply = (n: number): NormalizedChatMessage => ({ id: `reply-${n}`, type: "assistant", content: `answer ${n}`, seq: n * 3 + 2 });
const tool = (n: number): NormalizedChatMessage => ({
  id: `tool-${n}`, type: "tool_call", content: "tool", toolName: "exec", toolStatus: "completed", seq: n * 3 + 1,
  toolCompletedAtMs: Date.parse(`2026-12-29T10:${48 + n}:30Z`),
});
function apply(state: TranscriptState, kind: TranscriptBatch["kind"], rows: NormalizedChatMessage[], end?: number) {
  const result = reduceTranscript(state, { kind, authority, rows, range: end == null ? null : { start: 0, end } });
  assert.equal(result.outcome, "adopted");
  return result.state;
}
const ids = (state: TranscriptState) => projectTranscript(state).rows.map(row => row.id);
const expected = [prompt.id, ...[1, 2, 3].flatMap(n => [`send-${n}`, `tool-${n}`, `reply-${n}`])];

for (const liveReplies of [true, false]) {
  for (const twins of ["absent", "known", "late"] as const) {
    test(`relay order with replies ${liveReplies ? "also live" : "stored only"} and provider twins ${twins}`, () => {
      let state = apply(createTranscriptState(), "snapshot", [prompt], 100);
      for (const n of [1, 2, 3]) {
        state = apply(state, "delta", [route(n, twins === "known"), ...(liveReplies ? [tool(n), reply(n)] : [])]);
      }
      const stored = [prompt, ...[1, 2, 3].flatMap(n => [
        ...(twins === "absent" ? [] : [{ id: `provider-${n}`, runtimeSourceItemId: `provider-${n}`,
          type: "user" as const, content: `relay ${n}`, seq: n * 3, timestamp: route(n, false).timestamp }]),
        tool(n), reply(n),
      ])];
      state = apply(state, "snapshot", stored, 200);
      if (twins === "late") {
        for (const n of [1, 2, 3]) state = apply(state, "delta", [route(n, true)]);
      }
      assert.deepEqual(ids(state), expected);
      state = apply(state, "delta", [{ id: "later", type: "assistant", content: "more text" }]);
      assert.deepEqual(ids(state), [...expected, "later"]);
    });
  }
}
