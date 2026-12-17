import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createTranscriptState,
  parseItemCountingCursor,
  projectTranscript,
  reduceTranscript,
  transcriptBackfillCursor,
  transcriptRows,
  type TranscriptBatch,
  type TranscriptState,
} from "./transcript";
import { transcriptHole, trimReadingHistory } from "./transcriptReading";
import type { NormalizedChatMessage } from "./types";

const authority = { sourceSessionId: "s", sessionBindingNonce: "n" };
const S = 1_099_511_627_776; // LOADED_ROWS_START = 1 << 40
const t = (n: number) => new Date(1_797_450_000_000 + n * 1000).toISOString();
const row = (n: number, extra: Partial<NormalizedChatMessage> = {}): NormalizedChatMessage => ({
  id: `r${n}`,
  type: "assistant",
  content: `row ${n}`,
  timestamp: t(n),
  sourceSessionId: "s",
  seq: n,
  ...extra,
});
const runningBash = (n: number, extra: Partial<NormalizedChatMessage> = {}): NormalizedChatMessage =>
  row(n, {
    type: "tool_call",
    toolId: `tool-${n}`,
    toolName: "Bash",
    toolStatus: "running",
    toolStartedAtMs: 1_797_450_000_000 + n * 1000,
    ...extra,
  });
const completedBash = (n: number, extra: Partial<NormalizedChatMessage> = {}): NormalizedChatMessage =>
  row(n, {
    type: "tool_call",
    toolId: `tool-${n}`,
    toolName: "Bash",
    toolStatus: "completed",
    toolStartedAtMs: 1_797_450_000_000 + n * 1000,
    toolCompletedAtMs: 1_797_450_025_000 + n * 1000,
    toolExitCode: 0,
    toolResult: "ok",
    ...extra,
  });
const questionRow = (n: number, extra: Partial<NormalizedChatMessage> = {}): NormalizedChatMessage =>
  row(n, {
    type: "tool_call",
    toolId: `ask-${n}`,
    toolName: "AskUserQuestion",
    interactive: [{ kind: "question", id: `q-${n}`, prompt: "Continue?" } as never],
    ...extra,
  });
const itemRange = (a: number, b: number) => ({ start: S + a, end: S + b, unit: "items" as const });
const rowsSpan = (from: number, count: number) => Array.from({ length: count }, (_, i) => row(from + i));
const shown = (state: TranscriptState) => projectTranscript(state, [], "source").rows;
const ids = (state: TranscriptState) => shown(state).map((r) => r.id);

function eveningWithLiveTail(liveTail: boolean, withEpoch?: string): TranscriptState {
  let s = createTranscriptState();
  const snapBatch: TranscriptBatch = {
    kind: "snapshot",
    authority,
    range: itemRange(0, 200),
    rows: rowsSpan(0, 200),
    ...(withEpoch ? { itemCursor: { epoch: withEpoch } } : {}),
  };
  s = reduceTranscript(s, snapBatch).state;
  if (liveTail) {
    for (let n = 200; n < 208; n++) {
      s = reduceTranscript(s, {
        kind: "delta",
        authority,
        range: null,
        rows: [row(n)],
        ...(withEpoch ? { itemCursor: { epoch: withEpoch, end: S + n + 1 } } : {}),
      }).state;
    }
    s = reduceTranscript(s, {
      kind: "delta",
      authority,
      range: null,
      rows: [runningBash(208)],
      ...(withEpoch ? { itemCursor: { epoch: withEpoch, end: S + 209 } } : {}),
    }).state;
  }
  return s;
}

test("prove.ts repro: fixed-offset snapshot (older daemon) drops stale running live tail and never glues old rows", () => {
  for (const live of [true, false]) {
    let before = createTranscriptState();
    before = reduceTranscript(before, {
      kind: "snapshot",
      authority,
      range: itemRange(200, 400),
      rows: rowsSpan(0, 200),
    }).state;
    if (live) {
      for (let n = 200; n < 208; n++) {
        before = reduceTranscript(before, { kind: "delta", authority, range: null, rows: [row(n)] }).state;
      }
      before = reduceTranscript(before, { kind: "delta", authority, range: null, rows: [runningBash(208)] }).state;
    }
    for (const gap of [5, 150, 4000]) {
      const first = 209 + gap;
      const result = reduceTranscript(before, {
        kind: "snapshot",
        authority,
        range: itemRange(200, 400),
        rows: rowsSpan(first, 200),
      });
      assert.equal(result.outcome, "adopted");
      const out = shown(result.state);
      assert.equal(out.length, 200, `live=${live} gap=${gap}: must not glue old rows`);
      assert.equal(out[0].id, `r${first}`);
      assert.equal(out[out.length - 1].id, `r${first + 199}`);
      assert.equal(out.some((r) => r.toolStatus === "running"), false);
    }
  }
});

