import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { runtimeStoredRecords } from "../src/runtimeStoredHistory";
import { createTranscriptState, projectTranscript, reduceTranscript } from "../../../packages/chat-core/src/transcript";
import type { NormalizedChatMessage } from "../../../packages/chat-core/src/types";

const session = "fixture-session";
const authority = { sourceSessionId: session, sessionBindingNonce: "fixture-binding" };
const fixture = path.resolve("plugins/provider-claude/tests/fixtures/queued-mid-turn.jsonl");
const records = fs.readFileSync(fixture, "utf8").trim().split("\n").map(line => JSON.parse(line));
for (const record of records) {
  if (record.type === "assistant") delete record.timestamp;
  if (record.uuid === "u-0001") {
    record.promptSource = "sdk";
    record.message.content = [{ type: "text", text: record.message.content }];
  }
  if (record.type === "attachment" && record.attachment?.type === "queued_command") delete record.timestamp;
}
const stored = () => runtimeStoredRecords(session, records.map((value, row) => ({ value, row, offset: row })))
  .map(row => ({ ...row, runtimeSourceItemId: row.id })) as NormalizedChatMessage[];

test("real journal projection retains native starter UUID and queued source UUID without inventing flows", () => {
  const rows = stored();
  assert.equal(rows.filter(row => row.id === "u-0001" && row.type === "user").length, 1);
  for (const id of ["s-0006", "s-0012", "s-0013"]) assert.equal(rows.filter(row => row.id === id && row.type === "user").length, 1);
  assert.equal(rows.some(row => row.toolFlowId != null), false);
  assert.ok(rows.some(row => row.type === "assistant" && row.timestamp == null));
  assert.ok(rows.some(row => row.type === "tool_call"));
});

test("provider UUID evidence applied to the live starter keeps one row in the stored source slot", () => {
  const rows = stored();
  const native = rows.find(row => row.id === "u-0001")!;
  const live: NormalizedChatMessage = { id: "send-starter", type: "user", content: native.content,
    timestamp: native.timestamp, inboundKind: "tab", toolFlowId: "opaque-host-flow", inputMidTurn: false };
  let state = reduceTranscript(createTranscriptState(), { kind: "snapshot", authority, range: { start: 0, end: 100 }, rows: [] }).state;
  state = reduceTranscript(state, { kind: "delta", authority, range: null, rows: [live] }).state;
  state = reduceTranscript(state, { kind: "snapshot", authority, range: { start: 0, end: 200 }, rows }).state;
  const before = projectTranscript(state).rows;
  assert.ok(before.some(row => row.id === "u-0001"), "the byte snapshot still contains the real starter");
  state = reduceTranscript(state, { kind: "delta", authority, range: null, rows: [{ ...live, runtimeSourceItemId: "u-0001" }] }).state;
  const expected = rows.map(row => row.id === "u-0001" ? live.id : row.id);
  assert.deepEqual(projectTranscript(state).rows.map(row => row.id), expected);
  state = reduceTranscript(state, { kind: "snapshot", authority, range: { start: 0, end: 300 }, rows }).state;
  assert.deepEqual(projectTranscript(state).rows.map(row => row.id), expected);
});
