import assert from "node:assert/strict";
import { test } from "node:test";
import type { HostTranscriptChange, HostTranscriptOlder, HostTranscriptPage, HostTranscriptRow } from "./hostTranscript";
import {
  beginHostAttach,
  createHostList,
  HOST_LOADED_ROW_LIMIT,
  receiveHostChange,
  receiveHostPage,
  resolveHostRowTarget,
} from "./hostTranscriptModel";
import { HostTranscriptReader, HostTranscriptUnavailableError, type HostTranscriptNotifier, type HostTranscriptPort } from "./hostTranscriptReader";
import { liveRowHash, liveRowHashHex, type LiveRowAppend } from "./liveRowAppend";
import { reduceToolEvents } from "./toolEvents";
import type { NormalizedChatMessage } from "./types";

const EPOCH = "epoch-1";

function row(id: string, seq: number, content = id, extra: Partial<Omit<HostTranscriptRow, "id" | "seq" | "content">> = {}): HostTranscriptRow {
  return { id, seq, type: "assistant", content, ...extra };
}

function page(
  rows: HostTranscriptRow[],
  revision = 1,
  options: { epoch?: string; start?: number; end?: number; older?: HostTranscriptOlder } = {},
): HostTranscriptPage {
  return {
    epoch: options.epoch ?? EPOCH,
    revision,
    rows,
    start: options.start ?? 0,
    end: options.end ?? rows.length,
    older: options.older ?? "complete",
  };
}

function change(
  revision: number,
  options: { epoch?: string; upserts?: HostTranscriptRow[]; removals?: string[]; appends?: LiveRowAppend[] } = {},
): HostTranscriptChange {
  return {
    epoch: options.epoch ?? EPOCH,
    revision,
    upserts: options.upserts ?? [],
    removals: options.removals ?? [],
    appends: options.appends ?? [],
  };
}

function appendOf(id: string, seq: number, base: string, text: string, field: LiveRowAppend["field"] = "content"): LiveRowAppend {
  return { id, seq, field, base_len: base.length, base_hash: liveRowHashHex(liveRowHash(base)), append: text };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => { resolve = next; });
  return { promise, resolve };
}

const unavailableAround: HostTranscriptPort["around"] = async () => ({ kind: "unavailable", reason: "not_found" });

test("multi-page backward paging reaches row zero with no duplicates or gaps while live streaming and appends continue at the tail", async () => {
  const history = Array.from({ length: 600 }, (_, seq) => row(`row-${seq}`, seq, `msg-${seq}`, { type: seq % 2 === 0 ? "user" : "assistant" }));
  let emit!: (event: HostTranscriptChange) => void;
  let revision = 1;
  const port: HostTranscriptPort = {
    around: unavailableAround,
    async subscribe(changed) { emit = changed; return () => {}; },
    async page() {
      return { kind: "page", page: page(history.slice(450, 600), revision, { start: 450, end: 600, older: "available" }) };
    },
    async backfill(before, epoch) {
      assert.equal(epoch, EPOCH);
      const start = Math.max(0, before - 150);
      return page(history.slice(start, before), revision, { start, end: before, older: start === 0 ? "complete" : "available" });
    },
    async newer() { return page([], revision); },
  };
  const reader = new HostTranscriptReader(port);
  try {
    await reader.attach();
    assert.equal(reader.snapshot().rows.length, 150);
    assert.equal(reader.snapshot().older, "available");

    emit(change(++revision, { upserts: [row("row-600", 600, "live-user", { type: "user" }), row("row-601", 601, "Hel")] }));
    emit(change(++revision, { appends: [appendOf("row-601", 601, "Hel", "lo 雪🙂")] }));
    await reader.older();
    assert.equal(reader.snapshot().start, 300);

    emit(change(++revision, { upserts: [row("row-602", 602, "live-tail")] }));
    await reader.older();
    assert.equal(reader.snapshot().start, 150);

    await reader.older();
    const final = reader.snapshot();
    assert.equal(final.older, "complete");
    assert.equal(final.start, 0);
    assert.equal(final.rows.length, 603);
    assert.deepEqual(final.rows.map((item) => item.seq), Array.from({ length: 603 }, (_, index) => index));
    assert.equal(new Set(final.rows.map((item) => item.id)).size, 603);
    assert.equal(final.rows[601].content, "Hello 雪🙂");
    assert.equal(final.rows[602].content, "live-tail");
  } finally {
    reader.close();
  }
});

