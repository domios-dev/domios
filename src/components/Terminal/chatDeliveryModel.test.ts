import assert from "node:assert/strict";
import { test } from "node:test";
import { applyDeliveryStatus, canDeleteChatSend, canEditChatSend, canRetryChatSend, deliveryError, deliveryState, deliveryPresentation, deliverySendForRow, isWaitingSend, needsAdmissionEvidence, nextUnconfirmedGraceEnd, queuedBehindTurn, reconcileDeliverySnapshot, UNCONFIRMED_GRACE_MS, reconcileDeliveryStatusesModel, reconcileAdmissionEvidence, undeliveredSends, unownedHeldSends, type DeliverySend } from "./chatDeliveryModel";
import { decodeChatSend, encodeChatSend, mergeChatSendRecord } from "./chatSendDurableModel";
import type { ChatSendStatus } from "./chatSendStatus";
import type { MessageSegment } from "@codeterm/chat-core";

const send = (): DeliverySend => ({ id: "bubble", correlationId: "token", content: "opaque", sentAtMs: 1000 });
const status = (state: ChatSendStatus["state"], sequence: number): ChatSendStatus => ({
  tab_id: "tab", send_id: "transaction", state, sequence, ledger_id: "ledger",
  retained_from: 1, error: null, correlationId: "token",
});

test("ledger eviction preserves a proven system failure and its removable body", () => {
  const failed: DeliverySend = { ...send(), content: "", status: { ...status("failed", 1),
    error: "launch_degraded_before_write", system_send: { content: "opaque agent message", sent_at_ms: 1000 } } };
  const reconciled = reconcileDeliverySnapshot(failed, []);
  assert.equal(reconciled, failed);
  assert.equal(deliveryState(reconciled), "failed");
  assert.equal(deliveryError(reconciled), "launch_degraded_before_write");
  assert.equal(reconciled.status?.system_send?.content, "opaque agent message");
  assert.equal(canDeleteChatSend(reconciled), true);
  assert.equal(canRetryChatSend(reconciled), false);
  assert.equal(decodeChatSend(encodeChatSend("tab", reconciled))?.status?.system_send?.content, "opaque agent message");
});

test("settled tokenless and system sends have an exit while active host writes cannot be hidden locally", () => {
  for (const state of ["held", "written", "submit_unconfirmed", "failed", "delivered"] as const) {
    const tracked = applyDeliveryStatus(send(), status(state, 1));
    assert.equal(canDeleteChatSend(tracked), state !== "delivered");
    assert.equal(canRetryChatSend(tracked), state === "failed");
    assert.equal(canEditChatSend(tracked), state === "submit_unconfirmed");
    assert.equal(canDeleteChatSend({ ...tracked, correlationId: undefined }), state === "failed" || state === "submit_unconfirmed");
    const system = { ...tracked, status: { ...tracked.status!, system_send: { content: "opaque", sent_at_ms: 1 } } };
    assert.equal(canDeleteChatSend(system), state === "failed" || state === "submit_unconfirmed");
    assert.equal(canRetryChatSend(system), false);
    assert.equal(canEditChatSend(system), false);
  }
  const tokenless = { ...send(), correlationId: undefined };
  assert.equal(deliveryState(tokenless), "uncertain");
  assert.equal(canDeleteChatSend(tokenless), true);
  assert.equal(canEditChatSend(tokenless), true);
  assert.equal(canRetryChatSend(tokenless), false);
  assert.equal(canDeleteChatSend(send()), false);
  assert.equal(canDeleteChatSend({ ...send(), requestUncertain: true }), true);
});

test("sending becomes delivered without changing the bubble", () => {
  const initial = send();
  assert.equal(deliveryState(initial), "sending");
  const written = applyDeliveryStatus(initial, status("written", 2));
  assert.equal(deliveryState(written), "sending");
  const delivered = applyDeliveryStatus(written, status("delivered", 3));
  assert.equal(deliveryState(delivered), "delivered");
  assert.equal(delivered.id, "bubble");
});

test("held queues and exact evidence delivers the same bubble", () => {
  const queued = applyDeliveryStatus(send(), status("held", 1));
  assert.equal(deliveryState(queued), "queued");
  const delivered = applyDeliveryStatus(queued, status("delivered", 4));
  assert.equal(deliveryState(delivered), "delivered");
  assert.equal(delivered.id, queued.id);
});

