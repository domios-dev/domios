// A dropped delta (revision gap) converges on the newest server tail with no user action and no elapsed time.
import type { HostTranscriptRow, NormalizedChatMessage } from "@codeterm/chat-core";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import { setEventStreamId } from "../../lib/eventStreamReady";
import { clearHostChatPictures } from "./hostChatPictures";
import { hostChange, hostChatEvent, hostPage, hostRow, hostStartPage } from "./hostTranscript.testSupport";

function assert(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(label);
}

function setupHookDom(): void {
  const hookWindow = new Window({ url: "http://localhost/" });
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });
  Object.defineProperty(globalThis, "window", { configurable: true, value: hookWindow });
  Object.defineProperty(globalThis, "document", { configurable: true, value: hookWindow.document });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: hookWindow.navigator });
  Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: hookWindow.HTMLElement });
  Object.defineProperty(globalThis, "Event", { configurable: true, value: hookWindow.Event });
  Object.defineProperty(globalThis, "CustomEvent", { configurable: true, value: hookWindow.CustomEvent });
}

type ChatHandler = (event: { payload: unknown }) => void;

class FakeChatServer {
  handler: ChatHandler | null = null;
  starts: string[] = [];
  epoch = "epoch-1";
  revision = 1;
  nextSeq = 2;
  transcript: HostTranscriptRow[] = [];
  resumes = 0;

  install(bridge: {
    __setInvokeForTest: (fn: unknown) => void;
    __setListenForTest: (fn: unknown) => void;
  }): void {
    bridge.__setListenForTest(async (event: string, next: ChatHandler) => {
      if (event !== "tab-chat-msg-tab") return () => {};
      this.handler = next;
      return () => {
        if (this.handler === next) this.handler = null;
      };
    });
    bridge.__setInvokeForTest(async (command: string, args: Record<string, unknown>) => {
      if (command === "chat_start") {
        const subscriptionId = String(args.subscriptionId ?? "");
        this.starts.push(subscriptionId);
        if (this.starts.length > 1) assert(args.knownCut == null, "gap recovery must discard its stale cut");
        return hostStartPage(
          subscriptionId,
          hostPage([...this.transcript], { epoch: this.epoch, revision: this.revision }),
        );
      }
      if (command === "chat_resume") {
        this.resumes++;
        return {};
      }
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [];
      return {};
    });
  }

  emitEmpty(): void {
    this.revision += 1;
    this.handler?.({
      payload: hostChatEvent("tab", hostChange(this.revision, { epoch: this.epoch })),
    });
  }

  emit(rows: Array<{ id: string; content: string }>, missedRows: Array<{ id: string; content: string }> = []): void {
    for (const missed of missedRows) {
      this.revision += 1;
      this.transcript = [...this.transcript, hostRow(missed.id, this.nextSeq++, missed.content)];
    }
    const upserts = rows.map((item) => hostRow(item.id, this.nextSeq++, item.content));
    this.revision += 1;
    this.transcript = [...this.transcript, ...upserts];
    this.handler?.({
      payload: hostChatEvent("tab", hostChange(this.revision, { epoch: this.epoch, upserts })),
    });
  }
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function runScenario(): Promise<void> {
  const bridge = await import("../../lib/bridge");
  const { useChatSession } = await import("./useChatSession");
  clearHostChatPictures();
  setEventStreamId("fixture-stream");

  const activeTimers = new Set<unknown>();
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  Object.defineProperty(globalThis, "setTimeout", {
    configurable: true,
    value: (...args: unknown[]) => {
      const id = (realSetTimeout as never as (...a: unknown[]) => unknown)(...args);
      activeTimers.add(id);
      return id;
    },
  });
  Object.defineProperty(globalThis, "clearTimeout", {
    configurable: true,
    value: (id: unknown) => {
      activeTimers.delete(id);
      return (realClearTimeout as never as (handle: unknown) => void)(id);
    },
  });
  Object.defineProperty(globalThis, "setInterval", {
    configurable: true,
    value: (...args: unknown[]) => {
      const id = (realSetInterval as never as (...a: unknown[]) => unknown)(...args);
      activeTimers.add(id);
      return id;
    },
  });
  Object.defineProperty(globalThis, "clearInterval", {
    configurable: true,
    value: (id: unknown) => {
      activeTimers.delete(id);
      return (realClearInterval as never as (handle: unknown) => void)(id);
    },
  });

  const server = new FakeChatServer();
  server.transcript = [hostRow("s-1", 1, "history")];
  server.install(bridge as never);

  let view: NormalizedChatMessage[] = [];
  function Harness() {
    const session = useChatSession({
      tabId: "tab",
      agentSessionId: "sid-1",
      sessionBindingNonce: "nonce-1",
      active: true,
    });
    view = session.allMessages;
    return null;
  }
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root: Root = createRoot(host);
  try {
    await act(async () => {
      root.render(createElement(Harness));
    });
    await flush();
    assert(view.some((m) => m.content === "history"), "snapshot renders");
    const startsAfterAttach = server.starts.length;

    await act(async () => {
      server.emitEmpty();
      server.emit([{ id: "silent-follow", content: "reply after filtered records" }]);
    });
    await flush();
    assert(view[view.length - 1]?.content === "reply after filtered records", "empty revision keeps live rows contiguous");
    assert(server.starts.length === startsAfterAttach, "empty revisions do not request attachment");

    // The client never saw the revision between the committed state and this delta.
    await act(async () => {
      server.emit(
        [{ id: "live-2", content: "newest server row" }],
        [{ id: "missed-1", content: "missed row" }],
      );
    });
    await flush();

    assert(server.resumes === 0, "a proven gap bypasses legacy cursor replay");
    assert(
      server.starts.length === startsAfterAttach + 1,
      `a gap requests exactly one re-attach (got ${server.starts.length - startsAfterAttach})`,
    );
    assert(
      view.some((m) => m.content === "missed row"),
      `gap recovery restores the missed row (${view.map((m) => m.content)})`,
    );
    assert(
      view[view.length - 1]?.content === "newest server row",
      `the newest server row is the last rendered row (${view.map((m) => m.content)})`,
    );
    const startsAfterRecovery = server.starts.length;
    await act(async () => server.emit([{ id: "busy-stream", content: "stream continues before turn end" }]));
    await flush();
    assert(view[view.length - 1]?.content === "stream continues before turn end", "recovery resumes streaming without an idle event");
    assert(server.starts.length === startsAfterRecovery, "the next busy delta does not reattach again");
    assert(activeTimers.size === 0, `recovery left ${activeTimers.size} active timer(s)`);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    clearHostChatPictures();
    setEventStreamId(null);
    bridge.__setInvokeForTest(null);
    bridge.__setListenForTest(null);
    Object.defineProperty(globalThis, "setTimeout", { configurable: true, value: realSetTimeout });
    Object.defineProperty(globalThis, "clearTimeout", { configurable: true, value: realClearTimeout });
    Object.defineProperty(globalThis, "setInterval", { configurable: true, value: realSetInterval });
    Object.defineProperty(globalThis, "clearInterval", { configurable: true, value: realClearInterval });
  }
  console.log("PASS dropped delta converges");
}

async function main(): Promise<void> {
  setupHookDom();
  await runScenario();
  console.log("chat dropped-delta convergence checks passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
