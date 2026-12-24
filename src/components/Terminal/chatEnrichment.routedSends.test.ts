import assert from "node:assert/strict";
import { test } from "node:test";
import { createTranscriptState, projectTranscript, projectTranscriptParts, reduceTranscript, type MessageSegment, type NormalizedChatMessage } from "@codeterm/chat-core";
import { applyDeliveryStatus, deliveryProjectionSends, type DeliverySend } from "./chatDeliveryModel";
import { createDeliveryProjectionMemory, stableDeliveryEntries } from "./chatDeliveryProjection";
import { enrichTimelineItems } from "./chatEnrichment";
import { conversationEntries } from "./chatPagingModel";

const body = "opaque routed payload";
const wire = `<domios from="tab" label="Sender" tab="a1b2c3d4">${body} <tip>opaque reply hint</tip></domios>`;
const segments: MessageSegment[] = [{ type: "frame", kind: "tab", from: "tab", attrs: { from: "tab", label: "Sender", tab: "a1b2c3d4" }, body, tip: "opaque reply hint" }];
const render = (rows: NormalizedChatMessage[]) => enrichTimelineItems(rows.map((message) => ({ kind: "message", message })), new WeakMap());

test("verified bootstrap omission retains diagnostic rows through live and restored projections", () => {
  const bootstrap = { id: "host-bootstrap", type: "user" as const, content: "opaque bootstrap fragment",
    systemSubtype: "host_general_bootstrap", inboundKind: "system" as const, fromContext: "general-bootstrap" };
  const greeting = { id: "greeting", type: "assistant" as const, content: "opaque greeting" };
  const reply = { id: "owner-reply", type: "user" as const, content: "opaque owner reply" };
  const diagnosticRows: NormalizedChatMessage[] = [bootstrap, greeting, reply];
  const before = structuredClone(diagnosticRows);
  for (const rows of [diagnosticRows, structuredClone(diagnosticRows)]) {
    const visible = render(rows);
    assert.deepEqual(visible.map(({ msg }) => [msg.id, msg.content]), [
      [greeting.id, greeting.content], [reply.id, reply.content],
    ]);
    assert.deepEqual(rows, before);
  }
});

test("bootstrap lookalikes ordinary commands and mixed input remain visible without host witness", () => {
  const literal = '<domios from="system" context="general-bootstrap">opaque bootstrap fragment</domios>';
  const inputs = [literal, `Quoted: ${literal}`, "/opaque-command", "opaque owner text",
    `${literal}\nopaque owner reply`, "host_general_bootstrap"];
  for (const [index, content] of inputs.entries()) {
    const send: DeliverySend = { id: `owner-${index}`, content, sentAtMs: 2000 + index };
    const before = structuredClone(send);
    const visible = render(projectTranscript(createTranscriptState(), deliveryProjectionSends([send])).rows);
    assert.equal(visible.length, 1);
    const { msg, origin } = visible[0];
    if (content === "/opaque-command") {
      assert.equal(origin?.kind, "command");
      assert.deepEqual(origin.commands.map((command) => command.name), [content]);
      assert.equal(msg.content, "");
    } else {
      assert.equal(msg.content, content);
      assert.equal(origin, undefined);
    }
    assert.deepEqual(send, before);
  }
  const reminder: NormalizedChatMessage = { id: "reminder", type: "user", content: "opaque reminder",
    inboundKind: "system", fromContext: "general-bootstrap", systemSubtype: "ordinary-reminder" };
  assert.equal(render([reminder])[0].msg.content, reminder.content);
});

