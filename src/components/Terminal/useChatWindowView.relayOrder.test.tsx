import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { liveRowHash, liveRowHashHex, type NormalizedChatMessage, type TranscriptState, type MessageSegment } from "@codeterm/chat-core";
import { useChatWindowView } from "./useChatWindowView";
import { clearTranscriptWindows, commitTranscriptReplay, readTranscriptWindow, reconcileTranscriptWindow, useTranscriptWindow } from "./transcriptStore";
import { addChatSend, observeDeliveryStatus, ensureChatSendTabHydrated, forgetChatSendsInMemory, __setChatSendRepositoryForTest } from "./chatSendStore";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";
import { __resetWebEventsForTest } from "../../lib/webEvents";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const authority = { sourceSessionId: "return-A", sessionBindingNonce: "binding" };
const key = "relay-hook:return-A";
const tab = "relay-hook";
const segments = (body: string): MessageSegment[] => [{ type: "frame", kind: "tab", from: "tab",
  attrs: { from: "tab", label: "Sender", tab: "sender" }, body, tip: null }];
const wire = (body: string) => `<domios from="tab" label="Sender" tab="sender">${body}</domios>`;

it.each(["all", "current", "none", "orphan-loaded", "orphan-unloaded", "orphan-receipt-only", "legacy-full", "legacy-partial"])("does not replay delivered receipts below disk history with live turns=%s", async live => {
  const unloaded = live === "orphan-unloaded" || live === "orphan-receipt-only";
  const legacy = live.startsWith("legacy"), partialLegacy = live === "legacy-partial";
  __setChatSendRepositoryForTest(new MemoryChatSendRepository());
  await ensureChatSendTabHydrated(tab);
  const host = document.createElement("main"); document.body.append(host);
  const root = createRoot(host);
  let view: ReturnType<typeof useChatWindowView> | undefined;
  function Harness() {
    const followTailRef = useRef(true);
    const { anchorKey } = useTranscriptWindow(key);
    view = useChatWindowView({ tabId: tab, windowKey: key, transcript: readTranscriptWindow(key).transcript,
      transcriptOrder: "source", anchorKey, followTailRef, turnRunning: partialLegacy,
      activeTurnFlowId: partialLegacy ? "flow-3" : null, loadOlderPage: async () => null });
    return <ol>{view.enrichedMessages.map(entry => <li key={entry.msg.id}>{entry.msg.id}</li>)}</ol>;
  }
  try {
    const disk: NormalizedChatMessage[] = [];
    for (let n = 1; n <= 3; n++) {
      const at = Date.parse(`2026-12-30T13:3${n}:00Z`);
      if (!unloaded && (!partialLegacy || n === 3)) disk.push({ id: `disk-${n}`, type: "user", content: wire(`relay ${n}`), segments: segments(`relay ${n}`),
        timestamp: new Date(at).toISOString() });
      if (live.startsWith("orphan")) for (let tool = 0; tool < 64; tool++) disk.push({
        id: `tool-${n}-${tool}`, type: "tool_call", content: "tool", toolName: "exec", toolStatus: "completed",
        toolCompletedAtMs: at + tool + 1,
      });
      if (!partialLegacy || n === 3) disk.push({ id: `answer-${n}`, type: "assistant", content: `answer ${n}`,
        ...(live.startsWith("orphan") ? {} : { timestamp: new Date(at + 1000).toISOString() }) });
      addChatSend(tab, { id: `starter-${n}`, correlationId: `starter-${n}`, content: wire(`relay ${n}`), sentAtMs: at,
        status: { tab_id: tab, send_id: `starter-${n}`, correlationId: `starter-${n}`, state: "delivered", sequence: n,
          ledger_id: "ledger", retained_from: 1, error: null,
          matched_row: { ordinal: 1, source: { source_session_id: authority.sourceSessionId,
            record: { kind: "structured", thread_id: authority.sourceSessionId, item_id: live === "orphan-receipt-only" ? `disk-${n}` : `starter-${n}` } } },
          system_send: { content: wire(`relay ${n}`), sent_at_ms: at, segments: segments(`relay ${n}`), segments_version: 6,
            ...(live === "orphan-receipt-only" || legacy ? {} : { runtime_source_item_id: `disk-${n}` }),
            placement: { sourceSessionId: authority.sourceSessionId, toolFlowId: `flow-${n}`, inputMidTurn: false } } } });
    }
    if (live.startsWith("orphan")) disk.push({ id: "running", type: "tool_call", content: "tool",
      toolName: "exec", toolStatus: "running", toolStartedAtMs: Date.parse("2026-12-30T13:34:00Z") });
    reconcileTranscriptWindow(key, { kind: "snapshot", authority, range: null, placement: "oldest", rows: [
      { id: "provider-session:visit:first:return-A:old", sourceSessionId: "return-A", type: "user", content: "first visit" },
      { id: "provider-session:B:old", sourceSessionId: "B", type: "assistant", content: "other visit" },
    ] });
    reconcileTranscriptWindow(key, { kind: "snapshot", authority,
      range: { unit: "bytes", start: 100, end: 1000 }, rows: disk });
    const rows: NormalizedChatMessage[] = [];
    for (let n = 1; n <= 3; n++) if (live === "all" || live.startsWith("orphan") || (live === "current" && n === 3)) {
      rows.push({ id: `starter-${n}`, type: "user", content: wire(`relay ${n}`), segments: segments(`relay ${n}`),
        timestamp: new Date(Date.parse(`2026-12-30T13:3${n}:00Z`)).toISOString(),
        ...(live === "orphan-receipt-only" ? {} : { runtimeSourceItemId: `disk-${n}` }), toolFlowId: `flow-${n}`, inputMidTurn: false });
    }
    if (!live.startsWith("orphan")) rows.push({ id: "running", type: "tool_call", content: "tool", toolName: "exec", toolStatus: "running", toolFlowId: "flow-3" });
    commitTranscriptReplay(key, [{ authority, range: null, messages: rows }]);
    await act(async () => root.render(<Harness />));
    const shown = view!.enrichedMessages.filter(entry => entry.msg.type === "user");
    const currentUsers = shown.filter(entry => !entry.msg.id.startsWith("provider-session:"));
    expect(currentUsers).toHaveLength(unloaded || partialLegacy ? 1 : 3);
    if (unloaded) {
      expect(currentUsers[0].msg.id).toBe("starter-3");
      const newest = view!.enrichedMessages.findIndex(entry => entry.msg.id === "starter-3");
      const firstRunningRow = view!.enrichedMessages.findIndex(entry => entry.msg.id === "tool-3-0");
      expect(firstRunningRow).toBeGreaterThanOrEqual(0);
      expect(newest).toBeLessThan(firstRunningRow);
    }
    const ids = view!.enrichedMessages.map(entry => entry.msg.sourceMessageId ?? entry.msg.id);
    expect(new Set(view!.enrichedMessages.map(entry => entry.msg.id)).size).toBe(view!.enrichedMessages.length);
    for (let index = 0; !unloaded && index < currentUsers.length; index++) {
      const n = partialLegacy ? 3 : index + 1;
      const position = view!.enrichedMessages.findIndex(entry => entry === currentUsers[index]);
      expect(position).toBeLessThan(ids.indexOf(`answer-${n}`));
    }
    const older: NormalizedChatMessage[] = [1, 2].flatMap(n => [
      { id: `disk-${n}`, type: "user", content: wire(`relay ${n}`), segments: segments(`relay ${n}`),
        timestamp: new Date(Date.parse(`2026-12-30T13:3${n}:00Z`)).toISOString() },
      { id: `answer-${n}`, type: "assistant", content: `answer ${n}` },
    ]);
    if (partialLegacy) {
      await act(async () => {
        const outcome = reconcileTranscriptWindow(key, { kind: "backfill", authority, range: { unit: "bytes", start: 0, end: 100 }, rows: older });
        expect(outcome).toBe("adopted");
        root.render(<Harness />);
      });
      expect(view!.committedRows.filter(row => row.id === "disk-1" || row.id === "disk-2").map(row => row.id)).toEqual(["disk-1", "disk-2"]);
      expect(view!.allMessages.filter(row => row.id === "disk-1" || row.id === "disk-2").map(row => row.id)).toEqual(["disk-1", "disk-2"]);
      const restored = view!.enrichedMessages.filter(entry => entry.msg.type === "user" && !entry.msg.id.startsWith("provider-session:"));
      expect(restored.map(entry => entry.msg.id)).toEqual(["starter-1", "starter-2", "starter-3"]);
      expect(new Set(view!.enrichedMessages.map(entry => entry.msg.id)).size).toBe(view!.enrichedMessages.length);
    }
    if (legacy) {
      await act(async () => root.render(<Harness key="history-remount" />));
      if (partialLegacy) {
        expect(view!.allMessages.filter(row => row.id === "disk-1" || row.id === "disk-2")).toHaveLength(0);
        expect(view!.enrichedMessages.filter(entry => entry.msg.type === "user" && !entry.msg.id.startsWith("provider-session:"))
          .map(entry => entry.msg.id)).toEqual(["starter-3"]);
        await act(async () => {
          expect(reconcileTranscriptWindow(key, { kind: "backfill", authority,
            range: { unit: "bytes", start: 0, end: 100 }, rows: older })).toBe("adopted");
          root.render(<Harness key="history-remount" />);
        });
      }
      expect(view!.allMessages.filter(row => row.id === "disk-1" || row.id === "disk-2").map(row => row.id)).toEqual(["disk-1", "disk-2"]);
      const restored = view!.enrichedMessages.filter(entry => entry.msg.type === "user" && !entry.msg.id.startsWith("provider-session:"));
      expect(restored.map(entry => entry.msg.id)).toEqual(["starter-1", "starter-2", "starter-3"]);
      expect(new Set(view!.enrichedMessages.map(entry => entry.msg.id)).size).toBe(view!.enrichedMessages.length);
    }
  } finally {
    await act(async () => root.unmount()); host.remove(); clearTranscriptWindows(); __resetWebEventsForTest();
    forgetChatSendsInMemory(); __setChatSendRepositoryForTest(null);
  }
});

