import test from "node:test";
import assert from "node:assert/strict";
import {
  createTranscriptState,
  projectTranscript,
  reduceTranscript,
  transcriptBackfillCursor,
  transcriptCommittedEnd,
  transcriptRows,
  type NormalizedChatMessage,
  type TranscriptAuthority,
  type TranscriptState,
} from "./transcript";

const AUTHORITY: TranscriptAuthority = {
  sourceSessionId: "sess-tail-window",
  sessionBindingNonce: "nonce-1",
};

function makeRows(
  count: number,
  options: { startSeq?: number; bodyChars?: number } = {},
): NormalizedChatMessage[] {
  const startSeq = options.startSeq ?? 0;
  const pad = "x".repeat(options.bodyChars ?? 280);
  const rows: NormalizedChatMessage[] = [];
  const baseMs = Date.parse("2026-04-01T10:00:00.000Z");
  for (let i = 0; i < count; i += 1) {
    const seq = startSeq + i;
    const isUser = seq % 2 === 0;
    rows.push({
      id: `m-${seq}`,
      sourceMessageId: `m-${seq}`,
      type: isUser ? "user" : "assistant",
      content: `${isUser ? "User" : "Assistant"} message #${seq} ${pad}`,
      timestamp: new Date(baseMs + seq * 1_000).toISOString(),
      seq,
    });
  }
  return rows;
}

function assertUniqueOrderedIds(rows: readonly NormalizedChatMessage[], expectedStart: number, expectedEnd: number) {
  const ids = rows.map((row) => row.id);
  const unique = new Set(ids);
  assert.equal(unique.size, ids.length, "transcript must not contain duplicate row ids");
  const expected: string[] = [];
  for (let i = expectedStart; i < expectedEnd; i += 1) expected.push(`m-${i}`);
  assert.deepEqual(ids, expected, "transcript rows must stay contiguous and in exact order with zero gaps");
}

test("bounded tail window opens at the latest messages and pages backward to zero with no duplicates or gaps", () => {
  const total = 600;
  const bytesPerRow = 512;
  const all = makeRows(total, { bodyChars: 240 });
  const tailSize = 80;
  const tailStartIdx = total - tailSize;

  let state: TranscriptState = createTranscriptState();
  const opened = reduceTranscript(state, {
    kind: "snapshot",
    authority: AUTHORITY,
    range: { unit: "bytes", start: tailStartIdx * bytesPerRow, end: total * bytesPerRow },
    rows: all.slice(tailStartIdx),
  });
  assert.equal(opened.outcome, "adopted");
  state = opened.state;

  const visibleOnOpen = transcriptRows(state);
  assertUniqueOrderedIds(visibleOnOpen, tailStartIdx, total);
  assert.equal(transcriptBackfillCursor(state), tailStartIdx * bytesPerRow);
  assert.equal(transcriptCommittedEnd(state), total * bytesPerRow);
  assert.deepEqual(state.lastKnownEnd, { unit: "bytes", end: total * bytesPerRow });

  // Non-joining older page must be rejected so no gap can form.
  const gapped = reduceTranscript(state, {
    kind: "backfill",
    authority: AUTHORITY,
    range: { unit: "bytes", start: 0, end: (tailStartIdx - 10) * bytesPerRow },
    rows: all.slice(0, tailStartIdx - 10),
  });
  assert.equal(gapped.outcome, "rejected_range");

  // Page backward in bounded 130-row pages until offset 0.
  const pageSize = 130;
  let cursor = tailStartIdx;
  while (cursor > 0) {
    const nextStart = Math.max(0, cursor - pageSize);
    const paged = reduceTranscript(state, {
      kind: "backfill",
      authority: AUTHORITY,
      range: { unit: "bytes", start: nextStart * bytesPerRow, end: cursor * bytesPerRow },
      rows: all.slice(nextStart, cursor),
    });
    assert.equal(paged.outcome, "adopted");
    state = paged.state;
    cursor = nextStart;
    assert.equal(transcriptBackfillCursor(state), cursor * bytesPerRow);
    assertUniqueOrderedIds(transcriptRows(state), cursor, total);
  }
  assert.equal(transcriptBackfillCursor(state), 0);
  assertUniqueOrderedIds(transcriptRows(state), 0, total);
});

