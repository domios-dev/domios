import assert from "node:assert/strict";
import { test } from "node:test";
import { captureSendEchoBoundary, type ChatSend } from "./sendOrder";
import { createTranscriptState, projectTranscript, reduceTranscript, transcriptRows, transcriptSourceRows, type TranscriptState } from "./transcript";
import type { NormalizedChatMessage } from "./types";

const authority = { sourceSessionId: "own-session", sessionBindingNonce: "own-launch" };
const serverAt = 1_792_250_000_000;
const content = "plain mobile message";
const user = (id: string): NormalizedChatMessage => ({ id, type: "user", content, timestamp: String(serverAt) });
const append = (state: TranscriptState, rows: NormalizedChatMessage[]) => reduceTranscript(state, {
  kind: "delta", authority, range: null, rows,
}).state;
const history = append(createTranscriptState(), [user("history")]);
const send = (id: string, state = history): ChatSend => ({
  id, correlationId: id, content, sentAtMs: serverAt + 30_000,
  echoBoundary: captureSendEchoBoundary(state.authority, transcriptRows(state)),
});

test("a phone clock 30 seconds ahead reconciles its untokened appended echo", () => {
  const result = projectTranscript(append(history, [user("echo")]), [send("send-a")]);
  assert.deepEqual(result.rows.map((row) => row.id), ["history", "echo"]);
  assert.equal(result.pending.length, 0);
  assert.equal(result.echoes.size, 1);
});

test("distinct identical sends consume distinct appended user rows", () => {
  const sends = [send("send-a"), send("send-b")];
  const first = projectTranscript(append(history, [user("echo-a")]), sends);
  assert.deepEqual(first.pending.map((row) => row.id), ["send-b"]);
  assert.equal(first.rows.filter((row) => row.id !== "history").length, 2);
  const both = projectTranscript(append(history, [user("echo-a"), user("echo-b")]), sends);
  assert.deepEqual(both.rows.map((row) => row.id), ["history", "echo-a", "echo-b"]);
  assert.equal(both.pending.length, 0);
  assert.equal(both.echoes.size, 2);
});

test("identical pre-send history cannot match even when its clock is newer", () => {
  const result = projectTranscript(history, [{ ...send("send-a"), sentAtMs: serverAt - 30_000 }]);
  assert.deepEqual(result.pending.map((row) => row.id), ["send-a"]);
  assert.equal(result.echoes.size, 0);
});

test("untokened echoes use the source append boundary even when the displayed order differs", () => {
  const stale = { ...user("stale"), timestamp: String(serverAt + 1_000) };
  const anchor: NormalizedChatMessage = { id: "anchor", type: "assistant", content: "reply", timestamp: String(serverAt) };
  const initial = append(createTranscriptState(), [stale, anchor]);
  const pending: ChatSend = {
    id: "pending", content, sentAtMs: serverAt,
    echoBoundary: captureSendEchoBoundary(initial.authority, transcriptSourceRows(initial)),
  };
  assert.deepEqual(transcriptRows(initial).map(row => row.id), ["anchor", "stale"]);
  assert.equal(projectTranscript(initial, [pending]).echoes.size, 0);

  const echo = { ...user("appended"), timestamp: String(serverAt - 1_000) };
  const result = projectTranscript(append(initial, [echo]), [pending]);
  assert.equal(result.echoes.get("pending")?.timestampMs, serverAt - 1_000);
  assert.deepEqual(result.rows.map(row => row.id), ["appended", "anchor", "stale"]);
});

test("a send never reconciles against another bound session or launch", () => {
  for (const replacement of [
    { sourceSessionId: "other-session", sessionBindingNonce: "own-launch" },
    { sourceSessionId: "own-session", sessionBindingNonce: "other-launch" },
  ]) {
    const rotated = reduceTranscript(history, { kind: "delta", authority: replacement, range: null,
      rows: [{ ...user("foreign"), correlationId: "send-a" }] }).state;
    const result = projectTranscript(rotated, [send("send-a")]);
    assert.deepEqual(result.pending.map((row) => row.id), ["send-a"]);
    assert.equal(result.echoes.size, 0);
  }
});

