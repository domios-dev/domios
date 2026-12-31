import assert from "node:assert/strict";
import { test } from "node:test";
import { chatSendDismissalIdentity, chatSendDismissalMatchesIdentity, decodeChatSend, durableRecordByteLength,
  encodeChatSend, encodeChatSendForStorage, encodeChatSendDismissalMarker, isSettledSendExpired, mergeChatSendDismissalMarker,
  mergeChatSendRecord, orderChatSendRecords, retainChatSends, sameDurableSend, SETTLED_SEND_MAX_AGE_MS } from "./chatSendDurableModel";
import type { DeliverySend } from "./chatDeliveryModel";

test("read discards only empty damaged inbound envelopes, preserving personal text", () => {
  const damaged: DeliverySend = { id: "broken", correlationId: "runtime-envelope:inbound-broken", content: "", sentAtMs: 100 };
  assert.equal(decodeChatSend(encodeChatSend("tab", damaged)), null);
  assert.equal(decodeChatSend(encodeChatSend("tab", { ...damaged, content: "person text" }))?.content, "person text");
  assert.ok(decodeChatSend(encodeChatSend("tab", { ...damaged, correlationId: "personal" })));
});

test("a dismissed uncertain choice retains only bounded answer evidence instead of reopening the question", () => {
  const send: DeliverySend = {
    id: "local-choice", correlationId: "local-choice", content: "private answer payload", sentAtMs: 100,
    dismissed: true, requestUncertain: true, settledAtMs: 120,
    choiceReply: { questionId: "question", key: "exact-question-source", label: "Accept" },
    echo: { content: "private echo", timestampMs: 101 },
    status: { tab_id: "tab", send_id: "native-choice", state: "submit_unconfirmed", error: null,
      ledger_id: "ledger", sequence: 1, retained_from: 1,
      system_send: { content: "private host payload", sent_at_ms: 100 } },
  };
  const record = encodeChatSendForStorage("tab", send);
  const restored = decodeChatSend(record)!;
  assert.deepEqual(restored.choiceReply, send.choiceReply);
  assert.equal(restored.requestUncertain, true);
  assert.equal(restored.status?.state, "submit_unconfirmed");
  assert.equal(restored.status?.send_id, "native-choice");
  assert.equal(restored.dismissed, true);
  assert.deepEqual(record.bodies, [""]);
  assert.equal(restored.echo, undefined); assert.equal(restored.status?.system_send, undefined);
  assert.equal(isSettledSendExpired(restored, 120 + SETTLED_SEND_MAX_AGE_MS - 1), false);
  assert.equal(isSettledSendExpired(restored, 120 + SETTLED_SEND_MAX_AGE_MS), true);
});

test("a send that was held keeps its place behind the turn across a reload", () => {
  const send: DeliverySend = { id: "held-once", correlationId: "held-once", content: "opaque", sentAtMs: 1, wasHeld: true };
  assert.equal(decodeChatSend(encodeChatSend("tab", send))?.wasHeld, true);
  assert.equal(sameDurableSend(send, { ...send, wasHeld: undefined }), false);
  const { wasHeld: _absent, ...neverHeld } = send;
  assert.equal(decodeChatSend(encodeChatSend("tab", neverHeld))?.wasHeld, undefined);
  assert.equal(mergeChatSendRecord(neverHeld, neverHeld, send).wasHeld, true);
});

test("durable sends round-trip authority, recovery fields, and only exact duplicate bodies once", () => {
  const matchedRow = {
    source: { source_session_id: "source-session", record: { kind: "structured" as const, thread_id: "source-session", item_id: "item-1" } },
    ordinal: 3,
  };
  const send: DeliverySend = {
    id: "send-1",
    correlationId: "correlation-1",
    content: "payload",
    sentAtMs: 101,
    target: { expectedRecipient: { provider_id: "fixture", binding_nonce: "nonce-1", session_id: "source-session" } },
    echo: { content: "payload", timestampMs: 102 },
    matchedRow,
    echoBoundary: { sourceSessionId: "source-session", sessionBindingNonce: "nonce-1", lastRowId: "prior-row" },
    localAttempt: { ptyId: "own-pty", bindingNonce: "nonce-1" },
    droppedUploads: ["private.bin"],
    choiceReply: { questionId: "question-A", key: "source-A", label: "Accept" },
    dismissed: true,
    status: {
      send_id: "backend-send-1", tab_id: "ignored-runtime-tab", state: "delivered", error: null,
      ledger_id: "ledger-1", sequence: 9, retained_from: 2, correlationId: "correlation-1",
      matched_row: matchedRow, system_send: { content: "payload", sent_at_ms: 101 },
    },
    requestFailed: false,
    requestUncertain: false,
    requestHadResponse: true,
    draft: { text: "payload", attachments: ["/draft/file"], recordedVoiceAttachments: ["/voice/file"],
      voiceTranscribing: true, capsules: {}, reply: null },
    echoEligible: true,
    flowAtMs: 101,
    segments: [{ type: "text", text: "payload" }],
  };

  const record = encodeChatSend("tab-1", send);
  const restored = decodeChatSend(record);

  assert.deepEqual(record.bodies, ["payload"]);
  assert.equal(record.send?.matchedRow, undefined);
  assert.equal(record.send?.matchedRowInStatus, true);
  assert.equal(JSON.stringify(record).includes("tab_id"), false);
  assert.deepEqual(restored, {
    id: send.id,
    content: send.content,
    sentAtMs: send.sentAtMs,
    target: send.target,
    correlationId: send.correlationId,
    echo: send.echo,
    matchedRow,
    echoBoundary: send.echoBoundary,
    localAttempt: send.localAttempt,
    droppedUploads: send.droppedUploads,
    choiceReply: send.choiceReply,
    dismissed: true,
    status: { ...send.status, tab_id: "tab-1" },
    requestFailed: false,
    requestUncertain: false,
    requestHadResponse: true,
    draft: send.draft,
  });
});

