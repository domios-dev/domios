import assert from "node:assert/strict";
import { test } from "node:test";
import { createTranscriptState, projectTranscript, reduceTranscript, type TranscriptBatch, type TranscriptState } from "./transcript";
import type { NormalizedChatMessage } from "./types";

const authority = { sourceSessionId: "relay-session", sessionBindingNonce: "relay-binding" };
const prompt: NormalizedChatMessage = { id: "prompt", type: "user", content: "prompt", timestamp: "2026-12-29T10:42:00Z" };
const route = (n: number, twin: boolean): NormalizedChatMessage => ({
  id: `send-${n}`, type: "user", content: `relay ${n}`, inboundKind: "tab", seq: n * 3,
  timestamp: `2026-12-29T10:${48 + n}:00Z`, ...(twin ? { runtimeSourceItemId: `provider-${n}` } : {}),
  toolFlowId: `opaque-flow-${n}`, inputMidTurn: false,
});
const reply = (n: number): NormalizedChatMessage => ({ id: `reply-${n}`, type: "assistant", content: `answer ${n}`, seq: n * 3 + 2, toolFlowId: `opaque-flow-${n}` });
const tool = (n: number): NormalizedChatMessage => ({
  id: `tool-${n}`, type: "tool_call", content: "tool", toolName: "exec", toolStatus: "completed", seq: n * 3 + 1,
  toolCompletedAtMs: Date.parse(`2026-12-29T10:${48 + n}:30Z`),
  toolFlowId: `opaque-flow-${n}`,
});
function apply(state: TranscriptState, kind: TranscriptBatch["kind"], rows: NormalizedChatMessage[], end?: number) {
  const result = reduceTranscript(state, { kind, authority, rows, range: end == null ? null : { start: 0, end } });
  assert.equal(result.outcome, "adopted");
  return result.state;
}

for (const after of ["tool-1", undefined]) {
  test(`mid-turn relay stays inside its flow with ${after ?? "unloaded predecessor"}`, () => {
    const mid: NormalizedChatMessage = { id: "mid", type: "user", content: "mid", inboundKind: "tab",
      toolFlowId: "opaque-flow-1", inputMidTurn: true, inputAfterId: after };
    let state = apply(createTranscriptState(), "snapshot", [prompt], 100);
    state = apply(state, "delta", [route(1, false), mid, route(2, false)]);
    const stored = [prompt, tool(1), reply(1), tool(2), reply(2)];
    state = apply(state, "snapshot", stored, 200);
    const order = ["prompt", "send-1", "tool-1", ...(after ? ["mid"] : []), "reply-1",
      ...(!after ? ["mid"] : []), "send-2", "tool-2", "reply-2"];
    assert.deepEqual(ids(state), order);
    state = apply(state, "delta", [{ id: "later", type: "assistant", content: "later", toolFlowId: "opaque-flow-2" }]);
    assert.deepEqual(ids(state), [...order, "later"]);
    state = apply(state, "snapshot", [...stored, { id: "later", type: "assistant", content: "later", toolFlowId: "opaque-flow-2" }], 300);
    assert.deepEqual(ids(state), [...order, "later"]);
  });
}
const ids = (state: TranscriptState) => projectTranscript(state).rows.map(row => row.id);
const expected = [prompt.id, ...[1, 2, 3].flatMap(n => [`send-${n}`, `tool-${n}`, `reply-${n}`])];

for (const timing of ["started", "completed", "equal", "earlier", "foreign", "archived", "inherited", "unknown"] as const) {
  for (const untimed of [false, true]) {
    test(`newest starter stands above its own running rows: ${timing}, untimed leading text=${untimed}`, () => {
      const input = route(3, true);
      const at = Date.parse(input.timestamp!);
      const running: NormalizedChatMessage = { id: "running-disk", type: "tool_call", content: "tool",
        toolName: "exec", toolStatus: "running",
        ...(timing === "foreign" ? { sourceSessionId: "other-session" } : {}),
        ...(timing === "archived" ? { archivedSourceItemId: "older-visit" } : {}),
        ...(timing === "inherited" ? { inheritedFromSessionId: "parent-session" } : {}),
        ...(timing === "unknown" ? {} : timing === "completed" ? { toolCompletedAtMs: at + 100 }
          : { toolStartedAtMs: timing === "earlier" ? at - 1 : timing === "equal" ? at : at + 100 }) };
      const text: NormalizedChatMessage = { id: "untimed-text", type: "thinking", content: "text" };
      let state = apply(createTranscriptState(), "snapshot", [prompt, ...(untimed ? [text] : []), running], 100);
      state = apply(state, "delta", [input]);
      const projected = ids(state);
      const anchored = timing === "started" || timing === "completed" || timing === "equal";
      assert.equal(projected.indexOf(input.id) < projected.indexOf(running.id), anchored);
      assert.equal(projected.filter(id => id === input.id).length, 1);
      if (untimed) assert.equal(projected.filter(id => id === text.id).length, 1);
    });
  }
}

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
      state = apply(state, "snapshot", [...stored, { id: "later", type: "assistant", content: "more text" }], 300);
      assert.deepEqual(ids(state), [...expected, "later"]);
      state = apply(state, "delta", [route(4, false)]);
      assert.deepEqual(ids(state), [...expected, "later", "send-4"]);
    });
  }
}