test("a send from a rotated session stays visible if it turns failed within 24 hours, and hides only past the 24-hour bound or when settled", () => {
  const dayMs = 24 * 60 * 60 * 1000;
  const otherSession = reduceTranscript(history, {
    kind: "delta",
    authority: { sourceSessionId: "other-session", sessionBindingNonce: "own-launch" },
    range: null,
    rows: [{ ...user("foreign"), correlationId: "other-turn" }],
  }).state;

  // Same send later turns failed while the new session is on screen (< 24h old): must NOT vanish.
  const recentFailed: ChatSend = { ...send("send-a"), echoEligible: false };
  const recentResult = projectTranscript(otherSession, [recentFailed]);
  assert.deepEqual(recentResult.pending.map((row) => row.id), ["send-a"]);
  assert.equal(recentResult.outside.has("send-a"), false);
  assert.equal(recentResult.rows.some((row) => row.id === "send-a"), true);

  // Also stays visible if it failed minutes before the new session's loaded window start (within 24h skew bound).
  const skewedFailed: ChatSend = { ...send("send-skewed"), sentAtMs: serverAt - 10 * 60 * 1000, echoEligible: false };
  const skewedResult = projectTranscript(otherSession, [skewedFailed]);
  assert.deepEqual(skewedResult.pending.map((row) => row.id), ["send-skewed"]);
  assert.equal(skewedResult.outside.has("send-skewed"), false);

  // Older than the loaded window start by more than 24 hours: hidden in outside.
  const oldFailed: ChatSend = { ...send("send-old"), sentAtMs: serverAt - dayMs - 60_000, echoEligible: false };
  const oldResult = projectTranscript(otherSession, [oldFailed]);
  assert.deepEqual(oldResult.pending, []);
  assert.equal(oldResult.outside.has("send-old"), true);
  assert.equal(oldResult.rows.some((row) => row.id === "send-old"), false);

  // Already settled as delivered in the earlier session: hidden in outside regardless of age.
  const settledEarlier: ChatSend = { ...send("send-settled"), delivered: true };
  const settledResult = projectTranscript(otherSession, [settledEarlier]);
  assert.deepEqual(settledResult.pending, []);
  assert.equal(settledResult.outside.has("send-settled"), true);
  assert.equal(settledResult.rows.some((row) => row.id === "send-settled"), false);
});

test("an inherited user row cannot be an appended echo", () => {
  const result = projectTranscript(append(history, [{ ...user("inherited"), inheritedFromSessionId: "ancestor" }]), [send("send-a")]);
  assert.equal(result.pending.length, 1);
});

test("an unavailable append boundary cannot match a timestamp-compatible row", () => {
  const result = projectTranscript(append(createTranscriptState(), [user("unrelated")]), [
    { ...send("send-a"), sentAtMs: serverAt },
  ]);
  assert.equal(result.pending.length, 1);
});

test("an authoritative empty transcript supplies an empty append boundary", () => {
  const empty: TranscriptState = { ...createTranscriptState(), authority };
  const result = projectTranscript(append(empty, [user("first-echo")]), [send("send-a", empty)]);
  assert.deepEqual(result.rows.map((row) => row.id), ["first-echo"]);
  assert.equal(result.pending.length, 0);
  assert.equal(captureSendEchoBoundary(null, []), undefined);
});

test("recorded echoes preserve the boundary after store hydration", () => {
  const state = append(history, [user("echo")]);
  const original = send("send-a");
  const first = projectTranscript(state, [original]);
  const restored: ChatSend = JSON.parse(JSON.stringify({ ...original, echo: first.echoes.get(original.id) }));
  assert.equal(projectTranscript(state, [restored]).pending.length, 0);
  const rebound = { ...state, authority: { ...authority, sessionBindingNonce: "new-launch" } };
  assert.equal(projectTranscript(rebound, [restored]).pending.length, 0);
  assert.equal(projectTranscript(rebound, [restored]).rows.length, 2);
});

test("an appended row owned by another session is never an echo", () => {
  const result = projectTranscript(append(history, [{ ...user("foreign"), sourceSessionId: "other-session" }]), [send("send-a")]);
  assert.equal(result.pending.length, 1);
});

test("a structured matched row reconciles without content or timestamp matching", () => {
  const row = { ...user("native-item"), content: "provider-enriched", timestamp: String(serverAt - 60_000) };
  const state = append(history, [row]);
  const request: ChatSend = {
    ...send("send-a"),
    content: "composer text",
    matchedRow: { source: { source_session_id: "own-session", record: {
      kind: "structured", thread_id: "own-session", item_id: "native-item",
    } }, ordinal: 1 },
  };

  const result = projectTranscript(state, [request]);

  assert.deepEqual(result.rows.map((message) => message.id), ["native-item", "history"]);
  assert.equal(result.pending.length, 0);
  assert.equal(result.echoes.size, 1);
});

