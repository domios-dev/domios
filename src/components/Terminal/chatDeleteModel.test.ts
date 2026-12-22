import "./ChatComposer.composition.harness";
import assert from "node:assert/strict";
import { test } from "node:test";
import { canDeleteChatSend, visibleDeliveryRows, type DeliverySend } from "./chatDeliveryModel";
import { addChatSend, observeChatSendDismissal, observeDeliveryStatus, forgetChatSendsInMemory, readChatSends, beginChatSendRetry,
  __setChatSendRepositoryForTest, ensureChatSendTabHydrated } from "./chatSendStore";
import type { ChatSendStatus } from "./chatSendStatus";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";

__setChatSendRepositoryForTest(new MemoryChatSendRepository());

const status: ChatSendStatus = { send_id: "tx", tab_id: "delete", correlationId: "token", state: "held", error: null, ledger_id: "ledger", sequence: 1, retained_from: 1 };
const send: DeliverySend = { id: "bubble", correlationId: "token", content: "opaque", sentAtMs: 42, status };

test("Delete is available only for retained undelivered user sends", () => {
  for (const state of ["held", "written", "submit_unconfirmed", "failed"] as const) assert.equal(canDeleteChatSend({ ...send, status: { ...status, state } }), true);
  assert.equal(canDeleteChatSend({ ...send, status: { ...status, state: "delivered" } }), false);
  assert.equal(canDeleteChatSend({ ...send, echo: { content: "opaque", timestampMs: 42 } }), false);
  assert.equal(canDeleteChatSend({ ...send, status: undefined }), false);
  assert.equal(canDeleteChatSend({ ...send, status: undefined, requestFailed: true }), true);
  assert.equal(canDeleteChatSend({ ...send, status: undefined, requestUncertain: true }), true);
  assert.equal(canDeleteChatSend({ ...send, status: { ...status, system_send: { content: "opaque", sent_at_ms: 42 } } }), false);
});

test("dismissal survives reload and late evidence without offering Retry or restoring the row", async () => {
  addChatSend("delete", send);
  observeChatSendDismissal("delete", { send_id: "tx", send });
  forgetChatSendsInMemory();
  await ensureChatSendTabHydrated("delete");
  observeDeliveryStatus({ ...status, state: "delivered" });
  const restored = readChatSends("delete");
  assert.equal(restored[0].dismissed, true);
  assert.equal(beginChatSendRetry("delete", "bubble"), undefined);
  assert.deepEqual(visibleDeliveryRows([
    { id: "bubble", type: "user", content: "opaque" },
    { id: "other", type: "assistant", content: "answer" },
  ], restored).map((row) => row.id), ["other"]);
});

test("durable receipts restore a hidden correlation when the local cache is absent", () => {
  observeChatSendDismissal("empty-delete", { send_id: "tx", send });
  const restored = readChatSends("empty-delete");
  assert.equal(restored[0].dismissed, true);
  assert.deepEqual(visibleDeliveryRows([{ id: "echo", correlationId: "token", type: "user", content: "opaque" }], restored), []);
});

test("a late transcript echo is consumed by the hidden send across projection", async () => {
  const { createTranscriptState, reduceTranscript, projectTranscript } = await import("@codeterm/chat-core");
  const { deliveryProjectionSends } = await import("./chatDeliveryModel");
  const hidden: DeliverySend = { ...send, dismissed: true, sentAtMs: 1700000000000,
    echoBoundary: { sourceSessionId: "session", sessionBindingNonce: "nonce", lastRowId: null },
    status: { ...status, state: "submit_unconfirmed" } };
  const transcript = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority: { sourceSessionId: "session", sessionBindingNonce: "nonce" },
    range: { start: 0, end: 100 }, rows: [
      { id: "source-echo", type: "user", content: "opaque", timestamp: "1700000000001" },
      { id: "reply", type: "assistant", content: "answer", timestamp: "1700000000002" },
    ],
  }).state;
  const projected = projectTranscript(transcript, deliveryProjectionSends([hidden]));
  assert.equal(projected.echoes.has("bubble"), true);
  assert.deepEqual(visibleDeliveryRows(projected.rows, [hidden], projected.echoes).map((row) => row.id), ["reply"]);
});

