import assert from "node:assert/strict";
import { test } from "node:test";
import {
  forkableTurnEnds,
  isValidOpaqueForkCursor,
  messageForkCursor,
  validateMessageForkRequest,
} from "./messageForkModel";

const rows = [
  { id: "question", toolFlowId: "one" },
  { id: "answer", toolFlowId: "one" },
  { id: "later-question", toolFlowId: "two" },
  { id: "later-answer", toolFlowId: "two" },
];

const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";
const UUID_C = "33333333-3333-4333-8333-333333333333";
const SESSION_1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SESSION_OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

test("turn forks offer only inclusive turn ends, including older completed turns", () => {
  assert.deepEqual([...forkableTurnEnds(rows, true)], ["later-answer", "answer"]);
});

test("whole-session providers never offer a message cut they cannot execute", () => {
  assert.deepEqual([...forkableTurnEnds(rows, false)], []);
});

test("a historical window cannot mistake its truncated tail for the end of a turn", () => {
  assert.deepEqual([...forkableTurnEnds(rows.slice(0, 1), true, true)], []);
});

test("unbound rows do not gain fork actions and interleaved rows keep the actual turn end", () => {
  assert.deepEqual([...forkableTurnEnds([
    rows[0], rows[2], { id: "notice" }, rows[1], rows[3],
  ], true)], ["later-answer", "answer"]);
  assert.deepEqual([...forkableTurnEnds([], true)], []);
});

test("ACP turn-scoped row ids resolve inclusive turn ends without toolFlowId", () => {
  const acpRows = [
    { id: "sess-1:turn:1:item:1" },
    { id: "sess-1:turn:1:item:2" },
    { id: "sess-1:turn:2:item:1" },
    { id: "sess-1:turn:2:item:2" },
  ];
  assert.deepEqual([...forkableTurnEnds(acpRows, true)], ["sess-1:turn:2:item:2", "sess-1:turn:1:item:2"]);
  assert.deepEqual([...forkableTurnEnds(acpRows, false)], []);
});

test("assistant-cursor mode allows only complete own-session assistant boundaries with dedicated forkCursor while preserving toolFlowId", () => {
  const claudeRows = [
    { id: "u-1", type: "user", content: "A prompt", sourceSessionId: SESSION_1, toolFlowId: `${SESSION_1}:turn:send-1` },
    { id: "msg_a:thinking:0", type: "thinking", content: "thought", sourceSessionId: SESSION_1, toolFlowId: `${SESSION_1}:turn:send-1`, forkCursor: UUID_A },
    { id: "msg_a:text:1", type: "assistant", content: "A answer", sourceSessionId: SESSION_1, toolFlowId: `${SESSION_1}:turn:send-1`, forkCursor: UUID_A },
    { id: "u-2", type: "user", content: "B prompt", sourceSessionId: SESSION_1, toolFlowId: `${SESSION_1}:turn:send-2` },
    { id: "msg_b:text:0", type: "assistant", content: "B answer", sourceSessionId: SESSION_1, toolFlowId: `${SESSION_1}:turn:send-2`, forkCursor: UUID_B },
    { id: "u-3", type: "user", content: "C prompt", sourceSessionId: SESSION_1, toolFlowId: `${SESSION_1}:turn:send-3` },
    { id: "msg_c:text:0", type: "assistant", content: "C answer", sourceSessionId: SESSION_1, toolFlowId: `${SESSION_1}:turn:send-3`, forkCursor: UUID_C },
  ];
  // UUID_A appears on both thinking and assistant rows -> ambiguous -> rejected; UUID_B and UUID_C are unambiguous.
  const eligible = forkableTurnEnds(claudeRows, true, false, {
    mode: "assistant-cursor",
    expectedSessionId: SESSION_1,
  });
  assert.deepEqual([...eligible], ["msg_b:text:0", "msg_c:text:0"]);

  // Clean thread where only the final assistant text block carries forkCursor makes all three boundaries eligible while keeping toolFlowId for turn correlation.
  const cleanRows = claudeRows.map((row) => row.type === "thinking" ? { ...row, forkCursor: undefined } : row);
  assert.deepEqual(
    [...forkableTurnEnds(cleanRows, true, false, { mode: "assistant-cursor", expectedSessionId: SESSION_1 })],
    ["msg_a:text:1", "msg_b:text:0", "msg_c:text:0"],
  );
  assert.equal(messageForkCursor(cleanRows[4], "assistant-cursor", SESSION_1), UUID_B);
  assert.equal(messageForkCursor(cleanRows[4], "turn", SESSION_1), `${SESSION_1}:turn:send-2`);
});