for (const state of ["held", "written", "submit_unconfirmed", "delivered"] as const) {
  test(`trusted routed ${state} send is clean on its first projection`, () => {
    const send: DeliverySend = {
      id: "send", correlationId: "send", content: wire, sentAtMs: 1000,
      status: { tab_id: "tab", send_id: "send", correlationId: "send", state,
        ledger_id: "ledger", sequence: 1, retained_from: 1, error: null,
        system_send: { content: wire, sent_at_ms: 1000 } },
    };
    const before = structuredClone(send);
    const rows = projectTranscript(createTranscriptState(), deliveryProjectionSends([send])).rows;
    const initial = render(rows);
    const committed = render([{ id: "echo", type: "user", content: wire, segments }]);
    assert.deepEqual(initial.map((entry) => [entry.msg.content, entry.origin]), committed.map((entry) => [entry.msg.content, entry.origin]));
    assert.equal(initial[0].msg.content, body);
    assert.deepEqual(send, before);
  });
}

test("untrusted user text keeps its literal leading envelope", () => {
  const send: DeliverySend = { id: "literal", content: wire, sentAtMs: 1000 };
  const [entry] = render(projectTranscript(createTranscriptState(), deliveryProjectionSends([send])).rows);
  assert.equal(entry.msg.content, wire);
  assert.equal(entry.origin, undefined);
});

test("a structured record claim keeps the routed card and key through plain echoes and tool updates", () => {
  const authority = { sourceSessionId: "session", sessionBindingNonce: "launch" };
  const at = 1_800_000_000_000;
  const pending: DeliverySend = {
    id: "send", correlationId: "route-token", content: wire, sentAtMs: at,
    status: { tab_id: "target", send_id: "send", correlationId: "route-token", state: "written",
      ledger_id: "ledger", sequence: 1, retained_from: 1, error: null,
      system_send: { content: wire, sent_at_ms: at, segments } },
  };
  const delivered = applyDeliveryStatus(pending, {
    ...pending.status!, state: "delivered", sequence: 2,
    matched_row: { source: { source_session_id: "session", record: {
      kind: "structured", thread_id: "session", item_id: "provider-row",
    } }, ordinal: 1 },
  });
  const before: NormalizedChatMessage = { id: "before", type: "assistant", content: "before", timestamp: String(at - 1000) };
  const after: NormalizedChatMessage = { id: "after", type: "tool_call", content: "after", timestamp: String(at + 1000) };
  const echo: NormalizedChatMessage = { id: "provider-row", type: "user", content: wire, timestamp: String(at),
    segments: [{ type: "text", text: wire }] };
  const memory = createDeliveryProjectionMemory("session");
  let transcript = createTranscriptState();
  const project = (rows: NormalizedChatMessage[], send: DeliverySend, kind: "snapshot" | "delta" = "delta") => {
    transcript = reduceTranscript(transcript, { kind, authority, range: null, rows }).state;
    const sends = deliveryProjectionSends([send]);
    const result = projectTranscript(transcript, sends);
    return stableDeliveryEntries(conversationEntries(result.rows), sends, result.echoes, memory, result.outside);
  };

  const first = project([before, after], pending, "snapshot");
  assert.deepEqual(first.map(entry => entry.msg.id), ["before", "send", "after"]);
  assert.equal(first[1].msg.content, body);
  assert.equal(first[1].origin?.kind, "tab");
  for (const rows of [
    [echo],
    [{ ...echo, content: body, inboundKind: "tab" as const, segments }],
    [{ ...echo, content: `<pasted_content>${wire}</pasted_content>`, segments: [{ type: "paste" as const, id: null, body: wire }] },
      { ...after, toolStatus: "completed" as const }],
  ]) {
    const projected = project(rows, delivered);
    assert.deepEqual(projected.map(entry => entry.msg.id), ["before", "send", "after"]);
    assert.equal(projected[1].msg.content, body);
    assert.deepEqual(projected[1].origin, first[1].origin);
    assert.equal(projected[1].msg.routing?.tip, "opaque reply hint");
  }
  const unrelated = project([{ ...echo, id: "other-row" }], delivered).find(entry => entry.msg.sourceMessageId === "other-row");
  assert.equal(unrelated?.msg.content, wire);
  assert.equal(unrelated?.origin, undefined);
});