test("tool_result and content appends match full-row upserts across sustained UTF-16 streaming bursts without rebuilding row index", () => {
  const initialRows = [
    ...Array.from({ length: 478 }, (_, seq) => row(`r-${seq}`, seq)),
    row("tool-478", 478, "", { type: "tool_call", toolId: "tool-478", toolName: "Bash", toolStatus: "running", toolResult: "" }),
    row("stream-479", 479, ""),
  ];
  const initialPage = page(initialRows, 1, { start: 0, end: initialRows.length, older: "complete" });
  const init = () => {
    const attaching = beginHostAttach(createHostList());
    return receiveHostPage(attaching, attaching.generation, initialPage);
  };
  let appended = init();
  let full = init();
  const stableIndex = appended.index;

  let text = "";
  let toolOutput = "";
  let revision = 1;
  for (let step = 0; step < 40; step++) {
    const piece = step % 3 === 0 ? `chunk-${step} 雪🙂\n` : `line-${step}\n`;
    if (step % 2 === 0) {
      const nextText = text + piece;
      appended = receiveHostChange(appended, change(++revision, { appends: [appendOf("stream-479", 479, text, piece, "content")] }));
      full = receiveHostChange(full, change(revision, { upserts: [row("stream-479", 479, nextText)] }));
      text = nextText;
    } else {
      const nextOutput = toolOutput + piece;
      appended = receiveHostChange(appended, change(++revision, { appends: [appendOf("tool-478", 478, toolOutput, piece, "tool_result")] }));
      full = receiveHostChange(full, change(revision, {
        upserts: [row("tool-478", 478, "", { type: "tool_call", toolId: "tool-478", toolName: "Bash", toolStatus: "running", toolResult: nextOutput })],
      }));
      toolOutput = nextOutput;
    }
    assert.equal(appended.index, stableIndex, "non-structural appends preserve row index");
  }

  assert.deepEqual(appended.rows, full.rows);
  assert.equal(appended.rows[478].toolResult, toolOutput);
  assert.equal(appended.rows[479].content, text);
  assert.equal(receiveHostChange(appended, change(revision, { appends: [appendOf("stream-479", 479, text, "dup")] })), appended);
});

