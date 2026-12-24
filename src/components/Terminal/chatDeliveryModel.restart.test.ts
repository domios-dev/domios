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
  matchedRow?: MatchedRow,
): ChatSendStatus => ({
  tab_id: "tab",
  send_id: sendId,
  state: "delivered",
  sequence,
  ledger_id: ledgerId,
  retained_from: 1,
  error: null,
  correlationId: token,
  ...(matchedRow ? { matched_row: matchedRow } : {}),
});

test("1.25.0 salted receipt after a restart shows one bubble once whether upgraded or without a matched row", () => {
  const at = 1_800_000_000_000;
  const salted125 = "a".repeat(64);
  const durableV1 = "b".repeat(64);
  const transcript = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority: { sourceSessionId: "sess-1", sessionBindingNonce: "boot-2-nonce" },
    range: null,
    rows: [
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
    ],
  }).state;

  const baseSend: DeliverySend = applyDeliveryStatus(
    {
      id: "bubble-1",
      correlationId: "tok-1",
      content: "hello after restart",
      sentAtMs: at,
      echoBoundary: { sourceSessionId: "sess-1", sessionBindingNonce: "boot-1-nonce", lastRowId: "prev", endOffset: 100 },
    },
    deliveredStatus("boot-1-ledger", "tx-1", "tok-1", 1, jsonlMatch("sess-1", salted125, 100)),
  );

  // Case A: daemon re-proved the claim and returned durableV1.
  const upgraded = applyDeliveryStatus(
    baseSend,
    deliveredStatus("boot-2-ledger", "tx-1", "tok-1", 1, jsonlMatch("sess-1", durableV1, 100)),
  );
  assert.equal(deliveryState(upgraded), "delivered");
  assert.deepEqual(upgraded.matchedRow, jsonlMatch("sess-1", durableV1, 100));
  const projectedUpgraded = projectTranscript(transcript, deliveryProjectionSends([upgraded]));
  assert.deepEqual(projectedUpgraded.rows.map(row => row.id), ["prev", "rec-100-0", "reply"]);
  assert.deepEqual(projectedUpgraded.pending, []);

  // Case B: daemon could not re-prove (e.g. payload cleaned up after complete) and kept delivered without matched_row.
  const withoutRow = applyDeliveryStatus(
    baseSend,
    deliveredStatus("boot-2-ledger", "tx-1", "tok-1", 1, undefined),
  );
  assert.equal(deliveryState(withoutRow), "delivered");
  assert.equal(withoutRow.matchedRow, undefined);
  const projectedWithoutRow = projectTranscript(transcript, deliveryProjectionSends([withoutRow]));
  assert.deepEqual(projectedWithoutRow.rows.map(row => row.id), ["prev", "rec-100-0", "reply"]);
  assert.deepEqual(projectedWithoutRow.pending, []);
});