test("assistant-cursor mode rejects missing sourceSessionId, foreign session, toolFlowId-only, display-id, invalid opaque cursor, inherited, partial, streaming, active-turn, and read-only states", () => {
  assert.equal(isValidOpaqueForkCursor(UUID_B), true);
  assert.equal(isValidOpaqueForkCursor("opaque-cursor-1"), true);
  assert.equal(isValidOpaqueForkCursor(""), false);
  assert.equal(isValidOpaqueForkCursor("latest"), false);
  assert.equal(isValidOpaqueForkCursor(` ${UUID_B}`), false);
  assert.equal(isValidOpaqueForkCursor(`${UUID_B}\n`), false);
  assert.equal(isValidOpaqueForkCursor("x".repeat(257)), false);

  const trickyRows = [
    // Display id looks like a UUID, forkCursor missing -> no display-id guessing.
    { id: UUID_A, type: "assistant", content: "no cursor", sourceSessionId: SESSION_1 },
    // Valid cursor in toolFlowId only, forkCursor missing -> never overload toolFlowId.
    { id: "msg_flow:text:0", type: "assistant", content: "flow only", sourceSessionId: SESSION_1, toolFlowId: UUID_A },
    // Missing sourceSessionId -> must NEVER silently authorize potentially foreign data.
    { id: "msg_no_sid:text:0", type: "assistant", content: "missing sid", forkCursor: UUID_A },
    { id: "msg_null_sid:text:0", type: "assistant", content: "null sid", sourceSessionId: null, forkCursor: UUID_A },
    // Reserved "latest" / blank / whitespace / control / oversized cursor.
    { id: "msg_latest:text:0", type: "assistant", content: "latest", sourceSessionId: SESSION_1, forkCursor: "latest" },
    { id: "msg_ws:text:0", type: "assistant", content: "whitespace", sourceSessionId: SESSION_1, forkCursor: "bad cursor" },
    { id: "msg_ctrl:text:0", type: "assistant", content: "control", sourceSessionId: SESSION_1, forkCursor: "bad\u0000cursor" },
    { id: "msg_long:text:0", type: "assistant", content: "oversized", sourceSessionId: SESSION_1, forkCursor: "x".repeat(257) },
    // Foreign session row.
    { id: "msg_foreign:text:0", type: "assistant", content: "foreign", sourceSessionId: SESSION_OTHER, forkCursor: UUID_A },
    // Inherited unmaterialized row.
    { id: "msg_inherited:text:0", type: "assistant", content: "inherited", sourceSessionId: SESSION_1, inheritedFromSessionId: SESSION_OTHER, forkCursor: UUID_B },
    // Empty / compact / system / parsePending rows.
    { id: "msg_empty:text:0", type: "assistant", content: "", sourceSessionId: SESSION_1, forkCursor: UUID_C },
    { id: "msg_pending:text:0", type: "assistant", content: "raw", parsePending: true, sourceSessionId: SESSION_1, forkCursor: UUID_C },
    { id: "msg_compact:text:0", type: "assistant", content: "summary", isCompactSummary: true, sourceSessionId: SESSION_1, forkCursor: UUID_C },
    { id: "msg_sys:text:0", type: "assistant", content: "notice", systemSubtype: "api_error", sourceSessionId: SESSION_1, forkCursor: UUID_C },
  ];
  assert.deepEqual(
    [...forkableTurnEnds(trickyRows, true, false, { mode: "assistant-cursor", expectedSessionId: SESSION_1 })],
    [],
  );

  const validRow = {
    id: "msg_b:text:0",
    type: "assistant",
    content: "B answer",
    sourceSessionId: SESSION_1,
    toolFlowId: `${SESSION_1}:turn:send-2`,
    forkCursor: UUID_B,
  };
  assert.equal(messageForkCursor(validRow, "assistant-cursor", SESSION_1), UUID_B);
  assert.equal(messageForkCursor(validRow, "assistant-cursor", SESSION_OTHER), undefined);
  assert.equal(messageForkCursor(validRow, "assistant-cursor", null), undefined);
  assert.equal(messageForkCursor(validRow, "assistant-cursor", undefined), undefined);
  assert.equal(messageForkCursor({ ...validRow, sourceSessionId: undefined }, "assistant-cursor", SESSION_1), undefined);

  // Streaming row, active turn, missing expectedSessionId, readOnly, or truncated tail all fail closed.
  assert.deepEqual([...forkableTurnEnds([validRow], true, false, { mode: "assistant-cursor", expectedSessionId: SESSION_1, streamingId: validRow.id })], []);
  assert.deepEqual([...forkableTurnEnds([validRow], true, false, { mode: "assistant-cursor", expectedSessionId: SESSION_1, turnActive: true })], []);
  assert.deepEqual([...forkableTurnEnds([validRow], true, false, { mode: "assistant-cursor", expectedSessionId: null })], []);
  assert.deepEqual([...forkableTurnEnds([validRow], true, false, { mode: "assistant-cursor" })], []);
  assert.deepEqual([...forkableTurnEnds([validRow], true, false, { mode: "assistant-cursor", expectedSessionId: SESSION_1, readOnly: true })], []);
  assert.deepEqual([...forkableTurnEnds([validRow], true, true, { mode: "assistant-cursor", expectedSessionId: SESSION_1 })], []);
});

