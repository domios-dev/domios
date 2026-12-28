import assert from "node:assert/strict";
import test from "node:test";
import {
  createTranscriptState,
  projectTranscript,
  reduceToolEvents,
  reduceTranscript,
  transcriptRows,
  transcriptSourceRows,
  type ChatSend,
  type NormalizedChatMessage,
  type TranscriptAuthority,
  type TranscriptBatch,
  type TranscriptOrder,
  type TranscriptState,
} from "./index";
import { __readTranscriptTailLineageForTest, transcriptProseTailChange, tryProjectTailDelta } from "./transcriptTailCache";

test("stream lineage keeps only weak predecessors and reusable one-step row facts in both caches", () => {
  const authority: TranscriptAuthority = { sourceSessionId: "bounded-lineage", sessionBindingNonce: "bounded-binding" };
  const sends: ChatSend[] = [];
  let state = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority, range: null,
    rows: [{ id: "prompt", type: "user", content: "Opaque input", timestamp: "1700000000000" },
      { id: "answer", type: "assistant", content: "Opaque answer", timestamp: "1700000000001", seq: 1 }],
  }).state;
  projectTranscript(state, sends, "source");
  for (let step = 0; step < 64; step++) {
    const previous = state;
    const prevTail = transcriptSourceRows(previous).at(-1)!;
    state = reduceTranscript(state, { kind: "delta", authority, range: null, rows: [{ ...prevTail, content: `${prevTail.content}x` }] }).state;
    const stored = __readTranscriptTailLineageForTest(state);
    for (const entry of [stored.tail, stored.choice]) {
      assert.ok(entry, "each eligible update seeds both caches");
      assert.deepEqual(Object.keys(entry).sort(), ["nextTail", "prevState", "prevTail"]);
      assert.ok(entry.prevState instanceof WeakRef, "the newest state cannot strongly retain earlier transcript states");
      assert.equal(entry.prevState.deref(), previous);
      assert.equal(entry.prevTail, prevTail);
      assert.equal(entry.nextTail.content, `${prevTail.content}x`);
    }
    const firstHint = transcriptProseTailChange(previous, state);
    assert.equal(firstHint, stored.choice);
    assert.equal(transcriptProseTailChange(previous, state), firstHint, "a second selector can read the same hint");
    const firstProjection = tryProjectTailDelta(state, sends, "source");
    const secondProjection = tryProjectTailDelta(state, sends, "source");
    assert.ok(firstProjection);
    assert.ok(secondProjection);
    assertProjectionEqual("second projection reader", firstProjection, secondProjection);
  }
});

function createPrng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function pick<T>(rand: () => number, items: readonly T[]): T {
  return items[Math.floor(rand() * items.length)];
}

function assertProjectionEqual(
  label: string,
  fast: ReturnType<typeof projectTranscript>,
  full: ReturnType<typeof projectTranscript>,
): void {
  assert.deepEqual(fast.rows, full.rows, `${label}: rows diverged`);
  assert.deepEqual(fast.pending, full.pending, `${label}: pending diverged`);
  assert.deepEqual([...fast.echoes.entries()], [...full.echoes.entries()], `${label}: echoes diverged`);
  assert.deepEqual([...fast.outside.values()].sort(), [...full.outside.values()].sort(), `${label}: outside diverged`);
}

function makeInitialRows(sessionId: string, baseMs: number, count: number): NormalizedChatMessage[] {
  const rows: NormalizedChatMessage[] = [];
  for (let i = 0; i < count; i++) {
    const ts = new Date(baseMs + i * 2000).toISOString();
    const mod = i % 4;
    if (mod === 0) {
      rows.push({ id: `u-${i}`, type: "user", content: `Prompt ${i}`, timestamp: ts, sourceSessionId: sessionId, seq: i });
    } else if (mod === 1) {
      rows.push({ id: `tc-${i}`, type: "tool_call", toolId: `call-${i}`, toolName: "Read", toolKind: "read", toolStatus: "completed", content: "", timestamp: ts, sourceSessionId: sessionId, seq: i });
    } else if (mod === 2) {
      rows.push({ id: `th-${i}`, type: "thinking", content: `Thought ${i}`, timestamp: ts, sourceSessionId: sessionId, seq: i });
    } else {
      rows.push({ id: `a-${i}`, type: "assistant", content: `Answer ${i}`, timestamp: ts, sourceSessionId: sessionId, seq: i });
    }
  }
  return rows;
}

