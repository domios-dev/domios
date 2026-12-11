import assert from "node:assert/strict";
import {
  liveRowHash, liveRowHashHex, resolveLiveRowAppends,
  type LiveRowAppend, type LiveRowHashCache,
} from "./liveRowAppend";
import type { NormalizedChatMessage } from "./types";

// Shared with the host tracker's `live_row_hash_matches_the_shared_vectors`.
for (const [text, expected] of [
  ["", "811c9dc57f4a7c15"],
  ["a", "e40c292c8c3ff849"],
  ["hello", "4f9f2cabd85e6832"],
  ["hello world", "d58b3fa76a662fed"],
  ["雪🙂", "b7b6012641746c94"],
] as const) assert.equal(liveRowHashHex(liveRowHash(text)), expected, text);

const row = (content: string, seq: number, extra: Partial<NormalizedChatMessage> = {}): NormalizedChatMessage =>
  ({ id: "item", type: "assistant", content, seq, sourceSessionId: "thread", ...extra });
const appendTo = (base: string, append: string, seq: number, field: LiveRowAppend["field"] = "content"): LiveRowAppend =>
  ({ id: "item", seq, field, base_len: base.length, base_hash: liveRowHashHex(liveRowHash(base)), append });
const store = (...rows: NormalizedChatMessage[]) => (id: string) => rows.find(candidate => candidate.id === id);

// Match: the extended row equals the full row the host would have sent.
{
  const stored = row("hello", 1, { timestamp: "t" });
  const result = resolveLiveRowAppends(store(stored), [appendTo("hello", " 雪🙂", 2), appendTo("hello 雪🙂", "!", 3)]);
  assert.deepEqual(result.verdicts, ["applied", "applied"]);
  assert.deepEqual(result.rows, [{ ...stored, content: "hello 雪🙂!", seq: 3 }]);
}

// Mismatch: a missed append (gap), a rewritten base of equal length, or a missing row.
{
  const stored = row("hello", 1);
  assert.deepEqual(resolveLiveRowAppends(store(stored), [appendTo("hello world", "!", 3)]),
    { rows: [], verdicts: ["mismatch"] }, "gap");
  assert.deepEqual(resolveLiveRowAppends(store(stored), [appendTo("jello", "!", 2)]).verdicts, ["mismatch"]);
  assert.deepEqual(resolveLiveRowAppends(store(), [appendTo("hello", "!", 2)]).verdicts, ["mismatch"]);
  assert.deepEqual(resolveLiveRowAppends(store(stored), [appendTo("", "x", 2, "tool_result")]).verdicts, ["mismatch"],
    "a field the stored row lacks has no base");
}

// Duplicate: a second listener sharing the store sees its own committed result.
{
  const applied = row("hello world", 2);
  assert.deepEqual(resolveLiveRowAppends(store(applied), [appendTo("hello", " world", 2)]),
    { rows: [], verdicts: ["duplicate"] });
}

// Resync: a snapshot that already holds a pending append skips it, then later appends chain on it.
{
  const snapshot = row("hello world", 0);
  const result = resolveLiveRowAppends(store(snapshot), [appendTo("hello", " world", 5), appendTo("hello world", "!", 6)]);
  assert.deepEqual(result.verdicts, ["stale", "applied"]);
  assert.deepEqual(result.rows, [{ ...snapshot, content: "hello world!", seq: 6 }]);
  assert.deepEqual(resolveLiveRowAppends(store(row("hello wOrld", 0)), [appendTo("hello", " world", 5)]).verdicts,
    ["mismatch"], "a longer row with another prefix is not proof the append landed");
}

// A running tool result grows by the same rules.
{
  const stored = row("", 1, { type: "tool_call", toolResult: "line 1" });
  const result = resolveLiveRowAppends(store(stored), [appendTo("line 1", "\nline 2", 2, "tool_result")]);
  assert.deepEqual(result.verdicts, ["applied"]);
  assert.deepEqual(result.rows, [{ ...stored, toolResult: "line 1\nline 2", seq: 2 }]);
}

// The hash cache only speeds up a value it remembers; a stale entry is recomputed.
{
  const cache: LiveRowHashCache = new Map([["content\u0000item", { value: "hellO", hash: liveRowHash("hellO") }]]);
  assert.deepEqual(resolveLiveRowAppends(store(row("hello", 1)), [appendTo("hello", "!", 2)], cache).verdicts, ["applied"]);
  assert.equal(cache.get("content\u0000item")?.value, "hello!");
  assert.deepEqual(liveRowHashHex(cache.get("content\u0000item")!.hash), liveRowHashHex(liveRowHash("hello!")));
}

// A whole stream applied one event at a time ends identical to the full form; one lost event is caught.
{
  const chunks = ["Stre", "aming ", "雪", "🙂", " answer", "", " done."];
  let full = "";
  const events = chunks.map((chunk, index) => {
    const event = appendTo(full, chunk, index + 2);
    full += chunk;
    return event;
  });
  const cache: LiveRowHashCache = new Map();
  let stored = row("", 1);
  for (const event of events) {
    const result = resolveLiveRowAppends(store(stored), [event], cache);
    assert.deepEqual(result.verdicts, ["applied"]);
    stored = result.rows[0];
  }
  assert.deepEqual(stored, row(full, chunks.length + 1));

  stored = row("", 1);
  const verdicts = events.filter((_, index) => index !== 2).map((event) => {
    const result = resolveLiveRowAppends(store(stored), [event], cache);
    if (result.rows[0]) stored = result.rows[0];
    return result.verdicts[0];
  });
  assert.deepEqual(verdicts.slice(0, 3), ["applied", "applied", "mismatch"]);
}