test("tool call running/completed/interrupted lifecycle, cross-page call+result pairing, and epoch restart dropping stale running tools", async () => {
  const toolStatuses = (rows: readonly HostTranscriptRow[]) =>
    reduceToolEvents(rows as readonly NormalizedChatMessage[])
      .flatMap((item) => item.kind === "tool" ? (item.event.commandBatch ?? [item.event]) : [])
      .map((event) => ({ id: event.toolId ?? event.id, status: event.status }));

  const call = (fields: Partial<HostTranscriptRow>): HostTranscriptRow =>
    row("call-1", 1, "", { type: "tool_call", toolId: "call-1", toolKind: "command", toolName: "Bash", ...fields });
  const openStored = call({ runtimeSourceItemId: "call-1", toolStatus: "completed", timestamp: "2026-12-14T11:00:00.000Z" });
  const running = call({ toolStatus: "running", toolStartedAtMs: 5 });
  const finished = call({ toolStatus: "completed", toolResult: "ok", toolError: false, toolPairing: "paired", toolCompletedAtMs: 10 });
  const interrupted = call({ toolStatus: "interrupted", toolInterrupted: true, toolError: false });

  let state = beginHostAttach(createHostList());
  state = receiveHostPage(state, state.generation, page([openStored], 1));
  assert.deepEqual(toolStatuses(state.rows), [{ id: "call-1", status: "unresolved" }], "stored call without result never reads as done");

  state = receiveHostChange(state, change(2, { upserts: [running] }));
  assert.deepEqual(toolStatuses(state.rows), [{ id: "call-1", status: "pending" }]);

  state = receiveHostChange(state, change(3, { upserts: [finished] }));
  assert.deepEqual(toolStatuses(state.rows), [{ id: "call-1", status: "success" }]);
  state = receiveHostChange(state, change(2, { upserts: [running] }));
  assert.deepEqual(toolStatuses(state.rows), [{ id: "call-1", status: "success" }], "stale running revision never reopens completed tool");

  let interruptedState = beginHostAttach(createHostList());
  interruptedState = receiveHostPage(interruptedState, interruptedState.generation, page([running], 1));
  interruptedState = receiveHostChange(interruptedState, change(2, { upserts: [interrupted] }));
  assert.deepEqual(toolStatuses(interruptedState.rows), [{ id: "call-1", status: "interrupted" }]);
  assert.equal(receiveHostChange(interruptedState, change(1, { upserts: [running] })), interruptedState);

  // Cross-page pairing: result is on tail page, call arrives later via backfill without disturbing surrounding rows.
  let emit!: (event: HostTranscriptChange) => void;
  let starts = 0;
  const tailRows: HostTranscriptRow[] = [
    row("mid-text", 40, "between"),
    row("old-call:result", 50, "", {
      type: "tool_result", toolId: "old-call", toolResult: "done", toolError: false, toolStatus: "completed", toolPairing: "paired",
    }),
    row("live-running", 60, "", { type: "tool_call", toolId: "live-running", toolKind: "command", toolName: "Bash", toolStatus: "running", toolStartedAtMs: 99 }),
  ];
  const olderCallPage: HostTranscriptRow[] = [
    row("first-ask", 5, "ask", { type: "user" }),
    row("old-call", 10, "", { type: "tool_call", toolId: "old-call", toolKind: "command", toolName: "Bash", toolStatus: "completed", runtimeSourceItemId: "old-call" }),
  ];
  const port: HostTranscriptPort = {
    around: unavailableAround,
    async subscribe(changed) { emit = changed; return () => {}; },
    async page() {
      starts++;
      if (starts === 1) return { kind: "page", page: page(tailRows, 1, { start: 40, end: 61, older: "available" }) };
      return { kind: "page", page: page([row("fresh-after-restart", 0, "new epoch")], 0, { epoch: "epoch-2", start: 0, end: 1, older: "complete" }) };
    },
    async backfill() { return page(olderCallPage, 1, { start: 0, end: 40, older: "complete" }); },
    async newer() { return page([], 1); },
  };
  const reader = new HostTranscriptReader(port);
  try {
    await reader.attach();
    await reader.older();
    assert.deepEqual(reader.snapshot().rows.map((item) => item.id), ["first-ask", "old-call", "mid-text", "old-call:result", "live-running"]);
    assert.deepEqual(toolStatuses(reader.snapshot().rows), [
      { id: "old-call", status: "success" },
      { id: "live-running", status: "pending" },
    ]);

    const replaced = deferred<void>();
    reader.subscribe(() => { if (reader.snapshot().epoch === "epoch-2" && reader.snapshot().phase === "attached") replaced.resolve(); });
    emit(change(0, { epoch: "epoch-2", upserts: [row("fresh-after-restart", 0, "new epoch")] }));
    await replaced.promise;
    assert.deepEqual(reader.snapshot().rows.map((item) => item.id), ["fresh-after-restart"]);
    assert.deepEqual(toolStatuses(reader.snapshot().rows), [], "epoch restart drops old-epoch running tools");
  } finally {
    reader.close();
  }
});