test("same delivered ledger version accepts newly available exact row identity", () => {
  const delivered = applyDeliveryStatus(send(), status("delivered", 4));
  const matchedRow = {
    source: { source_session_id: "own-session", record: {
      kind: "structured" as const, thread_id: "own-session", item_id: "native-item",
    } },
    ordinal: 1,
  };

  const enriched = applyDeliveryStatus(delivered, { ...status("delivered", 4), matched_row: matchedRow });

  assert.deepEqual(enriched.matchedRow, matchedRow);
  assert.deepEqual(enriched.status?.matched_row, matchedRow);
});

test("uncertain writes show uncertainty and stale responses cannot downgrade evidence", () => {
  const uncertain = applyDeliveryStatus(send(), status("submit_unconfirmed", 3));
  assert.equal(deliveryState(uncertain), "uncertain");
  assert.equal(applyDeliveryStatus(uncertain, status("held", 1)), uncertain);
  const delivered = applyDeliveryStatus(uncertain, status("delivered", 4));
  assert.equal(applyDeliveryStatus(delivered, status("failed", 5)), delivered);
});

test("Retry's fresh transaction ignores the old failed token", () => {
  const failed = applyDeliveryStatus(send(), status("failed", 4));
  assert.equal(deliveryState(failed), "failed");
  const retry = { ...failed, status: undefined, correlationId: "retry-token" };
  assert.equal(deliveryState(retry), "sending");
  assert.equal(applyDeliveryStatus(retry, status("failed", 5)), retry);
  const delivered = applyDeliveryStatus(retry, { ...status("delivered", 6), send_id: "retry-transaction", correlationId: "retry-token" });
  assert.equal(deliveryState(delivered), "delivered");
  assert.equal(delivered.id, "bubble");
});

test("failure receipt overrides a speculative echo and late held replies cannot undo it", () => {
  const echoed = { ...send(), echo: { content: "opaque", timestampMs: 1000 } };
  const failed = applyDeliveryStatus(echoed, status("failed", 1));
  assert.equal(deliveryState(failed), "failed");
  assert.equal(failed.echo, undefined);
  assert.equal(applyDeliveryStatus(failed, status("held", 1)), failed);
  const delivered = applyDeliveryStatus(failed, status("delivered", 1));
  assert.equal(deliveryState(delivered), "delivered");
});

test("a snapshot started before settlement cannot erase the live failure receipts", () => {
  const requested = [send(), { ...send(), id: "second", correlationId: "second-token" }];
  const failed = requested.map((item) => applyDeliveryStatus(item, {
    ...status("failed", 1), correlationId: item.correlationId, send_id: item.id,
  }));
  const result = reconcileDeliveryStatusesModel(failed, [], requested);
  assert.deepEqual(result, failed);
  assert(result.every((item) => deliveryState(item) === "failed"));
  const current = reconcileDeliveryStatusesModel(failed, [], failed);
  assert(current.every((item) => item.status == null && deliveryState(item) === "uncertain"));
  const echoed = requested.map((item) => ({ ...item, echo: { content: item.content, timestampMs: item.sentAtMs } }));
  const restored = reconcileDeliveryStatusesModel(echoed, failed.map((item) => item.status!), requested);
  assert(restored.every((item) => deliveryState(item) === "failed" && item.echo == null));
});

test("the first failure snapshot applies after an in-flight held response changes both sends", () => {
  const requested = [send(), { ...send(), id: "second", correlationId: "second-token" }];
  const held = requested.map((item) => applyDeliveryStatus(item, {
    ...status("held", 1), correlationId: item.correlationId, send_id: item.id,
  }));
  const receipts = held.map((item) => ({ ...item.status!, state: "failed" as const }));
  const failed = reconcileDeliveryStatusesModel(held, receipts, requested);
  assert(failed.every((item) => deliveryState(item) === "failed"));
  assert.deepEqual(failed.map((item) => item.id), requested.map((item) => item.id));
  const lateHeld = reconcileDeliveryStatusesModel(failed, held.map((item) => item.status!), requested);
  assert(lateHeld.every((item) => deliveryState(item) === "failed"));
});

test("reloaded admissions adopt failed or delivered outcomes from the restarted ledger", () => {
  for (const outcome of ["failed", "delivered"] as const) {
    const reloaded = JSON.parse(JSON.stringify([applyDeliveryStatus(send(), status("held", 10))])) as DeliverySend[];
    const receipt = { ...status(outcome, 1), ledger_id: "restarted-ledger" };
    const result = reconcileDeliveryStatusesModel(reloaded, [receipt]);
    assert.equal(result[0].status?.state, outcome);
    assert.equal(deliveryState(result[0]), outcome);
    assert.equal(result[0].id, reloaded[0].id);
  }
});

