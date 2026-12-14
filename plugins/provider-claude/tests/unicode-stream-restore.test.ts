import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentEvent, ChatMsg, JsonValue, RuntimeContext, RuntimeFrame } from "@codeterm/plugin-sdk";
import { runtimeReduce, utf8ByteLength } from "../src/runtimeReduce";
import { runtimeStoredHistory, runtimeStoredRecords } from "../src/runtimeStoredHistory";
import { createTurnStreamState, processTurnMessage } from "../sdk-host/stream.mjs";
import { mapHistoryMessages } from "../sdk-host/messages.mjs";
import { ClaudeSdkSessionManager } from "../sdk-host/sessionManager.mjs";
import { PINNED_SDK_VERSION } from "../sdk-host/environment.mjs";
import { storeTranscript } from "./scripted-session";

function makeCtx(overrides: Partial<RuntimeContext> = {}): RuntimeContext {
  return {
    tabId: "tab-unicode-1",
    cwd: "/work/repo",
    hostVersion: "1.24.5",
    epoch: 1,
    bindingNonce: "nonce-u1",
    threadId: "sess-u1",
    settings: { model: "haiku", mode: "default" },
    providerSettings: {},
    claimedSends: [],
    activeTurns: [],
    threadParents: [],
    ...overrides,
  };
}

function toRuntimeFrames(rpcFrames: any[]): RuntimeFrame[] {
  return rpcFrames
    .filter((frame) => typeof frame?.method === "string")
    .map((frame) => ({
      kind: "notification" as const,
      method: frame.method,
      params: frame.params ?? {},
    }));
}

// Mirror Rust service/agent_runtime/events.rs:405-435 strict UTF-8 byte-offset append + ChatItem reconciliation.
function applyLikeRust(
  events: readonly AgentEvent[],
  { skipAppendOffsets = new Set<number>() }: { skipAppendOffsets?: Set<number> } = {},
) {
  const rows = new Map<string, ChatMsg>();
  const order: string[] = [];
  const rejectedAppends: Array<{ itemId: string; offset: number; actualBytes: number }> = [];
  let activeTurnId: string | undefined;
  const itemTurn = new Map<string, string | undefined>();

  for (const event of events) {
    if (event.kind === "turnState") {
      activeTurnId = event.state === "idle" ? undefined : event.turnId;
      continue;
    }
    if (event.kind === "chatItem") {
      const existing = rows.get(event.item.id);
      if (!existing) {
        order.push(event.item.id);
        itemTurn.set(event.item.id, activeTurnId);
      }
      rows.set(event.item.id, { ...event.item, seq: existing?.seq ?? event.item.seq });
      continue;
    }
    if (event.kind === "chatItemAppend") {
      if (skipAppendOffsets.has(event.offset)) continue;
      const existing = rows.get(event.itemId);
      const actualBytes = existing ? Buffer.byteLength(existing.content, "utf8") : -1;
      const turnMatches = existing && itemTurn.get(event.itemId) !== undefined && itemTurn.get(event.itemId) === activeTurnId;
      if (
        existing
        && turnMatches
        && (existing.type === "assistant" || existing.type === "thinking" || existing.type === "user")
        && actualBytes === event.offset
      ) {
        rows.set(event.itemId, { ...existing, content: existing.content + event.content });
      } else {
        rejectedAppends.push({ itemId: event.itemId, offset: event.offset, actualBytes });
      }
    }
  }
  return {
    rows: order.map((id) => rows.get(id)!),
    rejectedAppends,
  };
}

// 1. utf8ByteLength matches Node Buffer.byteLength across ASCII, Cyrillic, CJK, emoji, ZWJ, and lone surrogates.
{
  const samples = [
    "",
    "hello world",
    "Маяк47",
    "Йоу. На связи!",
    "Принял 🚀✨👨‍👩‍👧‍👦",
    "日本語 + Кириллица + ASCII + 🌍",
    "\ud800",
    "\udfff",
    "a\ud800b",
  ];
  for (const sample of samples) {
    assert.equal(
      utf8ByteLength(sample),
      Buffer.byteLength(sample, "utf8"),
      `utf8ByteLength mismatch for ${JSON.stringify(sample)}`,
    );
  }
}

