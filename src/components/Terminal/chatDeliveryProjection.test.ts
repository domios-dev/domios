import assert from "node:assert/strict";
import { test } from "node:test";
import { createTranscriptState, expandTranscriptGap, reduceTranscript, projectTranscript, type NormalizedChatMessage } from "@codeterm/chat-core";
import { applyDeliveryStatus, deliveryProjectionSends, deliveryState, queuedBehindTurn, type DeliverySend } from "./chatDeliveryModel";
import { normalizeChatSendStatusTab, type ChatSendStatus } from "./chatSendStatus";
import { createDeliveryProjectionMemory, queuedDeliveryIds, stableDeliveryEntries } from "./chatDeliveryProjection";
import type { EnrichedChatEntry } from "./chatEnrichment";
import { conversationEntries } from "./chatPagingModel";

const memory = () => createDeliveryProjectionMemory("session");
const send: DeliverySend = { id: "local", correlationId: "token", content: "opaque", sentAtMs: 1_800_000_000_000 };
const entry = (msg: NormalizedChatMessage): EnrichedChatEntry => ({ msg, item: { kind: "message", message: msg }, origin: undefined });

test("switched provider routes keep their history slots through tail attach, paging, replay and reload", () => {
  const authority = { sourceSessionId: "codex-thread", sessionBindingNonce: "codex-bind" };
  const archive = "visit:claude-visit:claude-thread";
  const arch = (id: string) => `provider-session:${archive}:${id}`;
  const at = (second: number) => String(send.sentAtMs + second * 1000);
  const row = (id: string, second: number, seq: number): NormalizedChatMessage =>
    ({ id, type: "assistant", content: id, timestamp: at(second), seq });
  const route = (id: string, second: number, seq: number): NormalizedChatMessage => ({
    ...row(id, second, seq), type: "user", inboundKind: "tab",
    content: `<domios from="tab" tab="peer">${id}</domios>`,
  });
  const receipt = (id: string, message: NormalizedChatMessage, second: number, source: NonNullable<DeliverySend["matchedRow"]>["source"]): DeliverySend => ({
    id, correlationId: id, content: message.content, sentAtMs: Number(at(second)), restored: true,
    matchedRow: { source, ordinal: 1 },
    status: { tab_id: "tab", send_id: id, correlationId: id, state: "delivered", sequence: 1,
      ledger_id: "ledger", retained_from: 1, error: null,
      system_send: { content: message.content, sent_at_ms: Number(at(second)) } },
  });
  const oldRecord = { kind: "jsonl" as const, incarnation: "claude-file", record_start: 20, record_row: 0 };
  const old = { ...route(arch("old-input"), 10, 0), sourceRecord: oldRecord };
  const oldReply = row(arch("old-reply"), 15, 1);
  const oldTail = row(arch("old-tail"), 18, 2);
  const gap: NormalizedChatMessage = {
    id: arch("gap"), type: "system", content: "",
    timelineMarker: { kind: "history_gap", source: "provider_session", session_id: archive, before_offset: 100 },
  };
  const boundary: NormalizedChatMessage = { id: "handoff", type: "system", content: "", seq: 3, systemSubtype: "provider_handoff" };
  const first = row("codex-first", 25, 1);
  const earlyRoute = route("earlier-codex-route", 32, 7);
  const tiedRoute = route("another-codex-route", 32, 9);
  const olderReply = row("codex-older-reply", 35, 3);
  const tail = row("codex-tail", 40, 4);
  const provider = { ...route("provider-late-route", 45, 5),
    sourceRecord: { kind: "jsonl" as const, incarnation: "codex-file", record_start: 210, record_row: 0 } };
  const reply = row("codex-reply", 50, 6);
  const host = { ...provider, id: "late-receipt", seq: 8, timestamp: at(60), runtimeSourceItemId: provider.id, sourceRecord: undefined };
  const oldReceipt = receipt("claude-receipt", old, 8, { source_session_id: "claude-thread", record: oldRecord });
  const newReceipt = receipt("late-receipt", provider, 38, { source_session_id: authority.sourceSessionId,
    record: { kind: "structured", thread_id: authority.sourceSessionId, item_id: provider.id } });
  const hosted = createDeliveryProjectionMemory("switched");
  const snapshot = (rows: NormalizedChatMessage[], start: number, end: number) =>
    reduceTranscript(createTranscriptState(), { kind: "snapshot", authority, range: { start, end }, rows }).state;
  const withArchive = (state: ReturnType<typeof snapshot>, rows: NormalizedChatMessage[]) =>
    reduceTranscript(state, { kind: "snapshot", authority, range: null, placement: "oldest", rows }).state;
  const view = (state: ReturnType<typeof snapshot>, sends: DeliverySend[], mem: typeof hosted) => {
    const projected = deliveryProjectionSends(sends);
    const result = projectTranscript(state, projected, "source");
    const entries = stableDeliveryEntries(result.rows.map(entry), projected, result.echoes, mem, result.outside);
    return { ids: entries.map(({ msg }) => msg.id), outside: [...result.outside],
      times: entries.filter(({ msg }) => msg.inboundKind === "tab").map(({ msg }) => msg.timestamp) };
  };

  const attached = withArchive(snapshot([tail], 100, 200), [{ ...gap, seq: 0 }, oldTail, boundary]);
  const delta = { kind: "delta" as const, authority, range: null, rows: [provider, reply, earlyRoute, host, tiedRoute] };
  const live = reduceTranscript(attached, delta).state;
  const tailOnly = view(live, [oldReceipt, newReceipt], hosted);
  assert.deepEqual(tailOnly.ids, [gap.id, oldTail.id, boundary.id, tail.id, host.id, reply.id]);
  assert.deepEqual(tailOnly.outside, [oldReceipt.id]);

  const older = reduceTranscript(live, {
    kind: "backfill", authority, range: { start: 0, end: 100 }, rows: [first, olderReply],
  }).state;
  const paged = expandTranscriptGap(older, gap.id, [old, oldReply]).state;
  const full = { ids: [oldReceipt.id, oldReply.id, oldTail.id, boundary.id, first.id, tiedRoute.id, earlyRoute.id,
    olderReply.id, tail.id, host.id, reply.id], outside: [], times: [at(10), at(32), at(32), at(45)] };
  assert.deepEqual(view(paged, [oldReceipt, newReceipt], hosted), full);
  const replay = { ...delta, rows: [{ ...provider, timestamp: at(70), sourceRecord: undefined }, reply, earlyRoute, host, tiedRoute] };
  assert.deepEqual(view(reduceTranscript(paged, replay).state, [newReceipt, oldReceipt], hosted), full);

  const reloaded = withArchive(snapshot([first, earlyRoute, tiedRoute, olderReply, tail, provider, reply], 0, 300),
    [old, oldReply, oldTail, boundary]);
  assert.deepEqual(view(reloaded, [newReceipt, oldReceipt], memory()), full);
});

