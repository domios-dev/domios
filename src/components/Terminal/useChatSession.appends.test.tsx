import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { setEventStreamId } from "../../lib/eventStreamReady";
import { forgetChatSendsInMemory } from "./chatSendStore";
import { clearHostChatPictures } from "./hostChatPictures";
import {
  DEFAULT_HOST_EPOCH,
  hostAppend,
  hostChange,
  hostChatEvent,
  hostPage,
  hostRow,
  hostStartPage,
} from "./hostTranscript.testSupport";
import { useChatSession } from "./useChatSession";

let mounted: Root | null = null;
afterEach(async () => {
  await act(async () => mounted?.unmount());
  mounted = null;
  clearHostChatPictures();
  setEventStreamId(null);
  forgetChatSendsInMemory();
  __setInvokeForTest(null);
  __setListenForTest(null);
  document.body.replaceChildren();
});

const ROW_SEQ = 1;
const row = (content: string) => hostRow("answer", ROW_SEQ, content, { timestamp: "1700000000000" });
const startPage = (args: Record<string, unknown> | undefined, rows: ReturnType<typeof row>[], revision: number) =>
  hostStartPage(args?.subscriptionId, hostPage(rows, { epoch: DEFAULT_HOST_EPOCH, revision }));

/** Mounts one chat session; `respond` answers the n-th `chat_start` (0-based). */
async function mountSession(
  tabId: string,
  respond: (start: number, args?: Record<string, unknown>) => unknown,
  onRender?: (rendered: string) => void,
) {
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });
  setEventStreamId("fixture-stream");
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
  await act(async () => {
    mounted!.render(createElement(Harness));
    await Promise.resolve();
  });
  const append = (base: string, text: string, revision: number) => act(async () => {
    const change = hostChange(revision, {
      epoch: DEFAULT_HOST_EPOCH,
      appends: [hostAppend("answer", ROW_SEQ, base, text)],
    });
    for (const handler of handlers) handler({ payload: hostChatEvent(tabId, change) });
  });
  return { host, starts, append };
}

test("live appends extend the stored row in place and a missed base re-attaches for the full row", async () => {
  const snapshots = [
    { rows: [row("Hel")], revision: 1 },
    { rows: [row("Hello world")], revision: 9 },
  ];
  const { host, starts, append } = await mountSession(
    "live-appends",
    (start, args) => startPage(args, snapshots[start].rows, snapshots[start].revision),
  );
  await act(async () => {});
  expect(host.textContent).toBe("Hel");

  await append("Hel", "lo", 2);
  await act(async () => { await vi.waitFor(() => expect(host.textContent).toBe("Hello")); });
  expect(starts).toHaveLength(1);

  await append("Hello there", "!", 3);
  await act(async () => {});
  expect(starts, "a missed base requests a fresh snapshot").toHaveLength(2);
  expect(host.textContent).toBe("Hello world");
  await append("Hello world", "!", 10);
  await act(async () => { await vi.waitFor(() => expect(host.textContent).toBe("Hello world!")); });
});

test("a live append after recovery still reaches the DOM by itself with no further events", async () => {
  const realNow = performance.now.bind(performance);
  let clockOffset = 0;
  let bumpedOnHello = false;
  const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => realNow() + clockOffset);
  try {
    const snapshots = [
      { rows: [row("Hel")], revision: 1 },
      { rows: [row("Hello world")], revision: 9 },
    ];
    const { host, append } = await mountSession(
      "paced-self-delivery",
      (start, args) => startPage(args, snapshots[start].rows, snapshots[start].revision),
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

    await append("Hello there", "!", 3);
    await act(async () => {});
    expect(host.textContent).toBe("Hello world");

    await append("Hello world", "!", 10);
    await act(async () => { await vi.waitFor(() => expect(host.textContent).toBe("Hello world!")); });
  } finally {
    nowSpy.mockRestore();
  }
});

test("an append queued while attaching re-attaches instead of leaving the row missing", async () => {
  let answerFirst!: (value: unknown) => void;
  const first = new Promise<unknown>(resolve => { answerFirst = resolve; });
  let firstArgs: Record<string, unknown> | undefined;
  const { host, starts, append } = await mountSession("pending-appends", (start, args) => {
    if (start > 0) return startPage(args, [row("Hello world")], 9);
    firstArgs = args;
    return first;
  });
  expect(starts).toHaveLength(1);
  await append("Hel", "lo", 2);
  await act(async () => { answerFirst(startPage(firstArgs, [], 1)); });
  await act(async () => {});
  expect(starts, "the unmatched queued append requests a fresh snapshot").toHaveLength(2);
  expect(host.textContent).toBe("Hello world");
});