test("retrying a message the agent never got sends it once and keeps one bubble", () => {
  forgetChatSendsInMemory();
  const tab = "retry-unwritten";
  addChatSend(tab, { id: "bubble", correlationId: "first", content: "opaque", sentAtMs: 1 });
  observeDeliveryStatus({ send_id: "host-1", tab_id: tab, correlationId: "first", state: "failed",
    error: "runtime_rejected_before_write: opaque", ledger_id: "ledger", sequence: 1, retained_from: 1 });
  const row = { id: "host-1", type: "user" as const, content: "opaque" };
  assert.deepEqual(visibleDeliveryRows([row], readChatSends(tab)), [row], "the failed attempt keeps its own row");
  const retry = beginChatSendRetry(tab, "bubble")!;
  assert.notEqual(retry.correlationId, "first");
  assert.equal(beginChatSendRetry(tab, "bubble"), undefined, "a second click starts no second send");
  const fresh = { id: "host-2", type: "user" as const, content: "opaque" };
  assert.deepEqual(visibleDeliveryRows([row, fresh], readChatSends(tab)), [fresh]);
});

test("two windows retrying one failed message ask with one token, and a later failure gets a new one", () => {
  const tab = "retry-two-windows";
  const failed = (sendId: string, correlationId: string, sequence: number) => observeDeliveryStatus({ send_id: sendId, tab_id: tab,
    correlationId, state: "failed", error: "launch_degraded_before_write", ledger_id: "ledger", sequence, retained_from: 1 });
  const retryInWindow = () => {
    forgetChatSendsInMemory();
    addChatSend(tab, { id: "bubble", correlationId: "first", content: "opaque", sentAtMs: 1 });
    failed("host-1", "first", 1);
    return beginChatSendRetry(tab, "bubble")!.correlationId!;
  };
  const first = retryInWindow();
  assert.equal(retryInWindow(), first);
  failed("host-2", first, 2);
  assert.notEqual(beginChatSendRetry(tab, "bubble")!.correlationId, first);
});

test("a refused message with an attachment shows once, whatever path the host wrote in its row", async () => {
  const { createTranscriptState, reduceTranscript, projectTranscript } = await import("@codeterm/chat-core");
  const { deliveryProjectionSends } = await import("./chatDeliveryModel");
  const refused: DeliverySend = { id: "bubble", correlationId: "first", content: "[image: shot.png] opaque", sentAtMs: 1700000000000,
    status: { ...status, send_id: "host-1", state: "failed", error: "runtime_rejected_before_write: opaque" } };
  const transcript = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority: { sourceSessionId: "session", sessionBindingNonce: "nonce" }, range: { start: 0, end: 100 },
    rows: [{ id: "host-1", type: "user", content: "[image: /pad/shot-1.png] opaque", timestamp: "1700000000001" }],
  }).state;
  const projected = projectTranscript(transcript, deliveryProjectionSends([refused]));
  assert.deepEqual(visibleDeliveryRows(projected.rows, [refused], projected.echoes).map((row) => row.id), ["bubble"]);
});

test("a message the agent kept unread keeps its warning beside the host's row until it is delivered", async () => {
  const { createTranscriptState, reduceTranscript, projectTranscript } = await import("@codeterm/chat-core");
  const { deliveryProjectionSends, deliverySendForRow, deliveryState } = await import("./chatDeliveryModel");
  const { recordChatSendEchoes } = await import("./chatSendStore");
  forgetChatSendsInMemory();
  const tab = "kept-unread";
  addChatSend(tab, { id: "bubble", correlationId: "first", content: "opaque", sentAtMs: 1700000000000 });
  const observe = (state: ChatSendStatus["state"], sequence: number, error: string | null = null) => observeDeliveryStatus({
    send_id: "host-1", tab_id: tab, correlationId: "first", state, error, ledger_id: "ledger", sequence, retained_from: 1 });
  const transcript = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority: { sourceSessionId: "session", sessionBindingNonce: "nonce" }, range: { start: 0, end: 100 },
    rows: [{ id: "host-1", type: "user", content: "opaque", timestamp: "1700000000001" }],
  }).state;
  const shown = () => {
    const projected = projectTranscript(transcript, deliveryProjectionSends(readChatSends(tab)));
    recordChatSendEchoes(tab, projected.echoes);
    const sends = readChatSends(tab);
    return visibleDeliveryRows(projected.rows, sends, projected.echoes).map((row) => deliveryState(deliverySendForRow(sends, row)!));
  };
  observe("written", 1);
  shown();
  observe("submit_unconfirmed", 2, "agent_kept_unread: opaque");
  assert.deepEqual(shown(), ["uncertain"]);
  assert.deepEqual(shown(), ["uncertain"], "a recorded echo of the host's row changes nothing");
  observe("delivered", 3);
  assert.deepEqual(shown(), ["delivered"]);
});