test("a routed host twin cannot bring an unloaded provider row into the tail", () => {
  const authority = { sourceSessionId: "codex-thread", sessionBindingNonce: "binding" };
  const at = (second: number) => String(send.sentAtMs + second * 1000);
  const provider: NormalizedChatMessage = {
    id: "provider", type: "user", inboundKind: "tab", content: "opaque", timestamp: at(32), seq: 2,
  };
  const host = { ...provider, id: "host", runtimeSourceItemId: provider.id, timestamp: at(60), seq: 4 };
  const before: NormalizedChatMessage = { id: "before", type: "assistant", content: "", timestamp: at(30), seq: 1 };
  const tail: NormalizedChatMessage = { id: "tail", type: "assistant", content: "", timestamp: at(40), seq: 3 };
  const snapshot = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority, range: { start: 100, end: 200 }, rows: [tail],
  }).state;
  const live = reduceTranscript(snapshot, { kind: "delta", authority, range: null, rows: [provider, host] }).state;
  const ids = (state: typeof live, sends: Parameters<typeof projectTranscript>[1] = []) =>
    projectTranscript(state, sends, "source").rows.map(row => row.id);
  assert.deepEqual(ids(live), [tail.id]);
  assert.deepEqual(ids(live, [{ ...send, hostSendId: host.id, delivered: false }]), [host.id, tail.id]);

  const paged = reduceTranscript(live, {
    kind: "backfill", authority, range: { start: 0, end: 100 }, rows: [before, provider],
  }).state;
  assert.deepEqual(ids(paged), [before.id, host.id, tail.id]);

  for (const delivery of ["held", "written"] as const) {
    const projectionMemory = memory();
    const accepted: DeliverySend = {
      id: host.id, correlationId: host.id, content: host.content, sentAtMs: Number(at(32)),
      status: { tab_id: "tab", send_id: host.id, correlationId: host.id, state: delivery, sequence: 1,
        ledger_id: "ledger", retained_from: 1, error: null,
        system_send: { content: host.content, sent_at_ms: Number(at(32)) } },
    };
    const render = (transcript: typeof live, receipt: DeliverySend) => {
      const sends = deliveryProjectionSends([receipt]);
      const projection = projectTranscript(transcript, sends, "source");
      const entries = stableDeliveryEntries(projection.rows.map(entry), sends, projection.echoes, projectionMemory, projection.outside);
      return { ids: entries.map(({ msg }) => msg.id), projection };
    };
    assert(render(snapshot, accepted).ids.includes(host.id));
    assert(projectionMemory.pending.has(host.id));

    const delivered: DeliverySend = { ...accepted, status: { ...accepted.status!, state: "delivered", sequence: 2 } };
    const filtered = render(live, delivered);
    assert.deepEqual(filtered.ids, [tail.id]);
    assert.equal(filtered.projection.echoes.get(host.id)?.timestampMs, Number(at(32)));
    assert(filtered.projection.outside.has(host.id));
    assert.deepEqual(render(paged, delivered).ids, [before.id, host.id, tail.id]);
  }
});

test("a queued send stays after the running output through turn end, while steering uses send time", () => {
  const transcript = reduceTranscript(createTranscriptState(), { kind: "snapshot", authority: { sourceSessionId: "own", sessionBindingNonce: "launch" }, range: null,
    rows: [{ id: "output", type: "assistant", content: "streaming", timestamp: String(send.sentAtMs + 1000) }] }).state;
  for (const queue of [true, false]) {
    const state = memory();
    for (const [index, status] of ([undefined, "written", "submit_unconfirmed", "delivered"] as const).entries()) {
      const current: DeliverySend = status ? { ...send, status: { tab_id: "tab", send_id: "tx", correlationId: "token", state: status,
        sequence: index, ledger_id: "ledger", retained_from: 1, error: null } } : send;
      const queued = queuedDeliveryIds([current], queue, state);
      assert.deepEqual(projectTranscript(transcript, deliveryProjectionSends([current], null, queued)).rows.map(row => row.id),
        queue ? ["output", "local"] : ["local", "output"]);
    }
  }
});

test("a transcribing voice bubble stays newest despite newer server timestamps", () => {
  const voice: DeliverySend = { ...send, sentAtMs: 10,
    content: '<domios type="attachment" kind="voice" path="/recording.webm" label="voice" />',
    draft: { text: "", attachments: ["/recording.webm"], recordedVoiceAttachments: ["/recording.webm"],
      voiceTranscribing: true, capsules: {}, reply: null } };
  const rows: NormalizedChatMessage[] = [{ id: "later-output", type: "assistant", content: "still working", timestamp: "200" }];
  const projected = deliveryProjectionSends([voice]);
  assert.equal(projected[0]?.held, true);
  assert.deepEqual(projectTranscript(reduceTranscript(createTranscriptState(), { kind: "snapshot",
    authority: { sourceSessionId: "own", sessionBindingNonce: "launch" }, range: null, rows }).state, projected)
    .rows.map(row => row.id), ["later-output", "local"]);
  assert.match(projected[0]!.content, /kind="voice" path="\/recording\.webm"/);
});

test("the transcript echo takes over the pending voice bubble identity", () => {
  const voice: DeliverySend = { ...send, content: "transcribing voice", draft: {
    text: "", attachments: ["/recording.webm"], recordedVoiceAttachments: ["/recording.webm"],
    voiceTranscribing: true, capsules: {}, reply: null,
  } };
  const state = memory();
  const pending = entry({ id: voice.id, type: "user", content: voice.content, timestamp: String(voice.sentAtMs) });
  assert.equal(stableDeliveryEntries([pending], [voice], new Map(), state)[0]?.msg.id, voice.id);
  const transcript = entry({ id: "server-row", sourceMessageId: "server-row", sourceSessionId: "own", type: "user",
    correlationId: voice.correlationId, content: "spoken words", timestamp: String(voice.sentAtMs + 100) });
  const rows = stableDeliveryEntries([transcript], [{ ...voice, content: "spoken words", echo: {
    content: "spoken words", timestampMs: voice.sentAtMs + 100,
  } }], new Map(), state);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.msg.id, voice.id);
  assert.equal(rows[0]?.msg.content, "spoken words");
});

test("an explicit active-turn hold supplies queue placement without transport assumptions", () => {
  const state = memory();
  const held: DeliverySend = { ...send, status: { tab_id: "tab", send_id: "tx", state: "held", sequence: 1, ledger_id: "ledger", retained_from: 1,
    error: null, pending_reason: "held_active_turn" } };
  assert(queuedDeliveryIds([held], false, state).has(send.id));
  assert(queuedDeliveryIds([{ ...send, wasHeld: true }], false, state).has(send.id));
  assert.equal(queuedDeliveryIds([], false, state).size, 0);
});