test("fork/epoch replacement swaps inherited history atomically and rejects stale old-epoch backfills and changes", async () => {
  let emit!: (event: HostTranscriptChange) => void;
  const staleBackfill = deferred<HostTranscriptPage>();
  const materializedReady = deferred<void>();
  let starts = 0;
  const inheritedRows: HostTranscriptRow[] = [
    row("inh-0", 0, "parent prompt", { type: "user", inheritedFromSessionId: "parent" }),
    row("inh-1", 1, "parent answer", { inheritedFromSessionId: "parent" }),
    row("fork-own-2", 2, "fork prompt", { type: "user" }),
  ];
  const materializedRows: HostTranscriptRow[] = [
    row("mat-0", 0, "parent prompt", { type: "user" }),
    row("mat-1", 1, "parent answer"),
    row("mat-2", 2, "fork prompt", { type: "user" }),
    row("mat-3", 3, "fork answer"),
  ];
  const port: HostTranscriptPort = {
    around: unavailableAround,
    async subscribe(changed) { emit = changed; return () => {}; },
    async page() {
      starts++;
      if (starts === 1) return { kind: "page", page: page(inheritedRows, 1, { epoch: "epoch-inherited", start: 10, end: 13, older: "available" }) };
      return { kind: "page", page: page(materializedRows, 1, { epoch: "epoch-materialized", start: 0, end: 4, older: "complete" }) };
    },
    async backfill() { return staleBackfill.promise; },
    async newer() { return page([], 1); },
  };
  const reader = new HostTranscriptReader(port);
  reader.subscribe(() => {
    if (reader.snapshot().epoch === "epoch-materialized" && reader.snapshot().phase === "attached") materializedReady.resolve();
  });
  try {
    await reader.attach();
    assert.deepEqual(reader.snapshot().rows.map((item) => item.id), ["inh-0", "inh-1", "fork-own-2"]);
    const pendingOlder = reader.older();
    emit(change(1, { epoch: "epoch-materialized", upserts: [row("mat-3", 3, "fork answer")] }));
    await materializedReady.promise;

    staleBackfill.resolve(page([row("stale-inh", 0, "leaked")], 1, { epoch: "epoch-inherited", start: 0, end: 10, older: "complete" }));
    await pendingOlder;
    emit(change(2, { epoch: "epoch-inherited", upserts: [row("stale-live", 99)] }));

    assert.equal(reader.snapshot().epoch, "epoch-materialized");
    assert.deepEqual(reader.snapshot().rows.map((item) => item.id), ["mat-0", "mat-1", "mat-2", "mat-3"]);
    assert.equal(resolveHostRowTarget(reader.snapshot(), { epoch: "epoch-inherited", id: "inh-0" }), "gone");
  } finally {
    staleBackfill.resolve(page([], 1, { epoch: "epoch-inherited" }));
    reader.close();
  }
});

test("empty history pages, refused reads with retry, host-declared lost history, and epoch_changed recovery", async () => {
  let backfillAttempt = 0;
  const port: HostTranscriptPort = {
    around: unavailableAround,
    async subscribe() { return () => {}; },
    async page() {
      return { kind: "page", page: page([row("tail-300", 300), row("tail-301", 301)], 1, { start: 300, end: 302, older: "available" }) };
    },
    async backfill(before) {
      backfillAttempt++;
      if (backfillAttempt === 1) {
        assert.equal(before, 300);
        return page([], 1, { start: 200, end: 300, older: "available" });
      }
      if (backfillAttempt === 2) {
        assert.equal(before, 200);
        throw new Error("transient network error");
      }
      if (backfillAttempt === 3) {
        assert.equal(before, 200);
        return page([row("mid-150", 150)], 1, { start: 100, end: 200, older: "available" });
      }
      if (backfillAttempt === 4) throw new HostTranscriptUnavailableError("history_unavailable");
      assert.equal(before, 100);
      return page([row("old-50", 50)], 1, { start: 50, end: 100, older: "lost" });
    },
    async newer() { return page([], 1); },
  };
  const reader = new HostTranscriptReader(port);
  try {
    await reader.attach();
    await reader.older();
    assert.equal(reader.snapshot().start, 200);
    assert.equal(reader.snapshot().older, "available");
    assert.deepEqual(reader.snapshot().rows.map((item) => item.id), ["tail-300", "tail-301"]);

    await assert.rejects(reader.older(), /transient network error/);
    assert.equal(reader.snapshot().backfills.size, 0);
    assert.deepEqual(reader.snapshot().rows.map((item) => item.id), ["tail-300", "tail-301"]);

    await reader.older();
    assert.equal(reader.snapshot().start, 100);
    assert.deepEqual(reader.snapshot().rows.map((item) => item.id), ["mid-150", "tail-300", "tail-301"]);

    await reader.older();
    assert.equal(backfillAttempt, 4);
    assert.equal(reader.snapshot().older, "available");
    assert.equal(reader.snapshot().backfills.size, 0);
    assert.deepEqual(reader.snapshot().rows.map((item) => item.id), ["mid-150", "tail-300", "tail-301"]);

    await reader.older();
    assert.equal(backfillAttempt, 5);
    assert.equal(reader.snapshot().older, "lost");
    assert.deepEqual(reader.snapshot().rows.map((item) => item.id), ["old-50", "mid-150", "tail-300", "tail-301"]);
    await reader.older();
    assert.equal(backfillAttempt, 5);
  } finally {
    reader.close();
  }

  let starts = 0;
  const rotatedReader = new HostTranscriptReader({
    around: unavailableAround,
    async subscribe() { return () => {}; },
    async page() {
      starts++;
      if (starts === 1) return { kind: "page", page: page([row("old-row", 10)], 1, { epoch: "epoch-A", start: 10, end: 11, older: "available" }) };
      return { kind: "page", page: page([row("new-row", 0)], 1, { epoch: "epoch-B", start: 0, end: 1, older: "complete" }) };
    },
    async backfill() { throw new HostTranscriptUnavailableError("epoch_changed"); },
    async newer() { return page([], 1); },
  });
  try {
    await rotatedReader.attach();
    await rotatedReader.older();
    assert.equal(starts, 2);
    assert.equal(rotatedReader.snapshot().epoch, "epoch-B");
    assert.deepEqual(rotatedReader.snapshot().rows.map((item) => item.id), ["new-row"]);
  } finally {
    rotatedReader.close();
  }
});

