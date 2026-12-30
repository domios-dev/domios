import assert from "node:assert/strict";
import { test } from "node:test";
import type { HostTranscriptRow, NormalizedChatMessage } from "@codeterm/chat-core";
import { HostDeliveryProjection } from "./hostDeliveryRows";
import { deliverySendForRow, type DeliverySend } from "./chatDeliveryModel";

const row = (id: string, seq = 1): HostTranscriptRow & NormalizedChatMessage => ({ id, seq, type: "user", content: "opaque" });
const list = (rows: HostTranscriptRow[]) => ({ rows, phase: "attached" as const, epoch: "epoch" });
const receipt = (id: string, state: "held" | "failed" | "submit_unconfirmed" | "written" | "delivered"): DeliverySend => ({
  id, correlationId: id, content: "opaque", sentAtMs: 1,
  status: { tab_id: "reader", send_id: id, correlationId: id, state, sequence: 1, retained_from: 1,
    ledger_id: "ledger", error: state === "failed" ? "opaque" : null },
});

test("W1: a host row carries its exact receipt and actions in place before delivery, with no second tail bubble", () => {
  for (const state of ["failed", "submit_unconfirmed", "written", "delivered"] as const) {
    const projection = new HostDeliveryProjection(), send = receipt("own", state), own = row("own");
    const result = projection.project(list([row("before", 0), own, row("after", 2)]), [send]);
    assert.deepEqual(result.rows.map(value => value.row.id), ["before", "own", "after"]);
    assert.equal(result.rows[1].row, own); assert.equal(result.rows[1].receipt, send);
    assert.equal(deliverySendForRow([send], own), send, "the rendered row keeps the same receipt and actions");
    assert.deepEqual(result.tail, []);
  }
});

test("only absent undelivered receipts form the tail; identical text and clocks never match another ID", () => {
  const projection = new HostDeliveryProjection();
  const send = receipt("own", "failed");
  const result = projection.project(list([row("somebody-else")]), [send, receipt("old-delivered", "delivered")]);
  assert.equal(result.rows[0].receipt, undefined); assert.deepEqual(result.tail, [send]);
  assert.equal(deliverySendForRow([send], { ...row("somebody-else"), correlationId: send.correlationId }), undefined);
});

test("a previously painted input survives delivered-before-row, hands off once, and never resurrects on row removal or remount", () => {
  const projection = new HostDeliveryProjection();
  assert.equal(projection.project(list([]), [receipt("own", "written")]).tail.length, 1);
  assert.equal(projection.project(list([]), [receipt("own", "delivered")]).tail.length, 1);
  const handoff = projection.project(list([row("own")]), [receipt("own", "delivered")]);
  assert.equal(handoff.rows.length, 1); assert.equal(handoff.tail.length, 0);
  assert.equal(projection.project(list([]), [receipt("own", "delivered")]).tail.length, 0);
  assert.equal(new HostDeliveryProjection().project(list([]), [receipt("own", "delivered")]).tail.length, 0);
});

test("dismissal removes a tail bubble and a host send ID, not content/correlation guesses, selects the row", () => {
  const projection = new HostDeliveryProjection();
  const send = receipt("local-admission", "written");
  send.status = { ...send.status!, send_id: "host-owned" };
  const represented = projection.project(list([row("host-owned")]), [send]);
  assert.equal(represented.rows[0].receipt, send); assert.equal(represented.tail.length, 0);
  assert.equal(deliverySendForRow([send], { ...row("segment"), sourceMessageId: "host-owned" }), send);
  const other = receipt("segment", "failed");
  assert.equal(deliverySendForRow([send, other], { ...row("segment"), sourceMessageId: "host-owned" }), other);
  projection.project(list([]), [send]);
  assert.equal(projection.project(list([]), [{ ...send, dismissed: true }]).tail.length, 0);
});