test("interrupted admissions leave sending without turning ambiguous responses into Retry", () => {
  for (const requestHadResponse of [false, true, undefined]) {
    for (const evidence of ["present", "absent", "unknown"] as const) {
      const reloaded = JSON.parse(JSON.stringify({ ...send(), requestHadResponse })) as DeliverySend;
      const result = reconcileAdmissionEvidence(reloaded, evidence);
      assert.equal(deliveryState(result), evidence === "absent" && requestHadResponse === false ? "failed" : "uncertain");
    }
  }
  for (const state of ["held", "written", "submit_unconfirmed", "delivered", "failed"] as const) {
    const known = applyDeliveryStatus(send(), status(state, 1));
    assert.equal(reconcileAdmissionEvidence(known, "absent"), known);
  }
});

test("unchanged admission evidence reuses the same delivery record", () => {
  const unknown = reconcileAdmissionEvidence(send(), "unknown");
  assert.equal(unknown.requestUncertain, true);
  assert.equal(reconcileAdmissionEvidence(unknown, "unknown"), unknown);

  const withNoResponse = { ...unknown, requestHadResponse: false };
  const failed = reconcileAdmissionEvidence(withNoResponse, "absent");
  assert.equal(deliveryState(failed), "failed");
  assert.notEqual(failed, withNoResponse);
  assert.equal(reconcileAdmissionEvidence(failed, "absent"), failed);
});

test("a held send names no turn once the runtime has failed", () => {
  const held = applyDeliveryStatus(send(), { ...status("held", 1), pending_reason: "held_active_turn" });
  assert.equal(queuedBehindTurn(held, "working"), true);
  assert.equal(queuedBehindTurn(held, "failed"), false);
  assert.equal(deliveryPresentation(held), "queued");
});

test("only live undelivered sends stay in the body while setup owns it", () => {
  const sends = [
    applyDeliveryStatus({ ...send(), id: "held" }, status("held", 1)),
    applyDeliveryStatus({ ...send(), id: "failed" }, status("failed", 2)),
    { ...applyDeliveryStatus({ ...send(), id: "unconfirmed" }, status("submit_unconfirmed", 3)) },
    { ...send(), id: "sending" },
    applyDeliveryStatus({ ...send(), id: "delivered" }, status("delivered", 4)),
    { ...applyDeliveryStatus({ ...send(), id: "dismissed" }, status("failed", 5)), dismissed: true },
  ];
  assert.deepEqual(undeliveredSends(sends).map((item) => item.id), ["held", "failed", "unconfirmed", "sending"]);
});

test("a held status with no local send counts as queued elsewhere; settled and owned ones do not", () => {
  const own = send();
  const other = { ...status("held", 1), send_id: "other", correlationId: "other-token" };
  assert.equal(unownedHeldSends([own], [status("held", 1), other]), 1);
  assert.equal(unownedHeldSends([own], [{ ...other, state: "written" }, { ...other, send_id: "failed", state: "failed" }]), 0);
  assert.equal(unownedHeldSends([], [{ ...other, system_send: { content: "opaque", sent_at_ms: 1 } }]), 0);
  assert.equal(unownedHeldSends([], [{ ...other, correlationId: undefined }]), 0);
});

test("written and unconfirmed receipts keep their own presentation through another turn", () => {
  const written = applyDeliveryStatus(send(), status("written", 2));
  const unconfirmed = applyDeliveryStatus(written, status("submit_unconfirmed", 3));
  const before = JSON.stringify(unconfirmed);
  assert.equal(deliveryPresentation(written), "written");
  assert.equal(deliveryPresentation(unconfirmed), "uncertain");
  for (const activity of ["working", "idle", "starting", "waiting-on-user", "failed"] as const) {
    assert.equal(queuedBehindTurn(written, activity), false, activity);
    assert.equal(queuedBehindTurn(unconfirmed, activity), false, activity);
  }
  assert.equal(JSON.stringify(unconfirmed), before, "presentation never rewrites the receipt");
  const delivered = applyDeliveryStatus(unconfirmed, status("delivered", 4));
  for (const activity of ["working", "idle"] as const) {
    assert.equal(deliveryPresentation(delivered), "delivered");
    assert.equal(queuedBehindTurn(delivered, activity), false);
  }
});

test("a written prompt the agent refused while busy stays uncertain during the turn", () => {
  const refused = applyDeliveryStatus(send(), { ...status("submit_unconfirmed", 2), error: "agent_refused_while_busy: opaque" });
  assert.equal(deliveryPresentation(refused), "uncertain");
  assert.equal(queuedBehindTurn(refused, "working"), false);
});