test("own-session rows with the host send ID keep one routed key before the claim arrives", () => {
  const authority = { sourceSessionId: "session", sessionBindingNonce: "launch" };
  const send: DeliverySend = {
    id: "host-id", correlationId: "route-token", content: wire, sentAtMs: 2000,
    status: { tab_id: "target", send_id: "host-id", correlationId: "route-token", state: "written",
      ledger_id: "ledger", sequence: 1, retained_from: 1, error: null,
      system_send: { content: wire, sent_at_ms: 2000, segments } },
  };
  const sends = deliveryProjectionSends([send]);
  const memory = createDeliveryProjectionMemory("session");
  const base: NormalizedChatMessage = { id: send.id, type: "user", content: wire };
  for (const row of [
    { ...base, segments: [{ type: "text" as const, text: wire }] },
    { ...base, content: body, inboundKind: "tab" as const, segments },
  ]) {
    const transcript = reduceTranscript(createTranscriptState(), { kind: "snapshot", authority, range: null, rows: [row] }).state;
    const result = projectTranscript(transcript, sends);
    const entries = stableDeliveryEntries(render(result.rows), sends, result.echoes, memory);
    assert.deepEqual(entries.map(({ msg, origin }) => [msg.id, msg.content, origin?.kind]), [[send.id, body, "tab"]]);
  }
});

for (const kind of ["tab", "report", "mesh", "system", "telegram", "curator", "cli"] as const) {
  test(`${kind} host segments survive a correlated plain provider echo`, () => {
    const attrs = { from: kind, label: "Weaver", tab: "8494e5c7", model: "opaque-model", user: "123", peer: "peer", context: "handoff" };
    const wire = `<domios from="${kind}" label="Weaver" tab="8494e5c7" model="opaque-model" user="123" peer="peer" context="handoff">**opaque body**<tip>opaque reply command</tip></domios>`;
    const segments: MessageSegment[] = [kind === "curator" || kind === "cli"
      ? { type: "unknown_frame", raw: wire, attrs, body: "**opaque body**<tip>opaque reply command</tip>" }
      : { type: "frame", kind, from: kind, attrs, body: "**opaque body**", tip: "opaque reply command" }];
    const send: DeliverySend = { id: "host-send", correlationId: "host-token", content: wire, sentAtMs: 1000,
      status: { tab_id: "target", send_id: "host-send", correlationId: "host-token", state: "written", ledger_id: "ledger",
        sequence: 1, retained_from: 1, error: null, system_send: { content: wire, sent_at_ms: 1000, segments, segments_version: 2 } } };
    const projected = deliveryProjectionSends([send]);
    for (const type of ["text", "paste"] as const) {
      const echo: NormalizedChatMessage = { id: "provider-echo", type: "user", content: wire, correlationId: "host-token",
        segments: [type === "text" ? { type, text: wire } : { type, id: null, body: wire }] };
      const [entry] = render(projectTranscriptParts([echo], projected));
      assert.equal(entry.msg.content, "**opaque body**");
      assert.equal(entry.msg.routing?.kind, kind);
      assert.equal(entry.msg.routing?.tip, "opaque reply command");
      assert.ok(entry.origin);
      const [foreign] = render(projectTranscriptParts([{ ...echo, correlationId: "foreign" }], projected));
      assert.equal(foreign.origin, undefined);
      assert.equal(foreign.msg.content, wire);
      const [authored] = render(projectTranscriptParts([{ ...echo, type: "assistant" }], projected));
      assert.equal(authored.origin, undefined);
      assert.equal(authored.msg.content, wire);
    }
    const [quoted] = render(projectTranscriptParts([{ id: "quoted", type: "user", correlationId: "host-token", content: `Quoted example: ${wire}` }], projected));
    assert.equal(quoted.origin, undefined);
    assert.equal(quoted.msg.routing, undefined);
  });
}

