import assert from "node:assert/strict";
import { test } from "node:test";
import { applyDeliveryStatus, canDeleteChatSend, canEditChatSend, canRetryChatSend, deliveryError, deliveryState, deliveryPresentation, isWaitingSend, needsAdmissionEvidence, nextUnconfirmedGraceEnd, queuedBehindTurn, reconcileDeliverySnapshot, UNCONFIRMED_GRACE_MS, sendForRow, reconcileDeliveryStatusesModel, reconcileAdmissionEvidence, deliveryProjectionSends, undeliveredSends, unownedHeldSends, visibleDeliveryRows, type DeliverySend } from "./chatDeliveryModel";
import { deliverySendForRow, sendMatchesRow, sendsForRow } from "./chatDeliveryModel";
import { chatSendDismissalIdentity, chatSendDismissalMatchesIdentity, decodeChatSend, encodeChatSend, encodeChatSendDismissalMarker, mergeChatSendRecord } from "./chatSendDurableModel";
import { createTranscriptState, reduceTranscript, projectTranscript } from "@codeterm/chat-core";
import { createDeliveryProjectionMemory, queuedDeliveryIds, stableDeliveryEntries } from "./chatDeliveryProjection";
import { addChatSend, beginChatSendRetry, forgetChatSendsInMemory, observeDeliveryStatus, readChatSends } from "./chatSendStore";
import type { ChatSendStatus } from "./chatSendStatus";
import type { MessageSegment, NormalizedChatMessage } from "@codeterm/chat-core";

const send = (): DeliverySend => ({ id: "bubble", correlationId: "token", content: "opaque", sentAtMs: 1000 });
const status = (state: ChatSendStatus["state"], sequence: number): ChatSendStatus => ({
  tab_id: "tab", send_id: "transaction", state, sequence, ledger_id: "ledger",
  retained_from: 1, error: null, correlationId: "token",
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

test("failed and uncertain formerly held sends return to send-time placement across reload", () => {
  const at = 1_800_000_000_000;
  const transcript = reduceTranscript(createTranscriptState(), { kind: "snapshot", authority: { sourceSessionId: "own", sessionBindingNonce: "launch" }, range: null,
    rows: [{ id: "reply", type: "assistant", content: "later", timestamp: String(at + 1000) }] }).state;
  const held = applyDeliveryStatus({ ...send(), sentAtMs: at }, status("held", 1));
  for (const state of ["failed", "submit_unconfirmed"] as const) {
    const settled = applyDeliveryStatus(held, status(state, 2));
    for (const value of [settled, JSON.parse(JSON.stringify(settled)) as DeliverySend]) {
      assert.deepEqual(projectTranscript(transcript, deliveryProjectionSends([value])).rows.map(row => row.id), ["bubble", "reply"]);
    }
  }
});

test("own send ordering stays at send time through admission and delivery, and waits at the tail while held", () => {
  const at = 1_800_000_000_000;
  const transcript = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority: { sourceSessionId: "own", sessionBindingNonce: "launch" }, range: null,
    rows: [
      { id: "earlier", type: "assistant", content: "before", timestamp: String(at - 1000) },
      { id: "later", type: "assistant", content: "after", timestamp: String(at + 1000) },
    ],
  }).state;
  let current: DeliverySend = { ...send(), sentAtMs: at };
  for (const [index, state] of ([undefined, "held", "written", "submit_unconfirmed", "delivered"] as const).entries()) {
    if (state) current = applyDeliveryStatus(current, status(state, index));
    for (const value of [current, JSON.parse(JSON.stringify(current)) as DeliverySend]) {
      assert.deepEqual(projectTranscript(transcript, deliveryProjectionSends([value])).rows.map(row => row.id),
        state === "held" ? ["earlier", "later", "bubble"] : ["earlier", "bubble", "later"]);
    }
  }
});

test("one send keeps one bubble when the host's row renders its attachment differently, through status, echo and reload", () => {
  const at = 1_800_000_000_000;
  const local = `opaque <domios type="attachment" kind="image" path="local/shot.png" label="first" /> tail`;
  const recorded = `opaque <domios type="attachment" kind="image" path="inbox/copy-shot.png" label="second" /> tail`;
  const segments: MessageSegment[] = [{ type: "text", text: "opaque " },
    { type: "attachment", kind: "image", path: "inbox/copy-shot.png", label: "second", body: null, status: null },
    { type: "text", text: " tail" }];
  const attachments = [{ id: "attachment:local/shot.png", mimeType: "image/png", path: "inbox/copy-shot.png" }];
  const transcript = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority: { sourceSessionId: "own", sessionBindingNonce: "launch" }, range: null,
    rows: [
      { id: "transaction", type: "user", content: recorded, segments, attachments, timestamp: String(at + 5) },
      { id: "reply", type: "assistant", content: "later", timestamp: String(at + 1000) },
    ],
  }).state;
  for (const state of ["written", "submit_unconfirmed", "delivered"] as const) {
    const tracked = applyDeliveryStatus({ ...send(), content: local, sentAtMs: at }, status(state, 1));
    for (const value of [tracked, JSON.parse(JSON.stringify(tracked)) as DeliverySend]) {
      const projected = projectTranscript(transcript, deliveryProjectionSends([value]));
      assert.deepEqual(projected.rows.map(row => row.id), ["transaction", "reply"], state);
      assert.deepEqual(projected.pending, [], state);
      const echoed = { ...value, echo: projected.echoes.get(value.id) };
      assert.equal(sendForRow([echoed], projected.rows[0])?.id, value.id, state);
      assert.deepEqual(visibleDeliveryRows(projected.rows, [{ ...echoed, dismissed: true }]).map(row => row.id), ["reply"], state);
    }
  }
});