// 2. Multi-delta Cyrillic, emoji, mixed script, and ASCII stream through stream.mjs -> runtimeReduce.ts -> strict UTF-8 Rust model.
{
  const rpcFrames: any[] = [];
  const ctx = makeCtx();
  const turnId = "sess-u1:turn:s-1";
  const streamState = createTurnStreamState({ expectedUserUuid: "u-1" as any, sendId: "s-1", userText: "poem" });
  const streamCtx = {
    emit: (frame: any) => rpcFrames.push(frame),
    session: { sessionId: "sess-u1", model: "claude-haiku-4-5", lastContextWindow: 200000, knownChildren: new Map() },
    secrets: [],
    setCommands: () => {},
    onSessionUpdated: () => {},
  };

  const deltas = [
    "Йоу. На связ",
    "и! 🌟\n",
    "Стих про Маяк47 ",
    "и космос 🚀👨‍👩‍👧‍👦 ",
    "漢字 + ASCII end.",
  ];
  const fullReply = deltas.join("");

  rpcFrames.push({ method: "turn/started", params: { threadId: "sess-u1", turnId } });
  processTurnMessage(streamCtx, "sess-u1", turnId, {
    type: "stream_event",
    session_id: "sess-u1",
    event: { type: "message_start", message: { id: "msg_unicode_1", model: "claude-haiku-4-5" } },
  }, streamState);
  processTurnMessage(streamCtx, "sess-u1", turnId, {
    type: "stream_event",
    session_id: "sess-u1",
    event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  }, streamState);
  for (const delta of deltas) {
    processTurnMessage(streamCtx, "sess-u1", turnId, {
      type: "stream_event",
      session_id: "sess-u1",
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: delta } },
    }, streamState);
  }
  // Authoritative final after local reducer already saw every delta.
  processTurnMessage(streamCtx, "sess-u1", turnId, {
    type: "assistant",
    uuid: "a-unicode-1",
    session_id: "sess-u1",
    message: { id: "msg_unicode_1", content: [{ type: "text", text: fullReply }] },
  }, streamState);
  // The host drops a repeated identical final, so the reducer may pass it on unchanged.
  processTurnMessage(streamCtx, "sess-u1", turnId, {
    type: "assistant",
    uuid: "a-unicode-1",
    session_id: "sess-u1",
    message: { id: "msg_unicode_1", content: [{ type: "text", text: fullReply }] },
  }, streamState);
  // Foreign-session stream_event / assistant must be ignored.
  processTurnMessage(streamCtx, "sess-u1", turnId, {
    type: "assistant",
    uuid: "a-foreign",
    session_id: "foreign-sess",
    message: { id: "msg_foreign", content: [{ type: "text", text: "foreign leak" }] },
  }, streamState);
  rpcFrames.push({ method: "turn/completed", params: { threadId: "sess-u1", turnId, status: "completed" } });

  const reduced = runtimeReduce(ctx, null, toRuntimeFrames(rpcFrames));
  const appends = reduced.events.filter((e): e is Extract<AgentEvent, { kind: "chatItemAppend" }> => e.kind === "chatItemAppend");
  assert.equal(appends.length, deltas.length);

  // Every emitted append offset must be the exact cumulative UTF-8 byte length (NOT UTF-16).
  let expectedBytes = 0;
  for (let i = 0; i < deltas.length; i++) {
    assert.equal(appends[i].itemId, "msg_unicode_1:text:0");
    assert.equal(appends[i].offset, expectedBytes);
    expectedBytes += Buffer.byteLength(deltas[i], "utf8");
  }
  assert.notEqual(appends[1].offset, deltas[0].length, "Cyrillic byte offset must differ from UTF-16 length");

  // Authoritative final MUST still be emitted once even though deltas were locally complete.
  const assistantChatItems = reduced.events.filter(
    (e): e is Extract<AgentEvent, { kind: "chatItem" }> => e.kind === "chatItem" && e.item.id === "msg_unicode_1:text:0",
  );
  assert.equal(assistantChatItems.length, 3, "expected item/started, the final and its repeat");
  assert.equal(assistantChatItems[0].item.content, "");
  assert.equal(assistantChatItems[1].item.content, fullReply);
  assert.deepEqual(assistantChatItems[2], assistantChatItems[1], "a repeat must match, or the host shows it as a change");

  // Normal path: zero rejected appends, full text retained.
  const normalRust = applyLikeRust(reduced.events);
  assert.equal(normalRust.rejectedAppends.length, 0);
  assert.equal(normalRust.rows.length, 1);
  assert.equal(normalRust.rows[0].content, fullReply);

  // Skipped-append path: dropping delta #2 causes later appends to fail strict byte-offset guard,
  // and the emitted authoritative final repairs the row in place with exact full text.
  const droppedOffset = Buffer.byteLength(deltas[0], "utf8");
  const repairedRust = applyLikeRust(reduced.events, { skipAppendOffsets: new Set([droppedOffset]) });
  assert.ok(repairedRust.rejectedAppends.length >= 1, "strict offset guard must reject post-gap appends");
  assert.equal(repairedRust.rows.length, 1);
  assert.equal(repairedRust.rows[0].id, "msg_unicode_1:text:0");
  assert.equal(repairedRust.rows[0].content, fullReply);
}