test("JSONL status enrichment preserves an already reconciled echo", () => {
  const state = append(history, [user("jsonl-user")]);
  const request: ChatSend = {
    ...send("send-a"),
    echo: { content: content.toLowerCase(), timestampMs: serverAt },
    matchedRow: { source: { source_session_id: "own-session", record: {
      kind: "jsonl", incarnation: "file-generation", record_start: 40, record_row: 0,
    } }, ordinal: 1 },
  };

  const result = projectTranscript(state, [request]);

  assert.deepEqual(result.rows.map((row) => row.id), ["history", "jsonl-user"]);
  assert.equal(result.pending.length, 0);
});

test("a JSONL status reconciles its record without append-window text matching", () => {
  const request: ChatSend = {
    ...send("send-a"),
    correlationId: undefined,
    matchedRow: { source: { source_session_id: "own-session", record: {
      kind: "jsonl", incarnation: "file-generation", record_start: 40, record_row: 0,
    } }, ordinal: 1 },
  };

  assert.deepEqual(projectTranscript(history, [request]).pending.map((row) => row.id), ["send-a"]);
  const result = projectTranscript(append(history, [{ ...user("jsonl-first"), content: "enriched provider content",
    sourceRecord: request.matchedRow!.source.record }]), [request]);

  assert.deepEqual(result.rows.map((row) => row.id), ["history", "jsonl-first"]);
  assert.equal(result.pending.length, 0);
  assert.equal(result.echoes.size, 1);
});

test("a JSONL claim joins by exact correlation only inside its source session", () => {
  const matchedRow = { source: { source_session_id: "own-session", record: {
    kind: "jsonl" as const, incarnation: "file-generation", record_start: 40, record_row: 0,
  } }, ordinal: 1 };
  const request = { ...send("send-a"), matchedRow };
  const own = projectTranscript(append(history, [{ ...user("jsonl-own"), correlationId: "send-a", sourceRecord: matchedRow.source.record }]), [request]);
  const foreign = projectTranscript(append(history, [{ ...user("jsonl-foreign"), sourceSessionId: "other-session", correlationId: "send-a" }]), [request]);

  assert.equal(own.pending.length, 0);
  assert.equal(own.echoes.size, 1);
  assert.deepEqual(foreign.pending.map((send) => send.id), ["send-a"]);
  assert.equal(foreign.echoes.size, 0);
});

test("a structured matched row stays settled after its committed row leaves the loaded window", () => {
  const request: ChatSend = {
    ...send("send-a"),
    echo: { content: content.toLowerCase(), timestampMs: serverAt },
    matchedRow: { source: { source_session_id: "own-session", record: {
      kind: "structured", thread_id: "own-session", item_id: "evicted-item",
    } }, ordinal: 1 },
  };

  const result = projectTranscript(history, [request]);

  assert.deepEqual(result.rows.map((row) => row.id), ["history"]);
  assert.equal(result.pending.length, 0);
});

test("a persisted structured claim reconciles after the same session is rebound", () => {
  const rebound = append(history, [user("native-item")]);
  const state = { ...rebound, authority: { ...authority, sessionBindingNonce: "rebound-launch" } };
  const request: ChatSend = {
    ...send("send-a"),
    matchedRow: { source: { source_session_id: "own-session", record: {
      kind: "structured", thread_id: "own-session", item_id: "native-item",
    } }, ordinal: 1 },
  };

  const result = projectTranscript(state, [request]);

  assert.deepEqual(result.rows.map((row) => row.id), ["history", "native-item"]);
  assert.equal(result.pending.length, 0);
  assert.equal(result.echoes.size, 1);
});

test("intentional identical sends reconcile to their distinct structured rows", () => {
  const state = append(history, [user("native-a"), user("native-b")]);
  const matched = (itemId: string) => ({ source: { source_session_id: "own-session", record: {
    kind: "structured" as const, thread_id: "own-session", item_id: itemId,
  } }, ordinal: 1 });
  const requests = [
    { ...send("send-a"), matchedRow: matched("native-a") },
    { ...send("send-b"), matchedRow: matched("native-b") },
  ];

  const result = projectTranscript(state, requests);

  assert.deepEqual(result.rows.map((message) => message.id), ["history", "native-a", "native-b"]);
  assert.equal(result.pending.length, 0);
  assert.equal(result.echoes.size, 2);
});