test("a host-written row belongs to its own send even when another send's row has the same text and time", () => {
  const at = 1_800_000_000_000;
  const transcript = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority: { sourceSessionId: "own", sessionBindingNonce: "launch" }, range: null,
    rows: [
      { id: "tx-a", type: "user", content: "opaque", timestamp: String(at + 5) },
      { id: "tx-b", type: "user", content: "opaque", timestamp: String(at + 5) },
    ],
  }).state;
  const boundary = { sourceSessionId: "own", sessionBindingNonce: "launch", lastRowId: null };
  const written = (id: string, sendId: string) => applyDeliveryStatus({ id, correlationId: id, content: "opaque", sentAtMs: at, echoBoundary: boundary },
    { ...status("written", 1), send_id: sendId, correlationId: id });
  const live = [written("bubble-a", "tx-a"), written("bubble-b", "tx-b")];
  const projected = projectTranscript(transcript, deliveryProjectionSends(live));
  assert.deepEqual(projected.rows.map(row => row.id), ["tx-a", "tx-b"]);
  const echoed = live.map(send => ({ ...send, echo: projected.echoes.get(send.id) }));
  const [rowA, rowB] = projected.rows;
  assert.deepEqual(sendsForRow(echoed, rowA).map(send => send.id), ["bubble-a"]);
  assert.deepEqual(sendsForRow(echoed, rowB).map(send => send.id), ["bubble-b"]);
  assert.equal(sendMatchesRow(echoed[0], rowB, echoed), false);
  const dismissed = [{ ...echoed[0], dismissed: true }, echoed[1]];
  const reloaded = dismissed.map(send => decodeChatSend(encodeChatSend("tab", send))!);
  for (const sends of [dismissed, reloaded]) {
    assert.deepEqual(visibleDeliveryRows(projected.rows, sends).map(row => row.id), ["tx-b"]);
  }
  const marker = encodeChatSendDismissalMarker("tab", dismissed[0]);
  assert.equal(chatSendDismissalMatchesIdentity(marker, chatSendDismissalIdentity(rowA)!), true);
  assert.equal(chatSendDismissalMatchesIdentity(marker, chatSendDismissalIdentity(rowB)!), false);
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

test("source echo resolves to the optimistic send by correlation or recorded identity", () => {
  const row = { id: "source", type: "user" as const, content: "opaque", timestamp: "1000", correlationId: "token" };
  const initial = send();
  assert.equal(sendForRow([initial], row), initial);
  const recorded = { ...initial, echo: { content: "opaque", timestampMs: 1000000 } };
  assert.equal(sendForRow([recorded], { ...row, correlationId: undefined }), recorded);
  assert.equal(sendForRow([recorded], { ...row, type: "assistant" }), undefined);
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
  assert(current.every((item) => item.status == null));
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

test("two failed sends remain visible across reload alongside a similar new session turn", () => {
  const content = (token: string) => `shared alpha beta gamma delta ${token}`;
  const failed = ["first", "second"].map((token, index) => applyDeliveryStatus({
    id: token, correlationId: token, content: content(token), sentAtMs: 1700000000000 + index,
  }, { ...status("failed", index + 1), correlationId: token, send_id: token }));
  const transcript = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority: { sourceSessionId: "new-session", sessionBindingNonce: "new-nonce" },
    range: { start: 0, end: 1 }, rows: [{ id: "new-turn", type: "user",
      content: content("third"), timestamp: "1700000001000" }],
  }).state;
  for (const sends of [failed, JSON.parse(JSON.stringify(failed)) as DeliverySend[]]) {
    const projected = projectTranscript(transcript, deliveryProjectionSends(sends, 1700000001000));
    assert.deepEqual(projected.pending.map((item) => item.id), ["first", "second"]);
    assert.equal(projected.echoes.size, 0);
    assert.equal(projected.rows.length, 3);
    for (const id of ["first", "second"]) {
      const row = projected.rows.find((row) => row.id === id)!;
      assert.equal(deliveryState(sendForRow(sends, row)!), "failed");
    }
  }
});

test("sends flow above later rows while retaining their delivery state; a held one waits under them", () => {
  const at = 1_800_000_000_000;
  const transcript = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority: { sourceSessionId: "own", sessionBindingNonce: "launch" }, range: null,
    rows: [
      { id: "old", type: "assistant", content: "earlier", timestamp: String(at - 1000) },
      { id: "new", type: "assistant", content: "later", timestamp: String(at + 1000) },
    ],
  }).state;
  for (const state of ["written", "submit_unconfirmed", "delivered", "held", "failed"] as const) {
    const current = applyDeliveryStatus({ ...send(), sentAtMs: at }, status(state, 2));
    const projected = projectTranscript(transcript, deliveryProjectionSends([current]));
    assert.deepEqual(projected.rows.map((row) => row.id),
      state === "held" ? ["old", "new", "bubble"] : ["old", "bubble", "new"]);
    assert.equal(projected.pending.length, 1);
    assert.equal(deliveryState(current), state === "written" ? "sending" : state === "submit_unconfirmed" ? "uncertain"
      : state === "held" ? "queued" : state);
  }
});

test("a held send stays one bubble at send time until its exact echo replaces it", () => {
  const at = 1_800_000_000_000;
  const authority = { sourceSessionId: "own", sessionBindingNonce: "launch" };
  const running = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority, range: null,
    rows: [
      { id: "turn", type: "user", content: "earlier ask", timestamp: String(at - 1000) },
      { id: "work", type: "assistant", content: "still working", timestamp: String(at - 500) },
    ],
  }).state;
  const held = applyDeliveryStatus({ ...send(), sentAtMs: at }, { ...status("held", 1), pending_reason: "held_active_turn" });
  assert.equal(queuedBehindTurn(held, "idle"), true);
  assert.deepEqual(projectTranscript(running, deliveryProjectionSends([held])).rows.map((row) => row.id), ["turn", "work", "bubble"]);
  const written = applyDeliveryStatus(held, status("written", 2));
  assert.equal(queuedBehindTurn(written, "working"), false);
  assert.equal(queuedBehindTurn(written, "idle"), false);
  assert.deepEqual(projectTranscript(running, deliveryProjectionSends([written])).rows.map((row) => row.id), ["turn", "work", "bubble"]);
  const echoed = reduceTranscript(running, {
    kind: "delta", authority, range: null,
    rows: [{ id: "echo", type: "user", content: "opaque", timestamp: String(at + 2000), correlationId: "token" }],
  }).state;
  const delivered = applyDeliveryStatus(written, status("delivered", 3));
  const rows = projectTranscript(echoed, deliveryProjectionSends([delivered])).rows;
  assert.deepEqual(rows.map((row) => row.id), ["turn", "work", "echo"]);
  assert.equal(sendForRow([delivered], rows[2])?.id, "bubble");
});