test("monotonic offsets across 1, 199, 200, 201, and 5000 missed rows never glue across a gap or leave stale running rows", () => {
  const epoch = "boot1-1";
  for (const missed of [1, 199, 200, 201, 5000]) {
    const before = eveningWithLiveTail(true, epoch);
    // Morning newest row is 208 + missed; snapshot covers the last 200 rows ending at 208 + missed + 1.
    const end = 209 + missed;
    const start = end - 200;
    const morningRows = Array.from({ length: 200 }, (_, i) => {
      const n = start + i;
      return n === 208 ? completedBash(208) : row(n);
    });
    const result = reduceTranscript(before, {
      kind: "snapshot",
      authority,
      range: itemRange(start, end),
      rows: morningRows,
      itemCursor: { epoch },
    });
    assert.equal(result.outcome, "adopted");
    const out = shown(result.state);
    assert.equal(out[out.length - 1].id, `r${end - 1}`, `missed=${missed}: newest row must stand last`);
    assert.equal(out.some((r) => r.toolStatus === "running"), false, `missed=${missed}: no stale running row`);
    if (start > 200) {
      // Disjoint from evening ranged [0, 200): must rebase cleanly to [start, end) without gluing r0..r199.
      assert.equal(out.length, 200, `missed=${missed}: disjoint jump must not glue pre-gap rows`);
      assert.equal(out[0].id, `r${start}`);
      assert.equal(transcriptBackfillCursor(result.state), S + start);
    } else {
      // Overlaps evening ranged [0, 200): contiguous from r0..r(end-1) with ZERO gaps or duplicates.
      assert.equal(out[0].id, "r0", `missed=${missed}: overlapping snapshot keeps contiguous prefix`);
      assert.equal(out.length, end, `missed=${missed}: contiguous length`);
      assert.equal(out.find((r) => r.id === "r208")?.toolStatus, "completed");
    }
  }
});

test("live tail survival: newer survives, older drops, mixed keeps only proven-newer even when wire seq was inflated by streaming chunks", () => {
  const epoch = "boot1-2";
  // Evening had snapshot [0, 200), then live rows r208 (with wire seq inflated to 99999 by streaming chunks!)
  // and r410 (genuinely newer than morning snapshot [205, 405)).
  let state = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority,
    range: itemRange(0, 200),
    rows: rowsSpan(0, 200),
    itemCursor: { epoch },
  }).state;
  // Older live row with HUGE wire seq (simulating structured_sink sequence::assign after 10k chunks),
  // but its real ItemCache exclusive end in itemCursor is S + 209.
  state = reduceTranscript(state, {
    kind: "delta",
    authority,
    range: null,
    rows: [runningBash(208, { seq: 99_999 })],
    itemCursor: { epoch, end: S + 209 },
  }).state;
  // Genuinely newer live row emitted after snapshot [215, 415) was read (ItemCache end = S + 416).
  state = reduceTranscript(state, {
    kind: "delta",
    authority,
    range: null,
    rows: [row(415, { seq: 100_005 })],
    itemCursor: { epoch, end: S + 416 },
  }).state;

  const morning = reduceTranscript(state, {
    kind: "snapshot",
    authority,
    range: itemRange(215, 415),
    rows: rowsSpan(215, 200),
    itemCursor: { epoch },
  });
  assert.equal(morning.outcome, "adopted");
  const out = shown(morning.state);
  assert.equal(out.some((r) => r.id === "r208"), false, "older live row with inflated wire seq must drop");
  assert.equal(out[out.length - 1]?.id, "r415", "proven-newer live row must survive at the tail");
  assert.equal(out.length, 201);
});

test("two snapshots in a row replace stale rows cleanly and are idempotent", () => {
  const epoch = "boot1-3";
  let state = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority,
    range: itemRange(0, 3),
    rows: [row(0), runningBash(1), row(2)],
    itemCursor: { epoch },
  }).state;
  // Second snapshot advances to [0, 4) with r1 completed and r3 added.
  state = reduceTranscript(state, {
    kind: "snapshot",
    authority,
    range: itemRange(0, 4),
    rows: [row(0), completedBash(1), row(2), row(3)],
    itemCursor: { epoch },
  }).state;
  assert.deepEqual(ids(state), ["r0", "r1", "r2", "r3"]);
  assert.equal(shown(state)[1].toolStatus, "completed");

  // Third snapshot with exact same [0, 4) drops a stale local-only row if any existed and is idempotent.
  const again = reduceTranscript(state, {
    kind: "snapshot",
    authority,
    range: itemRange(0, 4),
    rows: [row(0), completedBash(1), row(2), row(3)],
    itemCursor: { epoch },
  });
  assert.equal(again.outcome, "adopted");
  assert.deepEqual(ids(again.state), ["r0", "r1", "r2", "r3"]);
});