test("1.25.0 salted receipt with a replaced file stays delivered without duplicating or stealing a new row", () => {
  const at = 1_800_000_000_000;
  const salted125 = "a".repeat(64);
  const replacedDurable = "c".repeat(64);
  const transcript = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority: { sourceSessionId: "sess-1", sessionBindingNonce: "boot-2-nonce" },
    range: null,
    rows: [
      {
        id: "new-row",
        type: "user",
        content: "fresh prompt in replaced file",
        timestamp: String(at + 5000),
        sourceSessionId: "sess-1",
        sourceRecord: { kind: "jsonl", incarnation: replacedDurable, record_start: 0, record_row: 0 },
      },
    ],
  }).state;

  const priorSend: DeliverySend = applyDeliveryStatus(
    {
      id: "old-bubble",
      correlationId: "tok-old",
      content: "old prompt before replacement",
      sentAtMs: at,
      echoBoundary: { sourceSessionId: "sess-1", sessionBindingNonce: "boot-1-nonce", lastRowId: null, endOffset: 0 },
    },
    deliveredStatus("boot-1-ledger", "tx-old", "tok-old", 1, jsonlMatch("sess-1", salted125, 0)),
  );
  const afterRestart = applyDeliveryStatus(
    priorSend,
    deliveredStatus("boot-2-ledger", "tx-old", "tok-old", 1, undefined),
  );
  assert.equal(deliveryState(afterRestart), "delivered");
  assert.equal(afterRestart.matchedRow, undefined);

  const newSend: DeliverySend = applyDeliveryStatus(
    {
      id: "new-bubble",
      correlationId: "tok-new",
      content: "fresh prompt in replaced file",
      sentAtMs: at + 4990,
      echoBoundary: { sourceSessionId: "sess-1", sessionBindingNonce: "boot-2-nonce", lastRowId: null, endOffset: 0 },
    },
    deliveredStatus("boot-2-ledger", "tx-new", "tok-new", 2, jsonlMatch("sess-1", replacedDurable, 0)),
  );

  const projected = projectTranscript(transcript, deliveryProjectionSends([afterRestart, newSend]));
  assert.deepEqual(projected.rows.map(row => row.id), ["old-bubble", "new-row"]);
  assert.equal(projected.rows.filter(row => row.content === "old prompt before replacement").length, 1);
  assert.equal(projected.rows.filter(row => row.content === "fresh prompt in replaced file").length, 1);
});

test("two 1.25.0 salted sends with equal text each show one bubble once after restart", () => {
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

  const firstBefore = applyDeliveryStatus(
    {
      id: "b1",
      correlationId: "tok-1",
      content: "ping",
      sentAtMs: at,
      echoBoundary: { sourceSessionId: "sess-1", sessionBindingNonce: "boot-1-nonce", lastRowId: "prev", endOffset: 100 },
    },
    deliveredStatus("boot-1-ledger", "tx-1", "tok-1", 1, jsonlMatch("sess-1", salted125, 100)),
  );
  const secondBefore = applyDeliveryStatus(
    {
      id: "b2",
      correlationId: "tok-2",
      content: "ping",
      sentAtMs: at + 1000,
      echoBoundary: { sourceSessionId: "sess-1", sessionBindingNonce: "boot-1-nonce", lastRowId: "a1", endOffset: 200 },
    },
    deliveredStatus("boot-1-ledger", "tx-2", "tok-2", 2, jsonlMatch("sess-1", salted125, 200)),
  );

  // Both re-proved to their exact durable offsets.
  const firstUpgraded = applyDeliveryStatus(
    firstBefore,
    deliveredStatus("boot-2-ledger", "tx-1", "tok-1", 1, jsonlMatch("sess-1", durableV1, 100)),
  );
  const secondUpgraded = applyDeliveryStatus(
    secondBefore,
    deliveredStatus("boot-2-ledger", "tx-2", "tok-2", 2, jsonlMatch("sess-1", durableV1, 200)),
  );
  const projectedUpgraded = projectTranscript(transcript, deliveryProjectionSends([firstUpgraded, secondUpgraded]));
  assert.deepEqual(projectedUpgraded.rows.map(row => row.id), ["prev", "rec-100-0", "a1", "rec-200-0", "a2"]);
  assert.deepEqual(projectedUpgraded.pending, []);

  // Even without daemon matched_row, each matches its own row once without duplicating.
  const firstNoRow = applyDeliveryStatus(firstBefore, deliveredStatus("boot-2-ledger", "tx-1", "tok-1", 1, undefined));
  const secondNoRow = applyDeliveryStatus(secondBefore, deliveredStatus("boot-2-ledger", "tx-2", "tok-2", 2, undefined));
  const projectedNoRow = projectTranscript(transcript, deliveryProjectionSends([firstNoRow, secondNoRow]));
  assert.deepEqual(projectedNoRow.rows.map(row => row.id), ["prev", "rec-100-0", "a1", "rec-200-0", "a2"]);
  assert.deepEqual(projectedNoRow.pending, []);
});
