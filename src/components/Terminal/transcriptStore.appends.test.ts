import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
  liveRowHash,
  liveRowHashHex,
  parseItemCountingCursor,
  transcriptSourceRows,
  type LiveRowAppend,
  type NormalizedChatMessage,
} from "@codeterm/chat-core";
import {
  clearTranscriptWindows,
  commitTranscriptBatch,
  commitTranscriptReplay,
  readTranscriptWindow,
  reconcileTranscriptWindow,
  releaseTranscriptReading,
  resolveTranscriptAppends,
} from "./transcriptStore";

afterEach(clearTranscriptWindows);

const authority = { sourceSessionId: "thread", sessionBindingNonce: "nonce" };
const row = (content: string, seq: number): NormalizedChatMessage => ({ id: "item", type: "assistant", content, seq });
const append = (base: string, text: string, seq: number): LiveRowAppend => ({
  id: "item", seq, field: "content", base_len: base.length, base_hash: liveRowHashHex(liveRowHash(base)), append: text,
});
const commit = (key: string, rows: NormalizedChatMessage[]) =>
  commitTranscriptBatch(key, { kind: "delta", authority, range: null, rows });

test("appends committed as rows leave the window identical to full-row commits", () => {
  commit("appended", [row("Hel", 1)]);
  commit("full", [row("Hel", 1)]);
  for (const [base, text, seq] of [["Hel", "lo", 2], ["Hello", " 雪🙂", 3]] as const) {
    const resolved = resolveTranscriptAppends("appended", authority, [append(base, text, seq)]);
    assert.deepEqual(resolved.verdicts, ["applied"]);
    commit("appended", resolved.rows);
    commit("full", [row(base + text, seq)]);
  }
  assert.deepEqual(
    transcriptSourceRows(readTranscriptWindow("appended").transcript),
    transcriptSourceRows(readTranscriptWindow("full").transcript),
  );
  const preview = resolveTranscriptAppends("appended", authority, [append("Hello 雪🙂", "!", 4)], true);
  assert.deepEqual(preview.verdicts, ["applied"]);
  assert.equal(transcriptSourceRows(readTranscriptWindow("appended").transcript)[0].content, "Hello 雪🙂", "preview commits nothing");
});

test("a window held under another binding never serves as an append base", () => {
  commit("window", [row("Hel", 1)]);
  const foreign = { ...authority, sessionBindingNonce: "other" };
  assert.deepEqual(resolveTranscriptAppends("window", foreign, [append("Hel", "lo", 2)]).verdicts, ["mismatch"]);
  assert.deepEqual(resolveTranscriptAppends("missing", authority, [append("Hel", "lo", 2)]).verdicts, ["mismatch"]);
});

test("reattaching a retained idle-tab tail with a fresh items snapshot drops stale running live rows and forwards replay cursors", () => {
  const S = 1_099_511_627_776;
  const epoch = "boot-idle-1";
  const key = "idle-tab:thread";
  const runningTool: NormalizedChatMessage = {
    id: "r208",
    type: "tool_call",
    toolId: "tool-208",
    toolName: "Bash",
    toolStatus: "running",
    toolStartedAtMs: 1_000,
    content: "sleep 10",
    seq: 99_999,
  };
  const newerLive: NormalizedChatMessage = { id: "r415", type: "assistant", content: "newest live", seq: 100_005 };
  const snapshotRows: NormalizedChatMessage[] = Array.from({ length: 200 }, (_, i) => ({
    id: `r${215 + i}`,
    type: "assistant",
    content: `row ${215 + i}`,
    seq: 215 + i,
  }));

  reconcileTranscriptWindow(key, {
    kind: "snapshot",
    authority,
    range: { unit: "items", start: S, end: S + 200 },
    itemCursor: parseItemCountingCursor(JSON.stringify({ kind: "items", epoch })),
    rows: Array.from({ length: 200 }, (_, i) => ({ id: `r${i}`, type: "assistant", content: `row ${i}`, seq: i })),
  });
  commitTranscriptReplay(key, [
    { authority, range: null, cursor: JSON.stringify({ kind: "items", epoch, end: S + 209 }), messages: [runningTool] },
    { authority, range: null, cursor: JSON.stringify({ kind: "items", epoch, end: S + 416 }), messages: [newerLive] },
  ]);
  // Simulate desktop idle-tab unload trimming older pages while retaining the tail, then reattaching.
  releaseTranscriptReading(key, true);
  reconcileTranscriptWindow(key, {
    kind: "snapshot",
    authority,
    range: { unit: "items", start: S + 215, end: S + 415 },
    itemCursor: parseItemCountingCursor(JSON.stringify({ kind: "items", epoch })),
    rows: snapshotRows,
  });

  const rows = transcriptSourceRows(readTranscriptWindow(key).transcript);
  assert.equal(rows.some((entry) => entry.id === "r208"), false, "stale running live row must be dropped on reattach");
  assert.equal(rows[0].id, "r215");
  assert.equal(rows[rows.length - 1]?.id, "r415");
  assert.equal(rows.length, 201);
});