test("a send restored from storage keeps its own time while the agent runs, unless the host still holds it", () => {
  const transcript = reduceTranscript(createTranscriptState(), { kind: "snapshot", authority: { sourceSessionId: "own", sessionBindingNonce: "launch" }, range: null,
    rows: [{ id: "before", type: "assistant", content: "opaque", timestamp: String(send.sentAtMs - 1000) },
      { id: "today", type: "assistant", content: "opaque", timestamp: String(send.sentAtMs + 86_400_000) }] }).state;
  const status = (state: ChatSendStatus["state"]): ChatSendStatus => ({ tab_id: "tab", send_id: "tx", correlationId: "token", state,
    sequence: 1, ledger_id: "ledger", retained_from: 1, error: null });
  const render = (current: DeliverySend, ledger: ReadonlyMap<string, ChatSendStatus>) => {
    const queued = queuedDeliveryIds([current], true, memory(), undefined, ledger);
    return projectTranscript(transcript, deliveryProjectionSends([current], null, queued, undefined, ledger)).rows.map(row => row.id);
  };
  const ownTime = ["before", "local", "today"];
  for (const wasHeld of [false, true]) {
    assert.deepEqual(render({ ...send, restored: true, wasHeld }, new Map()), ownTime);
    for (const state of ["written", "submit_unconfirmed", "failed", "delivered"] as const) {
      const current = status(state);
      assert.deepEqual(render({ ...send, restored: true, wasHeld, status: current }, new Map([["tx", current]])), ownTime, state);
    }
  }
  const held = status("held");
  assert.deepEqual(render({ ...send, restored: true, status: held }, new Map([["tx", held]])), ["before", "today", "local"]);
  assert.deepEqual(render({ ...send, restored: true, status: held }, new Map()), ownTime, "a hold the ledger no longer lists is not waiting");
  const voice = { text: "", attachments: ["/opaque.webm"], recordedVoiceAttachments: ["/opaque.webm"], capsules: {}, reply: null };
  assert.deepEqual(render({ ...send, restored: true, draft: voice, status: status("submit_unconfirmed") }, new Map()), ownTime);
});

test("an unlocated claim of an earlier session stays above a later session's rows", () => {
  const row = (id: string, session: string, offset: number): NormalizedChatMessage => ({ id, type: "assistant", content: "opaque",
    sourceSessionId: session, timestamp: String(send.sentAtMs + offset),
    sourceRecord: { kind: "jsonl", incarnation: session, record_start: 100 + offset, record_row: 0 } });
  const transcript = reduceTranscript(createTranscriptState(), { kind: "snapshot", authority: { sourceSessionId: "new", sessionBindingNonce: "launch" },
    range: null, rows: [row("old-work", "old", -50), row("new-work", "new", 5000)] }).state;
  const claimed: DeliverySend = { ...send, restored: true, matchedRow: { ordinal: 1, source: { source_session_id: "old",
    record: { kind: "jsonl", incarnation: "old", record_start: 100, record_row: 0 } } },
    status: { tab_id: "tab", send_id: "tx", correlationId: "token", state: "delivered", sequence: 1, ledger_id: "ledger", retained_from: 1, error: null } };
  assert.deepEqual(projectTranscript(transcript, deliveryProjectionSends([claimed])).rows.map(item => item.id), ["old-work", "local", "new-work"]);
});

test("a routed receipt without a matched row uses its durable time after a hold and on reload", () => {
  const transcript = reduceTranscript(createTranscriptState(), { kind: "snapshot", authority: { sourceSessionId: "own", sessionBindingNonce: "launch" }, range: null,
    rows: [{ id: "output", type: "assistant", content: "still working", timestamp: String(send.sentAtMs + 5000) }] }).state;
  const state = memory();
  const held: DeliverySend = { ...send, status: { tab_id: "tab", send_id: "tx", correlationId: "token", state: "held", sequence: 1, ledger_id: "ledger",
    retained_from: 1, error: null, pending_reason: "awaiting_supported_tool_boundary_or_idle", system_send: { content: "opaque", sent_at_ms: send.sentAtMs } } };
  for (const running of [true, false, true]) {
    const queued = queuedDeliveryIds([held], running, state);
    assert(queued.has(send.id));
    assert.deepEqual(projectTranscript(transcript, deliveryProjectionSends([held], null, queued)).rows.map(row => row.id), ["output", "local"]);
  }
  const delivered: DeliverySend = { ...held, status: { ...held.status!, state: "delivered", sequence: 2 } };
  for (const [projectionMemory, observedAt] of [[state, send.sentAtMs + 8000], [memory(), send.sentAtMs + 60_000]] as const) {
    const queued = queuedDeliveryIds([delivered], true, projectionMemory, observedAt);
    assert(!queued.has(send.id));
    const projection = projectTranscript(transcript, deliveryProjectionSends([delivered], null, queued, projectionMemory.deliveredAt));
    assert.deepEqual(projection.rows.map(row => row.id), ["local", "output"]);
    assert.equal(projection.rows[0].timestamp, String(send.sentAtMs));
  }
});

test("exact mid-turn image evidence releases tail placement while the agent keeps working", () => {
  const authority = { sourceSessionId: "own", sessionBindingNonce: "launch" };
  const content = 'Inspect this image\nThen check the caption <domios type="attachment" kind="image" path="C:/chat/image.png" label="image1" />';
  const pending: DeliverySend = { ...send, content, echoBoundary: { ...authority, lastRowId: "before" } };
  const state = memory();
  assert(queuedDeliveryIds([pending], true, state).has(send.id));
  const delivered: DeliverySend = { ...pending, status: { tab_id: "tab", send_id: "tx", correlationId: "token",
    state: "delivered", sequence: 2, ledger_id: "ledger", retained_from: 1, error: null } };
  const queued = queuedDeliveryIds([delivered], true, state);
  assert.equal(queued.size, 1, "a receipt without a located record keeps the tail until its echo");
  const rows: NormalizedChatMessage[] = [
    { id: "before", sourceSessionId: "own", type: "tool_result", content: "read complete" },
    { id: "mid-turn", sourceSessionId: "own", type: "user", content, timelineMarker: { kind: "queued" }, timestamp: String(send.sentAtMs + 100) },
    { id: "after", sourceSessionId: "own", type: "assistant", content: "image reviewed", timestamp: String(send.sentAtMs + 200) },
  ];
  const transcript = reduceTranscript(createTranscriptState(), { kind: "snapshot", authority, range: null, rows }).state;
  const projection = projectTranscript(transcript, deliveryProjectionSends([delivered], null, queued));
  assert.deepEqual(projection.pending, []);
  assert.deepEqual(projection.rows.map(row => row.id), ["before", "mid-turn", "after"]);
  const confirmed = { ...delivered, echo: projection.echoes.get(send.id) };
  assert.equal(queuedBehindTurn(confirmed, "working"), false);
  assert.equal(queuedDeliveryIds([confirmed], true, state).size, 0);
  assert.equal(queuedDeliveryIds([confirmed], false, state).size, 0);
});

test("a source echo takes over one local row identity without a blank handoff render", () => {
  const state = memory();
  const pending = entry({ id: send.id, type: "user", content: send.content, correlationId: send.correlationId, timestamp: String(send.sentAtMs) });
  assert.equal(stableDeliveryEntries([pending], [send], new Map(), state)[0], pending);
  const echo = { content: send.content, timestampMs: send.sentAtMs + 100 };
  const confirmed: DeliverySend = { ...send, echo, matchedRow: {
    source: { source_session_id: "own", record: { kind: "jsonl", incarnation: "file", record_start: 100, record_row: 0 } }, ordinal: 1,
  } };
  assert.equal(stableDeliveryEntries([], [confirmed], new Map(), state)[0], pending);
  const source = entry({ id: "source-segment-0", sourceMessageId: "source", sourceSessionId: "own", type: "user", content: send.content,
    sourceRecord: confirmed.matchedRow!.source.record,
    timestamp: String(echo.timestampMs) });
  const foreign = entry({ ...source.msg, id: "foreign", sourceSessionId: "other" });
  assert.equal(stableDeliveryEntries([foreign], [confirmed], new Map(), memory())[0], foreign, "another session cannot take the local identity");
  const rows = stableDeliveryEntries([source], [confirmed], new Map(), state);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].msg.id, send.id);
  assert.equal(rows[0].msg.sourceMessageId, "source");
  assert.equal(rows[0].msg.sourceSessionId, "own");
  assert.equal(state.pending.size, 0);
  assert.equal(stableDeliveryEntries([], [confirmed], new Map(), state).length, 0, "paging a committed row out never resurrects it");
});