test("a never-written send is not reconciled to a row by its text, only by its own token", () => {
  const at = 1_800_000_000_000;
  const authority = { sourceSessionId: "own", sessionBindingNonce: "launch" };
  const held = applyDeliveryStatus({ ...send(), sentAtMs: at, echoBoundary: { ...authority, lastRowId: "old" } }, status("held", 1));
  const replayed = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority, range: null,
    rows: [
      { id: "old", type: "assistant", content: "earlier" },
      { id: "replayed", type: "user", content: "opaque", sourceSessionId: "own" },
    ],
  }).state;
  const pending = projectTranscript(replayed, deliveryProjectionSends([held]));
  assert.deepEqual(pending.rows.map((row) => row.id), ["old", "replayed", "bubble"]);
  assert.equal(pending.echoes.size, 0);
  const owned = reduceTranscript(replayed, {
    kind: "delta", authority, range: null,
    rows: [{ id: "own-echo", type: "user", content: "opaque", sourceSessionId: "own", correlationId: "token" }],
  }).state;
  const claimed = projectTranscript(owned, deliveryProjectionSends([held]));
  assert.deepEqual(claimed.rows.map((row) => row.id), ["old", "replayed", "own-echo"], "its token still identifies a row a missed status wrote");
});

test("a session reset hides only sends already delivered", () => {
  const delivered = applyDeliveryStatus(send(), status("delivered", 2));
  for (const state of ["held", "written", "submit_unconfirmed", "failed"] as const) {
    const kept = applyDeliveryStatus(send(), status(state, 2));
    assert.deepEqual(deliveryProjectionSends([kept, { ...delivered, id: "old" }], 2000).map((item) => item.id), ["bubble"], state);
  }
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
  const row = { id: first.id, type: "user" as const, content: "first and later", runtimeSourceItemId: "folded", sourceSessionId: "own" };
  assert.equal(sendForRow([first, second], row), first);
  assert.equal(deliveryPresentation(deliverySendForRow([first, second], row)!), "queued");
  assert.equal(deliveryPresentation(deliverySendForRow([first, second], { ...row, id: "later-tx" })!), "delivered");
  assert.equal(deliveryPresentation(deliverySendForRow([first, second], { ...row, sourceSessionId: "other" })!), "queued");
});

test("held input remains queued when a current ledger snapshot omits it", () => {
  const held = applyDeliveryStatus(send(), { ...status("held", 1), pending_reason: "held_active_turn" });
  const restored = JSON.parse(JSON.stringify(held)) as DeliverySend;
  const updated = applyDeliveryStatus(restored, { ...held.status!, sequence: 2 });
  assert.equal(reconcileDeliveryStatusesModel([updated], [], [restored])[0], updated);

  const reconciled = reconcileDeliveryStatusesModel([restored], [])[0];
  assert.equal(reconciled, restored);
  assert.equal(reconciled.status?.state, "held");
  assert.equal(deliveryState(reconciled), "queued");
  assert.equal(deliveryPresentation(reconciled), "queued");
  assert.equal(canRetryChatSend(reconciled), false);
  const delivered = reconcileDeliveryStatusesModel([reconciled], [status("delivered", 2)])[0];
  assert.equal(deliveryPresentation(delivered), "delivered");
  assert.equal(deliveryProjectionSends([delivered])[0].delivered, true);
  assert.equal(delivered.id, held.id);
});

test("unclassified and request-failed sends flow before newer output without changing delivery", () => {
  const at = 1_800_000_000_000;
  const transcript = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority: { sourceSessionId: "own", sessionBindingNonce: "launch" }, range: null,
    rows: [{ id: "new", type: "assistant", content: "later", timestamp: String(at + 1) }],
  }).state;
  for (const requestFailed of [false, true]) {
    const current = { ...send(), sentAtMs: at, requestFailed };
    const projection = projectTranscript(transcript, deliveryProjectionSends([current]));
    assert.deepEqual(projection.rows.map((row) => row.id), ["bubble", "new"]);
    assert.equal(deliveryState(current), requestFailed ? "failed" : "sending");
    assert.equal(deliveryPresentation(current), requestFailed ? "failed" : "sending");
    assert.equal(current.status, undefined);
  }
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

test("matched row identity and attachments survive reload and keep delivered status on the exact row", () => {
  const matchedRow = {
    source: { source_session_id: "own-session", record: {
      kind: "structured" as const, thread_id: "own-session", item_id: "native-item",
    } },
    ordinal: 1,
  };
  const delivered = applyDeliveryStatus({
    ...send(),
    content: "composer payload",
    segments: [{ type: "text", text: "composer payload" }],
    echoBoundary: { sourceSessionId: "own-session", sessionBindingNonce: "binding", lastRowId: null },
  }, { ...status("delivered", 3), matched_row: matchedRow });
  const restored = JSON.parse(JSON.stringify(delivered)) as DeliverySend;
  const attachment = { id: "attachment", mimeType: "image/png", path: "/image.png" };
  const transcript = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority: { sourceSessionId: "own-session", sessionBindingNonce: "binding" },
    range: null,
    rows: [{ id: "native-item", type: "user", content: "provider row", attachments: [attachment] }],
  }).state;
  const projection = projectTranscript(transcript, deliveryProjectionSends([restored]));
  const row = projection.rows[0];

  assert.equal(deliveryState(restored), "delivered");
  assert.deepEqual(restored.matchedRow, matchedRow);
  assert.deepEqual(projection.rows.map((message) => message.id), ["native-item"]);
  assert.deepEqual(row.attachments, [attachment]);
  assert.equal(sendForRow([restored], row), restored);
  assert.equal(sendForRow([restored], {
    id: "same-text-decoy", type: "user", content: "opaque", timestamp: "1000", sourceSessionId: "own-session",
  }), undefined);
});