test("durable equality includes referenced body content", () => {
  const original: DeliverySend = { id: "send", content: "first", sentAtMs: 1 };
  assert.equal(sameDurableSend(original, { ...original }), true);
  assert.equal(sameDurableSend(original, { ...original, content: "second" }), false);
});

test("stale writes preserve delivered row claims and dismissal tombstones", () => {
  const matchedRow = {
    source: { source_session_id: "source", record: { kind: "structured" as const, thread_id: "source", item_id: "row" } },
    ordinal: 1,
  };
  const previous: DeliverySend = { id: "send", correlationId: "token", content: "original", sentAtMs: 1 };
  const delivered: DeliverySend = {
    ...previous,
    echo: { content: "recorded", timestampMs: 2 },
    matchedRow,
    dismissed: true,
    status: { send_id: "tx", tab_id: "tab", state: "delivered", error: null, ledger_id: "ledger", sequence: 7,
      retained_from: 1, correlationId: "token", matched_row: matchedRow },
  };
  const stale: DeliverySend = {
    ...previous,
    status: { send_id: "tx", tab_id: "tab", state: "written", error: null, ledger_id: "ledger", sequence: 3,
      retained_from: 1, correlationId: "token" },
    dismissed: false,
  };

  const merged = mergeChatSendRecord(delivered, previous, stale);

  assert.equal(merged.status?.state, "delivered");
  assert.deepEqual(merged.matchedRow, matchedRow);
  assert.deepEqual(merged.echo, delivered.echo);
  assert.equal(merged.dismissed, true);
});

test("tab records restore in their persisted append order", () => {
  const later = encodeChatSend("tab", { id: "later", content: "later", sentAtMs: 2 }, 0, 7);
  const earlier = encodeChatSend("tab", { id: "earlier", content: "earlier", sentAtMs: 1 }, 0, 4);
  assert.deepEqual(orderChatSendRecords([later, earlier]).map((record) => record.sendId), ["earlier", "later"]);
});

test("dismissal markers retain only exact echo identities needed after payload compaction", () => {
  const matchedRow = { source: { source_session_id: "source-session", record: {
    kind: "structured" as const, thread_id: "source-session", item_id: "provider-item",
  } }, ordinal: 4 };
  const marker = encodeChatSendDismissalMarker("tab", {
    id: "send-id", correlationId: "correlation", content: "large private payload", sentAtMs: 7,
    dismissed: true, matchedRow,
    echo: { content: "large private payload", timestampMs: 9 },
    draft: { text: "large private payload", attachments: ["/private/path"], recordedVoiceAttachments: [], capsules: {}, reply: null },
  });
  const row = { id: "transcript-row", sourceMessageId: "provider-item", sourceSessionId: "source-session",
    type: "user" as const, content: "row text", timestamp: "9" };
  const identity = chatSendDismissalIdentity(row)!;

  assert.equal(marker.matchedRowKey, JSON.stringify(["source-session", "provider-item"]));
  assert.equal(marker.echoKey, undefined, "structured match identity keeps echo payload out of the marker");
  assert.equal(chatSendDismissalMatchesIdentity(marker, identity), true);
  assert.equal("content" in marker, false);
  assert.equal("echo" in marker, false);
  assert.equal("matchedRow" in marker, false);
  assert.equal("draft" in marker, false);
  assert.equal(JSON.stringify(marker).includes("large private payload"), false);
  assert.equal(JSON.stringify(marker).includes("/private/path"), false);
});