test("dismissal and a cleared send set remove the retained handoff bubble", () => {
  for (const removed of [[], [{ ...send, dismissed: true }]]) {
    const state = memory();
    const pending = entry({ id: send.id, type: "user", content: send.content });
    stableDeliveryEntries([pending], [send], new Map(), state);
    assert.deepEqual(stableDeliveryEntries([], removed, new Map(), state), []);
    assert.equal(state.pending.size, 0);
  }
});

test("a retained handoff bubble whose record lies before the loaded window leaves the tail", () => {
  const state = memory();
  const pending = entry({ id: send.id, type: "user", content: send.content });
  stableDeliveryEntries([pending], [send], new Map(), state);
  const latest = entry({ id: "latest", type: "assistant", content: "opaque latest" });
  assert.deepEqual(stableDeliveryEntries([latest], [send], new Map(), state, new Set([send.id])).map(row => row.msg.id), ["latest"]);
  assert.equal(state.pending.size, 0);
});

test("a delivered record moves from the tail to its final slot once before a late echo", () => {
  const authority = { sourceSessionId: "own", sessionBindingNonce: "launch" };
  const record = (offset: number) => ({ kind: "jsonl" as const, incarnation: "file", record_start: offset, record_row: 0 });
  const row = (id: string, offset: number): NormalizedChatMessage => ({ id, type: "assistant", content: "opaque",
    sourceSessionId: "own", sourceRecord: record(offset), timestamp: String(send.sentAtMs + offset) });
  const sourceRows = [row("answer", 10), row("later-output", 30)];
  const transcript = (rows: NormalizedChatMessage[]) => reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority, range: null, rows,
  }).state;
  const state = memory();
  const delivered: DeliverySend = { ...send, matchedRow: { source: { source_session_id: "own", record: record(20) }, ordinal: 1 },
    status: { tab_id: "tab", send_id: "tx", correlationId: "token", state: "delivered", sequence: 2,
      ledger_id: "ledger", retained_from: 1, error: null } };
  const render = (current: DeliverySend, rows: NormalizedChatMessage[]) => {
    const sends = deliveryProjectionSends([current], null, queuedDeliveryIds([current], true, state));
    const projection = projectTranscript(transcript(rows), sends);
    return stableDeliveryEntries(projection.rows.map(entry), sends, projection.echoes, state).map(row => row.msg.id);
  };
  const phases = [render(send, sourceRows), render(delivered, sourceRows), render(delivered, sourceRows),
    render(delivered, [sourceRows[0], { ...row("provider-row", 20), type: "user", content: "enriched caption" }, sourceRows[1]])];
  assert.deepEqual(phases, [
    ["answer", "later-output", "local"], ["answer", "local", "later-output"],
    ["answer", "local", "later-output"], ["answer", "local", "later-output"],
  ]);
  const positions = phases.map(rows => rows.indexOf(send.id));
  assert.equal(positions.filter((position, index) => index > 0 && position !== positions[index - 1]).length, 1);
});

test("a ledger-confirmed merged record cannot resurrect a retained second bubble", () => {
  const state = memory();
  const sends = [send, { ...send, id: "second", correlationId: "second", content: "second" }];
  stableDeliveryEntries(sends.map(send => entry({ id: send.id, type: "user", content: send.content })), sends, new Map(), state);
  const confirmed = sends.map((send, index) => ({ ...send, matchedRow: { ordinal: index + 1,
    source: { source_session_id: "own", record: { kind: "jsonl" as const, incarnation: "file", record_start: 10, record_row: 0 } } } }));
  const source = entry({ id: "source", sourceSessionId: "own", sourceRecord: confirmed[0].matchedRow.source.record,
    type: "user", content: "opaque merged source" });
  const echoes = new Map(confirmed.map(send => [send.id, { content: source.msg.content, timestampMs: null }]));
  const rows = stableDeliveryEntries([source], confirmed, echoes, state);
  assert.equal(rows.length, 1);
  assert.equal(state.pending.size, 0);
});

test("a delivered claim whose record cannot be located stays one tail bubble until its row takes it over", () => {
  const authority = { sourceSessionId: "own", sessionBindingNonce: "launch" };
  const record = { kind: "jsonl" as const, incarnation: "file", record_start: 40, record_row: 0 };
  const output: NormalizedChatMessage = { id: "output", type: "assistant", content: "streaming", sourceSessionId: "own",
    timestamp: String(send.sentAtMs + 10) };
  const delivered: DeliverySend = { ...send, matchedRow: { source: { source_session_id: "own", record }, ordinal: 1 },
    status: { tab_id: "tab", send_id: "tx", correlationId: "token", state: "delivered", sequence: 2, ledger_id: "ledger", retained_from: 1, error: null } };
  for (const sourceRecord of [undefined, { ...record, incarnation: "" }, { ...record, incarnation: "regrown" }]) {
    const state = memory();
    const render = (current: DeliverySend, rows: NormalizedChatMessage[]) => {
      const sends = deliveryProjectionSends([current], null, queuedDeliveryIds([current], true, state));
      const projection = projectTranscript(reduceTranscript(createTranscriptState(), { kind: "snapshot", authority, range: null, rows }).state, sends);
      return stableDeliveryEntries(projection.rows.map(entry), sends, projection.echoes, state).map(row => row.msg.id);
    };
    const echo: NormalizedChatMessage = { id: "provider-row", type: "user", content: send.content, sourceSessionId: "own",
      timestamp: String(send.sentAtMs + 20), ...(sourceRecord ? { sourceRecord } : {}) };
    assert.deepEqual([render(send, [output]), render(delivered, [output]), render(delivered, [output, echo])],
      [["output", "local"], ["output", "local"], ["output", "local"]], `record ${JSON.stringify(sourceRecord)}`);
  }
});

test("rows flattened from one claimed record keep their keys; only the first takes the send identity", () => {
  const record = { kind: "jsonl" as const, incarnation: "file", record_start: 20, record_row: 0 };
  const claimed: DeliverySend = { ...send, matchedRow: { source: { source_session_id: "own", record }, ordinal: 1 } };
  const rows = ["first", "second"].map(id => entry({ id, type: "user", content: id, sourceSessionId: "own", sourceRecord: record }));
  const echoes = new Map([[send.id, { content: "first", timestampMs: null }]]);
  assert.deepEqual(stableDeliveryEntries(rows, [claimed], echoes, memory()).map(row => row.msg.id), [send.id, "second"]);
});

test("an existing send row keeps its key when an earlier record also matches that send", () => {
  const claimed: DeliverySend = { ...send, matchedRow: { ordinal: 1, source: { source_session_id: "own",
    record: { kind: "structured", thread_id: "own", item_id: "disk" } } } };
  const disk = entry({ id: "disk", type: "user", content: "opaque", sourceSessionId: "own" });
  const own = entry({ id: send.id, type: "user", content: "opaque", sourceSessionId: "own" });
  for (const rows of [[disk, own], [own, disk]]) {
    const projected = stableDeliveryEntries(rows, [claimed], new Map(), memory());
    assert.deepEqual(projected.map(row => row.msg.id), rows.map(row => row.msg.id));
    assert.equal(projected.find(row => row.msg.id === send.id), own);
  }
});

