import "./ChatComposer.composition.harness";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { HostTranscriptRow, NormalizedChatMessage } from "@codeterm/chat-core";
import { canDeleteChatSend, deliveryPresentation, deliverySendForRow, deliveryState, type DeliverySend } from "./chatDeliveryModel";
import { HostDeliveryProjection } from "./hostDeliveryRows";
import { addChatSend, observeChatSendDismissal, observeDeliveryStatus, forgetChatSendsInMemory, readChatSends, beginChatSendRetry,
  __setChatSendRepositoryForTest, ensureChatSendTabHydrated } from "./chatSendStore";
import type { ChatSendStatus } from "./chatSendStatus";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";

__setChatSendRepositoryForTest(new MemoryChatSendRepository());

const status: ChatSendStatus = { send_id: "tx", tab_id: "delete", correlationId: "token", state: "held", error: null, ledger_id: "ledger", sequence: 1, retained_from: 1 };
const send: DeliverySend = { id: "bubble", correlationId: "token", content: "opaque", sentAtMs: 42, status };
const attached = (rows: readonly HostTranscriptRow[]) => ({ phase: "attached" as const, epoch: "epoch-1", rows });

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
  const projected = new HostDeliveryProjection().project(attached([{ id: "other", seq: 0, type: "assistant", content: "answer" }]), restored);
  assert.deepEqual(projected.rows.map(({ row }) => row.id), ["other"]);
  assert.deepEqual(projected.tail, []);
});

test("durable receipts restore a hidden correlation when the local cache is absent", () => {
  observeChatSendDismissal("empty-delete", { send_id: "tx", send });
  const restored = readChatSends("empty-delete");
  assert.equal(restored[0].dismissed, true);
  assert.deepEqual(new HostDeliveryProjection().project(attached([]), restored).tail, []);
});

test("retrying a message the agent never got sends it once and keeps one bubble", () => {
  forgetChatSendsInMemory();
  const tab = "retry-unwritten";
  addChatSend(tab, { id: "bubble", correlationId: "first", content: "opaque", sentAtMs: 1 });
  observeDeliveryStatus({ send_id: "host-1", tab_id: tab, correlationId: "first", state: "failed",
    error: "runtime_rejected_before_write: opaque", ledger_id: "ledger", sequence: 1, retained_from: 1 });
  const retry = beginChatSendRetry(tab, "bubble")!;
  assert.notEqual(retry.correlationId, "first");
  assert.equal(beginChatSendRetry(tab, "bubble"), undefined, "a second click starts no second send");
  const fresh: HostTranscriptRow = { id: "host-2", seq: 0, type: "user", content: "opaque" };
  observeDeliveryStatus({ send_id: "host-2", tab_id: tab, correlationId: retry.correlationId!, state: "written",
    error: null, ledger_id: "ledger", sequence: 2, retained_from: 1 });
  const projected = new HostDeliveryProjection().project(attached([fresh]), readChatSends(tab));
  assert.deepEqual(projected.rows.map(({ row }) => row.id), ["host-2"]);
  assert.deepEqual(projected.tail, []);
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

test("a message the agent kept unread keeps its warning beside the host's row until it is delivered", () => {
  forgetChatSendsInMemory();
  const tab = "kept-unread";
  addChatSend(tab, { id: "bubble", correlationId: "first", content: "opaque", sentAtMs: 1700000000000 });
  const observe = (state: ChatSendStatus["state"], sequence: number, error: string | null = null) => observeDeliveryStatus({
    send_id: "host-1", tab_id: tab, correlationId: "first", state, error, ledger_id: "ledger", sequence, retained_from: 1 });
  const hostRow: HostTranscriptRow = { id: "host-1", seq: 0, type: "user", content: "opaque", timestamp: "1700000000001" };
  const projection = new HostDeliveryProjection();
  const shown = () => {
    const sends = readChatSends(tab);
    return projection.project(attached([hostRow]), sends).rows.map(({ row }) => deliveryState(deliverySendForRow(sends, row as NormalizedChatMessage)!));
  };
  observe("written", 1);
  assert.deepEqual(shown(), ["sending"]);
  observe("submit_unconfirmed", 2, "agent_kept_unread: opaque");
  assert.deepEqual(shown(), ["uncertain"]);
  observe("delivered", 3);
  assert.deepEqual(shown(), ["delivered"]);
});

test("a message sent into a running turn waits beside the host's row until it is proven, and only that message", () => {
  const row: HostTranscriptRow = { id: "host-1", seq: 0, type: "user", content: "opaque", timestamp: "1700000000001" };
  const reply: HostTranscriptRow = { id: "reply", seq: 1, type: "assistant", content: "answer", timestamp: "1700000000002" };
  for (const [reason, waiting] of [["awaiting_agent_read", "written"], [undefined, "written"]] as const) {
    forgetChatSendsInMemory();
    const tab = `joined-${reason}`;
    addChatSend(tab, { id: "bubble", correlationId: "first", content: "opaque", sentAtMs: 1700000000000 });
    const observe = (state: ChatSendStatus["state"], sequence: number, pending_reason?: string) => observeDeliveryStatus({
      send_id: "host-1", tab_id: tab, correlationId: "first", state, error: null, pending_reason, ledger_id: "ledger", sequence, retained_from: 1 });
    const projection = new HostDeliveryProjection();
    const shown = (rows: readonly HostTranscriptRow[]) => {
      const sends = readChatSends(tab);
      const result = projection.project(attached([...rows, reply]), sends);
      return [
        ...result.rows.filter(({ row: item }) => item.type === "user").map(({ row: item }) => deliveryPresentation(deliverySendForRow(sends, item as NormalizedChatMessage)!)),
        ...result.tail.map(item => deliveryPresentation(item)),
      ];
    };
    observe("written", 1, reason);
    assert.deepEqual(shown([row]), [waiting]);
    if (reason) assert.deepEqual(shown([]), [waiting], "the message stays when the host's row left memory");
    observe("delivered", 2);
    assert.deepEqual(shown([row]), ["delivered"]);
  }
});

test("a message kept unread stays in view after the host's row left memory", () => {
  const reply: HostTranscriptRow = { id: "reply", seq: 0, type: "assistant", content: "answer", timestamp: "1700000000002" };
  const echoed = (error: string): DeliverySend => ({ id: "bubble", correlationId: "first", content: "opaque", sentAtMs: 1700000000000,
    echo: { content: "opaque", timestampMs: 1700000000001 }, status: { ...status, state: "submit_unconfirmed", error } });
  const tailIds = (item: DeliverySend) => new HostDeliveryProjection().project(attached([reply]), [item]).tail.map(row => row.id);
  for (const error of ["agent_kept_unread: opaque", "agent_refused_while_busy: opaque", "agent_may_have_read: opaque", "agent_turn_unanswered: opaque"]) {
    assert.deepEqual(tailIds(echoed(error)), ["bubble"], error);
  }
  assert.deepEqual(tailIds({ ...echoed(""), status: { ...status, state: "delivered" } }), []);
});
