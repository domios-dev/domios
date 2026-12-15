import assert from "node:assert/strict";
import { test } from "node:test";
import { createTranscriptState, reduceTranscript, transcriptRows } from "./transcript";
import type { NormalizedChatMessage } from "./types";

const T0 = Date.UTC(2026, 0, 1);
const ts = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();

const compactCommandRecord = (args = "") =>
  `<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args>${args}</command-args>`;

const shown = (rows: NormalizedChatMessage[]) => transcriptRows(reduceTranscript(createTranscriptState(), {
  kind: "snapshot",
  authority: { sourceSessionId: "sess-1", sessionBindingNonce: "nonce-1" },
  range: null,
  rows,
}).state);

test("reopened Claude /compact folds four stored rows into the user's /compact and one expandable compaction line", () => {
  const rows = shown([
    { id: "m-before", type: "assistant", content: "before", timestamp: ts(0), seq: 1 },
    { id: "b-1", type: "system", systemSubtype: "compact_boundary", content: "Context compacted", timestamp: ts(10), seq: 2 },
    { id: "s-1", type: "system", systemSubtype: "compact_summary", content: "Summary of earlier work.", collapsed: true, timestamp: ts(11), seq: 3 },
    { id: "u-1", type: "user", content: compactCommandRecord(), timestamp: ts(12), seq: 4 },
    { id: "o-1", type: "user", content: "<local-command-stdout>Compacted (ctrl+o to see full summary)</local-command-stdout>", timestamp: ts(13), seq: 5 },
    { id: "m-after", type: "assistant", content: "after", timestamp: ts(20), seq: 6 },
  ]);

  assert.deepEqual(rows.map((row) => row.id), ["m-before", "u-1", "b-1", "m-after"]);
  assert.equal(rows[1].type, "user");
  assert.equal(rows[2].timelineMarker?.kind, "context_compaction");
  assert.equal(rows[2].isCompactSummary, true);
  assert.equal(rows[2].collapsed, true);
  assert.equal(rows[2].content, "Summary of earlier work.");
});

test("live /compact merged with reopened stored rows stays one /compact and one compaction line", () => {
  let state = createTranscriptState();
  const authority = { sourceSessionId: "sess-1", sessionBindingNonce: "nonce-1" };
  state = reduceTranscript(state, {
    kind: "delta",
    authority,
    rows: [
      { id: "compact-live:user", type: "user", content: "/compact", timestamp: ts(9), seq: 1 },
      {
        id: "b-1",
        type: "system",
        systemSubtype: "compact_boundary",
        timelineMarker: { kind: "context_compaction" },
        content: "Summary of earlier work.",
        isCompactSummary: true,
        collapsed: true,
        timestamp: ts(11),
        seq: 2,
      },
    ],
  }).state;
  const liveRows = transcriptRows(state);
  assert.deepEqual(liveRows.map((row) => row.type), ["user", "system"]);
  assert.equal(liveRows[1].timelineMarker?.kind, "context_compaction");
  assert.equal(liveRows[1].content, "Summary of earlier work.");

  state = reduceTranscript(state, {
    kind: "snapshot",
    authority,
    range: null,
    rows: [
      { id: "b-1", type: "system", systemSubtype: "compact_boundary", content: "Context compacted", timestamp: ts(10), seq: 1 },
      { id: "s-1", type: "system", systemSubtype: "compact_summary", content: "Summary of earlier work.", collapsed: true, timestamp: ts(11), seq: 2 },
      { id: "u-1", type: "user", content: compactCommandRecord(), timestamp: ts(12), seq: 3 },
      { id: "o-1", type: "user", content: "<local-command-stdout>Compacted (ctrl+o to see full summary)</local-command-stdout>", timestamp: ts(13), seq: 4 },
    ],
  }).state;
  const merged = transcriptRows(state);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].type, "user");
  assert.equal(merged[1].timelineMarker?.kind, "context_compaction");
  assert.equal(merged[1].isCompactSummary, true);
  assert.equal(merged[1].content, "Summary of earlier work.");
});