for (const arrival of ["changes-first", "page-first"] as const) for (const boundary of ["complete-page", "empty-complete", "unchanged-complete"] as const) {
  test(`archived history ends at its canonical boundary with opaque cursors: ${arrival}, ${boundary}`, async () => {
    const firstSeq = -(2 ** 40) - 41;
    const history = Array.from({ length: 41 }, (_, index) => row(`archived-${index}`, firstSeq + index));
    const tail = Array.from({ length: 4 }, (_, index) => row(`current-${index}`, index));
    const archivedStart = Number.MAX_SAFE_INTEGER + firstSeq;
    let emit!: (value: HostTranscriptChange) => void;
    let reads = 0, starts = 0;
    const publishHistory = () => history.forEach((value, index) => emit(change(11 + index, { upserts: [value] })));
    const reader = new HostTranscriptReader({
      async subscribe(receive) { emit = receive; return () => {}; },
      async page() {
        starts++;
        return { kind: "page", page: page(tail, 10, { start: 0, end: 4, older: "available" }) };
      },
      async backfill(_before, epoch, _signal, beforeId) {
        reads++;
        assert.equal(epoch, EPOCH);
        if (reads === 1) {
          assert.equal(beforeId, tail[0].id);
          if (arrival === "changes-first") publishHistory();
          return page(history, 51, { start: archivedStart, end: archivedStart + history.length,
            older: boundary === "complete-page" ? "complete" : "available" });
        }
        assert.equal(reads, 2);
        assert.equal(beforeId, history[0].id);
        return page(boundary === "empty-complete" ? [] : history, 51,
          { start: archivedStart, end: boundary === "empty-complete" ? archivedStart : archivedStart + history.length, older: "complete" });
      },
      async newer() { throw new Error("unexpected forward read"); },
      around: unavailableAround,
    });
    try {
      await reader.attach();
      await reader.older();
      if (arrival === "page-first") publishHistory();
      const expected = [...history, ...tail];
      assert.equal(reader.latest().revision, 51);
      assert.deepEqual(reader.snapshot().rows.map(value => [value.id, value.seq]), expected.map(value => [value.id, value.seq]));
      if (boundary !== "complete-page") {
        assert.equal(reader.snapshot().older, "available");
        await reader.older();
      }
      assert.equal(reader.snapshot().older, "complete");
      assert.equal(reader.snapshot().phase, "attached");
      assert.equal(reader.snapshot().backfills.size, 0);
      assert.deepEqual(reader.snapshot().rows.map(value => [value.id, value.seq]), expected.map(value => [value.id, value.seq]));
      await reader.older();
      assert.equal(reads, boundary === "complete-page" ? 1 : 2);
      emit(change(52, { upserts: [{ ...tail[3], content: "amended after replay" }] }));
      assert.equal(reader.latest().revision, 52);
      assert.equal(reader.snapshot().revision, 52);
      assert.equal(reader.snapshot().phase, "attached");
      assert.equal(reader.snapshot().older, "complete");
      assert.deepEqual(reader.snapshot().rows.map(value => [value.id, value.seq]), expected.map(value => [value.id, value.seq]));
      assert.equal(starts, 1);
    } finally { reader.close(); }
  });
}