test("a claim changes only a held receipt to sending", () => {
  for (const [ledgerState, expected] of [["failed", "failed"], ["held", "sending"], ["delivered", "delivered"]] as const) {
    const current = applyDeliveryStatus(send(), status(ledgerState, 2));
    assert.equal(deliveryPresentation(current, true), expected);
  }
});

test("each canonical send row keeps its own delivery state even when two receipts name the same provider record", () => {
  const first = applyDeliveryStatus(send(), status("held", 1));
  const match = { source: { source_session_id: "own", record: {
    kind: "structured" as const, thread_id: "own", item_id: "folded",
  } }, ordinal: 2 };
  const second = applyDeliveryStatus({ ...send(), id: "later", correlationId: "later" }, {
    ...status("delivered", 2), send_id: "later-tx", correlationId: "later", matched_row: match,
  });
  const row = { id: "transaction", type: "user" as const, content: "first and later", runtimeSourceItemId: "folded", sourceSessionId: "own" };
  assert.equal(deliveryPresentation(deliverySendForRow([first, second], row)!), "queued");
  assert.equal(deliveryPresentation(deliverySendForRow([first, second], { ...row, id: "later-tx" })!), "delivered");
  assert.equal(deliveryPresentation(deliverySendForRow([first, second], { ...row, sourceSessionId: "other" })!), "queued");
});

test("held input settles as uncertain when a current ledger snapshot omits it without inventing Retry", () => {
  const held = applyDeliveryStatus(send(), { ...status("held", 1), pending_reason: "held_active_turn" });
  const restored = JSON.parse(JSON.stringify(held)) as DeliverySend;
  const updated = applyDeliveryStatus(restored, { ...held.status!, sequence: 2 });
  assert.equal(reconcileDeliveryStatusesModel([updated], [], [restored])[0], updated);

  const reconciled = reconcileDeliveryStatusesModel([restored], [])[0];
  assert.equal(reconciled.status?.state, "submit_unconfirmed");
  assert.equal(reconciled.status?.pending_reason, undefined);
  assert.equal(deliveryState(reconciled), "uncertain");
  assert.equal(deliveryPresentation(reconciled), "uncertain");
  assert.equal(canRetryChatSend(reconciled), false);
  const delivered = reconcileDeliveryStatusesModel([reconciled], [status("delivered", 2)])[0];
  assert.equal(deliveryPresentation(delivered), "delivered");
  assert.equal(deliveryState(delivered), "delivered");
  assert.equal(delivered.id, held.id);

  const cloudHeld = applyDeliveryStatus(send(), { ...status("held", 1), ledger_id: "cloud-wake-hold" });
  assert.equal(reconcileDeliveryStatusesModel([cloudHeld], [])[0], cloudHeld);
});

test("a written bubble missing from the restarted ledger settles as uncertain without Retry", () => {
  const beforeRestart = applyDeliveryStatus(send(), status("written", 1));
  const persisted = JSON.parse(JSON.stringify(beforeRestart)) as DeliverySend;
  const reconciled = reconcileDeliveryStatusesModel([persisted], [])[0];
  assert.equal(deliveryState(reconciled), "uncertain");
  assert.equal(reconciled.id, persisted.id);
  assert.equal(reconciled.status?.state, "submit_unconfirmed");
  assert.equal(reconciled.requestFailed, false);
});

test("settlement wins over delayed written callbacks and still accepts exact delivery", () => {
  const written = applyDeliveryStatus(send(), status("written", 1));
  const settled = applyDeliveryStatus(written, status("submit_unconfirmed", 1));
  assert.equal(applyDeliveryStatus(settled, status("written", 1)), settled);
  assert.equal(deliveryState(applyDeliveryStatus(settled, status("delivered", 1))), "delivered");
});