test("a message sent into a running turn waits beside the host's row until it is proven, and only that message", async () => {
  const { createTranscriptState, reduceTranscript, projectTranscript } = await import("@codeterm/chat-core");
  const { deliveryPresentation, deliveryProjectionSends, deliverySendForRow } = await import("./chatDeliveryModel");
  const { recordChatSendEchoes } = await import("./chatSendStore");
  const row = { id: "host-1", type: "user" as const, content: "opaque", timestamp: "1700000000001" };
  const transcript = (rows: readonly (typeof row)[]) => reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority: { sourceSessionId: "session", sessionBindingNonce: "nonce" }, range: { start: 0, end: 100 },
    rows: [...rows, { id: "reply", type: "assistant", content: "answer", timestamp: "1700000000002" }],
  }).state;
  for (const [reason, waiting] of [["awaiting_agent_read", "written"], [undefined, "delivered"]] as const) {
    forgetChatSendsInMemory();
    const tab = `joined-${reason}`;
    addChatSend(tab, { id: "bubble", correlationId: "first", content: "opaque", sentAtMs: 1700000000000 });
    const observe = (state: ChatSendStatus["state"], sequence: number, pending_reason?: string) => observeDeliveryStatus({
      send_id: "host-1", tab_id: tab, correlationId: "first", state, error: null, pending_reason, ledger_id: "ledger", sequence, retained_from: 1 });
    const shown = (rows: readonly (typeof row)[]) => {
      const projected = projectTranscript(transcript(rows), deliveryProjectionSends(readChatSends(tab)));
      recordChatSendEchoes(tab, projected.echoes);
      const sends = readChatSends(tab);
      return visibleDeliveryRows(projected.rows, sends, projected.echoes).filter((shownRow) => shownRow.type === "user")
        .map((shownRow) => deliveryPresentation(deliverySendForRow(sends, shownRow)!));
    };
    observe("written", 1, reason);
    assert.deepEqual(shown([row]), [waiting]);
    assert.deepEqual(shown([row]), [waiting], "a recorded echo of the host's row changes nothing");
    if (reason) assert.deepEqual(shown([]), [waiting], "the message stays when the host's row left memory");
    observe("delivered", 2);
    assert.deepEqual(shown([row]), ["delivered"]);
  }
});

test("a message kept unread stays in view after the host's row left memory", async () => {
  const { createTranscriptState, reduceTranscript, projectTranscript } = await import("@codeterm/chat-core");
  const { deliveryProjectionSends } = await import("./chatDeliveryModel");
  const transcript = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority: { sourceSessionId: "session", sessionBindingNonce: "nonce" }, range: { start: 0, end: 100 },
    rows: [{ id: "reply", type: "assistant", content: "answer", timestamp: "1700000000002" }],
  }).state;
  const echoed = (error: string): DeliverySend => ({ id: "bubble", correlationId: "first", content: "opaque", sentAtMs: 1700000000000,
    echo: { content: "opaque", timestampMs: 1700000000001 }, status: { ...status, state: "submit_unconfirmed", error } });
  const rows = (send: DeliverySend) => projectTranscript(transcript, deliveryProjectionSends([send])).rows.map((row) => row.id);
  for (const error of ["agent_kept_unread: opaque", "agent_refused_while_busy: opaque", "agent_may_have_read: opaque", "agent_turn_unanswered: opaque"]) {
    assert.equal(rows(echoed(error)).filter((id) => id === "bubble").length, 1, error);
  }
  assert.ok(!rows({ ...echoed(""), status: { ...status, state: "delivered" } }).includes("bubble"));
});