test("a merged record hides only the dismissed send's segment and keeps the kept send's identity", () => {
  const record = { kind: "jsonl" as const, incarnation: "file", record_start: 40, record_row: 0 };
  const claim = (ordinal: number) => ({ source: { source_session_id: "own", record }, ordinal });
  const first: DeliverySend = { id: "first", correlationId: "first", content: "opaque-a", sentAtMs: 1000, dismissed: true, matchedRow: claim(1) };
  const second: DeliverySend = { id: "second", correlationId: "second", content: "opaque-b", sentAtMs: 2000, matchedRow: claim(2) };
  const merged: NormalizedChatMessage = { id: "merged", type: "user", sourceSessionId: "own", sourceRecord: record, correlationId: "first",
    content: "opaque-a\nopaque-b", segments: [{ type: "text", text: "opaque-a", correlationId: "first" }, { type: "text", text: "\n" },
      { type: "text", text: "opaque-b", correlationId: "second" }] };
  const [kept] = visibleDeliveryRows([merged], [first, second]);
  assert.equal(kept.content, "opaque-b");
  assert.deepEqual(kept.segments?.flatMap(segment => segment.correlationId ? [segment.correlationId] : []), ["second"]);
  assert.equal(visibleDeliveryRows([merged], [first, second])[0], kept, "a stripped row keeps its identity across renders");
  assert.equal(sendForRow([first, second], merged)?.id, "second");
  assert.equal(visibleDeliveryRows([merged], [{ ...first, dismissed: false }, { ...second, dismissed: true }])[0].content, "opaque-a");
  assert.deepEqual(visibleDeliveryRows([merged], [first, { ...second, dismissed: true }]), []);
  const unsplit = { ...merged, segments: undefined };
  assert.deepEqual(visibleDeliveryRows([unsplit], [first, second]), [unsplit], "unsplittable text stays whole rather than losing the kept send");
  const local = { id: "first", type: "user" as const, content: "opaque-a", sourceSessionId: "own", sourceRecord: record };
  assert.deepEqual(visibleDeliveryRows([local], [first, second]), [], "a dismissed local bubble belongs to its send alone");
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

test("queued messages withdrawn on Stop stay after the stopped turn across next message, reload, and Resend", () => {
  const at = 1_800_000_000_000;
  const tab = "withdrawn-stop-order";
  const authority = { sourceSessionId: "s1", sessionBindingNonce: "n1" };
  forgetChatSendsInMemory();
  const makeStatus = (sendId: string, token: string, state: ChatSendStatus["state"], seq: number, error: string | null = null): ChatSendStatus => ({
    tab_id: tab, send_id: sendId, state, sequence: seq, ledger_id: "ledger", retained_from: 1, error, correlationId: token,
  });
  const boundary = { ...authority, lastRowId: "think-1" };
  const rowsBeforeNext: NormalizedChatMessage[] = [
    { id: "u1", type: "user", content: "first", timestamp: String(at), sourceSessionId: "s1" },
    { id: "think-1", type: "thinking", content: "reasoning", timestamp: String(at + 100), sourceSessionId: "s1" },
    { id: "ans-1", type: "assistant", content: "answer", timestamp: String(at + 500), sourceSessionId: "s1" },
    { id: "int-1", type: "system", systemSubtype: "turn_interrupted", content: "", timestamp: String(at + 600), sourceSessionId: "s1" },
  ];
  const rowsAfterNext: NormalizedChatMessage[] = [
    ...rowsBeforeNext,
    { id: "u2", type: "user", content: "next", timestamp: String(at + 1000), sourceSessionId: "s1" },
    { id: "ans-2", type: "assistant", content: "next answer", timestamp: String(at + 1500), sourceSessionId: "s1" },
  ];
  const transcriptOf = (rows: NormalizedChatMessage[]) =>
    reduceTranscript(createTranscriptState(), { kind: "snapshot", authority, range: null, rows }).state;

  // (a) 1 and then 3 queued messages withdrawn on Stop keep their send order after the stopped turn.
  const memory = createDeliveryProjectionMemory(tab);
  addChatSend(tab, { id: "m1", correlationId: "m1", content: "q1", sentAtMs: at + 200, echoBoundary: boundary });
  observeDeliveryStatus(makeStatus("host-m1", "m1", "held", 1));
  queuedDeliveryIds(readChatSends(tab), true, memory, at + 200);
  observeDeliveryStatus(makeStatus("host-m1", "m1", "failed", 2, "withdrawn_unread"));
  const singleQueued = queuedDeliveryIds(readChatSends(tab), false, memory, at + 600);
  assert.deepEqual(
    projectTranscript(transcriptOf(rowsBeforeNext), deliveryProjectionSends(readChatSends(tab), null, singleQueued, memory.deliveredAt)).rows.map(r => r.id),
    ["u1", "think-1", "ans-1", "int-1", "m1"],
  );

  addChatSend(tab, { id: "m2", correlationId: "m2", content: "q2", sentAtMs: at + 300, echoBoundary: boundary });
  addChatSend(tab, { id: "m3", correlationId: "m3", content: "q3", sentAtMs: at + 400, echoBoundary: boundary });
  observeDeliveryStatus(makeStatus("host-m2", "m2", "held", 3));
  observeDeliveryStatus(makeStatus("host-m3", "m3", "held", 4));
  queuedDeliveryIds(readChatSends(tab), true, memory, at + 400);
  observeDeliveryStatus(makeStatus("host-m2", "m2", "failed", 5, "withdrawn_unread"));
  observeDeliveryStatus(makeStatus("host-m3", "m3", "failed", 6, "withdrawn_unread"));
  const allThree = readChatSends(tab);
  assert.deepEqual(allThree.map(s => [s.id, deliveryState(s), deliveryError(s)]), [
    ["m1", "failed", "withdrawn_unread"],
    ["m2", "failed", "withdrawn_unread"],
    ["m3", "failed", "withdrawn_unread"],
  ]);

  // (b) After sending a new message u2, nothing jumps between think-1 and ans-1.
  const queuedAfterStop = queuedDeliveryIds(allThree, false, memory, at + 600);
  const liveOrder = projectTranscript(
    transcriptOf(rowsAfterNext),
    deliveryProjectionSends(allThree, null, queuedAfterStop, memory.deliveredAt),
  ).rows.map(r => r.id);
  assert.deepEqual(liveOrder, ["u1", "think-1", "ans-1", "int-1", "m1", "m2", "m3", "u2", "ans-2"]);

  // (c) After a window reload (durable encode/decode + fresh memory + stored history), order is identical.
  const reloadedSends = allThree.map((s, index) => decodeChatSend(encodeChatSend(tab, s, index, index))!);
  const reloadMemory = createDeliveryProjectionMemory(tab);
  const reloadQueued = queuedDeliveryIds(reloadedSends, false, reloadMemory, at + 2000);
  const reloadOrder = projectTranscript(
    transcriptOf(rowsAfterNext),
    deliveryProjectionSends(reloadedSends, null, reloadQueued, reloadMemory.deliveredAt),
  ).rows.map(r => r.id);
  assert.deepEqual(reloadOrder, liveOrder);

  // (d) Pressing Resend on m2 moves it to the bottom once as new; old host row stays hidden live and across reload,
  // and an earlier delivered message with identical text ("q2") never steals the retry echo.
  const retry = beginChatSendRetry(tab, "m2", { retriedAtMs: at + 5000 })!;
  assert.ok(retry);
  assert.equal(retry.retriedAtMs, at + 5000);
  const sendsDuringRetry = readChatSends(tab);
  const queuedDuringRetry = queuedDeliveryIds(sendsDuringRetry, true, memory, at + 5000);
  assert.equal(queuedDuringRetry.has("m2"), true, "retried send can queue behind an active turn again");
  const earlierIdentical: NormalizedChatMessage = { id: "u-earlier-q2", type: "user", content: "q2", timestamp: String(at - 500), sourceSessionId: "s1" };
  const rowsWithOldHost = [earlierIdentical, ...rowsAfterNext, { id: "host-m2", type: "user" as const, content: "q2", timestamp: String(at + 300), sourceSessionId: "s1" }];
  const duringRetryProjection = projectTranscript(
    transcriptOf(rowsWithOldHost),
    deliveryProjectionSends(sendsDuringRetry, null, queuedDuringRetry, memory.deliveredAt),
  );
  assert.deepEqual(
    visibleDeliveryRows(duringRetryProjection.rows, sendsDuringRetry, duringRetryProjection.echoes).map(r => r.id),
    ["u-earlier-q2", "u1", "think-1", "ans-1", "int-1", "m1", "m3", "u2", "ans-2", "m2"],
  );

  // Once delivered, m2 appears once as new (host-m2-retry), and old host-m2 stays hidden after durable reload too.
  observeDeliveryStatus(makeStatus("host-m2-retry", retry.correlationId!, "delivered", 7));
  const sendsAfterRetry = readChatSends(tab);
  const rowsAfterRetry = [
    ...rowsWithOldHost,
    { id: "host-m2-retry", type: "user" as const, content: "q2", correlationId: retry.correlationId, timestamp: String(at + 5000), sourceSessionId: "s1" },
  ];
  const deliveredProjection = projectTranscript(transcriptOf(rowsAfterRetry), deliveryProjectionSends(sendsAfterRetry));
  assert.deepEqual(
    visibleDeliveryRows(deliveredProjection.rows, sendsAfterRetry, deliveredProjection.echoes).map(r => r.id),
    ["u-earlier-q2", "u1", "think-1", "ans-1", "int-1", "m1", "m3", "u2", "ans-2", "host-m2-retry"],
  );
  const reloadedAfterRetry = sendsAfterRetry.map((s, index) => decodeChatSend(encodeChatSend(tab, s, index, index))!);
  const reloadedRetryProjection = projectTranscript(transcriptOf(rowsAfterRetry), deliveryProjectionSends(reloadedAfterRetry));
  assert.deepEqual(
    visibleDeliveryRows(reloadedRetryProjection.rows, reloadedAfterRetry, reloadedRetryProjection.echoes).map(r => r.id),
    ["u-earlier-q2", "u1", "think-1", "ans-1", "int-1", "m1", "m3", "u2", "ans-2", "host-m2-retry"],
  );
});

test("Resend of a withdrawn message never steals an unowned identical-text turn between Stop and Resend", () => {
  const at = 1_800_000_000_000;
  const tab = "resend-no-echo-steal";
  const authority = { sourceSessionId: "s1", sessionBindingNonce: "n1" };
  const rows: NormalizedChatMessage[] = [
    { id: "u1", type: "user", content: "hello", timestamp: String(at + 1000), sourceSessionId: "s1" },
    { id: "ans-1", type: "assistant", content: "hi", timestamp: String(at + 1500), sourceSessionId: "s1" },
    // Unowned committed Turn 2 row with the same text ("ok") as the withdrawn send (e.g. sent from another window/Telegram).
    { id: "u2-ok", type: "user", content: "ok", timestamp: String(at + 2000), sourceSessionId: "s1" },
    { id: "ans-2", type: "assistant", content: "done", timestamp: String(at + 2500), sourceSessionId: "s1" },
  ];
  const state = reduceTranscript(createTranscriptState(), { kind: "snapshot", authority, range: null, rows }).state;
  const setupWithdrawn = (tabId: string) => {
    forgetChatSendsInMemory();
    addChatSend(tabId, {
      id: "m-ok", correlationId: "m-ok", content: "ok", sentAtMs: at + 1005,
      echoBoundary: { ...authority, lastRowId: "u1" },
    });
    observeDeliveryStatus({
      tab_id: tabId, send_id: "host-ok", state: "held", sequence: 1, ledger_id: "ledger", retained_from: 1, error: null, correlationId: "m-ok",
    });
    observeDeliveryStatus({
      tab_id: tabId, send_id: "host-ok", state: "failed", sequence: 2, ledger_id: "ledger", retained_from: 1, error: "withdrawn_unread", correlationId: "m-ok",
    });
  };

  // Both with a fresh transcript boundary (TabSessionChat) and without one (caller without transcript access),
  // Resend must stay pending at the bottom and never claim u2-ok from Turn 2.
  for (const options of [
    { retriedAtMs: at + 5000, echoBoundary: { ...authority, lastRowId: "ans-2" } },
    { retriedAtMs: at + 5000 },
  ]) {
    setupWithdrawn(tab);
    const before = readChatSends(tab)[0];
    const retried = beginChatSendRetry(tab, "m-ok", options)!;
    assert.ok(retried);
    assert.equal(retried.echo, undefined);
    const projected = projectTranscript(state, deliveryProjectionSends([retried]));
    assert.equal(projected.echoes.has("m-ok"), false, "Resend must not steal u2-ok's echo");
    assert.deepEqual(projected.pending.map(s => s.id), ["m-ok"]);
    assert.deepEqual(projected.rows.map(r => r.id), ["u1", "ans-1", "u2-ok", "ans-2", "m-ok"]);

    // Once the resent message's own new row lands, it claims only that new row (never u2-ok).
    const withNewRow = reduceTranscript(createTranscriptState(), {
      kind: "snapshot", authority, range: null,
      rows: [...rows, { id: "u3-ok", type: "user", content: "ok", timestamp: String(at + 5050), sourceSessionId: "s1" }],
    }).state;
    const claimed = projectTranscript(withNewRow, deliveryProjectionSends([retried]));
    assert.deepEqual(claimed.pending, []);
    assert.equal(claimed.echoes.get("m-ok")?.timestampMs, at + 5050);
    assert.deepEqual(claimed.rows.map(r => r.id), ["u1", "ans-1", "u2-ok", "ans-2", "u3-ok"]);

    // Cross-window merge of the retry adopts the fresh boundary and clears stale wasHeld/echo.
    const stalePeer: DeliverySend = { ...before, wasHeld: true, echo: { content: "ok", timestampMs: at + 1005 } };
    const merged = mergeChatSendRecord(stalePeer, before, retried);
    assert.deepEqual(merged.echoBoundary, retried.echoBoundary);
    assert.equal(merged.wasHeld, undefined);
    assert.equal(merged.echo, undefined);
  }
});

test("waiting message delivered right after Stop stays one bubble below Interrupted live, after reload, and in a second window", () => {
  const authority = { sourceSessionId: "s-claude", sessionBindingNonce: "launch-1" };
  const at = 1_800_000_000_000;
  const tab = "tab-harb34";
  const record = { kind: "jsonl" as const, incarnation: "s-claude", record_start: 400, record_row: 0 };
  const statusBase = { tab_id: tab, send_id: "tx-q1", correlationId: "opt-q1", sequence: 2, ledger_id: "ledger", retained_from: 1, error: null };
  const initial: DeliverySend = {
    id: "opt-q1", correlationId: "opt-q1", content: "follow up after stop", sentAtMs: at + 150,
    echoBoundary: { ...authority, lastRowId: "think-1" },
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
  // Turn-starting written send (pending_reason: undefined) is NOT counted as a waiting message.
  const turnStarter = applyDeliveryStatus(
    { id: "opt-start", correlationId: "opt-start", content: "start", sentAtMs: at },
    { ...statusBase, send_id: "tx-start", correlationId: "opt-start", sequence: 1, state: "written", pending_reason: undefined },
  );
  assert.equal(isWaitingSend(turnStarter, new Map([["tx-start", turnStarter.status!]]), "working"), false);

  // Stale out-of-order held (held_active_turn) after written is still rejected.
  const staleHeld = applyDeliveryStatus(queuedInTurn, { ...statusBase, state: "held", pending_reason: "held_active_turn" });
  assert.equal(staleHeld, queuedInTurn);

  // 2. Stop proves unread -> daemon transitions same send_id/sequence to held with pending_reason "sending_after_stop" even though wasHeld is already true.
  const requeued = applyDeliveryStatus(queuedInTurn, { ...statusBase, state: "held", pending_reason: "sending_after_stop" });
  assert.equal(requeued.status?.state, "held");
  assert.equal(requeued.status?.pending_reason, "sending_after_stop");
  assert.equal(requeued.wasHeld, true);
  assert.equal(deliveryState(requeued), "queued");
  assert.equal(isWaitingSend(requeued, new Map([["tx-q1", requeued.status!]]), "working"), false);
  assert.equal(canRetryChatSend(requeued), false);

  const mem = createDeliveryProjectionMemory("win1");
  const baseRows: NormalizedChatMessage[] = [
    { id: "u1", type: "user", content: "first", sourceSessionId: "s-claude", timestamp: String(at) },
    { id: "think-1", type: "thinking", content: "working", sourceSessionId: "s-claude", timestamp: String(at + 100) },
    { id: "tool-1", type: "tool_call", content: "", toolName: "Read", sourceSessionId: "s-claude", timestamp: String(at + 200) },
  ];
  const project = (sendItem: DeliverySend, rows: NormalizedChatMessage[], turnRunning: boolean, memory: ReturnType<typeof createDeliveryProjectionMemory>) => {
    const ledger = sendItem.status ? new Map([[sendItem.status.send_id, sendItem.status]]) : new Map();
    const queued = queuedDeliveryIds([sendItem], turnRunning, memory, at + 400, ledger);
    const sends = deliveryProjectionSends([sendItem], null, queued, memory.deliveredAt, ledger);
    const state = reduceTranscript(createTranscriptState(), { kind: "snapshot", authority, range: null, rows }).state;
    const projected = projectTranscript(state, sends, "source");
    const entries = stableDeliveryEntries(
      projected.rows.map(msg => ({ msg, item: { kind: "message" as const, message: msg }, origin: undefined })),
      sends, projected.echoes, memory, projected.outside,
    );
    return { projected, ids: entries.map(({ msg }) => msg.id), contents: entries.map(({ msg }) => msg.content) };
  };

  // While waiting in Turn 1: stands at the tail below tool-1.
  assert.deepEqual(project(queuedInTurn, baseRows, true, mem).ids, ["u1", "think-1", "tool-1", "opt-q1"]);

  // Stop appends Interrupted, send is held with sending_after_stop -> stays below Interrupted.
  const withInterrupted: NormalizedChatMessage[] = [
    ...baseRows,
    { id: "int-1", type: "system", systemSubtype: "turn_interrupted", content: "", sourceSessionId: "s-claude", timestamp: String(at + 300) },
  ];
  assert.deepEqual(project(requeued, withInterrupted, false, mem).ids, ["u1", "think-1", "tool-1", "int-1", "opt-q1"]);

  // 3. Turn 2 submits immediately: written (pending_reason: null).
  const writtenTurn2 = applyDeliveryStatus(requeued, { ...statusBase, state: "written", pending_reason: undefined });
  assert.equal(writtenTurn2.status?.state, "written");
  assert.deepEqual(project(writtenTurn2, withInterrupted, true, mem).ids, ["u1", "think-1", "tool-1", "int-1", "opt-q1"]);
  // Stale replay of sending_after_stop AFTER the second written is rejected (wasHeld is already true).
  assert.equal(applyDeliveryStatus(writtenTurn2, { ...statusBase, state: "held", pending_reason: "sending_after_stop" }), writtenTurn2);

  // 4. Turn 2 commits the user row strictly after Interrupted and settles delivered.
  const delivered = applyDeliveryStatus(writtenTurn2, {
    ...statusBase, state: "delivered", pending_reason: undefined,
    matched_row: { source: { source_session_id: "s-claude", record }, ordinal: 1 },
  });
  const committedUserRow: NormalizedChatMessage = {
    id: "claude-u2", type: "user", content: "follow up after stop", sourceSessionId: "s-claude",
    sourceRecord: record, timestamp: String(at + 400),
  };
  const finalRows = [...withInterrupted, committedUserRow];
  const liveFinal = project(delivered, finalRows, true, mem);
  assert.deepEqual(liveFinal.ids, ["u1", "think-1", "tool-1", "int-1", "opt-q1"]);
  assert.equal(liveFinal.contents.filter(c => c === "follow up after stop").length, 1, "one copy live");

  // Reload and second window: same single bubble below Interrupted, no Resend, no second copy.
  const decoded = decodeChatSend(encodeChatSend(tab, delivered))!;
  const reloaded = project({ ...decoded, restored: true }, finalRows, false, createDeliveryProjectionMemory("reload"));
  assert.deepEqual(reloaded.ids, ["u1", "think-1", "tool-1", "int-1", "opt-q1"]);
  assert.equal(reloaded.contents.filter(c => c === "follow up after stop").length, 1, "one copy after reload");

  const secondWindow = mergeChatSendRecord(queuedInTurn, initial, delivered);
  const win2 = project(secondWindow, finalRows, false, createDeliveryProjectionMemory("win2"));
  assert.deepEqual(win2.ids, ["u1", "think-1", "tool-1", "int-1", "opt-q1"]);
  assert.equal(win2.contents.filter(c => c === "follow up after stop").length, 1, "one copy in second window");
  assert.equal(canRetryChatSend(delivered), false);
});

test("proven unread input can return to either Stop hold and keeps its identity across reload", () => {
  for (const reason of ["stopped_by_person", "stopped_by_agent"]) {
  const authority = { sourceSessionId: "s-claude", sessionBindingNonce: "launch-1" };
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

  // Owner clicks Stop -> daemon parks the unread agent message as held (stopped_by_person).
  const parked = applyDeliveryStatus(writtenMidTurn, { ...statusBase, state: "held", pending_reason: reason });
  assert.equal(parked.status?.state, "held", "written(queued_in_turn) -> held(stopped_by_person) must be admitted");
  assert.equal(parked.status?.pending_reason, reason);
  assert.equal(deliveryState(parked), "queued");

  const rows: NormalizedChatMessage[] = [
    { id: "u1", type: "user", content: "start", sourceSessionId: "s-claude", timestamp: String(at) },
    { id: "ans-1", type: "assistant", content: "working", sourceSessionId: "s-claude", timestamp: String(at + 100) },
    { id: "int-1", type: "system", systemSubtype: "turn_interrupted", content: "", sourceSessionId: "s-claude", timestamp: String(at + 300) },
  ];
  const project = (sendItem: DeliverySend, mem: ReturnType<typeof createDeliveryProjectionMemory>) => {
    const ledger = sendItem.status ? new Map([[sendItem.status.send_id, sendItem.status]]) : new Map();
    const queued = queuedDeliveryIds([sendItem], false, mem, at + 400, ledger);
    const sends = deliveryProjectionSends([sendItem], null, queued, mem.deliveredAt, ledger);
    const state = reduceTranscript(createTranscriptState(), { kind: "snapshot", authority, range: null, rows }).state;
    return projectTranscript(state, sends, "source").rows.map(r => r.id);
  };

  // Both immediately after Stop and after sleep+wake/reload, parked agent message sits BELOW Interrupted.
  assert.deepEqual(project(parked, createDeliveryProjectionMemory("live")), ["u1", "ans-1", "int-1", "tx-peer"]);
  const decoded = decodeChatSend(encodeChatSend(tab, parked))!;
  assert.deepEqual(project({ ...decoded, restored: true }, createDeliveryProjectionMemory("wake")), ["u1", "ans-1", "int-1", "tx-peer"]);

  // Once resumed and written for real (pending_reason: undefined), a stale late replay of stopped_by_person is rejected.
  const resumed = applyDeliveryStatus(parked, { ...statusBase, state: "written", pending_reason: undefined });
  assert.equal(resumed.status?.state, "written");
  assert.equal(applyDeliveryStatus(resumed, { ...statusBase, state: "held", pending_reason: reason }), resumed);
  }
});

test("unread turn-starter stays above its own Interrupted divider and separates two Stops live and after reload", async () => {
  const { collapseRuntimeFailureRows } = await import("@codeterm/chat-ui");
  const at = 1_800_000_000_000;
  const authority = { sourceSessionId: "s1", sessionBindingNonce: "n1" };
  const makeStatus = (
    tab: string, sendId: string, correlationId: string, state: ChatSendStatus["state"],
    sequence: number, pendingReason?: string, error: string | null = null,
  ): ChatSendStatus => ({
    tab_id: tab, send_id: sendId, correlationId, state, pending_reason: pendingReason, error,
    ledger_id: "ledger", sequence, retained_from: 1,
  });
  const projectAndCollapse = (sends: readonly DeliverySend[], rows: readonly NormalizedChatMessage[]) => {
    const state = reduceTranscript(createTranscriptState(), { kind: "snapshot", authority, range: null, rows: [...rows] }).state;
    const projected = projectTranscript(state, deliveryProjectionSends(sends), "source").rows;
    return collapseRuntimeFailureRows(projected.map(msg => ({ msg }))).map(entry => entry.msg.id);
  };

  // (a) Idle turn-starter withdrawn unread stands above its own Interrupted divider, live and after reload.
  const tabIdle = "turn-starter-above-interrupt";
  forgetChatSendsInMemory();
  addChatSend(tabIdle, {
    id: "m-starter", correlationId: "tok-starter", content: "start turn", sentAtMs: at + 500,
    echoBoundary: { ...authority, lastRowId: "ans-1" },
  });
  observeDeliveryStatus(makeStatus(tabIdle, "tx-starter", "tok-starter", "written", 1));
  observeDeliveryStatus(makeStatus(tabIdle, "tx-starter", "tok-starter", "failed", 2, undefined, "withdrawn_unread"));
  const idleRows: NormalizedChatMessage[] = [
    { id: "u1", type: "user", content: "hi", timestamp: String(at), sourceSessionId: "s1" },
    { id: "ans-1", type: "assistant", content: "hello", timestamp: String(at + 100), sourceSessionId: "s1" },
    { id: "int-1", type: "system", systemSubtype: "turn_interrupted", content: "", timestamp: String(at + 600), sourceSessionId: "s1" },
  ];
  const idleSends = readChatSends(tabIdle);
  assert.deepEqual(projectAndCollapse(idleSends, idleRows), ["u1", "ans-1", "m-starter", "int-1"]);
  const idleReloaded = idleSends.map((s, i) => decodeChatSend(encodeChatSend(tabIdle, s, i, i))!);
  assert.deepEqual(projectAndCollapse(idleReloaded, idleRows), ["u1", "ans-1", "m-starter", "int-1"]);

  // (b) Queued during Turn 1 -> Stop #1 (sending_after_stop) -> starts Turn 2 (written) -> Stop #2 (withdrawn_unread):
  // sits between int-1 and int-2 so the two Interrupted dividers do NOT merge above it.
  const tabTwoStops = "two-stops-divider-order";
  forgetChatSendsInMemory();
  addChatSend(tabTwoStops, {
    id: "m-promoted", correlationId: "tok-p", content: "second turn", sentAtMs: at + 200,
    echoBoundary: { ...authority, lastRowId: "think-1" },
  });
  observeDeliveryStatus(makeStatus(tabTwoStops, "tx-p", "tok-p", "written", 1, "queued_in_turn"));
  observeDeliveryStatus(makeStatus(tabTwoStops, "tx-p", "tok-p", "held", 2, "sending_after_stop"));
  observeDeliveryStatus(makeStatus(tabTwoStops, "tx-p", "tok-p", "written", 3));
  observeDeliveryStatus(makeStatus(tabTwoStops, "tx-p", "tok-p", "failed", 4, undefined, "withdrawn_unread"));
  const twoStopRows: NormalizedChatMessage[] = [
    { id: "u1", type: "user", content: "first", timestamp: String(at), sourceSessionId: "s1" },
    { id: "think-1", type: "thinking", content: "thinking", timestamp: String(at + 100), sourceSessionId: "s1" },
    { id: "ans-1", type: "assistant", content: "partial", timestamp: String(at + 400), sourceSessionId: "s1" },
    { id: "int-1", type: "system", systemSubtype: "turn_interrupted", content: "", timestamp: String(at + 500), sourceSessionId: "s1" },
    { id: "int-2", type: "system", systemSubtype: "turn_interrupted", content: "", timestamp: String(at + 700), sourceSessionId: "s1" },
  ];
  const twoStopSends = readChatSends(tabTwoStops);
  assert.deepEqual(
    projectAndCollapse(twoStopSends, twoStopRows),
    ["u1", "think-1", "ans-1", "int-1", "m-promoted", "int-2"],
  );
  const twoStopReloaded = twoStopSends.map((s, i) => decodeChatSend(encodeChatSend(tabTwoStops, s, i, i))!);
  assert.deepEqual(
    projectAndCollapse(twoStopReloaded, twoStopRows),
    ["u1", "think-1", "ans-1", "int-1", "m-promoted", "int-2"],
  );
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
