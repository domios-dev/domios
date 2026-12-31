import assert from "node:assert/strict";
import fs from "node:fs";
import type { ChatMsg, ParsedSessionRecord } from "@codeterm/plugin-sdk";
import { recordInput } from "./recordHookFixture";

export function storedContent(rows: readonly ChatMsg[]) {
  return rows.map(({sourceRecord: _position, ...row}) => row);
}

export function checkStoredPositions(provider: "claude" | "codex", project: (session: string, records: readonly ParsedSessionRecord[]) => ChatMsg[], textProject: (session: string, text: string) => ChatMsg[]) {
  const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/stored-positions.json", import.meta.url), "utf8"));
  const data = fixture[provider] as { records: unknown[]; expected: [string, number, number][] };
  for (const base of [0, 137]) {
    const parsed = recordInput(data.records.map(record => JSON.stringify(record)).join("\n"), base);
    for (let from = 0; from < parsed.records.length; from++) {
      const window = parsed.records.slice(from);
      const rows = project(fixture.session, window);
      if (from === 0) assert.deepEqual(rows.map(row => row.id), data.expected.map(([id]) => id));
      assert.deepEqual(storedContent(rows), textProject(fixture.session, window.map(record => JSON.stringify(record.value)).join("\n")));
      for (const [id, index] of data.expected) if (index >= from) assert.ok(rows.some(row => row.id === id));
      for (const row of rows) {
        const expected = data.expected.find(([id]) => id === row.id);
        if (!expected) {
          assert.equal(row.type, "tool_result");
          assert.equal(row.sourceRecord, undefined);
          continue;
        }
        const [, index, ordinal] = expected;
        if (index >= from) assert.deepEqual(row.sourceRecord, {
          kind: "jsonl", incarnation: "", record_start: parsed.records[index].offset, record_row: ordinal,
        });
        else if (row.sourceRecord?.kind === "jsonl") {
          const position = row.sourceRecord;
          assert.equal(position.incarnation, "");
          assert.ok(position.record_start >= parsed.records[index].offset);
          assert.ok(window.some(record => record.offset === position.record_start));
        }
      }
    }
  }
}