test("a structured matched row cannot claim a row from another session", () => {
  const state = append(history, [{ ...user("foreign-item"), sourceSessionId: "other-session" }]);
  const request: ChatSend = {
    ...send("send-a"),
    matchedRow: { source: { source_session_id: "own-session", record: {
      kind: "structured", thread_id: "own-session", item_id: "foreign-item",
    } }, ordinal: 1 },
  };

  const result = projectTranscript(state, [request]);

  assert.deepEqual(result.pending.map((item) => item.id), ["send-a"]);
  assert.equal(result.echoes.size, 0);
});

test("an exact old-session claim keeps its history row visible after handoff", () => {
  const state: TranscriptState = {
    authority: { sourceSessionId: "new-session", sessionBindingNonce: "new-launch" },
    segments: [{ kind: "snapshot", range: null, rows: [{
      ...user("old-item"), sourceSessionId: "own-session",
    }] }],
    evictedOlder: 0,
  };
  const request: ChatSend = {
    ...send("old-send"),
    matchedRow: { source: { source_session_id: "own-session", record: {
      kind: "structured", thread_id: "own-session", item_id: "old-item",
    } }, ordinal: 1 },
  };

  const result = projectTranscript(state, [request]);

  assert.deepEqual(result.rows.map((row) => row.id), ["old-item"]);
  assert.equal(result.pending.length, 0);
  assert.equal(result.echoes.size, 1);
});

test("a current send cannot claim matching old-session history after handoff", () => {
  const state: TranscriptState = {
    authority: { sourceSessionId: "new-session", sessionBindingNonce: "new-launch" },
    segments: [{ kind: "snapshot", range: null, rows: [{
      ...user("old-item"), sourceSessionId: "own-session",
    }] }],
    evictedOlder: 0,
  };
  const request: ChatSend = {
    ...send("new-send"),
    echoBoundary: { sourceSessionId: "new-session", sessionBindingNonce: "new-launch", lastRowId: null },
    matchedRow: { source: { source_session_id: "new-session", record: {
      kind: "structured", thread_id: "new-session", item_id: "old-item",
    } }, ordinal: 1 },
  };

  const result = projectTranscript(state, [request]);

  assert.deepEqual(result.pending.map((row) => row.id), ["new-send"]);
  assert.equal(result.echoes.size, 0);
});

test("clock-independent matching requires exact text", () => {
  const result = projectTranscript(append(history, [{ ...user("similar"), content: `${content} extra words` }]), [send("send-a")]);
  assert.equal(result.pending.length, 1);
});

test("ledger JSONL claims ignore stale boundaries, captions and clocks across reload", () => {
  const record = { kind: "jsonl" as const, incarnation: "own-file", record_start: 90, record_row: 2 };
  const request: ChatSend = { ...send("local"), content: "caption with original attachment", held: false,
    echoBoundary: { sourceSessionId: "stale-session", sessionBindingNonce: "old-launch", lastRowId: "evicted" },
    matchedRow: { source: { source_session_id: "own-session", record }, ordinal: 1 } };
  const row: NormalizedChatMessage = { ...user("native"), sourceRecord: record,
    content: "provider queued_command with model-copy image", timestamp: "1", timelineMarker: { kind: "queued" } };
  const state = append(history, [row]);
  for (const current of [request, JSON.parse(JSON.stringify(request))]) {
    const result = projectTranscript(state, [current]);
    assert.equal(result.pending.length, 0);
    assert.equal(result.echoes.size, 1);
    assert.deepEqual(result.rows.map(row => row.id), ["native", "history"]);
  }
  for (const changed of [
    { ...record, incarnation: "replaced-file" }, { ...record, record_start: 91 }, { ...record, record_row: 1 },
  ]) {
    const result = projectTranscript(append(history, [{ ...row, content: request.content, sourceRecord: changed }]), [request]);
    assert.equal(result.pending.length, 1, "text cannot override a different record identity");
  }
});