test("dismissal echo fallback uses the transcript row identity without retaining a full send", () => {
  const marker = encodeChatSendDismissalMarker("tab", {
    id: "send-id", content: "message", sentAtMs: 10, dismissed: true,
    echo: { content: "HELLO   world", timestampMs: 42 },
  });
  const identity = chatSendDismissalIdentity({ id: "row", type: "user", content: "hello world",
    timestamp: "1970-01-01T00:00:00.042Z" })!;

  assert.equal(marker.echoKey, identity.echoKey);
  assert(marker.echoKey!.length < 100);
  assert.equal(chatSendDismissalMatchesIdentity(marker, identity), true);
  assert.equal("content" in marker, false);
  assert.equal(JSON.stringify(marker).includes("HELLO"), false);
});

test("compacted JSONL dismissals keep exact record identity across reload", () => {
  const record = { kind: "jsonl" as const, incarnation: "own-file", record_start: 90, record_row: 2 };
  const marker = JSON.parse(JSON.stringify(encodeChatSendDismissalMarker("tab", {
    id: "local", content: "private caption", sentAtMs: 1, dismissed: true,
    matchedRow: { ordinal: 1, source: { source_session_id: "own", record } },
  })));
  const row = { id: "provider", type: "user" as const, sourceSessionId: "own", sourceRecord: record, content: "enriched caption" };
  assert.equal(chatSendDismissalMatchesIdentity(marker, chatSendDismissalIdentity(row)!), true);
  for (const changed of [{ ...row, sourceSessionId: "other" },
    { ...row, sourceRecord: { ...record, incarnation: "replacement" } },
    { ...row, sourceRecord: { ...record, record_start: 91 } },
    { ...row, sourceRecord: { ...record, record_row: 3 } }]) {
    assert.equal(chatSendDismissalMatchesIdentity(marker, chatSendDismissalIdentity(changed)!), false);
  }
  assert.equal(JSON.stringify(marker).includes("private caption"), false);
});

test("a precise matched row replaces the compact echo fallback", () => {
  const prior = encodeChatSendDismissalMarker("tab", {
    id: "send-id", content: "message", sentAtMs: 10, dismissed: true,
    echo: { content: "same text", timestampMs: 42 },
  });
  const matchedRow = { source: { source_session_id: "session", record: {
    kind: "structured" as const, thread_id: "session", item_id: "provider-item",
  } }, ordinal: 3 };
  const current = encodeChatSendDismissalMarker("tab", {
    id: "send-id", content: "message", sentAtMs: 10, dismissed: true, matchedRow,
    echo: { content: "same text", timestampMs: 42 },
  }, 1);
  const marker = mergeChatSendDismissalMarker(prior, current);
  const exact = chatSendDismissalIdentity({ id: "row", sourceMessageId: "provider-item", sourceSessionId: "session",
    type: "user", content: "different", timestamp: "50" })!;
  const decoy = chatSendDismissalIdentity({ id: "decoy", type: "user", content: "same text",
    timestamp: "1970-01-01T00:00:00.042Z" })!;

  assert.equal(marker.matchedRowKey, JSON.stringify(["session", "provider-item"]));
  assert.equal(marker.echoKey, undefined);
  assert.equal(chatSendDismissalMatchesIdentity(marker, exact), true);
  assert.equal(chatSendDismissalMatchesIdentity(marker, decoy), false);
});

test("synthetic multi-tab records serialize a changed send independently", (t) => {
  const payload = "x".repeat(512);
  const sends = Array.from({ length: 1024 }, (_, index): DeliverySend => ({
    id: `send-${index}`,
    correlationId: `token-${index}`,
    content: payload,
    sentAtMs: index,
    echo: { content: payload, timestampMs: index },
    status: {
      send_id: `tx-${index}`, tab_id: `tab-${Math.floor(index / 32)}`, state: "written", error: null,
      ledger_id: "ledger", sequence: 1, retained_from: 1, correlationId: `token-${index}`,
      system_send: { content: payload, sent_at_ms: index },
    },
    draft: { text: payload, attachments: [], recordedVoiceAttachments: [], capsules: {}, reply: null },
  }));
  const tabSends = sends.map((send, index) => encodeChatSend(`tab-${Math.floor(index / 32)}`, send));
  const globalCollectionBytes = new TextEncoder().encode(JSON.stringify(Object.fromEntries(
    Array.from({ length: 32 }, (_, tabIndex) => [`tab-${tabIndex}`, sends.slice(tabIndex * 32, (tabIndex + 1) * 32)]),
  ))).byteLength;
  const changed = encodeChatSend("tab-0", { ...sends[0], dismissed: true }, 1);

  assert.equal(tabSends.length, 1024);
  assert.equal(tabSends[0].bodies.length, 1);
  assert.equal(changed.bodies.length, 1);
  assert(durableRecordByteLength(changed) < globalCollectionBytes);
  t.diagnostic(`synthetic records: global collection bytes=${globalCollectionBytes}; one changed record bytes=${durableRecordByteLength(changed)}`);
});

