import assert from "node:assert/strict";
import { test } from "node:test";
import { createTranscriptState, normalizeChatText, pendingSendPosition, projectTranscript, reduceTranscript, type NormalizedChatMessage, type ToolEvent } from "@codeterm/chat-core";
import { applyDeliveryStatus, deliveryProjectionSends, type DeliverySend } from "./chatDeliveryModel";
import { decodeChatSend, encodeChatSend } from "./chatSendDurableModel";
import { createDeliveryProjectionMemory, queuedDeliveryIds, stableDeliveryEntries } from "./chatDeliveryProjection";
import { conversationEntries } from "./chatPagingModel";

const authority = { sourceSessionId: "receipt-session", sessionBindingNonce: "binding" };
const rows: NormalizedChatMessage[] = [1, 2, 3].flatMap(n => [
  { id: `tool-${n}`, type: "tool_call", content: "tool", toolName: "exec", toolStatus: "completed", toolFlowId: `flow-${n}`, toolCompletedAtMs: 2000 + n },
  { id: `answer-${n}`, type: "assistant", content: `answer ${n}`, toolFlowId: `flow-${n}` },
]);
function receipt(n: number, joined = false): DeliverySend {
  const id = joined ? "joined" : `relay-${n}`;
  const system = { content: id, sent_at_ms: 1000 + n,
    placement: { sourceSessionId: authority.sourceSessionId, toolFlowId: `flow-${n}`, inputMidTurn: joined,
      ...(joined ? { inputAfterId: `tool-${n}` } : {}) } };
  const matched = { source: { source_session_id: authority.sourceSessionId,
    record: { kind: "structured" as const, thread_id: authority.sourceSessionId, item_id: id } }, ordinal: 1 };
  return { id, correlationId: id, content: id, sentAtMs: system.sent_at_ms, matchedRow: matched,
    status: { tab_id: "receipt-tab", send_id: id, correlationId: id, state: "delivered", sequence: n,
      ledger_id: "ledger", retained_from: 1, error: null, matched_row: matched, system_send: system } };
}
const state = (messages: NormalizedChatMessage[], start = 0) => reduceTranscript(createTranscriptState(), {
  kind: "snapshot", authority, range: start > 0 ? { unit: "items", start, end: start + messages.length } : null, rows: messages,
}).state;
const expected = ["relay-1", "tool-1", "joined", "answer-1", "relay-2", "tool-2", "answer-2", "relay-3", "tool-3", "answer-3"];

test("legacy delivered relays consume identical disk text one to one in send order, without matching by time", () => {
  for (const count of [1, 2]) {
    const receipts = [receipt(2), receipt(1)].map(send => ({ ...send, content: count === 2 ? "locally stale text" : "identical text",
      status: { ...send.status!, system_send: { ...send.status!.system_send!, content: "identical text" } } }));
    const disk: NormalizedChatMessage[] = Array.from({ length: count }, (_, n) => ({
      id: `disk-${n}`, type: "user", content: "identical\n text", timestamp: String(900_000 - n),
    }));
    const sends = deliveryProjectionSends(receipts);
    const projection = projectTranscript(state(disk), sends);
    assert.equal(projection.echoes.get("relay-1")?.rowId, "disk-0");
    assert.equal(projection.echoes.size, count);
    assert.equal(projection.pending.length, 2 - count);
    const stored = decodeChatSend(encodeChatSend("legacy", { ...receipts[1], echo: projection.echoes.get("relay-1") }))!;
    assert.equal(stored.echo?.rowId, undefined);
    if (count === 2) assert.equal(projection.echoes.get("relay-2")?.rowId, "disk-1");
    const entries = stableDeliveryEntries(conversationEntries(projection.rows), sends, projection.echoes, createDeliveryProjectionMemory("legacy"), projection.outside);
    assert.equal(entries.filter(entry => entry.msg.type === "user").length, 2);
    assert(entries.every(entry => normalizeChatText(entry.msg.content).toLowerCase() === "identical text"));
    assert.equal(new Set(entries.map(entry => entry.msg.id)).size, entries.length);
  }
});

test("legacy text reconciliation cannot take an identity-reserved, foreign or inherited row", () => {
  const first = receipt(1), exact = receipt(2);
  for (const send of [first, exact]) {
    send.content = "identical";
    send.status!.system_send!.content = "identical";
  }
  exact.status!.matched_row = { source: { source_session_id: authority.sourceSessionId,
    record: { kind: "structured", thread_id: authority.sourceSessionId, item_id: "reserved" } }, ordinal: 1 };
  const disk: NormalizedChatMessage[] = [
    { id: "foreign", type: "user", content: "identical", sourceSessionId: "foreign" },
    { id: "inherited", type: "user", content: "identical", inheritedFromSessionId: "parent" },
    { id: "reserved", type: "user", content: "identical" },
    { id: "available", type: "user", content: "identical" },
  ];
  const projection = projectTranscript(state(disk), deliveryProjectionSends([first, exact]));
  assert.equal(projection.echoes.get(first.id)?.rowId, "available");
  assert.equal(projection.pending.length, 0);
  assert.equal(projection.rows.length, 4);
});