test("same-sequence host-segment enrichment upgrades routed sends while untrusted and mismatched echoes stay plain", () => {
  const dumasBody = "opaque dumas instruction";
  const dumasWire = `<domios from="tab" label="Dumas" tab="duma0001">${dumasBody} <tip>reply to dumas</tip></domios>`;
  const dumasSegments: MessageSegment[] = [{
    type: "frame", kind: "tab", from: "tab",
    attrs: { from: "tab", label: "Dumas", tab: "duma0001" }, body: dumasBody, tip: "reply to dumas",
  }];
  const base: DeliverySend = { id: "dumas", correlationId: "dumas-token", content: dumasWire, sentAtMs: 1000 };
  const initial = applyDeliveryStatus(base, {
    tab_id: "tab", send_id: "dumas", correlationId: "dumas-token", state: "written",
    ledger_id: "ledger", sequence: 1, retained_from: 1, error: null,
  });
  const [beforeEnrichment] = render(projectTranscript(createTranscriptState(), deliveryProjectionSends([initial])).rows);
  assert.equal(beforeEnrichment.origin, undefined);
  assert.equal(beforeEnrichment.msg.content, dumasWire);

  const enriched = applyDeliveryStatus(initial, {
    tab_id: "tab", send_id: "dumas", correlationId: "dumas-token", state: "written",
    ledger_id: "ledger", sequence: 1, retained_from: 1, error: null,
    system_send: { content: dumasWire, sent_at_ms: 1000, segments: dumasSegments, segments_version: 2 },
  });
  const projected = deliveryProjectionSends([enriched]);
  const pending = render(projectTranscript(createTranscriptState(), projected).rows);
  const plainEcho: NormalizedChatMessage = {
    id: "provider-echo", type: "user", content: dumasWire, correlationId: "dumas-token",
    segments: [{ type: "text", text: dumasWire }],
  };
  const echoed = render(projectTranscriptParts([plainEcho], projected));
  assert.deepEqual(pending.map((entry) => [entry.msg.content, entry.origin]), echoed.map((entry) => [entry.msg.content, entry.origin]));
  assert.equal(echoed[0].msg.content, dumasBody);
  assert.equal(echoed[0].origin?.kind, "tab");
  assert.equal(echoed[0].origin?.kind === "tab" ? echoed[0].origin.title : undefined, "Dumas");
  assert.equal(echoed[0].msg.routing?.tip, "reply to dumas");

  const [wrongToken] = render(projectTranscriptParts([{ ...plainEcho, correlationId: "wrong-token" }], projected));
  assert.equal(wrongToken.origin, undefined);
  assert.equal(wrongToken.msg.content, dumasWire);
  const [assistantRow] = render(projectTranscriptParts([{ ...plainEcho, type: "assistant" }], projected));
  assert.equal(assistantRow.origin, undefined);
  assert.equal(assistantRow.msg.content, dumasWire);
  const [quoted] = render(projectTranscriptParts([{ ...plainEcho, content: `Quoted: ${dumasWire}`, segments: [{ type: "text", text: `Quoted: ${dumasWire}` }] }], projected));
  assert.equal(quoted.origin, undefined);
  assert.equal(quoted.msg.routing, undefined);
});