test("snapshot during a running turn keeps the running tool inside the snapshot and newer live deltas after it", () => {
  const epoch = "boot1-4";
  let state = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority,
    range: itemRange(0, 3),
    rows: [row(0), row(1), runningBash(2)],
    itemCursor: { epoch },
  }).state;
  // A newer live row r3 arrives right after the snapshot was read.
  state = reduceTranscript(state, {
    kind: "delta",
    authority,
    range: null,
    rows: [row(3, { content: "streaming..." })],
    itemCursor: { epoch, end: S + 4 },
  }).state;
  // Snapshot [0, 3) lands again while r2 is genuinely running inside the snapshot and r3 is newer.
  const during = reduceTranscript(state, {
    kind: "snapshot",
    authority,
    range: itemRange(0, 3),
    rows: [row(0), row(1), runningBash(2)],
    itemCursor: { epoch },
  });
  assert.equal(during.outcome, "adopted");
  assert.deepEqual(ids(during.state), ["r0", "r1", "r2", "r3"]);
  assert.equal(shown(during.state)[2].toolStatus, "running");
});

test("restart with a new counting epoch never compares old offsets or seqs and drops old running live rows", () => {
  // Before restart: epoch "boot1-1", high offsets S+500..S+700 and live row r701:running with end=S+702.
  let state = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority,
    range: itemRange(500, 700),
    rows: rowsSpan(500, 200),
    itemCursor: { epoch: "boot1-1" },
  }).state;
  state = reduceTranscript(state, {
    kind: "delta",
    authority,
    range: null,
    rows: [runningBash(701)],
    itemCursor: { epoch: "boot1-1", end: S + 702 },
  }).state;

  // After daemon restart: new counting epoch "boot2-1", renumbered 0..50 (lower numbers than 500..700!).
  const afterRestart = reduceTranscript(state, {
    kind: "snapshot",
    authority,
    range: itemRange(0, 50),
    rows: rowsSpan(1000, 50),
    itemCursor: { epoch: "boot2-1" },
  });
  assert.equal(afterRestart.outcome, "adopted");
  const out = shown(afterRestart.state);
  assert.equal(out.length, 50);
  assert.equal(out[0].id, "r1000");
  assert.equal(out[out.length - 1]?.id, "r1049");
  assert.equal(out.some((r) => r.id === "r701"), false, "old-epoch live running row must not survive restart");
  assert.equal(transcriptBackfillCursor(afterRestart.state), S);
});

test("reading older history while a contiguous overlapping snapshot arrives preserves loaded older pages and hole without jumping", () => {
  const epoch = "boot1-5";
  let state = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority,
    range: itemRange(80, 100),
    rows: rowsSpan(80, 20),
    itemCursor: { epoch },
  }).state;
  for (let end = 80; end > 0; end -= 10) {
    state = reduceTranscript(state, {
      kind: "backfill",
      authority,
      range: itemRange(end - 10, end),
      rows: rowsSpan(end - 10, 10),
    }).state;
  }
  const trimmed = trimReadingHistory(state, new Set(["r0"]), "newer", 20);
  assert.equal(transcriptHole(trimmed)?.pageEnds.length, 5);

  const grown = reduceTranscript(trimmed, {
    kind: "snapshot",
    authority,
    range: itemRange(85, 105),
    rows: rowsSpan(85, 20),
    itemCursor: { epoch },
  });
  assert.equal(grown.outcome, "adopted");
  assert.equal(transcriptHole(grown.state)?.pageEnds.length, 5, "older pages and hole stay intact while reading");
  assert.equal(shown(grown.state)[shown(grown.state).length - 1]?.id, "r104");
  assert.equal(shown(grown.state)[0].id, "r0");
});

test("a question waiting in the live tail survives when proven newer than the snapshot, and drops when older", () => {
  const epoch = "boot1-6";
  let state = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority,
    range: itemRange(0, 10),
    rows: rowsSpan(0, 10),
    itemCursor: { epoch },
  }).state;
  // Old answered/missed question at offset 11 and brand-new waiting question at offset 25.
  state = reduceTranscript(state, {
    kind: "delta",
    authority,
    range: null,
    rows: [questionRow(10)],
    itemCursor: { epoch, end: S + 11 },
  }).state;
  state = reduceTranscript(state, {
    kind: "delta",
    authority,
    range: null,
    rows: [questionRow(24)],
    itemCursor: { epoch, end: S + 25 },
  }).state;

  const snap = reduceTranscript(state, {
    kind: "snapshot",
    authority,
    range: itemRange(12, 24),
    rows: rowsSpan(12, 12),
    itemCursor: { epoch },
  });
  assert.equal(snap.outcome, "adopted");
  const out = shown(snap.state);
  assert.equal(out.some((r) => r.id === "r10"), false, "older question before snapshot drops");
  assert.equal(out[out.length - 1]?.id, "r24", "newer waiting question in live tail survives");
  assert.equal(out[out.length - 1]?.interactive?.length, 1);
});

