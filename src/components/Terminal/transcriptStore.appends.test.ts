import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { liveRowHash, liveRowHashHex, transcriptSourceRows, type LiveRowAppend, type NormalizedChatMessage } from "@codeterm/chat-core";
import {
  clearTranscriptWindows,
  commitTranscriptBatch,
  readTranscriptWindow,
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