test("randomized equivalence: tail caches match uncached full path across deltas, tools, sends, compaction, resets, edits, and duplicate ids", () => {
  const seeds = [11, 29, 47, 83, 131];
  let totalSteps = 0;
  let totalFastHits = 0;

  for (const seed of seeds) {
    const rand = createPrng(seed);
    let sessionIdx = 1;
    let authority: TranscriptAuthority = { sourceSessionId: `sess-${sessionIdx}`, sessionBindingNonce: `nonce-${sessionIdx}` };
    const baseMs = Date.parse("2026-04-10T10:00:00.000Z");
    let nowMs = baseMs + 60_000;
    let byteEnd = 10_000;
    let nextId = 100;
    let seq = 100;
    let activeToolIds: string[] = [];
    let activeProseId = "a-11";
    let activeProseType: "assistant" | "thinking" = "assistant";
    let activeProseContent = "Answer 11";
    let activeProseTs = new Date(baseMs + 11 * 2000).toISOString();
    let activeProseSeq = 11;

    const initial = makeInitialRows(authority.sourceSessionId!, baseMs, 12);
    let state: TranscriptState = reduceTranscript(createTranscriptState(), {
      kind: "snapshot",
      authority,
      range: { start: 2000, end: byteEnd, unit: "bytes" },
      rows: initial,
    }).state;

    let sends: ChatSend[] = [
      {
        id: "send-0",
        correlationId: "corr-0",
        content: "Prompt 0",
        sentAtMs: baseMs,
        delivered: true,
        echo: { content: "prompt 0", timestampMs: baseMs },
        echoBoundary: { sourceSessionId: authority.sourceSessionId!, sessionBindingNonce: authority.sessionBindingNonce, lastRowId: null },
      },
    ];

    const verifyStep = (step: number, op: string) => {
      totalSteps++;
      const uncachedState: TranscriptState = { ...state };
      assert.deepEqual(
        transcriptSourceRows(state),
        transcriptSourceRows(uncachedState),
        `seed=${seed} step=${step} (${op}): transcriptSourceRows diverged`,
      );
      for (const order of ["source", "timestamp"] as const satisfies readonly TranscriptOrder[]) {
        assert.deepEqual(
          transcriptRows(state, order),
          transcriptRows({ ...state }, order),
          `seed=${seed} step=${step} (${op}) order=${order}: transcriptRows diverged`,
        );
        if (tryProjectTailDelta(state, sends, order) !== null) totalFastHits++;
        const fast = projectTranscript(state, sends, order);
        const full = projectTranscript({ ...state }, sends, order);
        assertProjectionEqual(`seed=${seed} step=${step} (${op}) order=${order}`, fast, full);

        // Verify reduceToolEvents tail cache matches a completely fresh copy (no shared row refs).
        const fastTools = reduceToolEvents(fast.rows, "/repo", true);
        const freshRows = fast.rows.map((row) => ({ ...row }));
        const fullTools = reduceToolEvents(freshRows, "/repo", true);
        assert.deepEqual(fastTools, fullTools, `seed=${seed} step=${step} (${op}) order=${order}: reduceToolEvents diverged`);
      }
    };

    verifyStep(0, "init");

    for (let step = 1; step <= 300; step++) {
      const roll = rand();
      const ranged = rand() < 0.7;
      let op = "";
      let batch: TranscriptBatch | null = null;

      if (roll < 0.35) {
        // Grow the current streaming assistant/thinking tail row (primary fast-path case).
        op = ranged ? "stream-tail-ranged" : "stream-tail-unranged";
        activeProseContent += ` piece_${step}`;
        const range = ranged ? { start: byteEnd, end: (byteEnd += 48), unit: "bytes" as const } : null;
        batch = {
          kind: "delta",
          authority,
          range,
          rows: [{
            id: activeProseId,
            type: activeProseType,
            content: activeProseContent,
            timestamp: activeProseTs,
            sourceSessionId: authority.sourceSessionId!,
            seq: activeProseSeq,
          }],
        };
      } else if (roll < 0.45) {
        // Start a brand-new assistant or thinking tail row.
        op = "new-prose-tail";
        nowMs += 1000;
        activeProseId = `prose-${++nextId}`;
        activeProseType = rand() < 0.75 ? "assistant" : "thinking";
        activeProseContent = `Start ${step}`;
        activeProseTs = new Date(nowMs).toISOString();
        activeProseSeq = ++seq;
        const range = ranged ? { start: byteEnd, end: (byteEnd += 64), unit: "bytes" as const } : null;
        batch = {
          kind: "delta",
          authority,
          range,
          rows: [{
            id: activeProseId,
            type: activeProseType,
            content: activeProseContent,
            timestamp: activeProseTs,
            sourceSessionId: authority.sourceSessionId!,
            seq: activeProseSeq,
          }],
        };
      } else if (roll < 0.56) {
        // Tool call or tool result (running / completed / failed / tool_flow).
        op = "tool-event";
        nowMs += 500;
        const ts = new Date(nowMs).toISOString();
        const range = ranged ? { start: byteEnd, end: (byteEnd += 80), unit: "bytes" as const } : null;
        if (activeToolIds.length > 0 && rand() < 0.5) {
          const toolId = activeToolIds.pop()!;
          batch = {
            kind: "delta",
            authority,
            range,
            rows: [{
              id: `tr-${++nextId}`,
              type: "tool_result",
              toolId,
              toolName: "Bash",
              toolResult: `ok ${step}`,
              toolError: rand() < 0.2,
              content: "",
              timestamp: ts,
              sourceSessionId: authority.sourceSessionId!,
              seq: ++seq,
            }],
          };
        } else {
          const toolId = `call-${++nextId}`;
          activeToolIds.push(toolId);
          batch = {
            kind: "delta",
            authority,
            range,
            rows: [{
              id: `tc-${nextId}`,
              type: "tool_call",
              toolId,
              toolName: "Bash",
              toolKind: "command",
              toolStatus: rand() < 0.5 ? "running" : "completed",
              toolInput: { command: `echo ${step}` },
              content: "",
              timestamp: ts,
              sourceSessionId: authority.sourceSessionId!,
              seq: ++seq,
            }],
          };
        }
      } else if (roll < 0.68) {
        // Mutate sends across all states (pending, held, neverWritten, delivered, unconfirmed, failed/retired)
        // and optionally echo a matching user row.
        op = "send-state-change";
        nowMs += 1000;
        const sendId = `send-${++nextId}`;
        const corr = `corr-${nextId}`;
        const text = `User message ${step}`;
        const loaded = transcriptSourceRows(state);
        const lastRowId = loaded.length > 0 ? loaded[loaded.length - 1].id : null;
        const variant = pick(rand, ["pending", "held", "neverWritten", "delivered", "unconfirmed", "failed"] as const);
        const newSend: ChatSend = {
          id: sendId,
          correlationId: corr,
          content: text,
          sentAtMs: nowMs,
          flowAtMs: nowMs,
          echoBoundary: {
            sourceSessionId: authority.sourceSessionId!,
            sessionBindingNonce: authority.sessionBindingNonce,
            lastRowId: rand() < 0.8 ? lastRowId : "missing-boundary-row",
            endOffset: byteEnd,
          },
          ...(variant === "held" ? { held: true } : {}),
          ...(variant === "neverWritten" ? { neverWritten: true } : {}),
          ...(variant === "delivered" ? { delivered: true } : {}),
          ...(variant === "unconfirmed" ? { unconfirmed: true, echo: { content: text.toLowerCase(), timestampMs: nowMs } } : {}),
          ...(variant === "failed" ? { echoEligible: false, afterTurn: true, retiredSendIds: [`retired-${nextId}`] } : {}),
        };
        sends = [...sends.slice(-8), newSend];
        if (rand() < 0.55) {
          const range = ranged ? { start: byteEnd, end: (byteEnd += 64), unit: "bytes" as const } : null;
          batch = {
            kind: "delta",
            authority,
            range,
            rows: [{
              id: rand() < 0.5 ? `u-${nextId}` : sendId,
              type: "user",
              content: text,
              correlationId: rand() < 0.7 ? corr : undefined,
              timestamp: new Date(nowMs + 100).toISOString(),
              sourceSessionId: authority.sourceSessionId!,
              seq: ++seq,
            }],
          };
        }
      } else if (roll < 0.76) {
        // Edit an EARLIER row (never allowed on tail fast path!) or emit duplicate IDs / stale shorter delta.
        op = "edit-earlier-or-dup";
        const loaded = transcriptSourceRows(state);
        if (loaded.length >= 2) {
          const targetIdx = Math.floor(rand() * (loaded.length - 1));
          const target = loaded[targetIdx];
          const range = ranged ? { start: byteEnd, end: (byteEnd += 48), unit: "bytes" as const } : null;
          const edited: NormalizedChatMessage = {
            ...target,
            content: rand() < 0.5 ? `${target.content} [edited ${step}]` : target.content.slice(0, 3),
            timestamp: rand() < 0.3 ? new Date(baseMs - 5000).toISOString() : target.timestamp,
          };
          const rows = rand() < 0.35 ? [edited, { ...edited, content: `${edited.content} dup` }] : [edited];
          batch = { kind: "delta", authority, range, rows };
        }
      } else if (roll < 0.84) {
        // Compaction boundary / interrupted divider / local_command.
        op = "compaction-or-divider";
        nowMs += 1000;
        const ts = new Date(nowMs).toISOString();
        const range = ranged ? { start: byteEnd, end: (byteEnd += 48), unit: "bytes" as const } : null;
        const kind = pick(rand, ["compact", "interrupt", "command"] as const);
        const row: NormalizedChatMessage = kind === "compact"
          ? { id: `cmp-${++nextId}`, type: "system", systemSubtype: "compact_boundary", timelineMarker: { kind: "context_compaction", label: "Context compacted" }, content: "Context compacted", timestamp: ts, sourceSessionId: authority.sourceSessionId!, seq: ++seq }
          : kind === "interrupt"
            ? { id: `int-${++nextId}`, type: "system", systemSubtype: "turn_interrupted", content: "Interrupted", timestamp: ts, sourceSessionId: authority.sourceSessionId!, seq: ++seq }
            : { id: `cmd-${++nextId}`, type: "local_command", content: "/status", timestamp: ts, sourceSessionId: authority.sourceSessionId!, seq: ++seq };
        batch = { kind: "delta", authority, range, rows: [row] };
      } else if (roll < 0.92) {
        // Overlapping delta or backfill page.
        if (rand() < 0.5 && byteEnd > 2100) {
          op = "overlapping-delta";
          batch = {
            kind: "delta",
            authority,
            range: { start: Math.max(2000, byteEnd - 32), end: (byteEnd += 32), unit: "bytes" },
            rows: [{
              id: activeProseId,
              type: activeProseType,
              content: `${activeProseContent} overlap_${step}`,
              timestamp: activeProseTs,
              sourceSessionId: authority.sourceSessionId!,
              seq: activeProseSeq,
            }],
          };
          activeProseContent = `${activeProseContent} overlap_${step}`;
        } else {
          op = "backfill-page";
          const start = Math.max(0, 2000 - step * 10);
          batch = {
            kind: "backfill",
            authority,
            range: { start, end: start + 10, unit: "bytes" },
            rows: [{
              id: `bf-${++nextId}`,
              type: "assistant",
              content: `Older page ${step}`,
              timestamp: new Date(baseMs - step * 1000).toISOString(),
              sourceSessionId: authority.sourceSessionId!,
              seq: 0,
            }],
          };
        }
      } else {
        // Session reset / authority rotation with fresh snapshot.
        op = "authority-rotation";
        sessionIdx++;
        authority = { sourceSessionId: `sess-${sessionIdx}`, sessionBindingNonce: `nonce-${sessionIdx}` };
        byteEnd = 5000;
        nowMs += 5000;
        activeToolIds = [];
        activeProseId = `rot-a-${++nextId}`;
        activeProseType = "assistant";
        activeProseContent = `Rotated reply ${step}`;
        activeProseTs = new Date(nowMs).toISOString();
        activeProseSeq = ++seq;
        batch = {
          kind: "snapshot",
          authority,
          range: { start: 0, end: byteEnd, unit: "bytes" },
          rows: [
            { id: `rot-u-${nextId}`, type: "user", content: `After reset ${step}`, timestamp: new Date(nowMs - 500).toISOString(), sourceSessionId: authority.sourceSessionId!, seq: activeProseSeq - 1 },
            { id: activeProseId, type: activeProseType, content: activeProseContent, timestamp: activeProseTs, sourceSessionId: authority.sourceSessionId!, seq: activeProseSeq },
          ],
        };
      }

      if (batch) {
        const res = reduceTranscript(state, batch, 60, rand() < 0.2);
        state = res.state;
      }
      verifyStep(step, op);
    }
  }

  assert.ok(totalFastHits > 200, `expected tail fast path to trigger frequently in fuzz run, got ${totalFastHits} hits over ${totalSteps} steps`);
  console.log(`transcriptTailCache equivalence fuzz: ${totalSteps} randomized steps across 5 seeds (${totalFastHits} fast-path hits) — 0 divergences`);
});