test("out-of-order ledger receipts place missing rows by record before their echoes load", () => {
  const record = (offset: number) => ({ kind: "jsonl" as const, incarnation: "own-file", record_start: offset, record_row: 0 });
  const message = (id: string, offset: number, type = "assistant"): NormalizedChatMessage => ({
    id, type: type as "assistant" | "user", sourceSessionId: "own-session", content: "opaque", sourceRecord: record(offset), timestamp: String(serverAt + offset),
  });
  const requests: ChatSend[] = [90, 80].map(offset => ({ ...send(`send-${offset}`), sentAtMs: serverAt - offset,
    flowAtMs: serverAt - offset, matchedRow: { source: { source_session_id: "own-session", record: record(offset) }, ordinal: 1 } }));
  const state = append(createTranscriptState(), [message("before", 10), message("turn-answer", 70), message("after", 100)]);
  const missing = projectTranscript(state, requests);
  assert.deepEqual(missing.rows.map(row => row.id), ["before", "turn-answer", "send-80", "send-90", "after"]);
  const loaded = projectTranscript(append(createTranscriptState(), [message("before", 10), message("turn-answer", 70),
    message("echo-80", 80, "user"), message("echo-90", 90, "user"), message("after", 100)]), requests);
  assert.equal(loaded.pending.length, 0);
  assert.equal(loaded.echoes.size, 2);
  assert.deepEqual(loaded.rows.map(row => row.id), ["before", "turn-answer", "echo-80", "echo-90", "after"]);
});

test("ledger ordinals let several sends share one merged record without text reconciliation", () => {
  const record = { kind: "jsonl" as const, incarnation: "file", record_start: 40, record_row: 0 };
  const requests = [1, 2].map(ordinal => ({ ...send(`local-${ordinal}`), content: `original-${ordinal}`,
    matchedRow: { source: { source_session_id: "own-session", record }, ordinal } }));
  const state = append(history, [{ ...user("merged"), content: "provider-enriched merged content", sourceRecord: record }]);
  const result = projectTranscript(state, requests);
  assert.deepEqual(result.pending, []);
  assert.deepEqual([...result.echoes.keys()], ["local-1", "local-2"]);
  assert.deepEqual(result.rows.map(row => row.id), ["history", "merged"]);
});

test("turn_interrupted system rows never reconcile an owner send", () => {
  const pendingSend: ChatSend = {
    ...send("send-interrupted"),
    content: "Interrupted",
  };
  const interrupted: NormalizedChatMessage = {
    id: "sys-int",
    type: "system",
    systemSubtype: "turn_interrupted",
    content: "Interrupted",
    sourceSessionId: "own-session",
    timestamp: String(serverAt + 30_000),
    toolInput: { reason: "tool use" },
  };
  const result = projectTranscript(append(history, [interrupted]), [pendingSend]);
  assert.deepEqual(result.pending.map((item) => item.id), ["send-interrupted"]);
  assert.equal(result.echoes.size, 0);
});

test("model_switch system rows never reconcile an owner send", () => {
  const pendingSend: ChatSend = {
    ...send("send-model"),
    content: "/model",
  };
  const switched: NormalizedChatMessage = {
    id: "sys-model",
    type: "system",
    systemSubtype: "model_switch",
    content: "",
    sourceSessionId: "own-session",
    timestamp: String(serverAt + 31_000),
    toolInput: { action: "switched", model: "Opus 5.5" },
  };
  const result = projectTranscript(append(history, [switched]), [pendingSend]);
  assert.deepEqual(result.pending.map((item) => item.id), ["send-model"]);
  assert.equal(result.echoes.size, 0);
});