test("long live session evicts beyond HOST_LOADED_ROW_LIMIT, walks back to row zero within bounded memory, and returns to the live tail", async () => {
  const total = 1200;
  const all = Array.from({ length: total }, (_, seq) => row(`row-${seq}`, seq, `turn-${seq}`, { type: seq % 2 === 0 ? "user" : "assistant" }));
  let emit!: (event: HostTranscriptChange) => void;
  let revision = 1;
  let attachedCount = 100;
  const port: HostTranscriptPort = {
    around: unavailableAround,
    async subscribe(changed) { emit = changed; return () => {}; },
    async page() {
      const sliceStart = Math.max(0, attachedCount - HOST_LOADED_ROW_LIMIT);
      return {
        kind: "page",
        page: page(all.slice(sliceStart, attachedCount), revision, {
          start: sliceStart,
          end: attachedCount,
          older: sliceStart === 0 ? "complete" : "available",
        }),
      };
    },
    async backfill(before, epoch, _signal, beforeId) {
      assert.equal(epoch, EPOCH);
      const end = beforeId ? all.findIndex((item) => item.id === beforeId) : before;
      const start = Math.max(0, end - 150);
      return page(all.slice(start, end), revision, { start, end, older: start === 0 ? "complete" : "available" });
    },
    async newer(afterId, epoch) {
      assert.equal(epoch, EPOCH);
      const start = all.findIndex((item) => item.id === afterId) + 1;
      const end = Math.min(all.length, start + 150);
      return page(all.slice(start, end), revision, { start, end, older: "available" });
    },
  };
  const reader = new HostTranscriptReader(port);
  try {
    await reader.attach();
    assert.equal(reader.snapshot().rows.length, 100);
    assert.equal(reader.snapshot().older, "complete");

    for (let cursor = 100; cursor < total; cursor += 25) {
      attachedCount = cursor + 25;
      emit(change(++revision, { upserts: all.slice(cursor, cursor + 25) }));
      assert.ok(reader.snapshot().rows.length <= HOST_LOADED_ROW_LIMIT);
    }
    assert.equal(reader.snapshot().rows.length, HOST_LOADED_ROW_LIMIT);
    assert.equal(reader.snapshot().rows[reader.snapshot().rows.length - 1].id, `row-${total - 1}`);
    assert.equal(reader.snapshot().older, "available");
    assert.ok(reader.snapshot().beforeId);
    assert.equal(reader.snapshot().afterId, null);

    const visitedUp = new Set(reader.snapshot().rows.map((item) => item.id));
    let upSteps = 0;
    while (reader.snapshot().older === "available" && upSteps < 20) {
      upSteps++;
      const top = reader.snapshot().rows[0];
      await reader.focus(top.id, reader.snapshot().rows[Math.min(10, reader.snapshot().rows.length - 1)].id, false);
      await reader.older();
      const shown = reader.snapshot().rows;
      assert.ok(shown.length <= HOST_LOADED_ROW_LIMIT);
      for (let i = 1; i < shown.length; i++) assert.ok(shown[i].seq > shown[i - 1].seq);
      for (const item of shown) visitedUp.add(item.id);
    }
    assert.equal(reader.snapshot().older, "complete");
    assert.equal(reader.snapshot().rows[0].id, "row-0");
    assert.equal(visitedUp.size, total);
    assert.ok(reader.snapshot().afterId, "walking to row 0 evicted newer tail rows");

    let downSteps = 0;
    while (reader.snapshot().afterId != null && downSteps < 20) {
      downSteps++;
      const shown = reader.snapshot().rows;
      await reader.focus(shown[Math.max(0, shown.length - 10)].id, shown[shown.length - 1].id, false);
      await reader.newer();
      assert.ok(reader.snapshot().rows.length <= HOST_LOADED_ROW_LIMIT);
    }
    assert.equal(reader.snapshot().afterId, null);
    assert.equal(reader.snapshot().rows[reader.snapshot().rows.length - 1].id, `row-${total - 1}`);
  } finally {
    reader.close();
  }
});