test("mid-turn routed deliveries take their own slots before a later owner exchange", () => {
  const thread = "thread";
  const authority = { sourceSessionId: thread, sessionBindingNonce: "launch" };
  const minute = 60_000;
  const row = (id: string, offset: number, type: NormalizedChatMessage["type"] = "assistant"): NormalizedChatMessage => ({
    id, type, content: id, timestamp: String(send.sentAtMs + offset * minute),
  });
  const source = [row("start", 0, "user"), row("work-1", 10), row("work-2", 20), row("work-3", 38),
    row("owner", 40, "user"), row("reply", 41)];
  const snapshot = reduceTranscript(createTranscriptState(), {
    kind: "snapshot", authority, range: { start: 0, end: 100 }, rows: source,
  }).state;
  const routed = [5, 15, 25].map((offset, index): DeliverySend => {
    const id = `send-${index}`;
    const content = `<domios from="tab" label="Sender" tab="source">${id}</domios>`;
    const sentAtMs = send.sentAtMs + offset * minute;
    return { id, correlationId: id, content, sentAtMs, status: {
      tab_id: "tab", send_id: id, correlationId: id, state: "held", sequence: 1, ledger_id: "ledger",
      retained_from: 1, error: null, pending_reason: "held_active_turn", system_send: { content, sent_at_ms: sentAtMs },
    } };
  });
  const delivered = routed.map((current, index): DeliverySend => ({
    ...current,
    matchedRow: { source: { source_session_id: thread, record: {
      kind: "structured", thread_id: thread, item_id: `provider-${index}`,
    } }, ordinal: 1 },
    status: { ...current.status!, state: "delivered", sequence: 2, pending_reason: undefined },
  }));
  const state = memory();
  const render = (sends: DeliverySend[], transcript = snapshot) => {
    const projectedSends = deliveryProjectionSends(sends, null, queuedDeliveryIds(sends, true, state));
    const projection = projectTranscript(transcript, projectedSends);
    const rendered = stableDeliveryEntries(conversationEntries(projection.rows), projectedSends, projection.echoes, state, projection.outside);
    return { projection, rows: rendered.map(({ msg }) => msg) };
  };
  assert.deepEqual(render(routed).rows.slice(-3).map(item => item.id), ["send-0", "send-1", "send-2"]);
  const receipts = render([delivered[0], delivered[1], routed[2]]);
  assert.deepEqual(receipts.rows.map(item => item.id),
    ["start", "send-0", "work-1", "send-1", "work-2", "work-3", "owner", "reply", "send-2"]);

  const provider = deliveryProjectionSends(delivered).map((current, index) => ({
    ...row(`provider-${index}`, [12, 17, 30][index], "user"), content: current.content, segments: current.segments,
  }));
  const transcript = reduceTranscript(snapshot, { kind: "delta", authority, range: null, rows: [
    provider[2], { ...provider[0], id: routed[0].id, runtimeSourceItemId: provider[0].id, timestamp: undefined },
    provider[0], provider[1],
  ] }).state;
  const committed = render(delivered, transcript);
  assert.deepEqual(committed.projection.pending, []);
  assert.equal(committed.projection.echoes.size, 3);
  assert.deepEqual(committed.rows.map(item => item.id),
    ["start", "work-1", "send-0", "send-1", "work-2", "send-2", "work-3", "owner", "reply"]);
  assert.deepEqual(committed.rows.filter(item => item.routing?.kind === "tab").map(item => item.timestamp),
    provider.map(item => item.timestamp));
});

test("received system_send keeps its authoritative slot during work, tool patches, and reentry while outbound holds stay queued", () => {
  const authority = { sourceSessionId: "ritchie-session", sessionBindingNonce: "launch" };
  const base = send.sentAtMs;
  const dumasBody = "opaque dumas guidance";
  const dumasWire = `<domios from="tab" label="Dumas" tab="duma0001">${dumasBody}</domios>`;
  const dumasSegments = [{
    type: "frame" as const, kind: "tab" as const, from: "tab",
    attrs: { from: "tab", label: "Dumas", tab: "duma0001" }, body: dumasBody, tip: null,
  }];
  const dumasWritten: DeliverySend = {
    id: "dumas", correlationId: "dumas-token", content: dumasWire, sentAtMs: base + 2000,
    status: {
      tab_id: "tab", send_id: "dumas", correlationId: "dumas-token", state: "written", sequence: 1,
      ledger_id: "ledger", retained_from: 1, error: null,
      system_send: { content: dumasWire, sent_at_ms: base + 2000, segments: dumasSegments, segments_version: 2 },
    },
  };
  const outbound: DeliverySend = {
    id: "outbound", correlationId: "outbound-token", content: "owner follow-up", sentAtMs: base + 2500,
    status: {
      tab_id: "tab", send_id: "outbound", correlationId: "outbound-token", state: "written", sequence: 2,
      ledger_id: "ledger", retained_from: 1, error: null,
    },
  };
  const initialRows: NormalizedChatMessage[] = [
    { id: "start", type: "user", content: "start", sourceSessionId: "ritchie-session", timestamp: String(base) },
    { id: "early", type: "assistant", content: "early", sourceSessionId: "ritchie-session", timestamp: String(base + 1000) },
  ];
  const snapshot = reduceTranscript(createTranscriptState(), { kind: "snapshot", authority, range: null, rows: initialRows }).state;
  const liveMemory = memory();
  const render = (sends: DeliverySend[], transcript: typeof snapshot, mem: ReturnType<typeof memory>) => {
    const queued = queuedDeliveryIds(sends, true, mem);
    const projectedSends = deliveryProjectionSends(sends, null, queued);
    const projection = projectTranscript(transcript, projectedSends);
    const rendered = stableDeliveryEntries(conversationEntries(projection.rows), projectedSends, projection.echoes, mem, projection.outside);
    return { queued, rows: rendered.map(({ msg }) => msg) };
  };

  const initial = render([dumasWritten, outbound], snapshot, liveMemory);
  assert.equal(initial.queued.has("dumas"), false, "received system_send without ACTIVE_TURN_HOLD never joins tail queue");
  assert.equal(initial.queued.has("outbound"), true, "genuine outbound send stays queued behind active turn");

  const laterAssistant: NormalizedChatMessage = {
    id: "later-assistant", type: "assistant", content: "new progress",
    sourceSessionId: "ritchie-session", timestamp: String(base + 3000),
  };
  const laterTool: NormalizedChatMessage = {
    id: "later-tool", type: "tool_call", content: "running step 1",
    sourceSessionId: "ritchie-session", timestamp: String(base + 4000),
  };
  const withLater = reduceTranscript(snapshot, { kind: "delta", authority, range: null, rows: [laterAssistant, laterTool] }).state;
  const duringWork = render([dumasWritten, outbound], withLater, liveMemory);
  assert.deepEqual(duringWork.rows.map(item => item.id), ["start", "early", "dumas", "later-assistant", "later-tool", "outbound"]);
  assert.equal(duringWork.rows[2].content, dumasBody);
  assert.equal(duringWork.rows[2].routing?.label, "Dumas");

  const withToolPatch = reduceTranscript(withLater, {
    kind: "delta", authority, range: null, rows: [{ ...laterTool, content: "completed step 2" }],
  }).state;
  const afterPatch = render([dumasWritten, outbound], withToolPatch, liveMemory);
  assert.deepEqual(afterPatch.rows.map(item => item.id), ["start", "early", "dumas", "later-assistant", "later-tool", "outbound"]);

  const dumasDelivered: DeliverySend = { ...dumasWritten, status: { ...dumasWritten.status!, state: "delivered", sequence: 3 } };
  const reentryBeforeEcho = render([dumasDelivered, outbound], withToolPatch, memory());
  assert.deepEqual(reentryBeforeEcho.rows.map(item => item.id), ["start", "early", "dumas", "later-assistant", "later-tool", "outbound"]);

  const withEcho = reduceTranscript(withToolPatch, {
    kind: "delta", authority, range: null,
    rows: [{ id: "provider-dumas", type: "user", content: dumasWire, correlationId: "dumas-token", segments: dumasSegments,
      sourceSessionId: "ritchie-session", timestamp: String(base + 2000) }],
  }).state;
  const reentryAfterEcho = render([dumasDelivered, outbound], withEcho, memory());
  assert.deepEqual(reentryAfterEcho.rows.map(item => item.id), ["start", "early", "dumas", "later-assistant", "later-tool", "outbound"]);
  assert.equal(reentryAfterEcho.rows[2].content, dumasBody);
  assert.equal(reentryAfterEcho.rows[2].routing?.label, "Dumas");

  const heldMemory = memory();
  const heldSystem: DeliverySend = {
    ...dumasWritten, id: "held-system", correlationId: "held-system-token",
    status: { ...dumasWritten.status!, send_id: "held-system", correlationId: "held-system-token",
      state: "held", pending_reason: "held_active_turn", sequence: 1 },
  };
  assert.equal(queuedDeliveryIds([heldSystem], true, heldMemory).has("held-system"), true);
  const releasedSystem: DeliverySend = {
    ...heldSystem, wasHeld: true,
    status: { ...heldSystem.status!, state: "written", pending_reason: undefined, sequence: 2 },
  };
  assert.equal(queuedDeliveryIds([releasedSystem], true, heldMemory).has("held-system"), false);
  assert.equal(queuedDeliveryIds([releasedSystem], true, memory()).has("held-system"), false);
});