// 3. Reject stale/invalid appends, late partials after final/turn end, wrong turn, wrong session, and sessionless frames.
{
  const ctx = makeCtx();
  const turn1 = "sess-u1:turn:t1";
  const turn2 = "sess-u1:turn:t2";
  const step1 = runtimeReduce(ctx, null, [
    { kind: "notification", method: "turn/started", params: { threadId: "sess-u1", turnId: turn1 } },
    // Non-zero offset without start -> rejected.
    { kind: "notification", method: "item/delta", params: { threadId: "sess-u1", turnId: turn1, itemId: "msg_bad:text:0", delta: "oops", offset: 4 } },
    // Sessionless and wrong-session frames -> rejected.
    { kind: "notification", method: "item/started", params: { turnId: turn1, item: { id: "msg_nosess:text:0", type: "assistant", content: "" } } },
    { kind: "notification", method: "item/started", params: { threadId: "foreign-sess", turnId: turn1, item: { id: "msg_for:text:0", type: "assistant", content: "" } } },
    // Valid start + delta.
    { kind: "notification", method: "item/started", params: { threadId: "sess-u1", turnId: turn1, item: { id: "msg_g:text:0", type: "assistant", content: "" } } },
    { kind: "notification", method: "item/delta", params: { threadId: "sess-u1", turnId: turn1, itemId: "msg_g:text:0", delta: "Прин", offset: 0 } },
    // UTF-16 offset (4) instead of UTF-8 offset (8) -> rejected!
    { kind: "notification", method: "item/delta", params: { threadId: "sess-u1", turnId: turn1, itemId: "msg_g:text:0", delta: "ял", offset: 4 } },
    // Negative and non-integer offsets -> rejected!
    { kind: "notification", method: "item/delta", params: { threadId: "sess-u1", turnId: turn1, itemId: "msg_g:text:0", delta: "!", offset: -1 } },
    { kind: "notification", method: "item/delta", params: { threadId: "sess-u1", turnId: turn1, itemId: "msg_g:text:0", delta: "!", offset: 8.5 } },
    // Wrong turn delta and wrong turn final -> rejected!
    { kind: "notification", method: "item/delta", params: { threadId: "sess-u1", turnId: turn2, itemId: "msg_g:text:0", delta: "ял", offset: 8 } },
    { kind: "notification", method: "item/completed", params: { threadId: "sess-u1", turnId: turn2, item: { id: "msg_g:text:0", type: "assistant", content: "hijacked" } } },
    // Valid byte offset (8) -> accepted!
    { kind: "notification", method: "item/delta", params: { threadId: "sess-u1", turnId: turn1, itemId: "msg_g:text:0", delta: "ял", offset: 8 } },
    // Authoritative final -> accepted once.
    { kind: "notification", method: "item/completed", params: { threadId: "sess-u1", turnId: turn1, item: { id: "msg_g:text:0", type: "assistant", content: "Принял" } } },
    // Late partial after final + late item/started after final -> rejected; the repeated final passes unchanged.
    { kind: "notification", method: "item/delta", params: { threadId: "sess-u1", turnId: turn1, itemId: "msg_g:text:0", delta: " late", offset: 12 } },
    { kind: "notification", method: "item/started", params: { threadId: "sess-u1", turnId: turn1, item: { id: "msg_g:text:0", type: "assistant", content: "" } } },
    { kind: "notification", method: "item/completed", params: { threadId: "sess-u1", turnId: turn1, item: { id: "msg_g:text:0", type: "assistant", content: "Принял" } } },
    { kind: "notification", method: "turn/completed", params: { threadId: "sess-u1", turnId: turn1, status: "completed" } },
    // Late delta after turn/completed -> rejected!
    { kind: "notification", method: "item/delta", params: { threadId: "sess-u1", turnId: turn1, itemId: "msg_late_new:text:0", delta: "late", offset: 0 } },
  ]);

  const appends = step1.events.filter((e): e is Extract<AgentEvent, { kind: "chatItemAppend" }> => e.kind === "chatItemAppend");
  assert.deepEqual(
    appends.map((a) => [a.itemId, a.offset, a.content]),
    [
      ["msg_g:text:0", 0, "Прин"],
      ["msg_g:text:0", 8, "ял"],
    ],
  );
  const items = step1.events.filter((e): e is Extract<AgentEvent, { kind: "chatItem" }> => e.kind === "chatItem");
  assert.deepEqual(
    items.map((i) => [i.item.id, i.item.content]),
    [
      ["msg_g:text:0", ""],
      ["msg_g:text:0", "Принял"],
      ["msg_g:text:0", "Принял"],
    ],
  );
}

