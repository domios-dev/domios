import assert from "node:assert/strict";
import fs from "node:fs";
import type { ChatMsg, ParsedSessionRecord } from "@codeterm/plugin-sdk";
import { recordInput } from "./recordHookFixture";

export function storedContent(rows: readonly ChatMsg[]) {
  return rows.map(({sourceRecord: _position, ...row}) => row);
}

export function checkStoredPositions(provider: "claude" | "codex", project: (session: string, records: readonly ParsedSessionRecord[]) => ChatMsg[]) {
  const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/stored-positions.json", import.meta.url), "utf8"));
  const data = fixture[provider] as { records: unknown[]; expected: [string, number, number][] };
  for (const base of [0, 137]) {
  const parsed = recordInput(data.records.map(record => JSON.stringify(record)).join("\n"), base);
  for (const window of [parsed.records, parsed.records.slice(1)]) {
    const rows = project(fixture.session, window);
    const expected = data.expected.filter(([, index]) => window.some(record => record === parsed.records[index]));
    assert.deepEqual(rows.map(row => row.id), expected.map(([id]) => id));
    assert.deepEqual(rows.map(row => row.sourceRecord), expected.map(([, index, ordinal]) => ({
      kind: "jsonl", incarnation: "", record_start: parsed.records[index].offset, record_row: ordinal,
    })));
  }
  }
}