test("validateMessageForkRequest rejects stale, missing-session, synthetic, active-turn, foreign, and read-only fork requests", () => {
  const rowB = {
    id: "msg_b:text:0",
    type: "assistant",
    content: "B answer",
    sourceSessionId: SESSION_1,
    toolFlowId: `${SESSION_1}:turn:send-2`,
    forkCursor: UUID_B,
  };
  const forkable = forkableTurnEnds([rowB], true, false, { mode: "assistant-cursor", expectedSessionId: SESSION_1 });

  assert.equal(
    validateMessageForkRequest([rowB], forkable, UUID_B, { mode: "assistant-cursor", expectedSessionId: SESSION_1 }),
    null,
  );
  assert.ok(validateMessageForkRequest([rowB], forkable, "latest", { mode: "assistant-cursor", expectedSessionId: SESSION_1 }));
  assert.ok(validateMessageForkRequest([rowB], forkable, `${SESSION_1}:turn:send-2`, { mode: "assistant-cursor", expectedSessionId: SESSION_1 }));
  assert.ok(validateMessageForkRequest([rowB], forkable, UUID_C, { mode: "assistant-cursor", expectedSessionId: SESSION_1 }));
  assert.ok(validateMessageForkRequest([rowB], forkable, UUID_B, { mode: "assistant-cursor", expectedSessionId: SESSION_OTHER }));
  assert.ok(validateMessageForkRequest([rowB], forkable, UUID_B, { mode: "assistant-cursor", expectedSessionId: null }));
  assert.ok(validateMessageForkRequest([{ ...rowB, sourceSessionId: undefined }], forkable, UUID_B, { mode: "assistant-cursor", expectedSessionId: SESSION_1 }));
  assert.ok(validateMessageForkRequest([rowB], forkable, UUID_B, { mode: "assistant-cursor", expectedSessionId: SESSION_1, turnActive: true }));
  assert.ok(validateMessageForkRequest([rowB], forkable, UUID_B, { mode: "assistant-cursor", expectedSessionId: SESSION_1, readOnly: true }));
  assert.ok(validateMessageForkRequest([rowB], new Set(), UUID_B, { mode: "assistant-cursor", expectedSessionId: SESSION_1 }));
});