test("remote mesh tab send merges with peer echo into one row once raw-tab status normalizes to composite id", () => {
  const compositeTabId = "mesh:peer-eight/orch-1";
  const remoteTabId = "orch-1";
  const authority = { sourceSessionId: "eight-session-1", sessionBindingNonce: "eight-nonce-1" };
  const record = { kind: "jsonl" as const, incarnation: "eight-file-1", record_start: 240, record_row: 0 };
  const base = send.sentAtMs;
  const priorAssistant: NormalizedChatMessage = {
    id: "peer-assistant-0", type: "assistant", content: "opaque prompt",
    sourceSessionId: authority.sourceSessionId, timestamp: String(base - 5_000),
  };
  const localSend: DeliverySend = {
    id: "opt-remote-1",
    correlationId: "opt-remote-1",
    content: "opaque remote message",
    sentAtMs: base,
    echoBoundary: { ...authority, lastRowId: priorAssistant.id, endOffset: 240 },
  };
  const rawHeld: ChatSendStatus = {
    tab_id: remoteTabId,
    send_id: "tx-eight-1",
    correlationId: localSend.correlationId,
    state: "held",
    sequence: 1,
    ledger_id: "eight-ledger",
    retained_from: 1,
    error: null,
  };
  const heldStatus = normalizeChatSendStatusTab(compositeTabId, rawHeld);
  assert.equal(heldStatus?.tab_id, compositeTabId);
  assert.equal(normalizeChatSendStatusTab(compositeTabId, { ...rawHeld, tab_id: "other-tab" }), null);

  const queuedSend = applyDeliveryStatus(localSend, heldStatus!);
  assert.equal(deliveryState(queuedSend), "queued");

  const state = createDeliveryProjectionMemory(`${compositeTabId}:${authority.sourceSessionId}`);
  const render = (current: DeliverySend, rows: NormalizedChatMessage[], turnRunning: boolean) => {
    const sends = deliveryProjectionSends([current], null, queuedDeliveryIds([current], turnRunning, state));
    const transcript = reduceTranscript(createTranscriptState(), {
      kind: "snapshot", authority, range: { start: 0, end: 512 }, rows,
    }).state;
    const projection = projectTranscript(transcript, sends);
    return {
      projection,
      entries: stableDeliveryEntries(projection.rows.map(entry), sends, projection.echoes, state, projection.outside),
    };
  };

  // Phase 1: pending bubble before peer echo arrives.
  const beforeEcho = render(queuedSend, [priorAssistant], false);
  assert.deepEqual(beforeEcho.entries.map(({ msg }) => msg.id), [priorAssistant.id, localSend.id]);

  // Phase 2: peer echo arrives over mesh (with remote row id, no correlationId) alongside normalized delivered receipt.
  const peerEcho: NormalizedChatMessage = {
    id: "peer-user-row-1",
    type: "user",
    content: localSend.content,
    sourceSessionId: authority.sourceSessionId,
    sourceRecord: record,
    timestamp: String(base + 300),
  };
  const rawDelivered: ChatSendStatus = {
    ...rawHeld,
    state: "delivered",
    sequence: 2,
    matched_row: { source: { source_session_id: authority.sourceSessionId, record }, ordinal: 1 },
  };
  const deliveredStatus = normalizeChatSendStatusTab(compositeTabId, rawDelivered);
  assert.equal(deliveredStatus?.tab_id, compositeTabId);
  const deliveredSend = applyDeliveryStatus(queuedSend, deliveredStatus!);
  assert.equal(deliveryState(deliveredSend), "delivered");

  const afterEcho = render(deliveredSend, [priorAssistant, peerEcho], true);
  assert.deepEqual(afterEcho.projection.pending, []);
  assert.equal(afterEcho.entries.filter(({ msg }) => msg.type === "user").length, 1);
  assert.deepEqual(afterEcho.entries.map(({ msg }) => msg.id), [priorAssistant.id, localSend.id]);
  assert.equal(afterEcho.entries[1]?.msg.sourceMessageId, peerEcho.id);
  assert.equal(state.pending.size, 0);

  // Phase 3: peer streams assistant reply; the merged bubble stays single and reference-stable in memory.stabilized.
  const assistantReply: NormalizedChatMessage = {
    id: "peer-assistant-1", type: "assistant", content: "opaque reply",
    sourceSessionId: authority.sourceSessionId, timestamp: String(base + 1_000),
  };
  const duringReply = render(deliveredSend, [priorAssistant, peerEcho, assistantReply], true);
  assert.equal(duringReply.entries.filter(({ msg }) => msg.type === "user").length, 1);
  assert.deepEqual(duringReply.entries.map(({ msg }) => msg.id), [priorAssistant.id, localSend.id, assistantReply.id]);
  assert.equal(duringReply.entries[1]?.msg.sourceMessageId, peerEcho.id);
});