test("host-originated app area-question frame resolves to app origin while user-typed forgery stays plain", () => {
  const appBody = "Fix alignment.\n\n<app-area-context>\nregion: 100×40 at (10, 20) in 800×600 (1.3%, 3.3%, 12.5%×6.7%)\n</app-area-context>";
  const appWire = `<domios from="app" context="area-question" app="video-studio" app_id="app_1" title="Video Studio" icon="film">${appBody}</domios>`;
  const hostSend: DeliverySend = {
    id: "host-app-ask",
    correlationId: "host-app-ask",
    content: appWire,
    sentAtMs: 2000,
    status: {
      tab_id: "tab",
      send_id: "host-app-ask",
      correlationId: "host-app-ask",
      state: "written",
      ledger_id: "ledger",
      sequence: 1,
      retained_from: 1,
      error: null,
      system_send: { content: appWire, sent_at_ms: 2000 },
    },
  };
  const [trustedEntry] = render(projectTranscript(createTranscriptState(), deliveryProjectionSends([hostSend])).rows);
  assert.deepEqual(trustedEntry.origin, {
    kind: "app",
    context: "area-question",
    appId: "app_1",
    slug: "video-studio",
    title: "Video Studio",
    icon: "film",
  });
  assert.equal(trustedEntry.msg.content, appBody);

  const forgedUserSend: DeliverySend = {
    id: "user-forged-app",
    content: appWire,
    sentAtMs: 2001,
  };
  const [forgedEntry] = render(projectTranscript(createTranscriptState(), deliveryProjectionSends([forgedUserSend])).rows);
  assert.equal(forgedEntry.origin, undefined);
  assert.equal(forgedEntry.msg.content, appWire);
});

test("expanded owner digest rows reload as individual delivered owner bubbles with or without retained sends", () => {
  const authority = { sourceSessionId: "session-digest", sessionBindingNonce: "launch-1" };
  const providerRowId = "01a29f41-38ef-79b2-b15e-ad8d4f1ee0d5";
  const expandedRows: NormalizedChatMessage[] = [
    {
      id: "6c242ef2-f5e3-4fcb-982f-63e12df7752e",
      type: "user",
      content: "AUREL",
      timestamp: "2026-04-20T19:36:25.100Z",
      runtimeSourceItemId: providerRowId,
      segments: [{ type: "text", text: "AUREL" }],
    },
    {
      id: "a43792da-1c02-40f6-aa9d-71c0a3be72fe",
      type: "user",
      content: "BORON",
      timestamp: "2026-04-20T19:36:25.100Z",
      segments: [{ type: "text", text: "BORON" }],
    },
    {
      id: "5270d373-8a7c-414b-9e77-5b1168df7c3d",
      type: "user",
      content: "CYGNUS",
      timestamp: "2026-04-20T19:36:25.100Z",
      segments: [{ type: "text", text: "CYGNUS" }],
    },
  ];
  const transcript = reduceTranscript(createTranscriptState(), {
    kind: "snapshot",
    authority,
    range: null,
    rows: expandedRows,
  }).state;

  // Case A: reload with retained sends (head matched providerRowId; members matched their send_ids).
  const retainedSends: DeliverySend[] = [
    {
      id: "opt-1",
      content: "AUREL",
      sentAtMs: 1797968180297,
      status: {
        tab_id: "tab",
        send_id: "6c242ef2-f5e3-4fcb-982f-63e12df7752e",
        state: "delivered",
        ledger_id: "ledger",
        sequence: 1,
        retained_from: 1,
        error: null,
        matched_row: {
          source: {
            source_session_id: "session-digest",
            record: { kind: "structured", thread_id: "session-digest", item_id: providerRowId },
          },
          ordinal: 1,
        },
      },
    },
    {
      id: "opt-2",
      content: "BORON",
      sentAtMs: 1797968182300,
      status: {
        tab_id: "tab",
        send_id: "a43792da-1c02-40f6-aa9d-71c0a3be72fe",
        state: "delivered",
        ledger_id: "ledger",
        sequence: 2,
        retained_from: 1,
        error: null,
      },
    },
    {
      id: "opt-3",
      content: "CYGNUS",
      sentAtMs: 1797968184300,
      status: {
        tab_id: "tab",
        send_id: "5270d373-8a7c-414b-9e77-5b1168df7c3d",
        state: "delivered",
        ledger_id: "ledger",
        sequence: 3,
        retained_from: 1,
        error: null,
      },
    },
  ];
  const withSends = deliveryProjectionSends(retainedSends);
  const projectedWith = projectTranscript(transcript, withSends);
  const entriesWith = stableDeliveryEntries(
    conversationEntries(projectedWith.rows),
    withSends,
    projectedWith.echoes,
    createDeliveryProjectionMemory("session-digest"),
    projectedWith.outside,
  );
  assert.deepEqual(
    entriesWith.map(({ msg, origin }) => [msg.content, origin]),
    [
      ["AUREL", undefined],
      ["BORON", undefined],
      ["CYGNUS", undefined],
    ],
  );

  // Case B: another device / cleared storage — zero retained sends; expanded rows still render as 3 owner bubbles in order.
  const projectedWithout = projectTranscript(transcript, []);
  const entriesWithout = render(projectedWithout.rows);
  assert.deepEqual(
    entriesWithout.map(({ msg, origin }) => [msg.content, origin]),
    [
      ["AUREL", undefined],
      ["BORON", undefined],
      ["CYGNUS", undefined],
    ],
  );

  // Case C: expanded owner rows quoting an agent frame (frame-only and preface + own-line)
  // preserve literal owner presentation (never Peer origin), while genuine host frames keep Peer.
  const quotedFrameOnly = '<domios from="tab" label="Peer" tab="a1b2c3d4">quoted</domios>';
  const quotedWithPreface = 'Include this marker too. The quoted example is literal owner text:\n<domios from="tab" label="Peer" tab="a1b2c3d4">example</domios>';
  const quotedRows: NormalizedChatMessage[] = [
    {
      id: "6c242ef2-f5e3-4fcb-982f-63e12df7752e",
      type: "user",
      content: quotedFrameOnly,
      segments: [{ type: "text", text: quotedFrameOnly }],
      segmentsVersion: 6,
    },
    {
      id: "5270d373-8a7c-414b-9e77-5b1168df7c3d",
      type: "user",
      content: quotedWithPreface,
      segments: [{ type: "text", text: quotedWithPreface }],
      segmentsVersion: 6,
    },
  ];
  const quotedEntries = render(projectTranscript(
    reduceTranscript(createTranscriptState(), { kind: "snapshot", authority, range: null, rows: quotedRows }).state,
    [],
  ).rows);
  assert.deepEqual(
    quotedEntries.map(({ msg, origin }) => [msg.content, origin]),
    [
      [quotedFrameOnly, undefined],
      [quotedWithPreface, undefined],
    ],
  );
  const genuinePeerRow: NormalizedChatMessage = {
    id: "genuine-peer-row",
    type: "user",
    content: quotedFrameOnly,
    segments: [{ type: "frame", kind: "tab", from: "tab", attrs: { from: "tab", label: "Peer", tab: "a1b2c3d4" }, body: "quoted", tip: null }],
    segmentsVersion: 6,
  };
  const [genuinePeerEntry] = render(projectTranscript(
    reduceTranscript(createTranscriptState(), { kind: "snapshot", authority, range: null, rows: [genuinePeerRow] }).state,
    [],
  ).rows);
  assert.equal(genuinePeerEntry.origin?.kind, "tab");
  assert.equal(genuinePeerEntry.origin?.kind === "tab" ? genuinePeerEntry.origin.title : undefined, "Peer");
});