test("same-sequence host-segment enrichment updates system_send and survives later plain status", () => {
  const wire = '<domios from="tab" label="Dumas" tab="duma0001">opaque body</domios>';
  const segments: MessageSegment[] = [{
    type: "frame", kind: "tab", from: "tab",
    attrs: { from: "tab", label: "Dumas", tab: "duma0001" }, body: "opaque body", tip: null,
  }];
  const base: DeliverySend = { id: "dumas", correlationId: "token", content: wire, sentAtMs: 1000 };

  const bare = applyDeliveryStatus(base, status("written", 1));
  const upgradedFromBare = applyDeliveryStatus(bare, {
    ...status("written", 1),
    system_send: { content: wire, sent_at_ms: 1000, segments, segments_version: 2 },
  });
  assert.notEqual(upgradedFromBare, bare);
  assert.deepEqual(upgradedFromBare.status?.system_send?.segments, segments);

  const initial = applyDeliveryStatus(base, {
    ...status("written", 1),
    system_send: { content: wire, sent_at_ms: 1000 },
  });
  assert.equal(initial.status?.system_send?.segments, undefined);

  const enriched = applyDeliveryStatus(initial, {
    ...status("written", 1),
    system_send: { content: wire, sent_at_ms: 1000, segments, segments_version: 2 },
  });
  assert.notEqual(enriched, initial);
  assert.deepEqual(enriched.status?.system_send?.segments, segments);
  assert.equal(enriched.status?.system_send?.segments_version, 2);

  const sameAgain = applyDeliveryStatus(enriched, {
    ...status("written", 1),
    system_send: { content: wire, sent_at_ms: 1000, segments: structuredClone(segments), segments_version: 2 },
  });
  assert.equal(sameAgain, enriched, "identical system_send preserves referential stability");

  const deliveredPlain = applyDeliveryStatus(enriched, {
    ...status("delivered", 2),
    system_send: { content: wire, sent_at_ms: 1000 },
  });
  assert.equal(deliveredPlain.status?.state, "delivered");
  assert.deepEqual(deliveredPlain.status?.system_send?.segments, segments);
  assert.equal(deliveredPlain.status?.system_send?.segments_version, 2);

  const deliveredWithoutSystemSend = applyDeliveryStatus(enriched, status("delivered", 2));
  assert.deepEqual(deliveredWithoutSystemSend.status?.system_send?.segments, segments);
});

test("persisted remote 422 source_attachment_path refusal surfaces as a retryable, removable bubble failure", () => {
  const legacy: DeliverySend = {
    id: "legacy-422",
    correlationId: "legacy-422",
    content: "check image",
    sentAtMs: 2000,
    requestUncertain: true,
    remoteFailure: {
      status: 422,
      path: "/api/mesh/relay-to",
      code: "source_attachment_path",
      raw: "/api/mesh/relay-to → HTTP 422: source_attachment_path: opaque",
      fromPeer: false,
      neverWritten: false,
      state: "generic",
      at: 2000,
    },
  };
  assert.equal(deliveryState(legacy), "failed");
  assert.match(deliveryError(legacy) ?? "", /Attachment could not be transferred/);
  assert.equal(canRetryChatSend(legacy), true);
  assert.equal(canDeleteChatSend(legacy), true);
  assert.equal(reconcileAdmissionEvidence(legacy, "unknown"), legacy);
});

test("an ordinary send goes from sending to delivered without passing through uncertainty", () => {
  const seen: string[] = [];
  const observe = (item: DeliverySend) => { seen.push(deliveryPresentation(item)); return item; };
  let tracked = observe(send());
  assert.equal(needsAdmissionEvidence(tracked, true), false);
  assert.equal(needsAdmissionEvidence(tracked, false), true);
  tracked = observe(applyDeliveryStatus(tracked, status("written", 1)));
  assert.equal(needsAdmissionEvidence(tracked, false), false);
  tracked = observe(applyDeliveryStatus(tracked, status("delivered", 2)));
  assert.deepEqual(seen, ["sending", "written", "delivered"]);
  assert.equal(deliveryPresentation(applyDeliveryStatus(send(), status("submit_unconfirmed", 1))), "uncertain");
  assert.equal(deliveryPresentation(reconcileAdmissionEvidence(send(), "unknown")), "uncertain");
});