test("Rule C: a running tool row in an older segment outside the snapshot is never painted as running", () => {
  const epoch = "boot1-7";
  // Evening loaded [0, 10) with r8 still running, then [10, 20).
  let state = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority,
    range: itemRange(10, 20),
    rows: rowsSpan(10, 10),
    itemCursor: { epoch },
  }).state;
  state = reduceTranscript(state, {
    kind: "backfill",
    authority,
    range: itemRange(0, 10),
    rows: [...rowsSpan(0, 8), runningBash(8), row(9)],
  }).state;
  assert.equal(shown(state).find((r) => r.id === "r8")?.toolStatus, "running");

  // Morning snapshot covers [15, 35) — r8 is outside the snapshot and must not stay painted as running.
  const morning = reduceTranscript(state, {
    kind: "snapshot",
    authority,
    range: itemRange(15, 35),
    rows: rowsSpan(15, 20),
    itemCursor: { epoch },
  });
  assert.equal(morning.outcome, "adopted");
  assert.equal(shown(morning.state).some((r) => r.toolStatus === "running"), false);
  // Scrolling up now backfills cleanly from the retained non-stale boundary.
  assert.ok((transcriptBackfillCursor(morning.state) ?? 0) >= S + 10);
});

test("Point 7 (byte snapshots): an older byte snapshot strictly before loaded bytes never glues across a silent gap", () => {
  const s1 = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority,
    range: { unit: "bytes", start: 1000, end: 2000 },
    rows: [row(2)],
  });
  const s2 = reduceTranscript(s1.state, {
    kind: "snapshot",
    authority,
    range: { unit: "bytes", start: 0, end: 600 },
    rows: [row(1)],
  });
  assert.equal(s2.outcome, "rejected_range");
  assert.deepEqual(transcriptRows(s2.state).map((r) => r.id), ["r2"]);
});

test("Point 7 (byte snapshots): an older contiguous byte segment holding a stale running tool outside the snapshot is dropped", () => {
  let state = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority,
    range: { unit: "bytes", start: 0, end: 500 },
    rows: [runningBash(1)],
  }).state;
  const next = reduceTranscript(state, {
    kind: "snapshot",
    authority,
    range: { unit: "bytes", start: 500, end: 1000 },
    rows: [row(2)],
  });
  assert.equal(next.outcome, "adopted");
  assert.equal(shown(next.state).some((r) => r.toolStatus === "running"), false);
  assert.deepEqual(ids(next.state), ["r2"]);
  assert.equal(transcriptBackfillCursor(next.state), 500);
});

test("shorter item snapshot removes stale local-only rows", () => {
  const epoch = "boot1-8";
  const before = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority,
    range: itemRange(0, 2),
    rows: [runningBash(0), row(1)],
    itemCursor: { epoch },
  }).state;
  const after = reduceTranscript(before, {
    kind: "snapshot",
    authority,
    range: itemRange(0, 1),
    rows: [row(1)],
    itemCursor: { epoch },
  });
  assert.equal(after.outcome, "adopted");
  assert.deepEqual(ids(after.state), ["r1"]);
});

test("empty older_lost backfill page advances the item backfill cursor cleanly", () => {
  const epoch = "boot1-9";
  const tail = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority,
    range: itemRange(200, 400),
    rows: rowsSpan(200, 200),
    itemCursor: { epoch },
  }).state;
  const gap = reduceTranscript(tail, {
    kind: "backfill",
    authority,
    range: itemRange(100, 200),
    rows: [],
  });
  assert.equal(gap.outcome, "adopted");
  assert.equal(transcriptBackfillCursor(gap.state), S + 100);
});

test("parseItemCountingCursor parses item cursors and ignores byte or malformed cursors", () => {
  assert.deepEqual(parseItemCountingCursor(JSON.stringify({ kind: "items", epoch: "b1-1" })), { epoch: "b1-1" });
  assert.deepEqual(parseItemCountingCursor(JSON.stringify({ kind: "items", epoch: "b1-1", end: S + 42 })), { epoch: "b1-1", end: S + 42 });
  assert.equal(parseItemCountingCursor(JSON.stringify({ kind: "bytes", incarnation: "inc", offset: 10 })), null);
  assert.equal(parseItemCountingCursor(JSON.stringify({ kind: "items", epoch: "" })), null);
  assert.equal(parseItemCountingCursor("not-json"), null);
  assert.equal(parseItemCountingCursor(null), null);
});
