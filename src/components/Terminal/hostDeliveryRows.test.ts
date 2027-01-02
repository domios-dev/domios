import assert from "node:assert/strict";
import { test } from "node:test";
import type { HostTranscriptRow, NormalizedChatMessage } from "@codeterm/chat-core";
import { HostDeliveryProjection } from "./hostDeliveryRows";
import { applyDeliveryStatus, deliverySendForRow, deliveryState, hostReceiptSegments, type DeliverySend } from "./chatDeliveryModel";
import { hostReceiptIdentity, hostWroteRow } from "./hostReceiptIdentity";
import { enrichSingleUserItem } from "./chatEnrichment";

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
  const sends = Array.from({ length: 16 }, (_, index) => ({ ...receipt(`relay-${index}`, "delivered"), restored: true }));
  const loading = { rows: [], epoch: null, phase: "attaching" as const };
  assert.deepEqual(projection.project(loading, sends), { rows: [], tail: [] });
  const picture = projection.project(list([row("old")]), []);
  assert.equal(projection.project(loading, [...sends, { ...receipt("pending", "written"), restored: true }]), picture);
  const restored = ["held", "failed", "submit_unconfirmed"].map((state, index) => ({
    ...receipt(`unsettled-${index}`, state as "held" | "failed" | "submit_unconfirmed"), restored: true,
  }));
  const waiting = [...sends, ...restored];
  assert.equal(projection.project(loading, waiting), picture);
  const failed = projection.project({ ...loading, phase: "failed" }, waiting);
  assert.deepEqual(failed.tail, [restored[0]]);
  assert.deepEqual(failed.history, restored.slice(1), "failed attachment keeps old unresolved outcomes reachable in one disclosure");
  assert.deepEqual(projection.project({ ...loading, phase: "failed" }, waiting.map(send => ({ ...send, dismissed: true }))).tail, []);
  const finished = projection.project(list(sends.map((send, index) => row(send.id, index))), sends);
  assert.deepEqual(finished.rows.map(entry => entry.row.id), ["relay-0", "relay-1", "relay-2", "relay-3", "relay-4", "relay-5",
    "relay-6", "relay-7", "relay-8", "relay-9", "relay-10", "relay-11", "relay-12", "relay-13", "relay-14", "relay-15"]);
  assert.deepEqual(finished.tail, []);
});

test("an opening picture stays unchanged until one host answer resolves held relays and a written row together", () => {
  const kept = row("kept", 0);
  const held = Array.from({ length: 5 }, (_, index) => ({ ...receipt(`held-${index}`, "held"), restored: true }));
  const written = { ...receipt("written", "written"), restored: true };
  const receipts = [...held, written];
  for (const phase of ["attaching", "resync"] as const) {
    const projection = new HostDeliveryProjection([kept], receipts);
    const opening = projection.project({ rows: [kept], epoch: "epoch", phase }, receipts);
    assert.deepEqual(opening, { rows: [{ row: kept }], tail: [] });
    assert.equal(projection.project({ rows: [kept], epoch: "epoch", phase }, [...receipts]), opening);
    const answered = projection.project(list([kept, row("written", 1)]), receipts);
    assert.deepEqual(answered.tail, held);
    assert.equal(answered.rows[1].receipt, written);
    assert.equal(answered.tail.includes(written), false, "the written receipt never appears below its authoritative row");
    const keptTail = projection.project({ rows: [], epoch: "epoch", phase }, receipts);
    assert.equal(keptTail, answered, "already painted waiting bubbles survive revalidation without blinking");
  }
  for (const phase of ["pending", "failed"] as const) {
    const projection = new HostDeliveryProjection([kept], receipts);
    const answer = projection.project({ rows: [], epoch: "unbound", phase }, receipts);
    assert.deepEqual(answer.tail, held, "an answered empty or unavailable source keeps waiting inputs visible");
    assert.deepEqual(answer.history, [written], "a restored written outcome stays in history instead of tail");
  }
});

