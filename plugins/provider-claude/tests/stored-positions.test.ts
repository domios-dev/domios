import assert from "node:assert/strict";
import { recordInput } from "../../provider-shared/tests/recordHookFixture";
import { checkStoredPositions, storedContent } from "../../provider-shared/tests/storedPositions";
import { runtimeStoredRecords, runtimeStoredHistory } from "../src/runtimeStoredHistory";
checkStoredPositions("claude", runtimeStoredRecords, runtimeStoredHistory);

const merged = recordInput([
  { type: "assistant", uuid: "call-record", message: { content: [{ type: "tool_use", id: "call", name: "Bash", input: {} }] } },
  { type: "user", uuid: "second", mergedSendUuids: ["first"], message: { content: [
    { type: "tool_result", tool_use_id: "call", content: "ok" },
    { type: "text", text: "first\n" },
    { type: "unknown" },
    { type: "text", text: "second" },
    { type: "image", source: { media_type: "image/png" } },
  ] } },
].map(record => JSON.stringify(record)).join("\n"), 137);
for (let from = 0; from < merged.records.length; from++) {
  const window = merged.records.slice(from);
  const rows = runtimeStoredRecords("position-session", window);
  assert.deepEqual(storedContent(rows), runtimeStoredHistory("position-session", window.map(record => JSON.stringify(record.value)).join("\n")));
  for (const [id, ordinal] of [["first", 1], ["second", 3]] as const) {
    assert.deepEqual(rows.find(row => row.id === id)?.sourceRecord, {
      kind: "jsonl", incarnation: "", record_start: merged.records[1].offset, record_row: ordinal,
    });
  }
}