test("the live held, written, submit_unconfirmed, delivered sequence never presents uncertainty", () => {
  // Captured on DEV perf: queued +49 ms, written +74 ms, ledger submit_unconfirmed +137 ms, delivered +352 ms.
  const at = 1_800_000_000_000;
  const steps: Array<[ChatSendStatus, number]> = [
    [status("held", 1), at + 49], [status("written", 2), at + 74],
    [status("submit_unconfirmed", 3), at + 137], [status("delivered", 4), at + 352],
  ];
  let tracked = send();
  const seen = [deliveryPresentation(tracked, false, at)];
  for (const [next, observedAt] of steps) {
    tracked = applyDeliveryStatus(tracked, next, observedAt);
    seen.push(deliveryPresentation(tracked, false, observedAt));
  }
  assert.deepEqual(seen, ["sending", "queued", "written", "written", "delivered"]);

  // The grace runs from the live write, so a settle after recovery is uncertain at once.
  const written = applyDeliveryStatus(send(), status("written", 2), at);
  const unconfirmed = applyDeliveryStatus(written, status("submit_unconfirmed", 3), at + 137);
  assert.equal(deliveryState(unconfirmed), "uncertain");
  assert.equal(nextUnconfirmedGraceEnd([unconfirmed], at + 137), at + UNCONFIRMED_GRACE_MS);
  assert.equal(nextUnconfirmedGraceEnd([{ ...unconfirmed, dismissed: true }], at + 137), null);
  assert.equal(deliveryPresentation(unconfirmed, false, at + UNCONFIRMED_GRACE_MS - 1), "written");
  assert.equal(deliveryPresentation(unconfirmed, false, at + UNCONFIRMED_GRACE_MS), "uncertain");
  assert.equal(nextUnconfirmedGraceEnd([unconfirmed], at + UNCONFIRMED_GRACE_MS), null);
  assert.equal(deliveryPresentation(applyDeliveryStatus(unconfirmed, status("submit_unconfirmed", 4), at + 9_000), false, at + 9_000), "written");
  const lateSettle = applyDeliveryStatus(written, status("submit_unconfirmed", 3), at + 12_000);
  assert.equal(deliveryPresentation(lateSettle, false, at + 12_000), "uncertain");

  // A ledger read never stamps a write, and a ledger that dropped the write leaves no grace.
  const snapshotWritten = reconcileDeliveryStatusesModel([send()], [status("written", 2)])[0];
  const snapshotSettled = reconcileDeliveryStatusesModel([snapshotWritten], [status("submit_unconfirmed", 3)])[0];
  assert.equal(deliveryPresentation(snapshotSettled, false, at + 137), "uncertain");
  const liveThenRead = reconcileDeliveryStatusesModel([written], [status("submit_unconfirmed", 3)])[0];
  assert.equal(deliveryPresentation(liveThenRead, false, at + 137), "written");
  assert.equal(deliveryPresentation(liveThenRead, false, at + 12_000), "uncertain");
  const lostRecord = reconcileDeliverySnapshot(written, []);
  assert.equal(deliveryPresentation(lostRecord, false, at + 137), "uncertain");

  const restored = applyDeliveryStatus(send(), status("submit_unconfirmed", 3));
  assert.equal(deliveryPresentation(restored, false, at), "uncertain");
  const unseenWrite = applyDeliveryStatus(send(), status("submit_unconfirmed", 3), at + 137);
  assert.equal(deliveryPresentation(unseenWrite, false, at + 137), "uncertain");
  const refused = applyDeliveryStatus(written, { ...status("submit_unconfirmed", 3), error: "agent_refused_while_busy: opaque" }, at + 137);
  assert.equal(deliveryPresentation(refused, false, at + 137), "uncertain");
});