test("settled outcomes are bounded to seven days while waiting and recent sends survive", () => {
  const now = 1_800_000_000_000;
  const expiredAt = now - SETTLED_SEND_MAX_AGE_MS;
  const freshAt = now - SETTLED_SEND_MAX_AGE_MS + 1;
  const makeStatus = (id: string, state: "delivered" | "failed" | "held" | "written" | "submit_unconfirmed") => ({
    send_id: `tx-${id}`, tab_id: "tab", state, error: null,
    ledger_id: "ledger", sequence: 1, retained_from: 1, correlationId: `tok-${id}`,
  });

  const oldDelivered: DeliverySend = {
    id: "old-delivered", correlationId: "tok-old-delivered", content: "old", sentAtMs: expiredAt - 1000,
    settledAtMs: expiredAt, status: makeStatus("old-delivered", "delivered"),
  };
  const freshDelivered: DeliverySend = {
    id: "fresh-delivered", correlationId: "tok-fresh-delivered", content: "fresh", sentAtMs: expiredAt - 5000,
    settledAtMs: freshAt, status: makeStatus("fresh-delivered", "delivered"),
  };
  const oldFailed: DeliverySend = {
    id: "old-failed", correlationId: "tok-old-failed", content: "old-fail", sentAtMs: expiredAt,
    settledAtMs: expiredAt, status: makeStatus("old-failed", "failed"),
  };
  const legacyExpired: DeliverySend = {
    id: "legacy-expired", correlationId: "tok-legacy-expired", content: "legacy", sentAtMs: expiredAt,
    status: makeStatus("legacy-expired", "delivered"),
  };
  const legacyRetriedFresh: DeliverySend = {
    id: "legacy-retried-fresh", correlationId: "tok-legacy-retried-fresh", content: "retried",
    sentAtMs: expiredAt - 86_400_000, retriedAtMs: freshAt,
    status: makeStatus("legacy-retried-fresh", "delivered"),
  };
  const oldActiveUnconfirmed: DeliverySend = {
    id: "old-uncertain", correlationId: "tok-old-uncertain", content: "uncertain",
    sentAtMs: now - SETTLED_SEND_MAX_AGE_MS * 5, status: makeStatus("old-uncertain", "submit_unconfirmed"),
  };
  const oldActiveHeld: DeliverySend = {
    id: "old-held", correlationId: "tok-old-held", content: "held",
    sentAtMs: now - SETTLED_SEND_MAX_AGE_MS * 5, status: makeStatus("old-held", "held"),
  };

  assert.equal(isSettledSendExpired(oldDelivered, now), true);
  assert.equal(isSettledSendExpired(freshDelivered, now), false);
  assert.equal(isSettledSendExpired(oldFailed, now), true);
  assert.equal(isSettledSendExpired(legacyExpired, now), true);
  assert.equal(isSettledSendExpired(legacyRetriedFresh, now), false);
  assert.equal(isSettledSendExpired(oldActiveUnconfirmed, now), true);
  assert.equal(isSettledSendExpired(oldActiveHeld, now), false);

  const retained = retainChatSends([
    oldDelivered, freshDelivered, oldFailed, legacyExpired, legacyRetriedFresh, oldActiveUnconfirmed, oldActiveHeld,
  ], now);
  assert.deepEqual(
    retained.map((send) => send.id),
    ["fresh-delivered", "legacy-retried-fresh", "old-held"],
  );
  assert.equal(decodeChatSend(encodeChatSend("tab", freshDelivered))?.settledAtMs, freshAt);

  // A local echo is no delivery verdict; the same seven-day outcome bound applies without it.
  const reconciledUnconfirmed: DeliverySend = {
    ...oldActiveUnconfirmed,
    id: "reconciled-uncertain",
    echo: { content: "uncertain", timestampMs: oldActiveUnconfirmed.sentAtMs + 500 },
  };
  assert.equal(isSettledSendExpired(reconciledUnconfirmed, now), true);
  assert.deepEqual(retainChatSends([reconciledUnconfirmed], now), []);
  const delivered = { ...reconciledUnconfirmed, status: makeStatus("old-uncertain", "delivered") };
  assert.equal(isSettledSendExpired(delivered, now), true);
  assert.deepEqual(retainChatSends([delivered], now), []);
});