test("streaming tail burst: 40 consecutive chunks on a 480-row chat all hit tail fast path and match uncached full path", () => {
  const authority: TranscriptAuthority = { sourceSessionId: "sess-burst", sessionBindingNonce: "nonce-burst" };
  const baseMs = Date.parse("2026-04-10T10:00:00.000Z");
  let byteEnd = 500_000;
  let state = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority,
    range: { start: 0, end: byteEnd, unit: "bytes" },
    rows: makeInitialRows("sess-burst", baseMs, 480),
  }).state;
  const sends: ChatSend[] = Array.from({ length: 12 }, (_, idx) => ({
    id: `send-${idx}`,
    correlationId: `corr-${idx}`,
    content: `Prompt ${idx * 4}`,
    sentAtMs: baseMs + idx * 4 * 2000,
    delivered: true,
    echo: { content: `prompt ${idx * 4}`, timestampMs: baseMs + idx * 4 * 2000 },
    echoBoundary: { sourceSessionId: "sess-burst", sessionBindingNonce: "nonce-burst", lastRowId: null },
  }));

  const tailTs = new Date(baseMs + 480 * 2000).toISOString();
  let content = "Start";
  let hits = 0;
  for (let chunk = 0; chunk < 40; chunk++) {
    content += ` chunk_${chunk}`;
    const range = { start: byteEnd, end: (byteEnd += 32), unit: "bytes" as const };
    state = reduceTranscript(state, {
      kind: "delta",
      authority,
      range,
      rows: [{ id: "live-tail", type: "assistant", content, timestamp: tailTs, sourceSessionId: "sess-burst", seq: 480 }],
    }).state;
    if (chunk >= 1 && tryProjectTailDelta(state, sends, "source") !== null) hits++;
    const fast = projectTranscript(state, sends, "source");
    const full = projectTranscript({ ...state }, sends, "source");
    assertProjectionEqual(`burst chunk=${chunk}`, fast, full);
  }
  assert.equal(hits, 39, `expected all 39 follow-up chunks to hit tail fast path, got ${hits}`);
});