test("equal-text distinct-ID rows and interleaved stop/compaction/routed rows keep exact host seq across live growth, backfill, and reload despite skewed timestamps", async () => {
  const olderRows: HostTranscriptRow[] = [
    row("dup-old-1", 0, "same text", { type: "user", timestamp: "2026-12-30T12:00:00.000Z" }),
    row("dup-old-2", 1, "same text", { type: "user", timestamp: "2026-12-30T09:00:00.000Z" }),
    row("compact-divider", 2, "Compacted conversation", { type: "system", systemSubtype: "compaction" }),
  ];
  const tailRows: HostTranscriptRow[] = [
    row("ask-1", 3, "same text", { type: "user", timestamp: "2026-12-30T14:00:00.000Z" }),
    row("stop-line", 4, "opaque stop", { type: "system", systemSubtype: "recovery_stopped", timestamp: "2026-12-30T08:00:00.000Z" }),
    row("tool-before", 5, "", { type: "tool_call", toolId: "tb", toolName: "Read", toolStatus: "completed", timestamp: "2026-12-30T10:00:00.000Z" }),
    row("routed-mid", 6, "mid-turn relay", { type: "user", inboundKind: "tab", timestamp: "2026-12-30T23:59:59.000Z" }),
    row("tool-after", 7, "", { type: "tool_call", toolId: "ta", toolName: "Bash", toolStatus: "completed", timestamp: "2026-12-30T10:00:01.000Z" }),
    row("reply-1", 8, "initial"),
  ];
  let emit!: (event: HostTranscriptChange) => void;
  let revision = 1;
  let fullOnNextAttach = false;
  const currentAll = [...olderRows, ...tailRows];
  const port: HostTranscriptPort = {
    around: unavailableAround,
    async subscribe(changed) { emit = changed; return () => {}; },
    async page() {
      if (fullOnNextAttach) return { kind: "page", page: page(currentAll, revision, { start: 0, end: currentAll.length, older: "complete" }) };
      return { kind: "page", page: page(tailRows, revision, { start: 3, end: 9, older: "available" }) };
    },
    async backfill() { return page(olderRows, revision, { start: 0, end: 3, older: "complete" }); },
    async newer() { return page([], revision); },
  };
  const reader = new HostTranscriptReader(port);
  try {
    await reader.attach();
    const grown = row("reply-1", 8, "initial + grown", { timestamp: "2026-12-30T07:00:00.000Z" });
    const later = row("ask-2", 9, "same text", { type: "user", timestamp: "2026-12-30T06:00:00.000Z" });
    currentAll[8] = grown;
    currentAll.push(later);
    emit(change(++revision, { upserts: [grown, later] }));
    await reader.older();
    const expectedIds = [
      "dup-old-1", "dup-old-2", "compact-divider",
      "ask-1", "stop-line", "tool-before", "routed-mid", "tool-after", "reply-1", "ask-2",
    ];
    assert.deepEqual(reader.snapshot().rows.map((item) => item.id), expectedIds);
    assert.equal(reader.snapshot().rows.filter((item) => item.content === "same text").length, 4);

    fullOnNextAttach = true;
    await reader.tail();
    assert.deepEqual(reader.snapshot().rows.map((item) => item.id), expectedIds);
    assert.equal(reader.snapshot().rows[8].content, "initial + grown");
  } finally {
    reader.close();
  }
});