test("a delivered send from yesterday on an unloaded page stays out of today's page even with live rows and clock skew, while unsent and fresh skewed sends stay visible", () => {
  const dayMs = 24 * 60 * 60 * 1000;
  const yesterday = serverAt - dayMs;
  const today = serverAt;
  const pagedToday = reduceTranscript(
    reduceTranscript(createTranscriptState(), {
      kind: "snapshot",
      authority,
      range: { start: 500_000, end: 520_000 },
      rows: [
        { id: "today-u1", type: "user", content: "today ask", sourceSessionId: "own-session",
          timestamp: String(today), sourceRecord: { kind: "jsonl", incarnation: "file", record_start: 500_000, record_row: 0 } },
        { id: "today-a1", type: "assistant", content: "today reply", sourceSessionId: "own-session",
          timestamp: String(today + 1_000), sourceRecord: { kind: "jsonl", incarnation: "file", record_start: 505_000, record_row: 0 } },
      ],
    }).state,
    // Live SDK rows without sourceRecord (like a live Claude tab running today).
    {
      kind: "delta",
      authority,
      range: null,
      rows: [
        { id: "live-u2", type: "user", content: "live today", sourceSessionId: "own-session", timestamp: String(today + 2_000) },
        { id: "live-tool", type: "tool_call", content: "", toolName: "Bash", toolStatus: "running", sourceSessionId: "own-session", timestamp: String(today + 3_000) },
      ],
    },
  ).state;

  // 1. Delivered JSONL send from yesterday (even if phone clock was 10h ahead): byte offset < 500_000 proves it precedes today's page.
  const yesterdayMatched: ChatSend = {
    id: "yesterday-matched",
    correlationId: "yesterday-matched",
    content: "sent yesterday with jsonl match",
    sentAtMs: today + 10 * 60 * 60 * 1000,
    delivered: true,
    matchedRow: {
      source: { source_session_id: "own-session", record: { kind: "jsonl", incarnation: "file", record_start: 1_000, record_row: 0 } },
      ordinal: 1,
    },
    echoBoundary: { sourceSessionId: "own-session", sessionBindingNonce: "older-launch", lastRowId: "yesterday-row", endOffset: 900 },
  };
  // 2. Delivered send from yesterday with recorded echo no longer in today's loaded window: marked outside so memory.pending drops it.
  const yesterdayEchoed: ChatSend = {
    id: "yesterday-echoed",
    correlationId: "yesterday-echoed",
    content: "sent yesterday echoed",
    sentAtMs: yesterday,
    delivered: true,
    echo: { content: "sent yesterday echoed", timestampMs: yesterday + 500 },
    echoBoundary: { sourceSessionId: "own-session", sessionBindingNonce: "launch-1", lastRowId: "yesterday-row", endOffset: 2_000 },
  };
  // 3. Brand-new delivered send on a phone whose clock is 10 minutes behind server: boundary is in today's loaded page, must NOT be marked outside!
  const freshSkewed: ChatSend = {
    id: "fresh-skewed",
    correlationId: "fresh-skewed",
    content: "just sent on slow phone",
    sentAtMs: today - 10 * 60 * 1000,
    delivered: true,
    echoBoundary: { sourceSessionId: "own-session", sessionBindingNonce: "launch-1", lastRowId: "today-a1", endOffset: 520_000 },
  };
  // 4. Unsent (failed) send from yesterday's unloaded page: stays outside until its page loads, never splicing into today.
  const yesterdayFailed: ChatSend = {
    id: "yesterday-failed",
    correlationId: "yesterday-failed",
    content: "never sent yesterday",
    sentAtMs: yesterday,
    echoEligible: false,
    echoBoundary: { sourceSessionId: "own-session", sessionBindingNonce: "older-launch", lastRowId: "yesterday-row", endOffset: 800 },
  };
  // 5. Fresh failed send at today's tail: stays pending and visible at the tail with Retry reachable.
  const freshFailed: ChatSend = {
    id: "fresh-failed",
    correlationId: "fresh-failed",
    content: "failed right now",
    sentAtMs: today + 4_000,
    echoEligible: false,
    echoBoundary: { sourceSessionId: "own-session", sessionBindingNonce: "own-launch", lastRowId: "today-a1", endOffset: 520_000 },
  };

  const result = projectTranscript(pagedToday, [yesterdayMatched, yesterdayEchoed, freshSkewed, yesterdayFailed, freshFailed], "source");
  assert.equal(result.outside.has("yesterday-matched"), true, "yesterday's matched JSONL send must be marked outside despite live rows and clock skew");
  assert.equal(result.outside.has("yesterday-echoed"), true, "yesterday's echoed send outside the loaded window must be marked outside");
  assert.equal(result.outside.has("fresh-skewed"), false, "brand-new send with slow phone clock whose boundary is loaded must NOT be hidden");
  assert.equal(result.outside.has("yesterday-failed"), true, "unloaded-page failure stays outside today's page until yesterday loads");
  assert.equal(result.outside.has("fresh-failed"), false, "fresh failed send at the tail must stay visible");
  assert.deepEqual(result.pending.map(item => item.id).sort(), ["fresh-failed", "fresh-skewed"]);
  assert.equal(result.rows.some(row => row.id === "yesterday-matched" || row.id === "yesterday-echoed" || row.id === "yesterday-failed"), false);
  assert.equal(result.rows.some(row => row.id === "fresh-failed"), true);
});