test("waiting message requeues cleanly on Stop, rejects stale replays, and settles delivered across reload", () => {
  const at = 1_800_000_000_000;
  const tab = "tab-harb34";
  const record = { kind: "jsonl" as const, incarnation: "s-claude", record_start: 400, record_row: 0 };
  const statusBase = { tab_id: tab, send_id: "tx-q1", correlationId: "opt-q1", sequence: 2, ledger_id: "ledger", retained_from: 1, error: null };
  const initial: DeliverySend = {
    id: "opt-q1", correlationId: "opt-q1", content: "follow up after stop", sentAtMs: at + 150,
  };

  // 0. Real chat_send_text admission starts with state "held", which sets wasHeld: true.
  const admitted = applyDeliveryStatus(initial, { ...statusBase, state: "held" });
  assert.equal(admitted.wasHeld, true);
  assert.equal(isWaitingSend(admitted, new Map([["tx-q1", admitted.status!]]), "working"), false,
    "plain held without held_active_turn does not promise Stop sends it");
  for (const reason of ["awaiting_agent_ready", "runtime_recovery", "stopped_by_person", "provider_switch"]) {
    const nonTurn = applyDeliveryStatus(initial, { ...statusBase, state: "held", pending_reason: reason });
    assert.equal(isWaitingSend(nonTurn, new Map([["tx-q1", nonTurn.status!]]), "working"), false, reason);
  }
  const activeTurnHold = applyDeliveryStatus(initial, { ...statusBase, state: "held", pending_reason: "held_active_turn" });
  assert.equal(isWaitingSend(activeTurnHold, new Map([["tx-q1", activeTurnHold.status!]]), "working"), true);

  // 1. Mid-turn queued on Claude: written with pending_reason "queued_in_turn" (wasHeld stays true from admission).
  const queuedInTurn = applyDeliveryStatus(admitted, { ...statusBase, state: "written", pending_reason: "queued_in_turn" });
  assert.equal(queuedInTurn.wasHeld, true);
  assert.equal(deliveryPresentation(queuedInTurn), "written");
  assert.equal(queuedBehindTurn(queuedInTurn, "working"), true);
  assert.equal(isWaitingSend(queuedInTurn, new Map([["tx-q1", queuedInTurn.status!]]), "working"), true);
  const turnStarter = applyDeliveryStatus(
    { id: "opt-start", correlationId: "opt-start", content: "start", sentAtMs: at },
    { ...statusBase, send_id: "tx-start", correlationId: "opt-start", sequence: 1, state: "written", pending_reason: undefined },
  );
  assert.equal(isWaitingSend(turnStarter, new Map([["tx-start", turnStarter.status!]]), "working"), false);

  // Stale out-of-order held (held_active_turn) after written is still rejected.
  const staleHeld = applyDeliveryStatus(queuedInTurn, { ...statusBase, state: "held", pending_reason: "held_active_turn" });
  assert.equal(staleHeld, queuedInTurn);

  // 2. Stop proves unread -> daemon transitions same send_id/sequence to held with pending_reason "sending_after_stop".
  const requeued = applyDeliveryStatus(queuedInTurn, { ...statusBase, state: "held", pending_reason: "sending_after_stop" });
  assert.equal(requeued.status?.state, "held");
  assert.equal(requeued.status?.pending_reason, "sending_after_stop");
  assert.equal(requeued.wasHeld, true);
  assert.equal(deliveryState(requeued), "queued");
  assert.equal(isWaitingSend(requeued, new Map([["tx-q1", requeued.status!]]), "working"), false);
  assert.equal(canRetryChatSend(requeued), false);

  // 3. Turn 2 submits immediately: written (pending_reason: null), and stale sending_after_stop replay is rejected.
  const writtenTurn2 = applyDeliveryStatus(requeued, { ...statusBase, state: "written", pending_reason: undefined });
  assert.equal(writtenTurn2.status?.state, "written");
  assert.equal(applyDeliveryStatus(writtenTurn2, { ...statusBase, state: "held", pending_reason: "sending_after_stop" }), writtenTurn2);

  // 4. Turn 2 settles delivered; reload and cross-window merge preserve delivered state without Retry.
  const delivered = applyDeliveryStatus(writtenTurn2, {
    ...statusBase, state: "delivered", pending_reason: undefined,
    matched_row: { source: { source_session_id: "s-claude", record }, ordinal: 1 },
  });
  const decoded = decodeChatSend(encodeChatSend(tab, delivered))!;
  assert.equal(deliveryState(decoded), "delivered");
  const secondWindow = mergeChatSendRecord(queuedInTurn, initial, delivered);
  assert.equal(deliveryState(secondWindow), "delivered");
  assert.equal(canRetryChatSend(delivered), false);
});

test("proven unread input can return to either Stop hold and rejects late replays after resume", () => {
  for (const reason of ["stopped_by_person", "stopped_by_agent"]) {
    const at = 1_800_000_000_000;
    const tab = "tab-held-agent";
    const wire = '<domios from="tab" label="Peer" tab="peer0001">hello from peer</domios>';
    const statusBase = {
      tab_id: tab, send_id: "tx-peer", correlationId: "peer-1", sequence: 2, ledger_id: "ledger",
      retained_from: 1, error: null, system_send: { content: wire, sent_at_ms: at + 150 },
    };
    const initial: DeliverySend = { id: "tx-peer", correlationId: "peer-1", content: wire, sentAtMs: at + 150 };
    const admitted = applyDeliveryStatus(initial, { ...statusBase, state: "held" });
    const writtenMidTurn = applyDeliveryStatus(admitted, { ...statusBase, state: "written", pending_reason: "queued_in_turn" });

    const parked = applyDeliveryStatus(writtenMidTurn, { ...statusBase, state: "held", pending_reason: reason });
    assert.equal(parked.status?.state, "held", "written(queued_in_turn) -> held(stopped_by_person) must be admitted");
    assert.equal(parked.status?.pending_reason, reason);
    assert.equal(deliveryState(parked), "queued");
    const decoded = decodeChatSend(encodeChatSend(tab, parked))!;
    assert.equal(decoded.status?.pending_reason, reason);
    assert.equal(deliveryState(decoded), "queued");

    const resumed = applyDeliveryStatus(parked, { ...statusBase, state: "written", pending_reason: undefined });
    assert.equal(resumed.status?.state, "written");
    assert.equal(applyDeliveryStatus(resumed, { ...statusBase, state: "held", pending_reason: reason }), resumed);
  }
});