test("deferUnmatchedInput paces a new unmatched user row via enqueueNextFrame and flushes immediately on match, existing edit, or non-paceable change", async () => {
  let emit!: (event: HostTranscriptChange) => void;
  let queued: (() => void) | null = null;
  let proseEnqueues = 0;
  let nextFrameEnqueues = 0;
  let immediates = 0;
  const notifier: HostTranscriptNotifier = {
    enqueue(deliver) { proseEnqueues++; queued = deliver; },
    enqueueNextFrame(deliver) { nextFrameEnqueues++; queued = deliver; },
    immediate(deliver) { immediates++; queued = null; deliver(); },
    flush() { const run = queued; queued = null; run?.(); },
    dispose() { queued = null; },
  };
  let defer = true;
  const port: HostTranscriptPort = {
    around: unavailableAround,
    async subscribe(changed) { emit = changed; return () => {}; },
    async page() { return { kind: "page", page: page([row("seed", 0, "seed")], 1, { start: 0, end: 1 }) }; },
    async backfill() { return page([], 1); },
    async newer() { return page([], 1); },
  };
  const reader = new HostTranscriptReader(port, undefined, { notifier, deferUnmatchedInput: () => defer });
  try {
    await reader.attach();
    const immAfterAttach = immediates;

    // 1. Pure prose uses enqueue, while a new unmatched user row uses next-frame priority (enqueueNextFrame).
    emit(change(2, { upserts: [row("prose-1", 1, "streaming")] }));
    assert.equal(proseEnqueues, 1);
    assert.equal(nextFrameEnqueues, 0);
    emit(change(3, { upserts: [row("provider-1", 2, "relay 12", { type: "user" })] }));
    assert.equal(nextFrameEnqueues, 1);
    assert.equal(immediates, immAfterAttach);
    assert.deepEqual(reader.snapshot().rows.map(r => r.id), ["seed"]);
    assert.deepEqual(reader.latest().rows.map(r => r.id), ["seed", "prose-1", "provider-1"]);
    notifier.flush();
    assert.deepEqual(reader.snapshot().rows.map(r => r.id), ["seed", "prose-1", "provider-1"]);

    // 2. Updating an existing user row is not new and flushes immediately.
    emit(change(4, { upserts: [row("provider-1", 2, "relay 12 updated", { type: "user" })] }));
    assert.equal(immediates, immAfterAttach + 1);
    assert.equal(reader.snapshot().rows[2].content, "relay 12 updated");

    // 3. When predicate returns false (matched receipt or no standing receipt), a new user row flushes immediately.
    defer = false;
    emit(change(5, { upserts: [row("provider-2", 3, "matched", { type: "user" })] }));
    assert.equal(immediates, immAfterAttach + 2);
    assert.deepEqual(reader.snapshot().rows.map(r => r.id), ["seed", "prose-1", "provider-1", "provider-2"]);

    // 4. A deferred user row followed by a finished tool in the same frame flushes everything at once.
    defer = true;
    emit(change(6, { upserts: [row("provider-3", 4, "queued", { type: "user" })] }));
    assert.equal(nextFrameEnqueues, 2);
    assert.deepEqual(reader.snapshot().rows.map(r => r.id), ["seed", "prose-1", "provider-1", "provider-2"]);
    emit(change(7, { upserts: [row("tool-1", 5, "", { type: "tool_call", toolId: "t1", toolName: "Read", toolStatus: "completed" })] }));
    assert.equal(immediates, immAfterAttach + 3);
    assert.deepEqual(reader.snapshot().rows.map(r => r.id), ["seed", "prose-1", "provider-1", "provider-2", "provider-3", "tool-1"]);
  } finally {
    reader.close();
  }
});


test("a throwing diagnostic observer cannot prevent or fail an authoritative attach", async () => {
  const observed: string[] = [];
  let reads = 0;
  const reader = new HostTranscriptReader({
    observeAttach(event) { observed.push(event.phase); throw new Error("observer failed"); },
    async subscribe() { return () => {}; },
    async page() { reads++; return { kind: "page", page: page([row("kept", 1)]) }; },
    async backfill() { return page([]); }, async newer() { return page([]); }, around: unavailableAround,
  });
  try {
    await reader.attach();
    assert.equal(reads, 1);
    assert.deepEqual(observed, ["request", "reply"]);
    assert.equal(reader.snapshot().phase, "attached");
    assert.deepEqual(reader.snapshot().rows.map(row => row.id), ["kept"]);
    assert.equal(reader.snapshot().failure, null);
  } finally { reader.close(); }
});
