import assert from "node:assert/strict";
import { test } from "node:test";
import { createTranscriptState, projectTranscript, reduceTranscript, type TranscriptBatch, type TranscriptState } from "./transcript";
import type { ChatSend } from "./sendOrder";
import type { NormalizedChatMessage } from "./types";

const authority = { sourceSessionId: "current", sessionBindingNonce: "binding" };
const time = (n: number) => `2026-12-29T11:${String(40 + n).padStart(2, "0")}:00Z`;
const archive: NormalizedChatMessage[] = [
  { id: "provider-session:visit:visit-old:old:prompt", sourceSessionId: "old", archivedSourceItemId: "prompt", type: "user", content: "old", timestamp: time(0) },
  { id: "provider-session:visit:visit-old:old:answer", sourceSessionId: "old", archivedSourceItemId: "answer", type: "assistant", content: "old answer" },
  { id: "session-boundary:old:current", type: "system", systemSubtype: "provider_handoff", content: "handoff" },
  { id: "old-interrupted", sourceSessionId: "old", type: "system", systemSubtype: "turn_interrupted", content: "interrupted" },
];
function apply(state: TranscriptState, batch: Omit<TranscriptBatch, "authority">) {
  const result = reduceTranscript(state, { ...batch, authority });
  assert.ok(result.outcome === "adopted" || result.outcome === "rotated", result.outcome);
  return result.state;
}
const written = (n: number): NormalizedChatMessage => ({ id: `send-${n}`, type: "user", content: `relay ${n}`,
  inboundKind: "tab", fromTab: "sender", timestamp: time(n), seq: n * 10 });
const receipt = (n: number): ChatSend => ({ id: `send-${n}`, content: `relay ${n}`, sentAtMs: Date.parse(time(n)),
  flowAtMs: Date.parse(time(n)), hostTimed: true, routed: true, delivered: true,
  matchedRow: { source: { source_session_id: "current", record: { kind: "structured", thread_id: "current", item_id: `send-${n}` } }, ordinal: 1 } });

for (const archived of [false, true, "return"] as const) for (const storedCurrent of [false, true]) for (const receipts of [false, true]) for (const full of [false, true]) {
  test(`source live relay with archive=${archived}, current page=${storedCurrent}, receipts=${receipts}, full=${full}`, () => {
    let state = createTranscriptState();
    const old = archived === "return" ? [
      { ...archive[0], id: "provider-session:visit:first:current:old-user", sourceSessionId: "current", archivedSourceItemId: "old-user" },
      { ...archive[1], id: "provider-session:visit:first:current:old-answer", sourceSessionId: "current", archivedSourceItemId: "old-answer" },
      ...archive,
    ] : archived ? archive : [];
    if (archived) state = apply(state, { kind: "snapshot", placement: "oldest", range: null, rows: old });
    const person: NormalizedChatMessage = { id: "person", type: "user", content: "person", timestamp: time(0), seq: 0 };
    const initial: NormalizedChatMessage[] = [person, ...Array.from({ length: full ? 399 : 0 }, (_, n) => ({
      id: `warmup-${n}`, type: "assistant" as const, content: "old current output", seq: n + 1,
    }))];
    state = apply(state, { kind: "snapshot", range: storedCurrent ? { start: 0, end: 100 } : null, rows: initial });
    const expected = [...old.map(row => row.id), ...initial.map(row => row.id)];
    const sends: ChatSend[] = [];
    const check = () => {
      const projection = projectTranscript(state, receipts ? sends : [], "source");
      const retained = state.segments.flatMap(segment => segment.rows).map(row => row.id);
      for (const id of expected.filter(id => id.startsWith("send-") || id.startsWith("joined-") || id.startsWith("answer-") || id.startsWith("tool-") || id.startsWith("thought-"))) {
        assert.ok(retained.includes(id), `recent row retained: ${id}`);
      }
      const wanted = expected.filter(id => retained.includes(id));
      assert.deepEqual(projection.rows.map(row => row.id), wanted);
      assert.equal(new Set(projection.rows.map(row => row.id)).size, wanted.length);
    };
    for (let n = 1; n <= (full ? 12 : 3); n++) {
      const input = { ...written(n), seq: (full ? 400 : 0) + n * 10 };
      state = apply(state, { kind: "delta", range: null, rows: [input] });
      expected.push(`send-${n}`); check();
      for (const row of [
        { id: `thought-${n}`, type: "thinking" as const, content: "thought", toolFlowId: `flow-${n}`, seq: n * 10 + 1 },
        { id: `tool-${n}`, type: "tool_call" as const, content: "tool", toolFlowId: `flow-${n}`, toolName: "exec", toolStatus: "completed", toolCompletedAtMs: Date.parse(time(n)) + 500, seq: n * 10 + 2 },
        { id: `answer-${n}`, type: "assistant" as const, content: "answer", toolFlowId: `flow-${n}`, seq: n * 10 + 4 },
      ]) {
        state = apply(state, { kind: "delta", range: null, rows: [{ ...row, seq: (full ? 400 : 0) + row.seq }] });
        expected.push(row.id); check();
        if (n === 2 && row.type === "tool_call") {
          state = apply(state, { kind: "delta", range: null, rows: [{ id: `joined-${n}`, type: "user", content: "joined",
            inboundKind: "tab", toolFlowId: `flow-${n}`, seq: input.seq + 3 }] });
          expected.push(`joined-${n}`); check();
        }
      }
      sends.push(receipt(n));
      state = apply(state, { kind: "delta", range: null, rows: [{ ...input, runtimeSourceItemId: `provider-${n}`, seq: input.seq + 5 }] });
      check();
    }
  });
}