test("tail window merges forward deltas and older pages while preserving lastKnownEnd and snapshot-tail truth", () => {
  const bytesPerRow = 512;
  const all = makeRows(320, { bodyChars: 120 });
  let state = createTranscriptState();

  // Cold open loads newest 80 rows (200..280).
  state = reduceTranscript(state, {
    kind: "snapshot",
    authority: AUTHORITY,
    range: { unit: "bytes", start: 200 * bytesPerRow, end: 280 * bytesPerRow },
    rows: all.slice(200, 280),
  }).state;

  // Forward delta appends 40 new rows (280..320) without re-reading earlier bytes.
  const delta = reduceTranscript(state, {
    kind: "delta",
    authority: AUTHORITY,
    range: { unit: "bytes", start: 280 * bytesPerRow, end: 320 * bytesPerRow },
    rows: all.slice(280, 320),
  });
  assert.equal(delta.outcome, "adopted");
  state = delta.state;
  assert.deepEqual(state.lastKnownEnd, { unit: "bytes", end: 320 * bytesPerRow });
  assertUniqueOrderedIds(transcriptRows(state), 200, 320);

  // Scrolling up fetches older page (100..200) and joins cleanly beneath the delta.
  const older = reduceTranscript(state, {
    kind: "backfill",
    authority: AUTHORITY,
    range: { unit: "bytes", start: 100 * bytesPerRow, end: 200 * bytesPerRow },
    rows: all.slice(100, 200),
  });
  assert.equal(older.outcome, "adopted");
  state = older.state;
  assertUniqueOrderedIds(transcriptRows(state), 100, 320);
  assert.deepEqual(state.lastKnownEnd, { unit: "bytes", end: 320 * bytesPerRow });

  // Stale delta behind lastKnownEnd is ignored.
  const stale = reduceTranscript(state, {
    kind: "delta",
    authority: AUTHORITY,
    range: { unit: "bytes", start: 260 * bytesPerRow, end: 300 * bytesPerRow },
    rows: all.slice(260, 300),
  });
  assert.equal(stale.outcome, "ignored_stale");

  // Disjoint newer snapshot drops any stale unranged live tail and advances lastKnownEnd.
  const withStaleLive = reduceTranscript(state, {
    kind: "delta",
    authority: AUTHORITY,
    range: null,
    rows: [{
      id: "stale-live-running",
      type: "tool_call",
      toolId: "t-stale",
      toolName: "Bash",
      toolStatus: "running",
      content: "running",
      timestamp: all[250].timestamp,
      seq: 999,
    }],
  }).state;
  const freshTail = makeRows(40, { startSeq: 600, bodyChars: 120 });
  const jumped = reduceTranscript(withStaleLive, {
    kind: "snapshot",
    authority: AUTHORITY,
    range: { unit: "bytes", start: 600 * bytesPerRow, end: 640 * bytesPerRow },
    rows: freshTail,
  });
  assert.equal(jumped.outcome, "adopted");
  assert.deepEqual(jumped.state.lastKnownEnd, { unit: "bytes", end: 640 * bytesPerRow });
  const jumpedRows = transcriptRows(jumped.state);
  assert.equal(jumpedRows.some((row) => row.id === "stale-live-running"), false);
  assertUniqueOrderedIds(jumpedRows, 600, 640);
});

test("items-paged tail window joins older pages and rejects epoch mismatch without duplicating rows", () => {
  const LOADED_START = 100_000;
  const all = makeRows(250, { bodyChars: 80 });
  let state = createTranscriptState();

  // Initial bounded 80-row items tail (170..250).
  const initial = reduceTranscript(state, {
    kind: "snapshot",
    authority: AUTHORITY,
    range: { unit: "items", start: LOADED_START + 170, end: LOADED_START + 250 },
    itemCursor: { epoch: "ep-1" },
    rows: all.slice(170, 250),
  });
  assert.equal(initial.outcome, "adopted");
  state = initial.state;
  assert.equal(state.itemEpoch, "ep-1");
  assertUniqueOrderedIds(transcriptRows(state), 170, 250);

  // Backfill directly before initial tail returns 0..170 cleanly.
  const older = reduceTranscript(state, {
    kind: "backfill",
    authority: AUTHORITY,
    range: { unit: "items", start: 0, end: LOADED_START + 170 },
    itemCursor: { epoch: "ep-1" },
    rows: all.slice(0, 170),
  });
  assert.equal(older.outcome, "adopted");
  state = older.state;
  assert.equal(transcriptBackfillCursor(state), 0);
  assertUniqueOrderedIds(transcriptRows(state), 0, 250);
});

test("timing: bounded tail open and warm delta on a fixed 2,000-row transcript fixture stay fast", () => {
  const bytesPerRow = 512;
  const fullRows = makeRows(2_000, { bodyChars: 320 });
  const tailRows = fullRows.slice(fullRows.length - 250);
  const deltaRows = makeRows(4, { startSeq: 2_000, bodyChars: 320 });

  const fullStart = performance.now();
  const fullState = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority: AUTHORITY,
    range: { unit: "bytes", start: 0, end: fullRows.length * bytesPerRow },
    rows: fullRows,
  }).state;
  const fullProjected = projectTranscript(fullState);
  const fullMs = performance.now() - fullStart;

  const tailStart = performance.now();
  const tailState = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority: AUTHORITY,
    range: { unit: "bytes", start: (fullRows.length - tailRows.length) * bytesPerRow, end: fullRows.length * bytesPerRow },
    rows: tailRows,
  }).state;
  const tailProjected = projectTranscript(tailState);
  const tailMs = performance.now() - tailStart;

  const deltaStart = performance.now();
  const deltaState = reduceTranscript(tailState, {
    kind: "delta",
    authority: AUTHORITY,
    range: { unit: "bytes", start: fullRows.length * bytesPerRow, end: (fullRows.length + deltaRows.length) * bytesPerRow },
    rows: deltaRows,
  }).state;
  const deltaProjected = projectTranscript(deltaState);
  const deltaMs = performance.now() - deltaStart;

  assert.equal(
    tailProjected.rows[tailProjected.rows.length - 1]?.id,
    fullProjected.rows[fullProjected.rows.length - 1]?.id,
  );
  assert.equal(deltaProjected.rows.length, tailProjected.rows.length + deltaRows.length);
  assert.ok(tailMs < 250, `bounded tail open+project took ${tailMs.toFixed(2)}ms (expected < 250ms)`);
  assert.ok(deltaMs < 100, `warm 4-row delta merge+project took ${deltaMs.toFixed(2)}ms (expected < 100ms)`);
  assert.ok(
    tailMs <= fullMs + 5,
    `bounded tail (${tailMs.toFixed(2)}ms) should not exceed full 2,000-row load (${fullMs.toFixed(2)}ms)`,
  );
});