test("an unmatched legacy digest echo cannot permanently remove a delivered receipt from complete history", () => {
  const send = { ...receipt(1), echo: { content: "previous digest text", timestampMs: 900 } };
  const disk: NormalizedChatMessage[] = [{ id: "digest", type: "user", content: "different digest text", timestamp: "1200" }];
  const sends = deliveryProjectionSends([send]);
  const full = projectTranscript(state(disk), sends);
  assert.deepEqual(full.rows.map(row => row.id), [send.id, "digest"]);
  assert.equal(full.pending.length, 1);
  const partial = projectTranscript(state(disk, 100), sends);
  assert.deepEqual(partial.rows.map(row => row.id), ["digest"]);
  assert(partial.outside.has(send.id));
});

test("an older joined receipt's exact disk claim removes the second representation before its live twin is known", () => {
  for (const known of [false, true]) for (const person of [false, true]) {
    const send = receipt(1, true);
    const matched = { source: { source_session_id: authority.sourceSessionId,
      record: { kind: "structured" as const, thread_id: authority.sourceSessionId, item_id: "disk-joined" } }, ordinal: 1 };
    send.matchedRow = matched;
    send.status = { ...send.status!, matched_row: matched, ...(person ? { system_send: undefined } : {}) };
    const disk: NormalizedChatMessage = { id: "disk-joined", type: "user", content: send.content };
    const live: NormalizedChatMessage = { id: send.id, type: "user", content: send.content,
      ...(person ? {} : { inboundKind: "tab" as const }), ...(known ? { runtimeSourceItemId: disk.id } : {}) };
    const sends = deliveryProjectionSends([send]);
    const projection = projectTranscript(state([rows[0], disk, rows[1], live]), sends, "source");
    assert.deepEqual(projection.rows.map(row => row.id), ["tool-1", send.id, "answer-1"]);
    assert.equal(new Set(projection.rows.map(row => row.id)).size, projection.rows.length);
    const restored = projectTranscript(state([rows[0], disk, rows[1]]), deliveryProjectionSends([decodeChatSend(encodeChatSend("receipt-tab", send))!]));
    assert.equal(restored.pending.length, 0);
    assert.deepEqual(restored.rows.map(row => row.id), ["tool-1", disk.id, "answer-1"]);
  }
});

test("delivered status before its row stays visible only in its running flow, including remount", () => {
  for (const outcome of ["row", "turn-end"] as const) {
    const memory = createDeliveryProjectionMemory("receipt-tab");
    const delivered = receipt(1);
    delivered.status!.system_send!.runtime_source_item_id = "disk-1";
    const writing = { ...delivered, matchedRow: undefined, status: { ...delivered.status!, matched_row: undefined, state: "written" as const } };
    const render = (messages: NormalizedChatMessage[], send: DeliverySend, running: boolean, active = memory) => {
      const queued = queuedDeliveryIds([send], running, active);
      const currentTurn = running ? { sourceSessionId: authority.sourceSessionId, toolFlowId: "flow-1" } : null;
      const sends = deliveryProjectionSends([send], null, queued, new Map(), undefined, currentTurn);
      const projection = projectTranscript(state(messages, 100), sends);
      return stableDeliveryEntries(conversationEntries(projection.rows), sends, projection.echoes, active, projection.outside)
        .map(entry => entry.msg.id);
    };
    const before = render(rows, writing, true);
    assert.equal(before.filter(id => id === delivered.id).length, 1);
    assert.deepEqual(render(rows, delivered, true), before);
    const remounted = createDeliveryProjectionMemory("receipt-tab");
    assert.deepEqual(render(rows, delivered, true, remounted), before);
    const old = deliveryProjectionSends([delivered], null, new Set(), new Map(), undefined,
      { sourceSessionId: authority.sourceSessionId, toolFlowId: "next-flow" });
    assert.deepEqual(projectTranscript(state(rows, 100), old).rows.map(row => row.id), rows.map(row => row.id));
    if (outcome === "row") {
      const actual: NormalizedChatMessage = { id: "disk-1", type: "user", content: delivered.content };
      assert.deepEqual(render([actual, ...rows], delivered, true), before);
    } else assert.deepEqual(render(rows, delivered, false), rows.map(row => row.id));
  }
});

test("rowless delivered receipts remain visible in complete history, before and after durable restoration", () => {
  const sends = [receipt(1), receipt(1, true), receipt(2), receipt(3)];
  for (const restored of [sends, sends.map(send => decodeChatSend(encodeChatSend("receipt-tab", send))!)]) {
    const projection = projectTranscript(state(rows), deliveryProjectionSends(restored));
    assert.deepEqual(projection.rows.map(row => row.id), expected);
    const real = expected.map(id => rows.find(row => row.id === id) ?? { id, type: "user" as const, content: id });
    assert.deepEqual(projectTranscript(state(real), deliveryProjectionSends(restored)).rows.map(row => row.id), expected);
  }
});

