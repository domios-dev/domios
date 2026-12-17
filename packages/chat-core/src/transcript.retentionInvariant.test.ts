import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatSend } from "./sendOrder";
import {
  createTranscriptState,
  projectTranscript,
  reduceTranscript,
  TRANSCRIPT_RETENTION_LIMIT,
  type TranscriptBatch,
  type TranscriptOrder,
  type TranscriptState,
} from "./transcript";
import type { NormalizedChatMessage } from "./types";

const authority = { sourceSessionId: "session-inv", sessionBindingNonce: "nonce-inv" };
const BASE_MS = 1_797_450_000_000;
const KINDS = ["user", "thinking", "tool_call", "assistant"] as const;
const BYTES_PER_ROW = 1_000;
const ITEMS_BASE = 2 ** 40;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function intRange(rand: () => number, min: number, max: number): number {
  return min + Math.floor(rand() * (max - min + 1));
}

function makeServerRow(
  n: number,
  extra: Partial<NormalizedChatMessage> = {},
): NormalizedChatMessage {
  const type = KINDS[n % 4];
  const base: NormalizedChatMessage = {
    id: `${type[0]}${n}`,
    type,
    content: type === "tool_call" ? "" : `row ${n}`,
    timestamp: new Date(BASE_MS + n * 1_000).toISOString(),
    sourceSessionId: authority.sourceSessionId,
    seq: n,
    ...(type === "tool_call"
      ? { toolId: `tool-${n}`, toolName: "Bash", toolStatus: "completed", toolResult: `ok ${n}`, toolPairing: "paired" }
      : {}),
    ...extra,
  };
  return base;
}

function makeSpan(from: number, to: number): NormalizedChatMessage[] {
  return Array.from({ length: Math.max(0, to - from) }, (_, index) => makeServerRow(from + index));
}

function applyBatch(state: TranscriptState, batch: TranscriptBatch): TranscriptState {
  const result = reduceTranscript(state, batch);
  assert.ok(result.outcome === "adopted" || result.outcome === "rotated", `unexpected outcome ${result.outcome}`);
  return result.state;
}

function assertSnapshotInvariant(
  state: TranscriptState,
  unit: "bytes" | "items",
  order: TranscriptOrder,
  windowRows: readonly NormalizedChatMessage[],
  expectedLastId: string,
  finishedToolIds: ReadonlySet<string>,
  context: string,
): void {
  const shown = projectTranscript(state, [], order).rows;
  assert.ok(shown.length > 0, `${context}: empty shown rows`);
  const lastShown = shown[shown.length - 1];
  assert.equal(lastShown.id, expectedLastId, `${context}: last shown row mismatch (got ${lastShown.id}, expected ${expectedLastId})`);
  const shownIds = new Set(shown.map((row) => row.id));
  for (const row of windowRows) {
    assert.ok(shownIds.has(row.id), `${context}: window row ${row.id} is hidden/evicted`);
  }
  for (const row of shown) {
    if (row.type === "tool_call" && row.toolStatus === "running" && finishedToolIds.has(row.id)) {
      assert.fail(`${context}: server-finished tool ${row.id} still shows running`);
    }
  }
  assert.ok(state.segments.reduce((sum, seg) => sum + seg.rows.length, 0) <= TRANSCRIPT_RETENTION_LIMIT * 2, `${context}: unbounded growth`);
}

