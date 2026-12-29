import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { liveRowHash, liveRowHashHex, type NormalizedChatMessage, type TranscriptState, type MessageSegment } from "@codeterm/chat-core";
import { useChatWindowView } from "./useChatWindowView";
import { clearTranscriptWindows, commitTranscriptReplay, readTranscriptWindow, reconcileTranscriptWindow, useTranscriptWindow } from "./transcriptStore";
import { addChatSend, ensureChatSendTabHydrated, forgetChatSendsInMemory, __setChatSendRepositoryForTest } from "./chatSendStore";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";
import { __resetWebEventsForTest } from "../../lib/webEvents";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const authority = { sourceSessionId: "return-A", sessionBindingNonce: "binding" };
const key = "relay-hook:return-A";
const tab = "relay-hook";
const segments = (body: string): MessageSegment[] => [{ type: "frame", kind: "tab", from: "tab",
  attrs: { from: "tab", label: "Sender", tab: "sender" }, body, tip: null }];
const wire = (body: string) => `<domios from="tab" label="Sender" tab="sender">${body}</domios>`;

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
