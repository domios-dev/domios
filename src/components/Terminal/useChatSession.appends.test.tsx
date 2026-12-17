import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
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

const authority = { source_session_id: "thread", session_binding_nonce: "binding" };
const row = (content: string, seq: number): NormalizedChatMessage => ({ id: "answer", type: "assistant", content, seq, timestamp: "1700000000000" });
const snapshot = (args: Record<string, unknown> | undefined, messages: NormalizedChatMessage[], pending = false) => ({
  kind: "snapshot", messages, text: "", pending, ...authority, subscription_id: args?.subscriptionId,
});

/** Mounts one chat session; `respond` answers the n-th `chat_start` (0-based). */
async function mountSession(
  tabId: string,
  respond: (start: number, args?: Record<string, unknown>) => unknown,
  onRender?: (rendered: string) => void,
) {
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });
  const handlers = new Set<(event: { payload: unknown }) => void>();
  __setListenForTest(async <T,>(event: string, handler: (event: { payload: T }) => void) => {
    if (event !== `tab-chat-msg-${tabId}`) return () => {};
    const forward = (event: { payload: unknown }) => handler({ payload: event.payload as T });
    handlers.add(forward);
    return () => { handlers.delete(forward); };
  });
  const starts: unknown[] = [];
  __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
    if (command === "chat_start") {
      starts.push(args);
      return await respond(starts.length - 1, args) as T;
    }
    if (command === "chat_send_status" || command === "chat_send_dismissals") return [] as T;
    return {} as T;
  });
  function Harness() {
    const view = useChatSession({ tabId, agentSessionId: "thread", sessionBindingNonce: "binding", active: true });
    onRender?.(view.enrichedMessages.map(({ msg }) => msg.content).join(""));
    return createElement("div", null, view.enrichedMessages.map(({ msg }) => createElement("article", { key: msg.id }, msg.content)));
  }
  const host = document.createElement("div");
  document.body.append(host);
  mounted = createRoot(host);
  await act(async () => { mounted!.render(createElement(Harness)); });
  const append = (base: string, text: string, seq: number) => act(async () => {
    for (const handler of handlers) handler({ payload: { tab_id: tabId, ...authority, messages: [], appends: [
      { id: "answer", seq, field: "content", base_len: base.length, base_hash: liveRowHashHex(liveRowHash(base)), append: text },
    ] } });
  });
  return { host, starts, append };
}

test("live appends extend the stored row in place and a missed base re-attaches for the full row", async () => {
  const snapshots = [row("Hel", 1), row("Hello world", 9)];
  const { host, starts, append } = await mountSession("live-appends", (start, args) => snapshot(args, [snapshots[start]]));
  await act(async () => {});
  expect(host.textContent).toBe("Hel");

  await append("Hel", "lo", 2);
  await act(async () => { await vi.waitFor(() => expect(host.textContent).toBe("Hello")); });
  expect(starts).toHaveLength(1);

  await append("Hello there", "!", 4);
  await act(async () => {});
  expect(starts, "a missed base requests a fresh snapshot").toHaveLength(2);
  expect(host.textContent).toBe("Hello world");
  await append("Hello world", "!", 10);
  await act(async () => { await vi.waitFor(() => expect(host.textContent).toBe("Hello world!")); });
});

test("a paced live append delayed by adaptive cooldown still reaches the DOM by itself with no further events", async () => {
  const realNow = performance.now.bind(performance);
  let clockOffset = 0;
  let bumpedOnHello = false;
  const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => realNow() + clockOffset);
  try {
    const snapshots = [row("Hel", 1), row("Hello world", 9)];
    const { host, append } = await mountSession(
      "paced-self-delivery",
      (start, args) => snapshot(args, [snapshots[start]]),
      (rendered) => {
        if (!bumpedOnHello && rendered === "Hello") {
          bumpedOnHello = true;
          clockOffset += 30;
        }
      },
    );
    await act(async () => {});
    expect(host.textContent).toBe("Hel");

    await append("Hel", "lo", 2);
    await act(async () => { await vi.waitFor(() => expect(host.textContent).toBe("Hello")); });
    expect(bumpedOnHello).toBe(true);

    await append("Hello there", "!", 4);
    await act(async () => {});
    expect(host.textContent).toBe("Hello world");

    // Next prose append lands during the 30 ms adaptive cooldown from the prior commit:
    // it is delayed (not yet painted right after dispatch), then reaches the DOM by itself with zero further events.
    await append("Hello world", "!", 10);
    expect(host.textContent).toBe("Hello world");
    await act(async () => { await vi.waitFor(() => expect(host.textContent).toBe("Hello world!")); });
  } finally {
    nowSpy.mockRestore();
  }
});

test("an append queued while the store was pending re-attaches instead of leaving the row missing", async () => {
  let answerFirst!: (value: unknown) => void;
  const first = new Promise<unknown>(resolve => { answerFirst = resolve; });
  let firstArgs: Record<string, unknown> | undefined;
  const { host, starts, append } = await mountSession("pending-appends", (start, args) => {
    if (start > 0) return snapshot(args, [row("Hello world", 9)]);
    firstArgs = args;
    return first;
  });
  expect(starts).toHaveLength(1);
  await append("Hel", "lo", 2);
  await act(async () => { answerFirst(snapshot(firstArgs, [], true)); });
  await act(async () => {});
  expect(starts, "the unmatched queued append requests a fresh snapshot").toHaveLength(2);
  expect(host.textContent).toBe("Hello world");
});