test("seeded invariant: snapshots and trailing tail(200) always show the server tail, keep window rows visible, and clear finished tools", () => {
  const seeds = [11, 29, 36, 73];

  for (const unit of ["bytes", "items"] as const) {
    for (const seed of seeds) {
      const rand = mulberry32(seed + (unit === "items" ? 1000 : 0));
      let state = createTranscriptState();
      let serverEnd = intRange(rand, 600, 1200);
      const epoch = `ep-${seed}`;
      const finishedTools = new Set<string>();

      const makeRange = (startIdx: number, endIdx: number) =>
        unit === "bytes"
          ? { unit: "bytes" as const, start: startIdx * BYTES_PER_ROW, end: endIdx * BYTES_PER_ROW }
          : { unit: "items" as const, start: ITEMS_BASE + startIdx, end: ITEMS_BASE + endIdx };

      const makeItemCursor = (endIdx?: number) =>
        unit === "items"
          ? (endIdx === undefined ? { epoch } : { epoch, end: ITEMS_BASE + endIdx })
          : undefined;

      const checkBothOrders = (windowRows: readonly NormalizedChatMessage[], expectedLastId: string, phase: string) => {
        for (const order of ["source", "timestamp"] as const) {
          assertSnapshotInvariant(state, unit, order, windowRows, expectedLastId, finishedTools, `${unit}/${order}/seed=${seed}/${phase}`);
        }
      };

      const doSnapshotAndTail200 = (phase: string) => {
        const winSize = intRange(rand, 6, 16);
        const winStart = Math.max(0, serverEnd - winSize);
        const windowRows = makeSpan(winStart, serverEnd);
        const expectedLastId = windowRows[windowRows.length - 1].id;

        state = applyBatch(state, {
          kind: "snapshot",
          authority,
          range: makeRange(winStart, serverEnd),
          ...(unit === "items" ? { itemCursor: makeItemCursor() } : {}),
          rows: windowRows,
        });
        checkBothOrders(windowRows, expectedLastId, `${phase}/snap`);

        // Simulate daemon's post-chat_start ItemCache.tail(200) delivered as an unranged live delta.
        const tailStart = Math.max(0, serverEnd - 200);
        const tailRows = makeSpan(tailStart, serverEnd);
        if (unit === "items") {
          // Live items emit per row with their ItemCache end offset (while wire seq may inflate).
          for (let index = 0; index < tailRows.length; index++) {
            const idx = tailStart + index;
            state = applyBatch(state, {
              kind: "delta",
              authority,
              range: null,
              itemCursor: makeItemCursor(idx + 1),
              rows: [{ ...tailRows[index], seq: 50_000 + idx }],
            });
          }
        } else {
          state = applyBatch(state, {
            kind: "delta",
            authority,
            range: null,
            rows: tailRows,
          });
        }
        checkBothOrders(windowRows, expectedLastId, `${phase}/tail200`);
      };

      // Phase 1: several evening opens interleaved with live runs past TRANSCRIPT_RETENTION_LIMIT (440).
      const eveningOpens = intRange(rand, 1, 3);
      for (let open = 0; open < eveningOpens; open++) {
        doSnapshotAndTail200(`evening-open-${open}`);
        const liveBurst = open === 0 ? intRange(rand, 460, 520) : intRange(rand, 12, 140);
        // First 400 rows in small multi-row batches, then single-row steps across and past the 440 retention boundary.
        let remaining = liveBurst;
        while (remaining > 0) {
          const stepSize = unit === "bytes" && remaining > 90 ? 10 : remaining > 90 && unit === "items" ? 1 : 1;
          const batchStart = serverEnd;
          const batchRows: NormalizedChatMessage[] = [];
          for (let s = 0; s < stepSize; s++) {
            const idx = serverEnd++;
            batchRows.push(makeServerRow(idx, unit === "items" ? { seq: 10_000 + idx } : {}));
          }
          remaining -= stepSize;
          state = applyBatch(state, {
            kind: "delta",
            authority,
            range: null,
            ...(unit === "items" ? { itemCursor: makeItemCursor(batchStart + stepSize) } : {}),
            rows: batchRows,
          });
        }
      }

      // End the evening with a running Bash tool right before the client sleeps.
      while (serverEnd % 4 !== 2) {
        const idx = serverEnd++;
        state = applyBatch(state, {
          kind: "delta",
          authority,
          range: null,
          ...(unit === "items" ? { itemCursor: makeItemCursor(idx + 1) } : {}),
          rows: [makeServerRow(idx)],
        });
      }
      const runningIdx = serverEnd++;
      const runningTool = makeServerRow(runningIdx, {
        toolStatus: "running",
        toolResult: undefined,
        toolPairing: undefined,
        timestamp: undefined,
      });
      state = applyBatch(state, {
        kind: "delta",
        authority,
        range: null,
        ...(unit === "items" ? { itemCursor: makeItemCursor(runningIdx + 1) } : {}),
        rows: [runningTool],
      });

      // Client sleeps; on the server the running tool finishes and either a disjoint or overlapping span is written.
      finishedTools.add(runningTool.id);
      const sleepKind = seed % 3 === 0 ? "overlap" : "disjoint";
      serverEnd += sleepKind === "overlap" ? intRange(rand, 2, 5) : intRange(rand, 250, 3500);

      // Phase 2: morning wake, optional live turns, then second reconnect (disjoint or overlapping).
      doSnapshotAndTail200(`morning-wake-${sleepKind}`);

      const morningLiveCount = rand() < 0.7 ? intRange(rand, 4, 24) : 0;
      for (let step = 0; step < morningLiveCount; step++) {
        const idx = serverEnd++;
        state = applyBatch(state, {
          kind: "delta",
          authority,
          range: null,
          ...(unit === "items" ? { itemCursor: makeItemCursor(idx + 1) } : {}),
          rows: [makeServerRow(idx)],
        });
      }

      // Advance server slightly or overlap with the previous morning snapshot, then reload again.
      serverEnd += rand() < 0.5 ? intRange(rand, 0, 4) : intRange(rand, 25, 400);
      doSnapshotAndTail200("morning-reconnect-2");
    }
  }
});