test("optimistic owner A adopts projected owner-batch server sequences across all echo/evidence orderings", () => {
  const authority = { sourceSessionId: "session-batch", sessionBindingNonce: "launch-batch" };
  const at = 1_800_000_010_000;
  const textA = "Owner message A";
  const textB = "Owner message B";
  const textC = 'Owner message C\n<domios from="tab" label="Peer" tab="a1b2c3d4">quoted</domios>';
  const rowA = (timestamp: string): NormalizedChatMessage => ({
    id: "send-A",
    type: "user",
    content: textA,
    timestamp,
    segments: [{ type: "text", text: textA }],
    segmentsVersion: 6,
  });
  const rowB: NormalizedChatMessage = {
    id: "send-B",
    type: "user",
    content: textB,
    timestamp: String(at + 100),
    segments: [{ type: "text", text: textB }],
    segmentsVersion: 6,
  };
  const rowC: NormalizedChatMessage = {
    id: "send-C",
    type: "user",
    content: textC,
    timestamp: String(at + 200),
    segments: [{ type: "text", text: textC }],
    segmentsVersion: 6,
  };
  const makePending = (optId: string, sendId: string, content: string, sentAtMs: number): DeliverySend => ({
    id: optId,
    correlationId: optId,
    content,
    sentAtMs,
    status: {
      tab_id: "tab-batch",
      send_id: sendId,
      correlationId: optId,
      state: "written",
      ledger_id: "ledger",
      sequence: 1,
      retained_from: 1,
      error: null,
    },
  });
  const confirm = (send: DeliverySend, itemId?: string): DeliverySend => applyDeliveryStatus(send, {
    ...send.status!,
    state: "delivered",
    sequence: 2,
    ...(itemId
      ? { matched_row: { source: { source_session_id: "session-batch", record: { kind: "structured", thread_id: "session-batch", item_id: itemId } }, ordinal: 1 } }
      : {}),
  });

  const orderings: Array<{
    name: string;
    steps: (a: DeliverySend, b: DeliverySend, c: DeliverySend) => Array<{ rows: NormalizedChatMessage[]; sends: DeliverySend[] }>;
  }> = [
    {
      name: "echo_before_evidence",
      steps: (a, b, c) => [
        { rows: [rowA(String(at)), rowB, rowC], sends: [a, b, c] },
        { rows: [rowA(String(at + 10))], sends: [confirm(a, "send-A"), confirm(b, "send-B"), confirm(c, "send-C")] },
      ],
    },
    {
      name: "evidence_before_echo",
      steps: (a, b, c) => [
        { rows: [rowA(String(at)), rowB, rowC], sends: [confirm(a), confirm(b, "send-B"), confirm(c, "send-C")] },
        { rows: [rowA(String(at + 20))], sends: [confirm(a), confirm(b, "send-B"), confirm(c, "send-C")] },
      ],
    },
    {
      name: "echo_repeated_at_completion",
      steps: (a, b, c) => [
        { rows: [rowA(String(at)), rowB, rowC], sends: [confirm(a, "send-A"), confirm(b, "send-B"), confirm(c, "send-C")] },
        { rows: [rowA(String(at + 30))], sends: [confirm(a, "send-A"), confirm(b, "send-B"), confirm(c, "send-C")] },
      ],
    },
    {
      name: "echo_with_different_id",
      steps: (a, b, c) => [
        { rows: [rowA(String(at)), rowB, rowC], sends: [confirm(a, "send-A"), confirm(b, "send-B"), confirm(c, "send-C")] },
        { rows: [rowA(String(at + 40))], sends: [confirm(a, "send-A"), confirm(b, "send-B"), confirm(c, "send-C")] },
      ],
    },
  ];

  for (const ordering of orderings) {
    const memory = createDeliveryProjectionMemory("session-batch");
    let transcript = createTranscriptState();
    const a = makePending("opt-A", "send-A", textA, at);
    const b = makePending("opt-B", "send-B", textB, at + 100);
    const c = makePending("opt-C", "send-C", textC, at + 200);
    for (const step of ordering.steps(a, b, c)) {
      transcript = reduceTranscript(transcript, { kind: "delta", authority, range: null, rows: step.rows }).state;
      const sends = deliveryProjectionSends(step.sends);
      const projected = projectTranscript(transcript, sends);
      const entries = stableDeliveryEntries(conversationEntries(projected.rows), sends, projected.echoes, memory, projected.outside);
      const userEntries = entries.filter((entry) => entry.msg.type === "user");
      assert.deepEqual(
        userEntries.map((entry) => [entry.msg.content, entry.origin]),
        [[textA, undefined], [textB, undefined], [textC, undefined]],
        `${ordering.name}: optimistic A must never turn into System · inbound-digest`,
      );
      assert.equal(userEntries[0].msg.id, "opt-A", `${ordering.name}: optimistic A keeps stable key`);
    }
  }
});