test("a joined receipt survives complete rowless history and retires only from unloaded older history", () => {
  const send = receipt(1, true);
  const project = (flow: string, start = 0) => projectTranscript(state(rows, start), deliveryProjectionSends([send], null, new Set(), new Map(), undefined,
    { sourceSessionId: authority.sourceSessionId, toolFlowId: flow })).rows.map(row => row.id);
  assert.deepEqual(project("flow-1"), ["tool-1", "joined", ...rows.slice(1).map(row => row.id)]);
  assert.deepEqual(project("flow-2"), ["tool-1", "joined", ...rows.slice(1).map(row => row.id)]);
  assert.deepEqual(project("flow-2", 100), rows.map(row => row.id));
});

test("a later receipt without placement keeps the known one, and one that brings it is taken at the same sequence", () => {
  const known = receipt(1, true);
  const { placement, ...bare } = known.status!.system_send!;
  const without = { ...known.status!, system_send: bare };
  const kept = applyDeliveryStatus(known, { ...without, sequence: 9 });
  assert.deepEqual(kept.status?.system_send?.placement, placement);
  const learned = applyDeliveryStatus({ ...known, status: without }, known.status!);
  assert.deepEqual(learned.status?.system_send?.placement, placement);
});

test("a bubble sent again in a new session is placed by its new placement, not by the record it once matched", () => {
  const send = receipt(2);
  const old = { source: { source_session_id: "old-session",
    record: { kind: "structured" as const, thread_id: "old-session", item_id: send.id } }, ordinal: 1 };
  const [again] = deliveryProjectionSends([{ ...send, matchedRow: old, status: { ...send.status!, matched_row: undefined } }]);
  const loaded = projectTranscript(state(rows)).rows;
  assert.equal(pendingSendPosition(loaded, again), loaded.findIndex(row => row.id === "tool-2"));
});

test("held receipts ignore stale placement and wait after the loaded transcript", () => {
  const send = receipt(1);
  send.status = { ...send.status!, state: "held" };
  const result = projectTranscript(state(rows), deliveryProjectionSends([send]));
  assert.deepEqual(result.rows.map(row => row.id), [...rows.map(row => row.id), send.id]);
});

test("a remembered joined receipt finds its predecessor inside a folded tool row", () => {
  const sends = deliveryProjectionSends([receipt(1, true)]);
  const memory = createDeliveryProjectionMemory("receipt-tab");
  const seed = projectTranscript(state([{ id: "joined", type: "user", content: "joined" }]), sends);
  stableDeliveryEntries(conversationEntries(seed.rows), sends, seed.echoes, memory);
  const member: ToolEvent = { id: "tool-1", phase: "call", status: "success", kind: "command", summary: "tool",
    message: { ...rows[0], sourceSessionId: authority.sourceSessionId } };
  const wrapper = { ...member.message, id: "folded", toolFlowId: undefined };
  const entries = conversationEntries(projectTranscript(state(rows.slice(1))).rows);
  const result = stableDeliveryEntries([{ msg: wrapper, origin: undefined,
    item: { kind: "tool", event: { ...member, id: "folded", message: wrapper, commandBatch: [member] } } }, ...entries], sends, new Map(), memory);
  assert.deepEqual(result.map(entry => entry.msg.id), ["folded", "joined", ...rows.slice(1).map(row => row.id)]);
  assert.equal(pendingSendPosition([wrapper], sends[0], [[member.message]]), 1);
});

test("remembered delivered bubbles disappear with unloaded rows and return only with their real rows", () => {
  const sends = deliveryProjectionSends([receipt(1), receipt(1, true), receipt(2), receipt(3)]);
  const memory = createDeliveryProjectionMemory("receipt-tab");
  const real = expected.map(id => rows.find(row => row.id === id) ?? { id, type: "user" as const, content: id });
  const seed = projectTranscript(state(real), sends);
  stableDeliveryEntries(conversationEntries(seed.rows), sends, seed.echoes, memory);
  const partial = projectTranscript(state(rows, 100), sends);
  const remembered = stableDeliveryEntries(conversationEntries(partial.rows), sends, partial.echoes, memory, partial.outside);
  assert.deepEqual(remembered.map(entry => entry.msg.id), rows.map(row => row.id));
  const landed = projectTranscript(state(real), sends);
  const entries = stableDeliveryEntries(conversationEntries(landed.rows), sends, landed.echoes, memory);
  assert.deepEqual(entries.map(entry => entry.msg.id), expected);
  assert.equal(new Set(entries.map(entry => entry.msg.id)).size, expected.length);
});