test("auto-compaction without /compact folds boundary and summary into one compaction line", () => {
  const rows = shown([
    { id: "b-1", type: "system", systemSubtype: "compact_boundary", content: "Context compacted", timestamp: ts(10), seq: 1 },
    { id: "s-1", type: "system", systemSubtype: "compact_summary", content: "Auto summary.", collapsed: true, timestamp: ts(11), seq: 2 },
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, "b-1");
  assert.equal(rows[0].timelineMarker?.kind, "context_compaction");
  assert.equal(rows[0].isCompactSummary, true);
  assert.equal(rows[0].content, "Auto summary.");
});

test("plain compaction marker without summary stays non-expandable and unrelated command output is preserved", () => {
  const rows = shown([
    { id: "c-1", type: "system", content: "context compacted", timelineMarker: { kind: "context_compaction" }, timestamp: ts(10), seq: 1 },
    { id: "cost-cmd", type: "user", content: "<command-name>/cost</command-name>", timestamp: ts(15), seq: 2 },
    { id: "cost-out", type: "user", content: "<local-command-stdout>Total cost: $0.12</local-command-stdout>", timestamp: ts(16), seq: 3 },
  ]);
  assert.deepEqual(rows.map((row) => row.id), ["c-1", "cost-cmd", "cost-out"]);
  assert.equal(rows[0].isCompactSummary, undefined);
});

test("idle or button compaction after reopening omits the CLI-generated /compact row", () => {
  const rows = shown([
    { id: "m-before", type: "assistant", content: "before", timestamp: ts(0), seq: 1 },
    {
      id: "b-auto",
      type: "system",
      systemSubtype: "compact_boundary",
      fromContext: "auto_compact",
      content: "Context compacted",
      timestamp: ts(10),
      seq: 2,
    },
    { id: "s-auto", type: "system", systemSubtype: "compact_summary", content: "Idle summary.", collapsed: true, timestamp: ts(11), seq: 3 },
    { id: "u-auto", type: "user", content: compactCommandRecord(), timestamp: ts(12), seq: 4 },
    { id: "o-auto", type: "user", content: "<local-command-stdout>Compacted (ctrl+o to see full summary)</local-command-stdout>", timestamp: ts(13), seq: 5 },
    { id: "m-after", type: "assistant", content: "after", timestamp: ts(20), seq: 6 },
  ]);
  assert.deepEqual(rows.map((row) => row.id), ["m-before", "b-auto", "m-after"]);
  assert.equal(rows[1].timelineMarker?.kind, "context_compaction");
  assert.equal(rows[1].isCompactSummary, true);
  assert.equal(rows[1].content, "Idle summary.");
});

test("slow live typed /compact merged with stored CLI record still yields exactly one /compact row", () => {
  const rows = shown([
    { id: "compact-live:user", type: "user", content: "/compact", timestamp: ts(0), seq: 1 },
    { id: "b-slow", type: "system", systemSubtype: "compact_boundary", content: "Context compacted", timestamp: ts(90), seq: 2 },
    { id: "s-slow", type: "system", systemSubtype: "compact_summary", content: "Slow summary.", collapsed: true, timestamp: ts(91), seq: 3 },
    { id: "u-slow", type: "user", content: compactCommandRecord(), timestamp: ts(92), seq: 4 },
    { id: "o-slow", type: "user", content: "<local-command-stdout>Compacted</local-command-stdout>", timestamp: ts(93), seq: 5 },
  ]);
  assert.deepEqual(rows.map((row) => row.id), ["compact-live:user", "b-slow"]);
  assert.equal(rows[0].type, "user");
  assert.equal(rows[1].timelineMarker?.kind, "context_compaction");
  assert.equal(rows[1].content, "Slow summary.");
});