it.each([{ relay: false, outcome: "row" }, { relay: true, outcome: "row" }, { relay: true, outcome: "idle" },
  { relay: true, outcome: "next-flow" }, { relay: true, outcome: "missing-flow" }])(
  "keeps current input through status first, relay=$relay, outcome=$outcome", async ({ relay, outcome }) => {
  __setChatSendRepositoryForTest(new MemoryChatSendRepository());
  await ensureChatSendTabHydrated(tab);
  const host = document.createElement("main"); document.body.append(host);
  let root = createRoot(host);
  let view: ReturnType<typeof useChatWindowView> | undefined;
  let running = true;
  let currentFlow: string | null = "current-flow";
  function Harness() {
    const followTailRef = useRef(true);
    const { anchorKey } = useTranscriptWindow(key);
    view = useChatWindowView({ tabId: tab, windowKey: key, transcript: readTranscriptWindow(key).transcript,
      transcriptOrder: "source", anchorKey, followTailRef, queueSendsBehindTurn: running,
      activeTurnFlowId: currentFlow, loadOlderPage: async () => null });
    return <ol>{view.enrichedMessages.map(entry => <li key={entry.msg.id}>{entry.msg.id}</li>)}</ol>;
  }
  const content = relay ? wire("current") : "current";
  const system = relay ? { content, sent_at_ms: 1000, runtime_source_item_id: "disk-current",
    placement: { sourceSessionId: authority.sourceSessionId, toolFlowId: "current-flow", inputMidTurn: false } } : undefined;
  const status = { tab_id: tab, send_id: "current", correlationId: "current", state: "written" as const,
    sequence: 1, ledger_id: "ledger", retained_from: 1, error: null, system_send: system };
  const ids = () => view!.enrichedMessages.map(entry => entry.msg.id);
  try {
    reconcileTranscriptWindow(key, { kind: "snapshot", authority, range: { unit: "bytes", start: 100, end: 200 },
      rows: [{ id: "earlier", type: "assistant", content: "earlier" }] });
    await act(async () => { addChatSend(tab, { id: "current", correlationId: "current", content, sentAtMs: 1000, status }); root.render(<Harness />); });
    const visible = ids();
    expect(visible.filter(id => id === "current")).toHaveLength(1);
    await act(async () => { await observeDeliveryStatus({ ...status, sequence: 2, state: "delivered" }); root.render(<Harness />); });
    expect(ids()).toEqual(visible);
    if (outcome !== "row") {
      await act(async () => {
        if (outcome === "idle") running = false;
        else currentFlow = outcome === "missing-flow" ? null : "next-flow";
        if (outcome === "next-flow") commitTranscriptReplay(key, [{ authority, range: null,
          messages: [{ id: "next-tool", type: "tool_call", content: "tool", toolName: "exec", toolStatus: "running", toolFlowId: "next-flow" }] }]);
        root.render(<Harness />);
      });
      expect(ids()).not.toContain("current");
      await act(async () => root.unmount()); root = createRoot(host);
      await act(async () => root.render(<Harness />));
      expect(ids()).not.toContain("current");
      return;
    }
    await act(async () => {
      commitTranscriptReplay(key, [{ authority, range: null, messages: [{ id: "current", type: "user", content,
        ...(relay ? { segments: segments("current") } : {}), runtimeSourceItemId: "disk-current",
        toolFlowId: "current-flow", inputMidTurn: false }] }]); root.render(<Harness />);
    });
    expect(ids().filter(id => id === "current")).toHaveLength(1);
    await act(async () => {
      commitTranscriptReplay(key, [{ authority, range: null, messages: [{ id: "joined-current", type: "user", content: wire("joined"),
        segments: segments("joined"), toolFlowId: "current-flow", inputMidTurn: true, inputAfterId: "current" }] }]); root.render(<Harness />);
    });
    expect(view!.enrichedMessages.filter(entry => entry.msg.sourceMessageId === "joined-current" || entry.msg.id === "joined-current")).toHaveLength(1);
    await act(async () => root.unmount()); root = createRoot(host);
    await act(async () => root.render(<Harness />));
    expect(ids().filter(id => id === "current")).toHaveLength(1);
    expect(view!.enrichedMessages.filter(entry => entry.msg.sourceMessageId === "joined-current" || entry.msg.id === "joined-current")).toHaveLength(1);
  } finally {
    await act(async () => root.unmount()); host.remove(); clearTranscriptWindows(); __resetWebEventsForTest();
    forgetChatSendsInMemory(); __setChatSendRepositoryForTest(null);
  }
});