test("reloads never lose genuinely newer live rows, open questions/approvals, or unechoed sends", () => {
  // 1. Overlapping bytes reload keeps a concurrent live row, an open approval, and an unechoed optimistic send.
  const win1 = makeSpan(100, 110);
  let state = applyBatch(createTranscriptState(), {
    kind: "snapshot",
    authority,
    range: { unit: "bytes", start: 100 * BYTES_PER_ROW, end: 110 * BYTES_PER_ROW },
    rows: win1,
  });
  const liveAfterWin1 = makeServerRow(110);
  const openApproval: NormalizedChatMessage = {
    id: "approval-open-1",
    type: "system",
    systemSubtype: "approval",
    content: "Allow Bash command?",
    interactive: [{ type: "question", id: "q-1", prompt: "Allow?", options: [{ label: "Allow", value: "allow" }] }],
  };
  state = applyBatch(state, { kind: "delta", authority, range: null, rows: [liveAfterWin1, openApproval] });

  // Overlapping reload covers 105..110; openApproval arrived after 110 and must stay.
  state = applyBatch(state, {
    kind: "snapshot",
    authority,
    range: { unit: "bytes", start: 105 * BYTES_PER_ROW, end: 111 * BYTES_PER_ROW },
    rows: makeSpan(105, 111),
  });
  const unsent: ChatSend = {
    id: "local-unsent-1",
    content: "follow up while reconnecting",
    sentAtMs: BASE_MS + 200_000,
    flowAtMs: BASE_MS + 200_000,
    held: true,
  };
  const projected = projectTranscript(state, [unsent], "source").rows;
  assert.ok(projected.some((row) => row.id === "approval-open-1"), "open approval must survive reload");
  assert.equal(projected[projected.length - 1].id, "local-unsent-1", "unechoed send must remain visible at tail");

  // 2. Disjoint bytes reload where a live turn arrived AFTER the new snapshot's last row (anchored via live user twin)
  //    keeps the genuinely newer live rows and pending live events replayed after the snapshot.
  const uUuid = "00000000-0000-4000-8000-000000000500";
  let disjointState = applyBatch(createTranscriptState(), {
    kind: "snapshot",
    authority,
    range: { unit: "bytes", start: 10 * BYTES_PER_ROW, end: 20 * BYTES_PER_ROW },
    rows: makeSpan(10, 20),
  });
  // Old evening row + live row matching the new snapshot's user uuid + genuinely newer live reply after it.
  disjointState = applyBatch(disjointState, {
    kind: "delta",
    authority,
    range: null,
    rows: [
      makeServerRow(22, { toolStatus: "running", toolResult: undefined, toolPairing: undefined }),
      { id: "send-500", runtimeSourceItemId: uUuid, type: "user", content: "morning prompt", seq: 500 },
      { id: "msg_500:text:0", type: "assistant", content: "live reply ahead of disk", seq: 501 },
    ],
  });
  disjointState = applyBatch(disjointState, {
    kind: "snapshot",
    authority,
    range: { unit: "bytes", start: 495 * BYTES_PER_ROW, end: 501 * BYTES_PER_ROW },
    rows: [
      ...makeSpan(495, 500),
      { id: uUuid, runtimeSourceItemId: uUuid, type: "user", content: "morning prompt", timestamp: new Date(BASE_MS + 500_000).toISOString(), seq: 6 },
    ],
  });
  const afterDisjoint = projectTranscript(disjointState, [unsent], "source").rows;
  assert.equal(afterDisjoint.some((row) => row.id === "t22"), false, "old evening running tool must be dropped");
  assert.ok(afterDisjoint.some((row) => row.id === "msg_500:text:0"), "live reply proven newer than snapshot user twin must survive");
  assert.equal(afterDisjoint[afterDisjoint.length - 1].id, "local-unsent-1", "unechoed send must survive disjoint reload");

  // 3. Pending live event replayed immediately after a disjoint snapshot (including open question) stays visible.
  const afterPending = applyBatch(disjointState, {
    kind: "delta",
    authority,
    range: null,
    rows: [openApproval],
  });
  const shownWithPending = projectTranscript(afterPending, [], "source").rows;
  assert.equal(shownWithPending[shownWithPending.length - 1].id, "approval-open-1");
});

