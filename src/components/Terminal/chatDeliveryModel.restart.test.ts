import assert from "node:assert/strict";
import { test } from "node:test";
import { createTranscriptState, projectTranscript, reduceTranscript, type MatchedRow, type NormalizedChatMessage } from "@codeterm/chat-core";
import { applyDeliveryStatus, deliveryProjectionSends, deliveryState, type DeliverySend } from "./chatDeliveryModel";
import type { ChatSendStatus } from "./chatSendStatus";

const jsonlMatch = (sessionId: string, incarnation: string, recordStart: number, ordinal = 1): MatchedRow => ({
  source: {
    source_session_id: sessionId,
    record: { kind: "jsonl", incarnation, record_start: recordStart, record_row: 0 },
  },
  ordinal,
});

const deliveredStatus = (
  ledgerId: string,
  sendId: string,
  token: string,
  sequence: number,
  matchedRow: MatchedRow,
): ChatSendStatus => ({
  tab_id: "tab",
  send_id: sendId,
  state: "delivered",
  sequence,
  ledger_id: ledgerId,
  retained_from: 1,
  error: null,
  correlationId: token,
  matched_row: matchedRow,
});

test("claim whose incarnation differs from the loaded row shows one bubble once", () => {
  const at = 1_800_000_000_000;
  const salted125 = "a".repeat(64);
  const durableV1 = "b".repeat(64);
  const rows: NormalizedChatMessage[] = [
    { id: "prev", type: "assistant", content: "ready", timestamp: String(at - 1000), sourceSessionId: "sess-1" },
    {
      id: "rec-100-0",
      type: "user",
      content: "hello after restart",
      timestamp: String(at + 5),
      sourceSessionId: "sess-1",
      sourceRecord: { kind: "jsonl", incarnation: durableV1, record_start: 100, record_row: 0 },
    },
    { id: "reply", type: "assistant", content: "done", timestamp: String(at + 1000), sourceSessionId: "sess-1" },
  ];

  // With recorded echo across a restarted launch (new sessionBindingNonce): outsideClaimedRecordSpace allows echo match.
  const restartedTranscript = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority: { sourceSessionId: "sess-1", sessionBindingNonce: "boot-2-nonce" },
    range: null,
    rows,
  }).state;
  const withEcho: DeliverySend = applyDeliveryStatus(
    {
      id: "bubble-1",
      correlationId: "tok-1",
      content: "hello after restart",
      sentAtMs: at,
      echo: { content: "hello after restart", timestampMs: at + 5 },
      echoBoundary: { sourceSessionId: "sess-1", sessionBindingNonce: "boot-1-nonce", lastRowId: "prev", endOffset: 100 },
    },
    deliveredStatus("boot-1-ledger", "tx-1", "tok-1", 1, jsonlMatch("sess-1", salted125, 100)),
  );
  assert.equal(deliveryState(withEcho), "delivered");
  const projectedWithEcho = projectTranscript(restartedTranscript, deliveryProjectionSends([withEcho]));
  assert.deepEqual(projectedWithEcho.rows.map(row => row.id), ["prev", "rec-100-0", "reply"]);
  assert.deepEqual(projectedWithEcho.pending, []);

  // Without a prior echo under the same launch binding: outsideClaimedRecordSpace falls back to ordinary echo matching.
  const sameLaunchTranscript = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority: { sourceSessionId: "sess-1", sessionBindingNonce: "boot-1-nonce" },
    range: null,
    rows,
  }).state;
  const withoutEcho: DeliverySend = applyDeliveryStatus(
    {
      id: "bubble-2",
      correlationId: "tok-2",
      content: "hello after restart",
      sentAtMs: at,
      echoBoundary: { sourceSessionId: "sess-1", sessionBindingNonce: "boot-1-nonce", lastRowId: "prev", endOffset: 100 },
    },
    deliveredStatus("boot-1-ledger", "tx-2", "tok-2", 1, jsonlMatch("sess-1", salted125, 100)),
  );
  const projectedWithoutEcho = projectTranscript(sameLaunchTranscript, deliveryProjectionSends([withoutEcho]));
  assert.deepEqual(projectedWithoutEcho.rows.map(row => row.id), ["prev", "rec-100-0", "reply"]);
  assert.deepEqual(projectedWithoutEcho.pending, []);
});

test("two sends with equal text whose incarnations differ from loaded rows each show one bubble once", () => {
  const at = 1_800_000_000_000;
  const salted125 = "a".repeat(64);
  const durableV1 = "b".repeat(64);
  const rows: NormalizedChatMessage[] = [
    { id: "prev", type: "assistant", content: "ready", timestamp: String(at - 1000), sourceSessionId: "sess-1" },
    {
      id: "rec-100-0",
      type: "user",
      content: "ping",
      timestamp: String(at + 10),
      sourceSessionId: "sess-1",
      sourceRecord: { kind: "jsonl", incarnation: durableV1, record_start: 100, record_row: 0 },
    },
    { id: "a1", type: "assistant", content: "pong 1", timestamp: String(at + 500), sourceSessionId: "sess-1" },
    {
      id: "rec-200-0",
      type: "user",
      content: "ping",
      timestamp: String(at + 1010),
      sourceSessionId: "sess-1",
      sourceRecord: { kind: "jsonl", incarnation: durableV1, record_start: 200, record_row: 0 },
    },
    { id: "a2", type: "assistant", content: "pong 2", timestamp: String(at + 1500), sourceSessionId: "sess-1" },
  ];
  const transcript = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority: { sourceSessionId: "sess-1", sessionBindingNonce: "boot-2-nonce" },
    range: null,
    rows,
  }).state;

  const first = applyDeliveryStatus(
    {
      id: "b1",
      correlationId: "tok-1",
      content: "ping",
      sentAtMs: at,
      echo: { content: "ping", timestampMs: at + 10 },
      echoBoundary: { sourceSessionId: "sess-1", sessionBindingNonce: "boot-1-nonce", lastRowId: "prev", endOffset: 100 },
    },
    deliveredStatus("boot-1-ledger", "tx-1", "tok-1", 1, jsonlMatch("sess-1", salted125, 100)),
  );
  const second = applyDeliveryStatus(
    {
      id: "b2",
      correlationId: "tok-2",
      content: "ping",
      sentAtMs: at + 1000,
      echo: { content: "ping", timestampMs: at + 1010 },
      echoBoundary: { sourceSessionId: "sess-1", sessionBindingNonce: "boot-1-nonce", lastRowId: "a1", endOffset: 200 },
    },
    deliveredStatus("boot-1-ledger", "tx-2", "tok-2", 2, jsonlMatch("sess-1", salted125, 200)),
  );

  const projected = projectTranscript(transcript, deliveryProjectionSends([first, second]));
  assert.deepEqual(projected.rows.map(row => row.id), ["prev", "rec-100-0", "a1", "rec-200-0", "a2"]);
  assert.deepEqual(projected.pending, []);
});