it.each([false, true])("keeps relays interleaved through the real hook when wire session ids are present=%s", async stamped => {
  __setChatSendRepositoryForTest(new MemoryChatSendRepository());
  const host = document.createElement("main"); document.body.append(host);
  const root = createRoot(host);
  let view: ReturnType<typeof useChatWindowView> | undefined;
  function Harness({ transcript }: { transcript: TranscriptState }) {
    const followTailRef = useRef(true);
    const { anchorKey } = useTranscriptWindow(key);
    view = useChatWindowView({ tabId: tab, windowKey: key, transcript, transcriptOrder: "source", anchorKey,
      followTailRef, loadOlderPage: async () => null });
    return <ol>{view.enrichedMessages.map(entry => <li key={entry.msg.id}>{entry.msg.id}</li>)}</ol>;
  }
  const render = () => root.render(<Harness transcript={readTranscriptWindow(key).transcript} />);
  const expected: string[] = [];
  const check = () => {
    const messages = expected.filter(id => id.startsWith("starter-") || id.startsWith("answer-") || id === "joined");
    const entries = view!.enrichedMessages.filter(entry => messages.includes(entry.msg.sourceMessageId ?? entry.msg.id));
    expect(entries.map(entry => entry.msg.sourceMessageId ?? entry.msg.id)).toEqual(messages);
    for (const entry of view!.enrichedMessages.filter(entry => !entry.msg.id.startsWith("provider-session:"))) {
      expect(entry.msg.sourceSessionId).toBe(authority.sourceSessionId);
    }
  };
  let seq = 400;
  const emit = async (messages: NormalizedChatMessage[]) => {
    await act(async () => {
      commitTranscriptReplay(key, [{ authority, range: null, messages: messages.map(row => ({ ...row,
        ...(stamped ? { sourceSessionId: authority.sourceSessionId } : {}), seq: seq++ })) }]);
      render();
    });
    check();
  };
  try {
    await ensureChatSendTabHydrated(tab);
    reconcileTranscriptWindow(key, { kind: "snapshot", authority, range: null, placement: "oldest", rows: [
      { id: "provider-session:visit:first:return-A:old", sourceSessionId: "return-A", type: "user", content: "first visit", timestamp: "2026-12-11T20:50:00Z" },
      { id: "provider-session:B:old", sourceSessionId: "B", type: "assistant", content: "other provider" },
    ] });
    reconcileTranscriptWindow(key, { kind: "snapshot", authority, range: null,
      rows: Array.from({ length: 400 }, (_, n) => ({ id: `old-${n}`, type: "assistant", content: "earlier current output", seq: n })) });
    await act(async () => render());
    for (let n = 1; n <= 12; n++) {
      const id = `starter-${n}`, at = Date.parse(`2026-12-29T11:${40 + n}:00Z`);
      expected.push(id);
      await emit([{ id, type: "user", content: `relay ${n}`, segments: segments(`relay ${n}`), inboundKind: "tab", fromTab: "sender", timestamp: String(at) }]);
      expected.push(`thought-${n}`);
      await emit([{ id: `thought-${n}`, type: "thinking", content: "thought", toolFlowId: `flow-${n}` }]);
      expected.push(`tool-${n}`);
      await emit([{ id: `tool-${n}`, type: "tool_call", content: "tool", toolName: "exec", toolStatus: "completed", toolCompletedAtMs: at + 100, toolFlowId: `flow-${n}` }]);
      if (n === 2) {
        expected.push("joined");
        await emit([{ id: "joined", type: "user", content: "joined", segments: segments("joined"), inboundKind: "tab", toolFlowId: `flow-${n}` }]);
      }
      expected.push(`answer-${n}`);
      await emit([{ id: `answer-${n}`, type: "assistant", content: "one", toolFlowId: `flow-${n}` }]);
      let text = "one";
      for (const append of [" two", " three"]) {
        await act(async () => {
          commitTranscriptReplay(key, [{ authority, range: null, messages: [], appends: [{ id: `answer-${n}`, seq: seq++, field: "content",
            base_len: text.length, base_hash: liveRowHashHex(liveRowHash(text)), append }] }]);
          render();
        });
        text += append; check();
      }
      await emit([{ id, type: "user", content: `relay ${n}`, segments: segments(`relay ${n}`), inboundKind: "tab", timestamp: String(at), runtimeSourceItemId: `provider-${n}` }]);
      await act(async () => { addChatSend(tab, { id, correlationId: id, content: wire(`relay ${n}`), sentAtMs: at,
        matchedRow: { ordinal: 1, source: { source_session_id: authority.sourceSessionId,
          record: { kind: "structured", thread_id: authority.sourceSessionId, item_id: id } } },
        status: { tab_id: tab, send_id: id, correlationId: id, state: "delivered", sequence: n + 10, ledger_id: "ledger", retained_from: 1, error: null,
          system_send: { content: wire(`relay ${n}`), sent_at_ms: at, segments: segments(`relay ${n}`), segments_version: 6 } } }); render(); });
      check();
    }
  } finally {
    await act(async () => root.unmount()); host.remove(); clearTranscriptWindows(); __resetWebEventsForTest();
    forgetChatSendsInMemory(); __setChatSendRepositoryForTest(null);
  }
});