test("guard edge cases: thinking->assistant type switch, sourceRecord settling, and live places/runtime_warning beside streaming tail", () => {
  const authority: TranscriptAuthority = { sourceSessionId: "sess-edge", sessionBindingNonce: "nonce-edge" };
  const baseMs = Date.parse("2026-04-10T10:00:00.000Z");
  const ts1 = new Date(baseMs).toISOString();
  const ts2 = new Date(baseMs + 2000).toISOString();
  const ts3 = new Date(baseMs + 4000).toISOString();
  const sends: ChatSend[] = [];

  // 1. thinking -> assistant type switch on the same id must take the full path and match uncached.
  let state = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority,
    range: { start: 0, end: 100, unit: "bytes" },
    rows: [
      { id: "u-1", type: "user", content: "Hi", timestamp: ts1, sourceSessionId: "sess-edge", seq: 0 },
      { id: "same-id", type: "thinking", content: "Thinking...", timestamp: ts2, sourceSessionId: "sess-edge", seq: 1 },
    ],
  }).state;
  projectTranscript(state, sends, "source");
  state = reduceTranscript(state, {
    kind: "delta",
    authority,
    range: { start: 100, end: 200, unit: "bytes" },
    rows: [{ id: "same-id", type: "assistant", content: "Final answer", timestamp: ts2, sourceSessionId: "sess-edge", seq: 1 }],
  }).state;
  assert.equal(tryProjectTailDelta(state, sends, "source"), null, "type switch thinking->assistant must not use tail fast path");
  assertProjectionEqual("thinking->assistant", projectTranscript(state, sends, "source"), projectTranscript({ ...state }, sends, "source"));
  assert.equal(projectTranscript(state, sends, "source").rows.at(-1)?.type, "assistant");

  // 2. sourceRecord settling on the same id must take the full path and preserve the settled sourceRecord.
  state = reduceTranscript(state, {
    kind: "delta",
    authority,
    range: { start: 200, end: 300, unit: "bytes" },
    rows: [{
      id: "same-id",
      type: "assistant",
      content: "Final answer",
      timestamp: ts2,
      sourceSessionId: "sess-edge",
      seq: 1,
      sourceRecord: { kind: "jsonl", incarnation: "inc-1", record_start: 200, record_row: 0 },
    }],
  }).state;
  assert.equal(tryProjectTailDelta(state, sends, "source"), null, "sourceRecord settling must not use tail fast path");
  const settledFast = projectTranscript(state, sends, "source");
  const settledFull = projectTranscript({ ...state }, sends, "source");
  assertProjectionEqual("sourceRecord settling", settledFast, settledFull);
  assert.deepEqual(settledFast.rows.at(-1)?.sourceRecord, { kind: "jsonl", incarnation: "inc-1", record_start: 200, record_row: 0 });

  // 3. Live runtime_warning with host places metadata alongside a streaming tail row.
  let liveState = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority,
    range: { start: 0, end: 100, unit: "bytes" },
    rows: [
      { id: "u-1", type: "user", content: "Turn 1", timestamp: ts1, sourceSessionId: "sess-edge", seq: 0 },
      { id: "a-1", type: "assistant", content: "Reply 1", timestamp: ts2, sourceSessionId: "sess-edge", seq: 1 },
    ],
  }).state;
  // Unranged batch delivers a runtime_warning anchored before stored a-1 (creating segment.places) plus a live tail.
  liveState = reduceTranscript(liveState, {
    kind: "delta",
    authority,
    range: null,
    rows: [
      { id: "warn-1", type: "system", systemSubtype: "runtime_warning", content: "Rate limited", timestamp: ts1, sourceSessionId: "sess-edge", seq: 0 },
      { id: "a-1", type: "assistant", content: "Reply 1", timestamp: ts2, sourceSessionId: "sess-edge", seq: 1 },
      { id: "live-tail", type: "assistant", content: "Streaming 1", timestamp: ts3, sourceSessionId: "sess-edge", seq: 2 },
    ],
  }).state;
  assert.ok(liveState.segments.some((s) => s.places?.has("warn-1")), "expected host places entry for live runtime_warning");
  for (const order of ["source", "timestamp"] as const) {
    assertProjectionEqual(`live-places init ${order}`, projectTranscript(liveState, sends, order), projectTranscript({ ...liveState }, sends, order));
  }
  // Subsequent streaming chunks on live-tail keep runtime_warning in its exact placed slot and match full path.
  for (let i = 2; i <= 5; i++) {
    liveState = reduceTranscript(liveState, {
      kind: "delta",
      authority,
      range: null,
      rows: [{ id: "live-tail", type: "assistant", content: `Streaming ${i}`, timestamp: ts3, sourceSessionId: "sess-edge", seq: 2 }],
    }).state;
    for (const order of ["source", "timestamp"] as const) {
      assertProjectionEqual(`live-places chunk=${i} ${order}`, projectTranscript(liveState, sends, order), projectTranscript({ ...liveState }, sends, order));
    }
  }
});