test("38 legacy unresolved outcomes form one history group beside three waiting sends and fresh local failure, independently of clocks", () => {
  const scope = { sessionId: "current", nonce: "current" };
  const legacy = Array.from({ length: 38 }, (_, index) => ({ ...receipt(`old-${index}`, index % 2 ? "failed" : "submit_unconfirmed"),
    restored: true, sentAtMs: 100 + index }));
  const queued = Array.from({ length: 3 }, (_, index) => ({ ...receipt(`queued-${index}`, "held"), restored: true }));
  for (const skew of [-3_600_000, 3_600_000]) {
    const records = legacy.map(send => ({ ...send, sentAtMs: send.sentAtMs + skew }));
    const projection = new HostDeliveryProjection([], records);
    const picture = list([row("host", 100)]);
    const first = projection.project(picture, [...records, ...queued], scope);
    assert.equal(first.history?.length, 38); assert.deepEqual(first.tail, queued);
    const local = { ...receipt("fresh", "failed"), ownedLocally: true, sentAtMs: skew,
      target: { expectedRecipient: { provider_id: "opaque", session_id: "current", binding_nonce: "current" } } };
    const second = projection.project(picture, [...records, ...queued, local], scope);
    assert.equal(second.history?.length, 38); assert.ok(second.tail.includes(local));
    const older = projection.project(list([row("older", -1), ...picture.rows]), [...records, ...queued, local], scope);
    assert.deepEqual(older.history, second.history, "loading older pages never promotes the old outcomes to the tail");
    const loaded = projection.project(list([row("old-0", 0), ...picture.rows]), [...records, ...queued, local], scope);
    assert.equal(loaded.history?.length, 37); assert.equal(loaded.rows[0].receipt, records[0]);
    const trimmed = projection.project(picture, [...records, ...queued, local], scope);
    assert.equal(trimmed.history?.length, 37, "seen rows in this epoch do not resurrect after trimming or withdrawal");
    const otherScope = projection.project(picture, [...records, ...queued, local], { sessionId: "other", nonce: "other" });
    assert.ok(!otherScope.tail.includes(local));
  }
});

test("an old matched_row is not current membership proof and a restored written outcome is uncertain", () => {
  const send = { ...receipt("unknown", "written"), restored: true,
    matchedRow: { ordinal: 1, source: { source_session_id: "current", record: { kind: "structured" as const, thread_id: "current", item_id: "old-source-row" } } } };
  const projection = new HostDeliveryProjection([], [send]);
  const result = projection.project(list([]), [send], { sessionId: "current", nonce: "current" });
  assert.equal(deliveryState(send), "uncertain");
  assert.deepEqual(result.tail, []);
  assert.deepEqual(result.history, [send]);
  projection.project(list([row("unknown")]), [send]);
  const replaced = projection.project({ ...list([]), epoch: "replacement" }, [send]);
  assert.deepEqual(replaced.rows, []); assert.deepEqual(replaced.tail, []);
  assert.deepEqual(replaced.history, [send], "a removed source row remains only an inspectable outcome, never a recreated transcript bubble");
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
    const local: DeliverySend = Object.freeze({ id: "local-I", correlationId: "local-I", content: "opaque", sentAtMs: 1, ownedLocally: true });
    const localKeys = hostReceiptIdentity(local);
    assert.equal(hostReceiptIdentity(local), localKeys, "one immutable receipt reuses its exact keys");
    const current = { ...list([]), phase };
    assert.deepEqual(projection.project(current, [local]).tail, [local]);
    const status = Object.freeze({ ...receipt("native-D", "delivered").status!, correlationId: "local-I" });
    const delivered = Object.freeze(applyDeliveryStatus(local, status));
    const deliveredKeys = hostReceiptIdentity(delivered);
    assert.notEqual(deliveredKeys, localKeys, "native ID adoption gets new keys");
    assert.deepEqual(deliveredKeys, [JSON.stringify(["native-D"])]);
    assert.equal(hostReceiptIdentity(delivered), deliveredKeys);
    assert.deepEqual(projection.project(current, [delivered, receipt("old", "delivered")]).tail, [delivered]);
    const handoff = projection.project(list([row("native-D")]), [delivered]);
    assert.deepEqual(handoff.tail, []); assert.equal(handoff.rows[0].receipt, delivered);
    assert.equal(deliverySendForRow([delivered], row("native-D")), delivered);
    assert.equal(deliverySendForRow([delivered], row("local-I")), undefined, "canonical matching uses only the native ID after adoption");
    const namedStatus = Object.freeze({ ...status, sequence: 2,
      matched_row: Object.freeze({ source: Object.freeze({ source_session_id: "own", record: Object.freeze({
        kind: "structured" as const, thread_id: "own", item_id: "provider-P",
      }) }), ordinal: 1 }),
      system_send: Object.freeze({ content: "opaque", sent_at_ms: 1, runtime_source_item_id: "runtime-R",
        placement: Object.freeze({ sourceSessionId: "own", toolFlowId: "", inputMidTurn: false }) }),
    });
    const named = Object.freeze(applyDeliveryStatus(delivered, namedStatus));
    const namedKeys = hostReceiptIdentity(named);
    assert.notEqual(namedKeys, deliveredKeys, "new status and exact source evidence get new keys");
    assert.deepEqual(namedKeys, [JSON.stringify(["native-D"]), JSON.stringify(["own", "provider-P"]), JSON.stringify(["own", "runtime-R"])]);
    assert.equal(hostReceiptIdentity(named), namedKeys);
    assert.equal(hostReceiptIdentity(delivered), deliveredKeys, "new evidence leaves the old immutable receipt unchanged");
    assert.equal(hostReceiptIdentity(local), localKeys);
    assert.equal(deliverySendForRow([named], { ...row("provider-P"), sourceSessionId: "own" }), named);
    assert.equal(deliverySendForRow([named], { ...row("runtime-R"), sourceSessionId: "own" }), named);
  }
});

