import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { runtimeStoredRecords } from "../src/runtimeStoredHistory";
import { beginHostAttach, createHostList, receiveHostChange, receiveHostPage } from "../../../packages/chat-core/src/hostTranscriptModel";
import type { HostTranscriptRow } from "../../../packages/chat-core/src/hostTranscript";
import type { NormalizedChatMessage } from "../../../packages/chat-core/src/types";

const session = "fixture-session";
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

test("host canonical starter replacement keeps one row in the stored source slot", () => {
  const rows: HostTranscriptRow[] = stored().map((row, seq) => ({ ...row, seq }));
  const native = rows.find(row => row.id === "u-0001")!;
  const attaching = beginHostAttach(createHostList());
  let state = receiveHostPage(attaching, attaching.generation, {
    epoch: session, revision: 1, rows, start: 0, end: rows.length, older: "complete",
  });
  assert.ok(state.rows.some(row => row.id === "u-0001"), "the snapshot contains the real starter");
  const canonical: HostTranscriptRow = {
    ...native, id: "send-starter", inboundKind: "tab", toolFlowId: "opaque-host-flow", inputMidTurn: false,
  };
  state = receiveHostChange(state, {
    epoch: session, revision: 2, upserts: [canonical], removals: ["u-0001"], appends: [],
  });
  const expected = rows.map(row => row.id === "u-0001" ? canonical.id : row.id);
  assert.deepEqual(state.rows.map(row => row.id), expected);
});