// 4. Compact reducer state stays small and linear across 500 Unicode deltas (no quadratic rescan or full-text state bloat).
{
  const ctx = makeCtx();
  const turnId = "sess-u1:turn:big";
  let state = runtimeReduce(ctx, null, [
    { kind: "notification", method: "turn/started", params: { threadId: "sess-u1", turnId } },
    { kind: "notification", method: "item/started", params: { threadId: "sess-u1", turnId, item: { id: "msg_big:text:0", type: "assistant", content: "" } } },
  ]).state;
  const chunk = "Строка 🌍 1234567890\n";
  const chunkBytes = Buffer.byteLength(chunk, "utf8");
  let offset = 0;
  for (let i = 0; i < 500; i++) {
    const res = runtimeReduce(ctx, state, [
      { kind: "notification", method: "item/delta", params: { threadId: "sess-u1", turnId, itemId: "msg_big:text:0", delta: chunk, offset } },
    ]);
    assert.equal(res.events.length, 1);
    assert.equal(res.events[0].kind, "chatItemAppend");
    if (res.events[0].kind === "chatItemAppend") {
      assert.equal(res.events[0].offset, offset);
    }
    state = res.state;
    offset += chunkBytes;
  }
  const serializedBytes = Buffer.byteLength(JSON.stringify(state), "utf8");
  assert.ok(serializedBytes < 2048, `reducer state should stay compact, got ${serializedBytes} bytes`);
}