test("an unsettled written mid-turn send does not trail below a later finished turn and matches reload order", () => {
  const authority = { sourceSessionId: "codex-session", sessionBindingNonce: "launch" };
  const base = send.sentAtMs;
  const row = (id: string, type: NormalizedChatMessage["type"], offset: number, extra: Partial<NormalizedChatMessage> = {}): NormalizedChatMessage => ({
    id, type, content: id, sourceSessionId: authority.sourceSessionId, timestamp: String(base + offset), ...extra,
  });
  const m3: DeliverySend = {
    id: "q3-m3", correlationId: "tok-m3", content: "QUEUED_Q3_M3", sentAtMs: base + 30,
    status: {
      tab_id: "tab", send_id: "tx-m3", correlationId: "tok-m3", state: "written", sequence: 3,
      ledger_id: "ledger", retained_from: 1, error: null,
    },
  };
  const liveMemory = memory();
  const project = (sends: DeliverySend[], rows: NormalizedChatMessage[], turnRunning: boolean, mem: ReturnType<typeof memory>) => {
    const queued = queuedDeliveryIds(sends, turnRunning, mem);
    const projectedSends = deliveryProjectionSends(sends, null, queued);
    const transcript = reduceTranscript(createTranscriptState(), { kind: "snapshot", authority, range: null, rows }).state;
    return projectTranscript(transcript, projectedSends, "source").rows.map(item => item.id);
  };

  // Turn 1 running: M1 and M2 steer in, M3 stays written without a final state.
  const duringTurn1 = [row("base-turn", "user", 0), row("m1", "user", 10), row("m2", "user", 20)];
  assert.deepEqual(project([m3], duringTurn1, true, liveMemory), ["base-turn", "m1", "m2", "q3-m3"]);

  // Stop ends Turn 1 (turnEnds = 1).
  const afterStop = [...duringTurn1, row("interrupted", "system", 40, { systemSubtype: "turn_interrupted", content: "" })];
  project([m3], afterStop, false, liveMemory);

  // Later turn AFTER_Q3_OK runs and finishes (turnEnds = 2).
  const withAfter = [...afterStop, row("after-q3", "user", 100), row("after-q3-reply", "assistant", 110)];
  project([m3], withAfter, true, liveMemory);
  const liveAfterLaterTurn = project([m3], withAfter, false, liveMemory);
  const expectedOrder = ["base-turn", "m1", "m2", "q3-m3", "interrupted", "after-q3", "after-q3-reply"];
  assert.deepEqual(liveAfterLaterTurn, expectedOrder, "unsettled written send must not hang below the later finished turn");

  // Reload order must match live order identically.
  const reloadedOrder = project([{ ...m3, restored: true }], withAfter, false, memory());
  assert.deepEqual(reloadedOrder, expectedOrder);

  // Starting yet another turn must not re-pin the already released unsettled send to the tail.
  assert.deepEqual(project([m3], withAfter, true, liveMemory), expectedOrder);
});

test("phone resuming a day later does not pin yesterday's queued/delivered send below today's running tool", () => {
  const dayMs = 24 * 60 * 60 * 1000;
  const yesterday = send.sentAtMs;
  const today = yesterday + dayMs;
  const authority = { sourceSessionId: "claude-s1", sessionBindingNonce: "launch-1" };
  const yesterdayRow: NormalizedChatMessage = {
    id: "y-assistant", type: "assistant", content: "yesterday work",
    sourceSessionId: authority.sourceSessionId, timestamp: String(yesterday - 1_000),
  };
  const todayRows: NormalizedChatMessage[] = [
    { id: "t-user", type: "user", content: "today prompt", sourceSessionId: authority.sourceSessionId, timestamp: String(today) },
    { id: "t-reply", type: "assistant", content: "today reply", sourceSessionId: authority.sourceSessionId, timestamp: String(today + 1_000) },
    { id: "t-running", type: "tool_call", content: "", toolName: "Bash", toolStatus: "running",
      sourceSessionId: authority.sourceSessionId, timestamp: String(today + 2_000) },
  ];
  const yesterdaySend: DeliverySend = {
    id: "y-send", correlationId: "y-tok", content: "sent yesterday from phone", sentAtMs: yesterday,
    echoBoundary: { ...authority, lastRowId: yesterdayRow.id, endOffset: 1_000 },
    status: {
      tab_id: "tab", send_id: "tx-y", correlationId: "y-tok", state: "written", sequence: 1,
      ledger_id: "ledger", retained_from: 1, error: null,
    },
  };
  const failedYesterday: DeliverySend = {
    id: "y-failed", correlationId: "y-fail-tok", content: "truly not sent yesterday", sentAtMs: yesterday + 500,
    echoBoundary: { ...authority, lastRowId: yesterdayRow.id, endOffset: 1_200 },
    status: {
      tab_id: "tab", send_id: "tx-yf", correlationId: "y-fail-tok", state: "failed", sequence: 2,
      ledger_id: "ledger", retained_from: 1, error: "launch_degraded_before_write",
    },
  };

  // Day 1: phone sends yesterdaySend while Claude is working, entering memory.queued and memory.pending.
  const phoneMemory = memory();
  const render = (sends: DeliverySend[], rows: NormalizedChatMessage[], range: { start: number; end: number } | null, nowMs: number) => {
    const queued = queuedDeliveryIds(sends, true, phoneMemory, nowMs, undefined, rows);
    const projectedSends = deliveryProjectionSends(sends, null, queued, phoneMemory.deliveredAt);
    const transcript = reduceTranscript(createTranscriptState(), { kind: "snapshot", authority, range, rows }).state;
    const projection = projectTranscript(transcript, projectedSends, "source");
    const entries = stableDeliveryEntries(projection.rows.map(entry), projectedSends, projection.echoes, phoneMemory, projection.outside);
    return { queued, projection, ids: entries.map(({ msg }) => msg.id) };
  };
  const day1 = render([yesterdaySend], [yesterdayRow], { start: 0, end: 1_000 }, yesterday + 100);
  assert.equal(day1.queued.has("y-send"), true);
  assert.deepEqual(day1.ids, ["y-assistant", "y-send"]);

  // Day 2 (phone wakes from sleep without full reload, zero turnEnds observed):
  // delivered status arrived while phone slept; loaded page holds only today's rows (byteStart > 0).
  const deliveredYesterday: DeliverySend = {
    ...yesterdaySend,
    status: { ...yesterdaySend.status!, state: "delivered", sequence: 1 },
  };
  const wokePaged = render([deliveredYesterday, failedYesterday], todayRows, { start: 500_000, end: 520_000 }, today + 5_000);
  assert.equal(wokePaged.queued.has("y-send"), false, "yesterday's send must leave memory.queued once its boundary left the loaded window");
  assert.equal(wokePaged.ids.includes("y-send"), false, "delivered send from yesterday's unloaded page must not appear at today's tail");
  assert.deepEqual(wokePaged.ids, ["t-user", "t-reply", "t-running"], "yesterday's unloaded failed send stays outside today's page until yesterday loads");
  const wokeFull = render([deliveredYesterday, failedYesterday], [yesterdayRow, ...todayRows], { start: 0, end: 520_000 }, today + 5_000);
  assert.deepEqual(wokeFull.ids, ["y-assistant", "y-send", "y-failed", "t-user", "t-reply", "t-running"], "when yesterday's page loads, failed send renders at its own slot");

  // Also when windowStart is null (e.g. unranged/compacted without byte cursor): released at its own send time yesterday, never stamped with today's deliveredAt or pinned below t-running.
  const phoneMemory2 = memory();
  queuedDeliveryIds([yesterdaySend], true, phoneMemory2, yesterday + 100, undefined, [yesterdayRow]);
  const queuedDay2 = queuedDeliveryIds([deliveredYesterday], true, phoneMemory2, today + 5_000, undefined, todayRows);
  assert.equal(queuedDay2.has("y-send"), false);
  assert.equal(phoneMemory2.deliveredAt.has("y-send"), false, "stale wait release must not stamp today's clock as deliveredAt");
  const unpagedSends = deliveryProjectionSends([deliveredYesterday], null, queuedDay2, phoneMemory2.deliveredAt);
  const unpagedTranscript = reduceTranscript(createTranscriptState(), { kind: "snapshot", authority, range: null, rows: todayRows }).state;
  assert.deepEqual(
    projectTranscript(unpagedTranscript, unpagedSends, "source").rows.map(r => r.id),
    ["y-send", "t-user", "t-reply", "t-running"],
    "without an unloaded cursor it sits at its own chronological time, never below today's running tool",
  );

  // Live sending / queued_in_turn during a long running turn whose boundary row was shed or folded stays pinned at the tail.
  const longTurnMemory = memory();
  const liveQueuedInTurn: DeliverySend = {
    id: "live-qit", correlationId: "live-qit", content: "waiting mid-turn", sentAtMs: today + 100,
    echoBoundary: { ...authority, lastRowId: "shed-tool-row", endOffset: 500_000 },
    status: {
      tab_id: "tab", send_id: "tx-qit", correlationId: "live-qit", state: "written", sequence: 3,
      ledger_id: "ledger", retained_from: 1, error: null, pending_reason: "queued_in_turn",
    },
  };
  const liveSending: DeliverySend = {
    id: "live-sending", correlationId: "live-sending", content: "in-flight send", sentAtMs: today + 200,
    echoBoundary: { ...authority, lastRowId: "shed-tool-row", endOffset: 500_000 },
    status: {
      tab_id: "tab", send_id: "tx-sending", correlationId: "live-sending", state: "written", sequence: 4,
      ledger_id: "ledger", retained_from: 1, error: null,
    },
  };
  const longLedger = new Map([["tx-qit", liveQueuedInTurn.status!], ["tx-sending", liveSending.status!]]);
  const duringLongTurn = queuedDeliveryIds([liveQueuedInTurn, liveSending], true, longTurnMemory, today + 5_000, longLedger, todayRows);
  assert.equal(duringLongTurn.has("live-qit"), true, "queued_in_turn must stay at the tail when lastRowId is shed during a running turn");
  assert.equal(duringLongTurn.has("live-sending"), true, "live sending must stay at the tail when lastRowId is shed during a running turn");

  // Compaction folds compact_summary into compact_boundary, replacing lastRowId during a running turn: sending/queued_in_turn stays at the tail.
  const compactMemory = memory();
  const compactSummaryRow: NormalizedChatMessage = {
    id: "cmp-summary-1", type: "system", systemSubtype: "compact_summary", content: "summary",
    sourceSessionId: authority.sourceSessionId, timestamp: String(today + 1_000),
  };
  const foldedBoundaryRows: NormalizedChatMessage[] = [
    { id: "cmp-boundary-1", type: "system", systemSubtype: "compact_boundary", timelineMarker: { kind: "context_compaction" },
      content: "summary", isCompactSummary: true, sourceSessionId: authority.sourceSessionId, timestamp: String(today + 1_100) },
    todayRows[2],
  ];
  const afterCompactSummary: DeliverySend = {
    ...liveQueuedInTurn, id: "live-cmp-qit", correlationId: "live-cmp-qit",
    echoBoundary: { ...authority, lastRowId: compactSummaryRow.id, endOffset: 500_000 },
    status: { ...liveQueuedInTurn.status!, send_id: "tx-cmp-qit", correlationId: "live-cmp-qit" },
  };
  const compactLedger = new Map([["tx-cmp-qit", afterCompactSummary.status!]]);
  queuedDeliveryIds([afterCompactSummary], true, compactMemory, today + 1_050, compactLedger, [compactSummaryRow]);
  const afterFold = queuedDeliveryIds([afterCompactSummary], true, compactMemory, today + 1_200, compactLedger, foldedBoundaryRows);
  assert.equal(afterFold.has("live-cmp-qit"), true, "compaction folding lastRowId must not evict live waiting send from the tail");
});