test("before an attach page the view is exactly the kept picture or empty, never newly hydrated receipts", () => {
  const projection = new HostDeliveryProjection();
  const sends = Array.from({ length: 16 }, (_, index) => receipt(`relay-${index}`, "delivered"));
  const loading = { rows: [], epoch: null, phase: "attaching" as const };
  assert.deepEqual(projection.project(loading, sends), { rows: [], tail: [] });
  const picture = projection.project(list([row("old")]), []);
  assert.equal(projection.project(loading, [...sends, receipt("pending", "written")]), picture);
  const restored = ["held", "failed", "submit_unconfirmed"].map((state, index) => ({
    ...receipt(`unsettled-${index}`, state as "held" | "failed" | "submit_unconfirmed"), restored: true,
  }));
  const waiting = [...sends, ...restored];
  assert.deepEqual(projection.project(loading, waiting).tail, []);
  assert.deepEqual(projection.project({ ...loading, phase: "failed" }, waiting).tail, restored,
    "the phase transition alone reveals restored undelivered receipts when no page is coming");
  assert.deepEqual(projection.project({ ...loading, phase: "failed" }, waiting.map(send => ({ ...send, dismissed: true }))).tail, []);
  const finished = projection.project(list(sends.map((send, index) => row(send.id, index))), sends);
  assert.deepEqual(finished.rows.map(entry => entry.row.id), ["relay-0", "relay-1", "relay-2", "relay-3", "relay-4", "relay-5",
    "relay-6", "relay-7", "relay-8", "relay-9", "relay-10", "relay-11", "relay-12", "relay-13", "relay-14", "relay-15"]);
  assert.deepEqual(finished.tail, []);
});

test("fresh local admissions remain below the kept picture through attach failure and delivery, while old receipts stay hidden", () => {
  const historical = { ...receipt("historical-local", "delivered"), ownedLocally: true };
  const projection = new HostDeliveryProjection([row("kept")], [historical]);
  const pending = { rows: [row("kept")], epoch: "epoch", phase: "attaching" as const };
  const restored = Array.from({ length: 16 }, (_, index) => ({ ...receipt(`old-${index}`, "delivered"), restored: true }));
  assert.deepEqual(projection.project(pending, [historical, ...restored]).tail, []);
  const failed = { ...receipt("fresh", "failed"), ownedLocally: true };
  assert.deepEqual(projection.project({ ...pending, phase: "failed" }, [historical, ...restored, failed]).tail, [failed]);
  assert.equal(deliverySendForRow([failed], row("fresh")), failed);
  const delivered = { ...receipt("fresh", "delivered"), ownedLocally: true };
  assert.deepEqual(projection.project({ ...pending, phase: "failed" }, [historical, ...restored, delivered]).tail, [delivered]);
  const handedOff = projection.project({ ...list([row("kept"), row("fresh", 2)]), epoch: "current-epoch" }, [historical, ...restored, delivered]);
  assert.deepEqual(handedOff.tail, []); assert.equal(handedOff.rows[1].receipt, delivered);
  const fast = { ...receipt("fast-local", "delivered"), ownedLocally: true };
  assert.deepEqual(projection.project({ ...pending, phase: "failed" }, [historical, ...restored, delivered, fast]).tail, [fast],
    "an admission and its status in the same commit still retain the new local bubble");
});

test("painted ownership follows the local receipt when the first status adopts a different native send ID", () => {
  for (const phase of ["attached", "attaching", "failed"] as const) {
    const projection = new HostDeliveryProjection();
    const local: DeliverySend = { id: "local-I", correlationId: "local-I", content: "opaque", sentAtMs: 1, ownedLocally: true };
    const current = { ...list([]), phase };
    assert.deepEqual(projection.project(current, [local]).tail, [local]);
    const delivered = { ...local, status: { ...receipt("native-D", "delivered").status!, correlationId: "local-I" } };
    assert.deepEqual(projection.project(current, [delivered, receipt("old", "delivered")]).tail, [delivered]);
    const handoff = projection.project(list([row("native-D")]), [delivered]);
    assert.deepEqual(handoff.tail, []); assert.equal(handoff.rows[0].receipt, delivered);
    assert.equal(deliverySendForRow([delivered], row("native-D")), delivered);
    assert.equal(deliverySendForRow([delivered], row("local-I")), undefined, "canonical matching uses only the native ID after adoption");
  }
});
