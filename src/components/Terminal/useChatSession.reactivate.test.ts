// Reactivation must reattach once and resume deltas without a Terminal/Chat remount.
import type { HostTranscriptRow, NormalizedChatMessage } from "@codeterm/chat-core";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import { setEventStreamId } from "../../lib/eventStreamReady";
import { clearHostChatPictures } from "./hostChatPictures";
import {
  hostChange,
  hostChatEvent,
  hostPage,
  hostRow,
  hostStartChanges,
  hostStartPage,
} from "./hostTranscript.testSupport";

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

interface ServerLog {
  starts: Array<{ subscriptionId: string; knownCut: unknown }>;
  stops: Array<{ subscriptionId: string }>;
  listens: number;
  unlistens: number;
}

let fakeServerSequence = 0;

class FakeChatServer {
  tabId = `tab-${(fakeServerSequence += 1)}`;
  log: ServerLog = { starts: [], stops: [], listens: 0, unlistens: 0 };
  handler: ChatHandler | null = null;
  sessionId = "sid-1";
  epoch = `epoch-${fakeServerSequence}`;
  revision = 1;
  snapshot: HostTranscriptRow[] = [];
  subscribers = new Set<string>();
  startGate: (() => Promise<void>) | null = null;

  install(bridge: {
    __setInvokeForTest: (fn: unknown) => void;
    __setListenForTest: (fn: unknown) => void;
  }): void {
    bridge.__setListenForTest(async (event: string, nextHandler: ChatHandler) => {
      if (event !== `tab-chat-msg-${this.tabId}`) return () => {};
      this.log.listens += 1;
      this.handler = nextHandler;
      return () => {
        this.log.unlistens += 1;
        if (this.handler === nextHandler) this.handler = null;
      };
    });
    bridge.__setInvokeForTest(async (command: string, args: Record<string, unknown> = {}) => {
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [];
      if (command === "chat_start") {
        const subscriptionId = String(args.subscriptionId ?? "");
        const knownCut = args.knownCut as { epoch: string; revision: number } | undefined;
        this.log.starts.push({ subscriptionId, knownCut });
        const reply = knownCut && knownCut.epoch === this.epoch && knownCut.revision === this.revision
          ? hostStartChanges(subscriptionId, this.epoch, this.revision, [])
          : hostStartPage(
              subscriptionId,
              hostPage([...this.snapshot], { epoch: this.epoch, revision: this.revision }),
            );
        if (this.startGate) await this.startGate();
        this.subscribers.add(subscriptionId);
        return reply;
      }
      if (command === "chat_stop") {
        const subscriptionId = String(args.subscriptionId ?? "");
        this.log.stops.push({ subscriptionId });
        this.subscribers.delete(subscriptionId);
        return {};
      }
      return {};
    });
  }

  emit(messages: HostTranscriptRow[], epoch = this.epoch, revision = this.revision + 1): void {
    if (epoch === this.epoch) this.revision = revision;
    act(() => {
      this.handler?.({
        payload: hostChatEvent(this.tabId, hostChange(revision, { epoch, upserts: messages })),
      });
    });
  }

  tailing(): boolean {
    return this.subscribers.size > 0;
  }
}