test("settled uncertain (agent_may_have_read) sends release immediately on Stop instead of hanging under the next turn until reload", () => {
  const authority = { sourceSessionId: "codex-s1", sessionBindingNonce: "launch-1" };
  const base = send.sentAtMs;
  const row = (id: string, type: NormalizedChatMessage["type"], offset: number, extra: Partial<NormalizedChatMessage> = {}): NormalizedChatMessage => ({
    id, type, content: id, sourceSessionId: authority.sourceSessionId, timestamp: String(base + offset), ...extra,
  });
  const makePending = (id: string, seq: number, offset: number): DeliverySend => ({
    id, correlationId: id, content: id, sentAtMs: base + offset,
    status: { tab_id: "tab", send_id: `tx-${id}`, correlationId: id, state: "written", sequence: seq, ledger_id: "ledger", retained_from: 1, error: null },
  });
  const m2Pending = makePending("m2", 2, 20);
  const m3Pending = makePending("m3", 3, 30);
  const liveMemory = memory();
  const project = (sends: DeliverySend[], rows: NormalizedChatMessage[], turnRunning: boolean, mem: ReturnType<typeof memory>) => {
    const queued = queuedDeliveryIds(sends, turnRunning, mem, base + 200, undefined, rows);
    const projectedSends = deliveryProjectionSends(sends, null, queued, mem.deliveredAt);
    const transcript = reduceTranscript(createTranscriptState(), { kind: "snapshot", authority, range: null, rows }).state;
    return projectTranscript(transcript, projectedSends, "source").rows.map(item => item.id);
  };

  // Turn 1 running: M1 echoes, M2 and M3 enter memory.queued.
  const duringTurn1 = [row("base-turn", "user", 0), row("m1", "user", 10)];
  assert.deepEqual(project([m2Pending, m3Pending], duringTurn1, true, liveMemory), ["base-turn", "m1", "m2", "m3"]);

  // Stop ends Turn 1 and settles M2/M3 with explicit agent_may_have_read verdict (only 1 turnEnd).
  const settle = (item: DeliverySend): DeliverySend => ({
    ...item,
    status: { ...item.status!, state: "submit_unconfirmed", error: "agent_may_have_read: The agent stopped before it showed it had read this message." },
  });
  const settled = [settle(m2Pending), settle(m3Pending)];
  const withNextTurn = [
    ...duringTurn1,
    row("interrupted", "system", 40, { systemSubtype: "turn_interrupted", content: "" }),
    row("after-ok", "user", 100),
    row("after-reply", "assistant", 110),
  ];
  const expectedOrder = ["base-turn", "m1", "m2", "m3", "interrupted", "after-ok", "after-reply"];
  assert.deepEqual(project(settled, withNextTurn, true, liveMemory), expectedOrder, "settled agent_may_have_read sends must not stay pinned below the next turn live");
  assert.deepEqual(project(settled.map(item => ({ ...item, restored: true })), withNextTurn, false, memory()), expectedOrder);
});