for (const sameId of [false, true]) for (const statusFirst of [false, true]) test(`sixteen live relays remain single folded messages with sameId=${sameId}, statusFirst=${statusFirst}`, () => {
  const projection = new HostDeliveryProjection();
  const scope = { sessionId: "own-session", nonce: "own-nonce" };
  const rows: HostTranscriptRow[] = [];
  const sends: DeliverySend[] = [];
  let revision = 1;
  const snapshot = () => ({ ...list([...rows]), revision });
  const check = () => {
    const result = projection.project(snapshot(), [...sends], scope);
    assert.equal(result.rows.length + result.tail.length, sends.length);
    assert.equal(new Set([...result.rows.map(entry => entry.receipt?.id), ...result.tail.map(send => send.id)]).size, sends.length);
    for (const send of result.tail) {
      assert.notEqual(send.status?.state, "delivered", "a loaded exact host row replaces every delivered relay tail");
      const message = { ...row(send.status!.send_id), content: send.content, segments: hostReceiptSegments(send) };
      const enriched = enrichSingleUserItem(message, { kind: "message", message });
      assert.equal(enriched.length, 1); assert.equal(enriched[0].origin?.kind, "tab");
      assert.ok(!enriched[0].msg.content.includes("<domios"), "only host-witnessed system sends become folded relay presentations");
    }
    return result;
  };
  for (let index = 0; index < 16; index++) {
    const native = `native-${index}`, item = sameId ? native : `provider-${index}`;
    const content = `<domios from="tab" label="Relay" tab="opaque-sender">opaque-${index}<tip>opaque</tip></domios>`;
    const send = { ...receipt(`local-${index}`, "written"), content, status: { ...receipt(native, "written").status!,
      system_send: { content, sent_at_ms: index, runtime_source_item_id: item,
        placement: { sourceSessionId: "own-session", toolFlowId: "flow", inputMidTurn: true } } } };
    sends.push(send); check();
    const delivered: DeliverySend = { ...send, status: { ...send.status, state: "delivered",
      matched_row: { source: { source_session_id: "own-session", record: { kind: "structured", thread_id: "own-session", item_id: item } }, ordinal: index + 1 } } };
    if (statusFirst) sends[index] = delivered;
    else { rows.push({ ...row(item, index), sourceSessionId: "own-session" }); ++revision; check(); }
    if (statusFirst) { rows.push({ ...row(item, index), sourceSessionId: "own-session" }); ++revision; }
    else sends[index] = delivered;
    const result = check();
    assert.equal(result.tail.length, 0);
    assert.equal(deliverySendForRow(sends, { ...row(item), sourceSessionId: "own-session" }), delivered);
    assert.equal(hostWroteRow(delivered, { ...row(item), sourceSessionId: "other-session" }), sameId);
    assert.equal(hostWroteRow(delivered, { ...row(item), sourceSessionId: "own-session", inheritedFromSessionId: "parent" }), false);
  }
});