// 5. Exact identity parity across live stream, mapHistoryMessages, runtimeStoredHistory, and runtimeStoredRecords
//    including split per-block assistant records, multi-block combined records, repeated equal replies, and uuid fallback.
{
  const rawRecords: Record<string, unknown>[] = [
    { sessionId: "sess-u1", type: "user", uuid: "u-1", timestamp: "2026-12-12T08:00:00Z", message: { role: "user", content: "Say Маяк47" } },
    { sessionId: "sess-u1", type: "assistant", uuid: "a-1", timestamp: "2026-12-12T08:00:01Z", message: { id: "msg_t1", role: "assistant", content: [{ type: "text", text: "Маяк47" }] } },
    { sessionId: "sess-u1", type: "user", uuid: "u-2", timestamp: "2026-12-12T08:00:02Z", message: { role: "user", content: "Think then reply" } },
    { sessionId: "sess-u1", type: "assistant", uuid: "a-2a", apiBlockIndex: 0, timestamp: "2026-12-12T08:00:03Z", message: { id: "msg_t2", role: "assistant", content: [{ type: "thinking", thinking: "Мысль" }] } },
    { sessionId: "sess-u1", type: "assistant", uuid: "a-2b", apiBlockIndex: 1, timestamp: "2026-12-12T08:00:04Z", message: { id: "msg_t2", role: "assistant", content: [{ type: "text", text: "Йоу. На связи! 🚀" }] } },
    // Distinct turn with equal reply text ("Маяк47") and equal user prompt ("Say Маяк47") must retain distinct identities.
    { sessionId: "sess-u1", type: "user", uuid: "u-3", timestamp: "2026-12-12T08:00:05Z", message: { role: "user", content: "Say Маяк47" } },
    { sessionId: "sess-u1", type: "assistant", uuid: "a-3", timestamp: "2026-12-12T08:00:06Z", message: { id: "msg_t3", role: "assistant", content: [{ type: "text", text: "Маяк47" }] } },
    // Legacy record without message.id retains uuid fallback.
    { sessionId: "sess-u1", type: "assistant", uuid: "a-legacy", timestamp: "2026-12-12T08:00:07Z", message: { role: "assistant", content: [{ type: "text", text: "legacy" }] } },
  ];

  // Simulate SDK getSessionMessages (which strips apiBlockIndex).
  const sdkHistoryInput = rawRecords.map(({ apiBlockIndex: _stripped, ...rest }) => rest);
  const fromSdkHistory = mapHistoryMessages(sdkHistoryInput);
  const fromStoredText = runtimeStoredHistory("sess-u1", rawRecords.map((r) => JSON.stringify(r)).join("\n"));
  const fromStoredRecs = runtimeStoredRecords(
    "sess-u1",
    rawRecords.map((value, row) => ({ offset: row * 100, row, value: value as JsonValue })),
  );

  const expectedSummary = [
    ["u-1", "user", "Say Маяк47"],
    ["msg_t1:text:0", "assistant", "Маяк47"],
    ["u-2", "user", "Think then reply"],
    ["msg_t2:thinking:0", "thinking", "Мысль"],
    ["msg_t2:text:1", "assistant", "Йоу. На связи! 🚀"],
    ["u-3", "user", "Say Маяк47"],
    ["msg_t3:text:0", "assistant", "Маяк47"],
    ["a-legacy", "assistant", "legacy"],
  ];

  assert.deepEqual(fromSdkHistory.map((r: any) => [r.id, r.type, r.content]), expectedSummary);
  assert.deepEqual(fromStoredText.map((r) => [r.id, r.type, r.content]), expectedSummary);
  assert.deepEqual(fromStoredRecs.map((r) => [r.id, r.type, r.content]), expectedSummary);

  // Split live assistant records without apiBlockIndex also match streamed block indices.
  const splitRpc: any[] = [];
  const splitState = createTurnStreamState();
  const splitCtx = {
    emit: (frame: any) => splitRpc.push(frame),
    session: { sessionId: "sess-u1", model: "claude-haiku-4-5", lastContextWindow: 200000, knownChildren: new Map() },
    secrets: [],
    setCommands: () => {},
    onSessionUpdated: () => {},
  };
  processTurnMessage(splitCtx, "sess-u1", "t-split", {
    type: "stream_event",
    session_id: "sess-u1",
    event: { type: "message_start", message: { id: "msg_t2" } },
  }, splitState);
  processTurnMessage(splitCtx, "sess-u1", "t-split", {
    type: "stream_event",
    session_id: "sess-u1",
    event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
  }, splitState);
  processTurnMessage(splitCtx, "sess-u1", "t-split", {
    type: "stream_event",
    session_id: "sess-u1",
    event: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
  }, splitState);
  processTurnMessage(splitCtx, "sess-u1", "t-split", {
    type: "assistant",
    uuid: "a-2a",
    session_id: "sess-u1",
    message: { id: "msg_t2", content: [{ type: "thinking", thinking: "Мысль" }] },
  }, splitState);
  processTurnMessage(splitCtx, "sess-u1", "t-split", {
    type: "assistant",
    uuid: "a-2b",
    session_id: "sess-u1",
    message: { id: "msg_t2", content: [{ type: "text", text: "Йоу. На связи! 🚀" }] },
  }, splitState);
  const completedIds = splitRpc
    .filter((f) => f.method === "item/completed")
    .map((f) => f.params.item.id);
  assert.deepEqual(completedIds, ["msg_t2:thinking:0", "msg_t2:text:1"]);
}