function msg(id: string, seq: number, content: string, ts: string, type: HostTranscriptRow["type"] = "assistant"): HostTranscriptRow {
  return hostRow(id, seq, content, { timestamp: ts, type });
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

interface Mounted {
  root: Root;
  render: (sessionId: string | null, active: boolean) => Promise<void>;
  messages: () => NormalizedChatMessage[];
}

async function main(): Promise<void> {
  setupHookDom();
  setEventStreamId("fixture-stream");
  clearHostChatPictures();
  const chatSendStore = await import("./chatSendStore");
  const { MemoryChatSendRepository } = await import("./chatSendRepository.testSupport");
  chatSendStore.__setChatSendRepositoryForTest(new MemoryChatSendRepository());
  const bridge = await import("../../lib/bridge");
  const { useChatSession } = await import("./useChatSession");

  async function mount(server: FakeChatServer, retainAttachment = false): Promise<Mounted> {
    server.install(bridge as never);
    let view: NormalizedChatMessage[] = [];
    function Harness({ sid, active }: { sid: string | null; active: boolean }) {
      const session = useChatSession({
        tabId: server.tabId,
        agentSessionId: sid,
        sessionBindingNonce: "nonce-1",
        active,
        retainAttachment,
      });
      view = session.allMessages;
      return null;
    }
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const render = async (sid: string | null, active: boolean) => {
      await act(async () => {
        root.render(createElement(Harness, { sid, active }));
      });
      await flush();
    };
    await render(server.sessionId, true);
    return {
      root,
      render,
      messages: () => view,
    };
  }

  try {
    // --- 0. retained hidden chat keeps listener/subscription and catches up on revisit ---
    {
      const server = new FakeChatServer();
      server.snapshot = [msg("retained", 1, "retained", "1")];
      let app = await mount(server, true);
      const handler = server.handler;
      const subscription = [...server.subscribers][0];
      await app.render(server.sessionId, false);
      assert(server.handler === handler, "retained hidden chat keeps the listener");
      assert(server.subscribers.has(subscription), "retained hidden chat keeps the subscription");
      server.emit([msg("hidden-live", 2, "hidden-live", "2")]);
      await flush();
      await app.render(server.sessionId, true);
      assert(
        server.log.starts.filter(call => call.knownCut == null).length === 1,
        "retained revisit catches up with knownCut instead of a full replacement page",
      );
      assert(app.messages().some(row => row.id === "hidden-live"), "hidden deltas remain visible on revisit");
      await act(async () => app.root.unmount());
      assert(!server.tailing(), "eviction releases the retained attachment");
      server.snapshot = [msg("retained", 1, "retained", "1"), msg("hidden-live", 2, "hidden-live", "2")];
      const beforeRemount = server.log.starts.length;
      app = await mount(server, true);
      assert(server.log.starts.length === beforeRemount + 1 && server.tailing(), "evicted chat attaches on remount");
      server.emit([msg("after-remount", 3, "after-remount", "3")]);
      await flush();
      assert(app.messages().filter(row => row.id === "after-remount").length === 1, "remounted chat receives its own live rows once");
      await act(async () => app.root.unmount());
      clearHostChatPictures();
    }

    // --- 1. plain leave/return: exactly one reattach, live deltas resume ---
    {
      const server = new FakeChatServer();
      server.snapshot = [msg("m1", 1, "first", "1")];
      const app = await mount(server);
      assert(server.log.starts.length === 1, "initial activation starts once");
      server.emit([msg("m2", 2, "live-1", "2")]);
      await flush();
      assert(app.messages().some((m) => m.content === "live-1"), "live delta lands while active");
      server.emit([msg("stale", 3, "stale-cache-only", "3")]);
      await flush();
      assert(app.messages().some((m) => m.content === "stale-cache-only"), "stale fixture entered the prior visit");

      await app.render(server.sessionId, false);
      assert(!server.tailing(), "hidden tab must not keep a subscription (no background tail)");
      assert(server.handler === null, "hidden tab detaches its event listener");

      server.revision += 1;
      server.snapshot = [msg("m1", 1, "first", "1"), msg("m2", 2, "live-1", "2"), msg("m3", 3, "while-hidden", "3")];
      await app.render(server.sessionId, true);
      assert(Number(server.log.starts.length) === 2, `return reattaches exactly once (starts=${server.log.starts.length})`);
      assert(
        app.messages().some((m) => m.content === "while-hidden"),
        "accumulated rows render immediately from the reattach page",
      );
      assert(
        !app.messages().some((m) => m.content === "stale-cache-only"),
        "reattach page replaces stale cached rows",
      );
      server.emit([msg("m4", 4, "live-2", "4")]);
      await flush();
      assert(
        app.messages().some((m) => m.content === "live-2"),
        "live deltas resume after returning to the tab (no view toggle needed)",
      );
      await act(async () => app.root.unmount());
      assert(!server.tailing(), "unmount releases the subscription");
      clearHostChatPictures();
    }

    // --- 2. delta arrives between listener attach and chat_start resolution ---
    {
      const server = new FakeChatServer();
      server.snapshot = [msg("m1", 1, "first", "1")];
      const app = await mount(server);
      await app.render(server.sessionId, false);

      let releaseStart: (() => void) | null = null;
      server.startGate = () =>
        new Promise<void>((resolve) => {
          releaseStart = resolve;
        });
      server.revision = 2;
      server.snapshot = [msg("m1", 1, "first", "1"), msg("m2", 2, "while-hidden", "2")];
      await app.render(server.sessionId, true);
      assert(server.handler !== null, "harness: reattach listener registered before the racing delta");
      assert(server.log.starts.length >= 2, "harness: reattach chat_start already issued");
      // Live delta at revision 3 races ahead of the revision 2 chat_start response.
      await act(async () => {
        server.emit([msg("m3", 3, "early-live", "3")], server.epoch, 3);
      });
      await act(async () => {
        releaseStart?.();
        server.startGate = null;
      });
      await flush();
      assert(
        app.messages().some((m) => m.content === "early-live"),
        "a delta racing ahead of the reattach snapshot is not dropped",
      );
      assert(
        app.messages().some((m) => m.content === "while-hidden"),
        "the reattach snapshot still lands after the racing delta",
      );
      await act(async () => app.root.unmount());
      clearHostChatPictures();
    }

    // --- 3. leave while chat_start is in flight; stale result must not leak a subscription ---
    {
      const server = new FakeChatServer();
      server.snapshot = [msg("m1", 1, "first", "1")];
      const app = await mount(server);
      await app.render(server.sessionId, false);

      const gate: { release: (() => void) | null } = { release: null };
      server.startGate = () =>
        new Promise<void>((resolve) => {
          gate.release = resolve;
        });
      await act(async () => {
        const p = app.render(server.sessionId, true);
        await Promise.resolve();
        await p;
      });
      await app.render(server.sessionId, false);
      gate.release?.();
      server.startGate = null;
      await flush();
      assert(
        !server.tailing(),
        `a chat_start resolving after deactivation must be stopped server-side (subs=${[...server.subscribers]})`,
      );

      server.revision += 1;
      server.snapshot = [msg("m1", 1, "first", "1"), msg("m2", 2, "late", "2")];
      await app.render(server.sessionId, true);
      server.emit([msg("m3", 3, "live-after", "3")]);
      await flush();
      assert(
        app.messages().some((m) => m.content === "live-after"),
        "live deltas resume after an interrupted reattach cycle",
      );
      await act(async () => app.root.unmount());
      clearHostChatPictures();
    }

    // --- 4. session rotates while hidden: return binds the NEW session's stream ---
    {
      const server = new FakeChatServer();
      server.snapshot = [msg("m1", 1, "old-history", "1")];
      const app = await mount(server);
      await app.render(server.sessionId, false);

      server.sessionId = "sid-2";
      server.epoch = `${server.epoch}-rotated`;
      server.revision = 1;
      server.snapshot = [msg("n1", 1, "new-history", "5")];
      await app.render("sid-2", true);
      assert(
        app.messages().some((m) => m.content === "new-history"),
        "return after rotation renders the new session snapshot",
      );
      server.emit([msg("n2", 2, "new-live", "6")]);
      await flush();
      assert(
        app.messages().some((m) => m.content === "new-live"),
        "live deltas from the rotated session are adopted after return",
      );
      await act(async () => app.root.unmount());
      clearHostChatPictures();
    }

    // --- 5. reattach + live/send keeps genuinely repeated authored content without duplicates ---
    {
      const server = new FakeChatServer();
      server.snapshot = [
        msg("u-0", 0, "continue", "1", "user"),
        msg("u-1", 1, "continue", "2", "user"),
        msg("a-2", 2, "on it", "3"),
      ];
      const app = await mount(server);
      server.emit([msg("a-3", 3, "live answer", "4")]);
      await flush();
      await app.render(server.sessionId, false);

      server.snapshot = [
        msg("u-0", 0, "continue", "1", "user"),
        msg("u-1", 1, "continue", "2", "user"),
        msg("a-2", 2, "on it", "3"),
        msg("a-3", 3, "live answer", "4"),
      ];
      await app.render(server.sessionId, true);
      const projected = app.messages().map((message) => message.content);
      assert(
        projected.join(",") === "continue,continue,on it,live answer",
        `reattachment projects each row once and keeps real repeats (${projected})`,
      );

      // A new send of identical text is a real new row, not a duplicate to drop.
      server.emit([msg("u-4", 4, "continue", "5", "user")]);
      await flush();
      assert(
        app.messages().map((message) => message.content).join(",")
          === "continue,continue,on it,live answer,continue",
        "a genuinely repeated send is adopted after the committed turn",
      );
      await act(async () => app.root.unmount());
      clearHostChatPictures();
    }

    // --- 6. disjoint forward jump + buffered live event flush order while attaching ---
    {
      const tabId = `items-race-${(fakeServerSequence += 1)}`;
      let handler: ChatHandler | null = null;
      let startCall = 0;
      let releaseSecondStart!: () => void;
      const secondStartGate = new Promise<void>((resolve) => {
        releaseSecondStart = resolve;
      });
      (bridge as unknown as { __setListenForTest: (fn: unknown) => void }).__setListenForTest(
        async (event: string, nextHandler: ChatHandler) => {
          if (event !== `tab-chat-msg-${tabId}`) return () => {};
          handler = nextHandler;
          return () => {
            if (handler === nextHandler) handler = null;
          };
        },
      );
      (bridge as unknown as { __setInvokeForTest: (fn: unknown) => void }).__setInvokeForTest(
        async (command: string, args: Record<string, unknown> = {}) => {
          if (command === "chat_send_status" || command === "chat_send_dismissals") return [];
          if (command === "chat_start") {
            startCall += 1;
            if (startCall === 1) {
              return hostStartPage(args.subscriptionId, hostPage(
                [msg("old-0", 0, "old-0", "1"), msg("old-199", 199, "old-199", "2")],
                { epoch: "epoch-items", revision: 1, start: 0, end: 200, older: "complete" },
              ));
            }
            await secondStartGate;
            return hostStartPage(args.subscriptionId, hostPage(
              [msg("tail-1800", 1800, "tail-1800", "1800"), msg("tail-1999", 1999, "tail-1999", "1999")],
              { epoch: "epoch-items", revision: 2, start: 1800, end: 2000, older: "available" },
            ));
          }
          return {};
        },
      );

      let messagesView: NormalizedChatMessage[] = [];
      let canBackfillOlder = false;
      function ItemsHarness({ active }: { active: boolean }) {
        const session = useChatSession({
          tabId,
          agentSessionId: "sid-items",
          sessionBindingNonce: "nonce-items",
          active,
        });
        messagesView = session.allMessages;
        canBackfillOlder = session.canBackfillOlder;
        return null;
      }
      const host = document.createElement("div");
      document.body.appendChild(host);
      const root = createRoot(host);
      await act(async () => { root.render(createElement(ItemsHarness, { active: true })); });
      await flush();
      assert(messagesView.map((m) => m.id).join(",") === "old-0,old-199", "initial items window loaded");

      await act(async () => { root.render(createElement(ItemsHarness, { active: false })); });
      await flush();
      await act(async () => { root.render(createElement(ItemsHarness, { active: true })); });
      await flush();
      assert(startCall === 2, "reactivation starts second items snapshot");

      // Emit a racing live change while attaching before the disjoint page resolves.
      act(() => {
        handler?.({
          payload: hostChatEvent(tabId, hostChange(3, {
            epoch: "epoch-items",
            upserts: [msg("live-2000", 2000, "live-2000", "2000")],
          })),
        });
      });

      releaseSecondStart();
      await flush();
      const ids = messagesView.map((m) => m.id);
      assert(!ids.includes("old-0") && !ids.includes("old-199"), `stale pre-gap items dropped (${ids.join(",")})`);
      assert(ids.includes("tail-1800") && ids.includes("tail-1999"), `tail snapshot items kept (${ids.join(",")})`);
      assert(ids.includes("live-2000"), `racing live item buffered during attach survives disjoint jump (${ids.join(",")})`);
      assert(
        ids.indexOf("tail-1999") < ids.indexOf("live-2000"),
        `buffered live item flushes after the disjoint snapshot (${ids.join(",")})`,
      );
      assert(canBackfillOlder, "disjoint tail page keeps older history available");

      await act(async () => root.unmount());
      host.remove();
    }

    console.log("chat reactivation lifecycle checks passed");
  } finally {
    clearHostChatPictures();
    setEventStreamId(null);
    chatSendStore.__setChatSendRepositoryForTest(null);
    (bridge as unknown as { __setInvokeForTest: (fn: unknown) => void }).__setInvokeForTest(null);
    (bridge as unknown as { __setListenForTest: (fn: unknown) => void }).__setListenForTest(null);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
