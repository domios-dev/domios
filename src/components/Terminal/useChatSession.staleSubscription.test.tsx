// A subscription that outlives its epoch is released and replaced on the first observed edge — never on a deadline.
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
  statusHandler: ChatHandler | null = null;
  statuses: import("./chatSendStatus").ChatSendStatus[] = [];
  starts: string[] = [];
  stops: string[] = [];
  live = new Set<string>();
  epoch = "epoch-1";
  revision = 1;
  transcript: HostTranscriptRow[] = [];

  install(bridge: {
    __setInvokeForTest: (fn: unknown) => void;
    __setListenForTest: (fn: unknown) => void;
  }): void {
    bridge.__setListenForTest(async (event: string, next: ChatHandler) => {
      if (event === "chat-send-status") {
        this.statusHandler = next;
        return () => { if (this.statusHandler === next) this.statusHandler = null; };
      }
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
        this.live.add(subscriptionId);
        return hostStartPage(
          subscriptionId,
          hostPage([...this.transcript], { epoch: this.epoch, revision: this.revision }),
        );
      }
      if (command === "chat_send_status") return this.statuses;
      if (command === "chat_send_dismissals") return [];
      if (command === "chat_stop") {
        const subscriptionId = String(args.subscriptionId ?? "");
        this.stops.push(subscriptionId);
        this.live.delete(subscriptionId);
      }
      return {};
    });
  }

  emit(rows: HostTranscriptRow[], epoch = this.epoch, revision = this.revision + 1): void {
    if (epoch === this.epoch) this.revision = revision;
    this.handler?.({
      payload: hostChatEvent("tab", hostChange(revision, { epoch, upserts: rows })),
    });
  }

  rebind(epoch: string, transcript: HostTranscriptRow[]): void {
    this.epoch = epoch;
    this.revision = 1;
    this.transcript = transcript;
  }
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function runVariant(held: boolean): Promise<void> {
  const label = `held=${held}`;
  const bridge = await import("../../lib/bridge");
  const { useChatSession } = await import("./useChatSession");
  const { addChatSend, readChatSends, forgetChatSendsInMemory } = await import("./chatSendStore");
  const { deliveryState } = await import("./chatDeliveryModel");
  clearHostChatPictures();
  setEventStreamId("fixture-stream");
  window.localStorage.clear();
  forgetChatSendsInMemory();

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
  server.transcript = [hostRow("s-1", 1, "old session history")];
  server.install(bridge as never);
  if (held) for (const id of ["one", "two"]) addChatSend("tab", { id, correlationId: id, content: id, sentAtMs: 1 });

  let view: NormalizedChatMessage[] = [];
  function Harness({ sid, nonce }: { sid: string | null; nonce: string | null }) {
    const session = useChatSession({
      tabId: "tab",
      agentSessionId: sid,
      sessionBindingNonce: nonce,
      active: true,
    });
    view = session.allMessages;
    return null;
  }
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root: Root = createRoot(host);
  const render = async (sid: string | null, nonce: string | null) => {
    await act(async () => {
      root.render(createElement(Harness, { sid, nonce }));
    });
    await flush();
  };
  try {
    await render("sid-1", "nonce-1");
    const staleSubscription = server.starts[server.starts.length - 1] ?? "";
    assert(view.some((m) => m.content === "old session history"), `${label}: first binding renders`);

    server.rebind("unbound:tab:nonce-2", []);
    await render(null, "nonce-2");
    if (held) {
      server.statuses = ["one", "two"].map((id, sequence) => ({ send_id: id, tab_id: "tab",
        correlationId: id, ledger_id: "ledger", sequence, retained_from: 0,
        state: "failed", error: "launch_ended_before_write" }));
      await act(async () => {
        for (const status of server.statuses) server.statusHandler?.({ payload: status });
      });
      assert(readChatSends("tab").every((send) => deliveryState(send) === "failed"), `${label}: failures apply on their event before fresh readiness`);
    }
    server.rebind("epoch-2", [hostRow("n-1", 1, "new session history")]);
    await render("sid-2", "nonce-2");

    assert(
      server.stops.filter((id) => id === staleSubscription).length === 1,
      `${label}: the superseded subscription is released exactly once (${server.stops.join(",")})`,
    );
    assert(
      view.some((m) => m.content === "new session history"),
      `${label}: the new authority tail renders (${view.map((m) => m.content)})`,
    );

    // The old subscription goes silent, then answers once more for its own dead
    // epoch: that observed mismatch — not a deadline — drives recovery.
    const startsBeforeStaleEvent = server.starts.length;
    await act(async () => {
      server.emit([hostRow("ghost", 2, "row from the dead subscription")], "epoch-1", 2);
    });
    await flush();
    assert(
      !view.some((m) => m.content === "row from the dead subscription"),
      `${label}: a stale-binding row never reaches the transcript`,
    );
    assert(
      server.starts.length === startsBeforeStaleEvent + 1,
      `${label}: stale authority triggers exactly one recovery of the current session`,
    );
    assert(
      view.some((m) => m.content === "new session history"),
      `${label}: recovery re-adopts the current authority tail`,
    );
    await act(async () => server.emit([hostRow("live-answer", 2, "opaque-live-answer")], "epoch-2", 2));
    await flush();
    assert(view.some((message) => message.content === "opaque-live-answer"), `${label}: fresh assistant turn renders live without reload`);
    if (held) assert(view.filter((message) => message.id === "one" || message.id === "two").length === 2, `${label}: both failed rows remain visible`);
    assert(activeTimers.size === 0, `${label}: recovery left ${activeTimers.size} active timer(s)`);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    clearHostChatPictures();
    setEventStreamId(null);
    forgetChatSendsInMemory();
    Object.defineProperty(globalThis, "setTimeout", { configurable: true, value: realSetTimeout });
    Object.defineProperty(globalThis, "clearTimeout", { configurable: true, value: realClearTimeout });
    Object.defineProperty(globalThis, "setInterval", { configurable: true, value: realSetInterval });
    Object.defineProperty(globalThis, "clearInterval", { configurable: true, value: realClearInterval });
  }
  assert(server.live.size === 0, `${label}: unmount leaves no live subscription`);
  console.log(`PASS stale subscription replaced on an observed edge (${label})`);
}

async function main(): Promise<void> {
  setupHookDom();
  for (const held of [false, true]) await runVariant(held);
  console.log("chat stale-subscription checks passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