test("Stop waiting count includes every host-held message and bridges admission-to-steer without dropping", () => {
  const at = 1_800_000_000_000;
  const tab = "tab-stop-count";
  const makeSend = (n: number): DeliverySend => ({
    id: `opt-${n}`, correlationId: `opt-${n}`, content: `queued ${n}`, sentAtMs: at + n * 10,
  });
  const makeStatus = (n: number, state: ChatSendStatus["state"], pendingReason?: string): ChatSendStatus => ({
    tab_id: tab, send_id: `tx-${n}`, correlationId: `opt-${n}`, state, pending_reason: pendingReason,
    error: null, ledger_id: "ledger", sequence: n, retained_from: 1,
  });
  const countWaiting = (sends: readonly DeliverySend[]) => {
    const ledger = new Map(sends.flatMap(s => s.status ? [[s.status.send_id, s.status] as const] : []));
    return sends.filter(s => isWaitingSend(s, ledger, "working")).length;
  };

  // Host-queued runtime (e.g. non-steering ACP): all 3 queued messages carry held_active_turn.
  const hostHeld = [1, 2, 3].map(n => applyDeliveryStatus(makeSend(n), makeStatus(n, "held", "held_active_turn")));
  assert.equal(countWaiting(hostHeld), 3);

  // Queued mid-turn runtime (Claude SDK): 2 already queued_in_turn + 3rd newly admitted as held_active_turn
  // counts all 3 immediately, then keeps counting 3 once the 3rd transitions to queued_in_turn.
  const mixed = [
    applyDeliveryStatus(hostHeld[0], makeStatus(1, "written", "queued_in_turn")),
    applyDeliveryStatus(hostHeld[1], makeStatus(2, "written", "queued_in_turn")),
    hostHeld[2],
  ];
  assert.equal(countWaiting(mixed), 3);
  const allSteered = [mixed[0], mixed[1], applyDeliveryStatus(mixed[2], makeStatus(3, "written", "queued_in_turn"))];
  assert.equal(countWaiting(allSteered), 3);

  // After Stop withdraws them for the next turn (sending_after_stop), none count as still waiting behind Turn 1.
  const afterStop = allSteered.map((send, i) => applyDeliveryStatus(send, makeStatus(i + 1, "held", "sending_after_stop")));
  assert.equal(countWaiting(afterStop), 0);

  // Flushed unwithdrawable batch (awaiting_agent_read): NOT counted as Stop-queued; Stop settles to
  // honest submit_unconfirmed (agent_may_have_read) rather than replaying.
  const flushedAwaiting = [1, 2].map(n =>
    applyDeliveryStatus(makeSend(n), makeStatus(n, "written", "awaiting_agent_read")),
  );
  assert.equal(countWaiting(flushedAwaiting), 0);
  const flushedAfterStop = flushedAwaiting.map((send, i) =>
    applyDeliveryStatus(send, {
      ...makeStatus(i + 1, "submit_unconfirmed"),
      error: "agent_may_have_read: The agent stopped before it showed it had read this message.",
    }),
  );
  assert.deepEqual(flushedAfterStop.map(s => deliveryState(s)), ["uncertain", "uncertain"]);
  assert.equal(countWaiting(flushedAfterStop), 0);

  // Kept-unread batch (agent_kept_unread): every member shows uncertain (neither failed/lost nor counted as waiting),
  // persists across reload, and confirms delivered when the next turn completes with evidence.
  const keptBatch = [1, 2].map(n =>
    applyDeliveryStatus(makeSend(n), {
      ...makeStatus(n, "submit_unconfirmed"),
      error: "agent_kept_unread: The turn ended before the agent showed it had read this message.",
    }),
  );
  assert.deepEqual(keptBatch.map(s => deliveryState(s)), ["uncertain", "uncertain"]);
  assert.equal(countWaiting(keptBatch), 0);
  const keptReloaded = keptBatch.map((s, i) => decodeChatSend(encodeChatSend(tab, s, i, i))!);
  assert.deepEqual(keptReloaded.map(s => deliveryState(s)), ["uncertain", "uncertain"]);
  assert.ok(keptReloaded.every(s => s.status?.error?.startsWith("agent_kept_unread:")));
  const confirmedNextTurn = keptReloaded.map((send, i) =>
    applyDeliveryStatus(send, makeStatus(i + 1, "delivered")),
  );
  assert.deepEqual(confirmedNextTurn.map(s => deliveryState(s)), ["delivered", "delivered"]);
});