test("unnamed delivered handoffs survive assistant changes but retire at a newer user, turn end or next attach", () => {
  for (const signal of ["user", "idle", "page"] as const) {
    const projection = new HostDeliveryProjection();
    const snapshot = { ...list([row("before", 1)]), revision: 1, generation: 1, attachIdentity: {} };
    const written = receipt("own", "written"), delivered = receipt("own", "delivered");
    projection.project(snapshot, [written], undefined, true);
    assert.deepEqual(projection.project(snapshot, [delivered], undefined, true).tail, [delivered]);
    const assistant = { ...snapshot, revision: 2, rows: [...snapshot.rows, { ...row("work", 2), type: "assistant" }] };
    assert.deepEqual(projection.project(assistant, [delivered], undefined, true).tail, [delivered]);
    const next = signal === "user" ? { ...assistant, revision: 3, rows: [...assistant.rows, row("newer-relay", 3)] }
      : signal === "page" ? { ...assistant, attachIdentity: {} } : assistant;
    const after = projection.project(next, [delivered], undefined, signal !== "idle");
    assert.deepEqual(after.tail, []); assert.deepEqual(after.history, [delivered]);
    assert.deepEqual(projection.project({ ...next, revision: 4 }, [delivered], undefined, true).tail, []);
  }
});

test("rowless confirmations have one inspectable delivered home; historical restored delivery never opens it", () => {
  for (const working of [false, true]) {
    const projection = new HostDeliveryProjection();
    const written = Array.from({ length: 16 }, (_, index) => receipt(`rowless-${index}`, "written"));
    const snapshot = { ...list([]), attachIdentity: {} };
    projection.project(snapshot, written, undefined, working);
    const delivered = written.map((send, index) => ({ ...send, status: { ...send.status!, state: "delivered" as const, sequence: index + 1 } }));
    const result = projection.project(snapshot, delivered, undefined, working);
    assert.deepEqual(result.tail, working ? [delivered[15]] : []);
    assert.equal(result.history?.length, working ? 15 : 16);
    assert.equal(projection.project(snapshot, delivered, undefined, false).history?.length, 16);
    assert.equal(new HostDeliveryProjection([], delivered).project(snapshot, delivered.map(send => ({ ...send, restored: true }))).history, undefined);
    const represented = projection.project(list(delivered.map((send, index) => row(send.status.send_id, index))), delivered);
    assert.deepEqual(represented.tail, []); assert.equal(represented.history, undefined);
  }
});

test("unchanged trusted relay frames are parsed once across prose updates", () => {
  const projection = new HostDeliveryProjection();
  let reads = 0;
  const system = { get content() { reads++; return '<domios from="tab" label="Relay" tab="sender">opaque</domios>'; }, sent_at_ms: 1 };
  const send = { ...receipt("relay", "written"), status: { ...receipt("relay", "written").status!, system_send: system } };
  const first = hostReceiptSegments(send);
  for (let index = 0; index < 30; index++) {
    const result = projection.project(list([{ ...row("work"), type: "assistant", content: `opaque-${index}` }]), [send]);
    assert.equal(hostReceiptSegments(result.tail[0]), first);
  }
  assert.equal(reads, 1);
});

test("one joined provider row represents every exact claimant while ambiguous per-send actions stay absent", () => {
  const projection = new HostDeliveryProjection();
  const sends = ["one", "two"].map((id, index) => ({ ...receipt(id, "delivered"), status: { ...receipt(id, "delivered").status!,
    matched_row: { source: { source_session_id: "own", record: { kind: "structured" as const, thread_id: "own", item_id: "joined" } }, ordinal: index + 1 } } }));
  const joined = { ...row("joined"), sourceSessionId: "own" };
  const result = projection.project(list([joined]), sends);
  assert.deepEqual(result.tail, []); assert.equal(result.rows[0].receipt, undefined);
  assert.equal(deliverySendForRow(sends, joined), undefined);
  const ownRows = projection.project(list([row("one"), row("two"), joined]), sends);
  assert.equal(ownRows.rows[0].receipt, sends[0]); assert.equal(ownRows.rows[1].receipt, sends[1]);
  assert.equal(ownRows.rows[2].receipt, undefined); assert.deepEqual(ownRows.tail, []);
  const retried = { ...sends[0], status: { ...sends[0].status!, send_id: "retry-one", state: "written" as const, matched_row: undefined } };
  assert.deepEqual(projection.project(list([row("one")]), [retried]).tail, [retried], "seen membership belongs to its native attempt, not the reused local bubble ID");
});

test("a projection initialized empty adopts the reader's kept rows before the first page without a new instance", () => {
  const projection = new HostDeliveryProjection();
  projection.project({ ...list([]), phase: "empty" }, []);
  const kept = row("cached", 1);
  const pending = projection.project({ ...list([kept]), phase: "attaching" }, []);
  assert.equal(pending.rows[0].row, kept); assert.deepEqual(pending.tail, []);
});