// 6. sessionManager.mjs session/history with order="desc" returns newest pages first while keeping items chronological within each page.
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "domios-claude-unicode-hist-"));
  const fakeClaudeBin = path.join(tmpDir, process.platform === "win32" ? "claude.exe" : "claude");
  fs.writeFileSync(fakeClaudeBin, "#!/bin/sh\n");
  if (process.platform !== "win32") fs.chmodSync(fakeClaudeBin, 0o755);

  const sessionId = "44444444-5555-4666-8777-888888888888";
  // 205 turns = 410 rows -> 3 descending pages (200, 200, 10) matching HISTORY_PAGE_LIMIT = 200.
  const transcript: any[] = [];
  for (let i = 0; i < 205; i++) {
    transcript.push({ type: "user", uuid: `u-${i}`, message: { content: `prompt-${i}` } });
    transcript.push({
      type: "assistant",
      uuid: `a-${i}`,
      message: { id: `msg-${i}`, content: [{ type: "text", text: i % 2 === 0 ? "Маяк47" : `Ответ ${i} 🌍` }] },
    });
  }

  storeTranscript(tmpDir, tmpDir, sessionId, transcript);

  try {
    const mgr = new ClaudeSdkSessionManager({
      env: {
        DOMIOS_CLAUDE_EXECUTABLE: fakeClaudeBin,
        CLAUDE_CONFIG_DIR: tmpDir,
        HOME: "/home/owner",
        DOMIOS_RUNTIME_BILLING_METHOD: "api",
      },
      nodeVersion: "v22.14.0",
      sdkLoader: (async () => ({
        version: PINNED_SDK_VERSION,
        module: {
          query: () => {
            const gen: any = (async function* () {})();
            gen.initializationResult = async () => ({ commands: [] });
            gen.accountInfo = async () => ({ apiKeySource: "user", tokenSource: "api_key" });
            gen.supportedCommands = async () => [];
            gen.close = async () => {};
            return gen;
          },
        },
      })) as any,
    });

    await mgr.handle("initialize", { cwd: tmpDir });
    await mgr.handle("session/resume", { threadId: sessionId, cwd: tmpDir });

    const page1: any = await mgr.handle("session/history", { threadId: sessionId, order: "desc", cursor: null });
    assert.equal(page1.items.length, 200);
    assert.equal(page1.items[0].id, "u-105");
    assert.equal(page1.items[199].id, "msg-204:text:0");
    assert.ok(page1.nextCursor);

    const page2: any = await mgr.handle("session/history", { threadId: sessionId, order: "desc", cursor: page1.nextCursor });
    assert.equal(page2.items.length, 200);
    assert.equal(page2.items[0].id, "u-5");
    assert.equal(page2.items[199].id, "msg-104:text:0");
    assert.ok(page2.nextCursor);

    const page3: any = await mgr.handle("session/history", { threadId: sessionId, order: "desc", cursor: page2.nextCursor });
    assert.equal(page3.items.length, 10);
    assert.equal(page3.items[0].id, "u-0");
    assert.equal(page3.items[9].id, "msg-4:text:0");
    assert.equal(page3.nextCursor, null);

    // Prepending each descending page (as ItemCache::reconcile_backfill does) reconstructs the exact chronological order.
    const reconstructed = [...page3.items, ...page2.items, ...page1.items];
    assert.equal(reconstructed.length, 410);
    assert.equal(reconstructed[0].id, "u-0");
    assert.equal(reconstructed[1].id, "msg-0:text:0");
    assert.equal(reconstructed[408].id, "u-204");
    assert.equal(reconstructed[409].id, "msg-204:text:0");

    await mgr.handle("session/close");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

console.log("unicode-stream-restore.test.ts: all assertions passed");