test("backfill overlap, unshared non-zero bytes snapshot, and overlapping tail(200) keep newest rows at tail", () => {
  // 1. Evening backfill overlaps tail(200) in live segment, followed by a running evening tool and morning disjoint jump:
  //    discarded evening backfill IDs must never anchor trailingAfterCovered to rescue stale evening rows.
  let state = applyBatch(createTranscriptState(), {
    kind: "snapshot",
    authority,
    range: { unit: "bytes", start: 988 * BYTES_PER_ROW, end: 1000 * BYTES_PER_ROW },
    rows: makeSpan(988, 1000),
  });
  state = applyBatch(state, { kind: "delta", authority, range: null, rows: makeSpan(800, 1000) });
  state = applyBatch(state, {
    kind: "backfill",
    authority,
    range: { unit: "bytes", start: 970 * BYTES_PER_ROW, end: 988 * BYTES_PER_ROW },
    rows: makeSpan(970, 988),
  });
  state = applyBatch(state, {
    kind: "delta",
    authority,
    range: null,
    rows: [makeServerRow(1002, { toolStatus: "running", toolResult: undefined, toolPairing: undefined, timestamp: undefined })],
  });
  state = applyBatch(state, {
    kind: "snapshot",
    authority,
    range: { unit: "bytes", start: 5000 * BYTES_PER_ROW, end: 5007 * BYTES_PER_ROW },
    rows: makeSpan(5000, 5007),
  });
  for (const order of ["source", "timestamp"] as const) {
    const shown = projectTranscript(state, [], order).rows;
    assert.equal(shown[shown.length - 1].id, "t5006");
    assert.equal(shown.some((row) => row.id === "t1002"), false);
  }

  // 2. Unshared non-zero bytes snapshot over cold unranged live rows drops the unrelated older live rows.
  let cold = applyBatch(createTranscriptState(), {
    kind: "delta",
    authority,
    range: null,
    rows: [
      ...makeSpan(100, 120),
      makeServerRow(122, { toolStatus: "running", toolResult: undefined, toolPairing: undefined, timestamp: undefined }),
    ],
  });
  cold = applyBatch(cold, {
    kind: "snapshot",
    authority,
    range: { unit: "bytes", start: 5000 * BYTES_PER_ROW, end: 5007 * BYTES_PER_ROW },
    rows: makeSpan(5000, 5007),
  });
  assert.deepEqual(
    projectTranscript(cold, [], "source").rows.map((row) => row.id),
    makeSpan(5000, 5007).map((row) => row.id),
  );

  // 3. Overlapping snapshot [5003, 5019) while 5019 is already in live tail, followed by tail(200) [4820, 5020):
  //    5019 must stay at the very end and never get pulled above 5003..5018.
  let overlap = applyBatch(createTranscriptState(), {
    kind: "snapshot",
    authority,
    range: { unit: "bytes", start: 5000 * BYTES_PER_ROW, end: 5007 * BYTES_PER_ROW },
    rows: makeSpan(5000, 5007),
  });
  overlap = applyBatch(overlap, { kind: "delta", authority, range: null, rows: makeSpan(4807, 5007) });
  for (let i = 5007; i < 5020; i++) {
    overlap = applyBatch(overlap, { kind: "delta", authority, range: null, rows: [makeServerRow(i)] });
  }
  overlap = applyBatch(overlap, {
    kind: "snapshot",
    authority,
    range: { unit: "bytes", start: 5003 * BYTES_PER_ROW, end: 5019 * BYTES_PER_ROW },
    rows: makeSpan(5003, 5019),
  });
  overlap = applyBatch(overlap, { kind: "delta", authority, range: null, rows: makeSpan(4820, 5020) });
  for (const order of ["source", "timestamp"] as const) {
    const shown = projectTranscript(overlap, [], order).rows;
    assert.equal(shown[shown.length - 1].id, "a5019");
    for (const row of makeSpan(5003, 5019)) {
      assert.ok(shown.some((entry) => entry.id === row.id), `missing ${row.id} in ${order}`);
    }
  }
});
