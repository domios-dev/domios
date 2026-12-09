import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, test } from "vitest";
import { liveRowHash, liveRowHashHex, type NormalizedChatMessage } from "@codeterm/chat-core";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { forgetChatSendsInMemory } from "./chatSendStore";
import { clearTranscriptWindows } from "./transcriptStore";
import { useChatSession } from "./useChatSession";

let mounted: Root | null = null;
afterEach(async () => {
  await act(async () => mounted?.unmount());
  mounted = null;
  clearTranscriptWindows();
  forgetChatSendsInMemory();
  __setInvokeForTest(null);
  __setListenForTest(null);
  document.body.replaceChildren();
});

test("live appends extend the stored row in place and a missed base re-attaches for the full row", async () => {
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });
  const tabId = "live-appends";
  const authority = { source_session_id: "thread", session_binding_nonce: "binding" };
  const handlers = new Set<(event: { payload: unknown }) => void>();
  __setListenForTest(async <T,>(event: string, handler: (event: { payload: T }) => void) => {
    if (event !== `tab-chat-msg-${tabId}`) return () => {};
    const forward = (event: { payload: unknown }) => handler({ payload: event.payload as T });
    handlers.add(forward);
    return () => { handlers.delete(forward); };
  });
  const row = (content: string, seq: number): NormalizedChatMessage => ({ id: "answer", type: "assistant", content, seq, timestamp: "1700000000000" });
  const snapshots = [row("Hel", 1), row("Hello world", 9)];
  const starts: unknown[] = [];
  __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
    if (command === "chat_start") {
      starts.push(args);
      return { kind: "snapshot", messages: [snapshots[starts.length - 1]], text: "", pending: false,
        ...authority, subscription_id: args?.subscriptionId } as T;
    }
    if (command === "chat_send_status" || command === "chat_send_dismissals") return [] as T;
    return {} as T;
  });
  function Harness() {
    const view = useChatSession({ tabId, agentSessionId: "thread", sessionBindingNonce: "binding", active: true });
    return createElement("div", null, view.enrichedMessages.map(({ msg }) => createElement("article", { key: msg.id }, msg.content)));
  }
  const host = document.createElement("div");
  document.body.append(host);
  mounted = createRoot(host);
  await act(async () => { mounted!.render(createElement(Harness)); });
  await act(async () => {});
  expect(host.textContent).toBe("Hel");
  const append = (base: string, text: string, seq: number) => act(async () => {
    for (const handler of handlers) handler({ payload: { tab_id: tabId, ...authority, messages: [], appends: [
      { id: "answer", seq, field: "content", base_len: base.length, base_hash: liveRowHashHex(liveRowHash(base)), append: text },
    ] } });
  });

  await append("Hel", "lo", 2);
  expect(host.textContent).toBe("Hello");
  expect(starts).toHaveLength(1);

  await append("Hello there", "!", 4);
  await act(async () => {});
  expect(starts, "a missed base requests a fresh snapshot").toHaveLength(2);
  expect(host.textContent).toBe("Hello world");
  await append("Hello world", "!", 10);
  expect(host.textContent).toBe("Hello world!");
});
