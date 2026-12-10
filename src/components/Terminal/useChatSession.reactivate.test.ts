// Reactivation must reattach once and resume deltas without a Terminal/Chat remount.
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";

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
  starts: Array<{ subscriptionId: string }>;
  stops: Array<{ subscriptionId: string }>;
  listens: number;
  unlistens: number;
}

let fakeServerSequence = 0;

/** Minimal fake of the daemon seam: registry semantics for one tab. */
class FakeChatServer {
  /** Distinct per instance: the projection cache is keyed by tab+session and
   *  must not leak one scenario's committed byte range into the next. */
  tabId = `tab-${(fakeServerSequence += 1)}`;
  log: ServerLog = { starts: [], stops: [], listens: 0, unlistens: 0 };
  handler: ChatHandler | null = null;
  sessionId = "sid-1";
  snapshot: NormalizedChatMessage[] = [];
  /** Byte range of the parsed snapshot window; live deltas extend it. */
  snapshotStart = 0;
  offset = 100;
  subscribers = new Set<string>();
  startGate: (() => Promise<void>) | null = null;

  install(bridge: {
    __setInvokeForTest: (fn: unknown) => void;
    __setListenForTest: (fn: unknown) => void;
  }): void {
    bridge.__setListenForTest(async (_event: string, nextHandler: ChatHandler) => {
      this.log.listens += 1;
      this.handler = nextHandler;
      return () => {
        this.log.unlistens += 1;
        if (this.handler === nextHandler) this.handler = null;
      };
    });
    bridge.__setInvokeForTest(async (command: string, args: Record<string, unknown>) => {
      if (command === "chat_start") {
        const subscriptionId = String(args.subscriptionId ?? "");
        this.log.starts.push({ subscriptionId });
        // The window is parsed before the response travels, exactly like the
        // daemon: a delta racing the reply lands beyond this range.
        const parsed = {
          text: "",
          start_offset: this.snapshotStart,
          offset: this.offset,
          cursor: JSON.stringify({ kind: "bytes", incarnation: this.tabId, offset: this.offset }),
          pending: false,
          messages: [...this.snapshot],
          source_session_id: this.sessionId,
          session_binding_nonce: "nonce-1",
          subscription_id: subscriptionId,
        };
        if (this.startGate) await this.startGate();
        this.subscribers.add(subscriptionId);
        return parsed;
      }
      if (command === "chat_stop") {
        const subscriptionId = String(args.subscriptionId ?? "");
        this.log.stops.push({ subscriptionId });
        this.subscribers.delete(subscriptionId);
        return {};
      }
      if (command === "chat_resume") return { kind: "resumed", deltas: [], caught_up: true };
      return {};
    });
  }

  /** Emit a live delta exactly like the daemon sink: tab event with authority
   *  stamp and the exact byte range the tailer consumed. */
  emit(
    messages: NormalizedChatMessage[],
    sourceSessionId: string | null = this.sessionId,
    span = 20,
  ): void {
    const start = this.offset;
    this.offset = start + span;
    act(() => {
      this.handler?.({
        payload: {
          tab_id: this.tabId,
          messages,
          start_offset: start,
          offset: this.offset,
          cursor: JSON.stringify({ kind: "bytes", incarnation: this.tabId, offset: this.offset }),
          source_session_id: sourceSessionId,
          session_binding_nonce: "nonce-1",
        },
      });
    });
  }

  tailing(): boolean {
    return this.subscribers.size > 0;
  }
}

function msg(id: string, content: string, ts: string): NormalizedChatMessage {
  return { id, type: "assistant", content, timestamp: ts };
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
  addOptimistic: (content: string) => string;
}

async function main(): Promise<void> {
  setupHookDom();
  const chatSendStore = await import("./chatSendStore");
  const { MemoryChatSendRepository } = await import("./chatSendRepository.testSupport");
  chatSendStore.__setChatSendRepositoryForTest(new MemoryChatSendRepository());
  const bridge = await import("../../lib/bridge");
  const { useChatSession } = await import("./useChatSession");

  async function mount(server: FakeChatServer, retainAttachment = false): Promise<Mounted> {
    server.install(bridge as never);
    let view: NormalizedChatMessage[] = [];
    let addOptimistic: ((content: string) => string) | null = null;
    function Harness({ sid, active }: { sid: string | null; active: boolean }) {
      const session = useChatSession({
        tabId: server.tabId,
        agentSessionId: sid,
        sessionBindingNonce: "nonce-1",
        active,
        retainAttachment,
      });
      view = session.allMessages;
      addOptimistic = session.addOptimistic;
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
      addOptimistic: (content: string) => {
        if (!addOptimistic) throw new Error("hook not rendered");
        return addOptimistic(content);
      },
    };
  }

  {
    const server = new FakeChatServer();
    server.snapshot = [msg("retained", "retained", "1")];
    let app = await mount(server, true);
    const handler = server.handler;
    const subscription = [...server.subscribers][0];
    await app.render(server.sessionId, false);
    assert(server.handler === handler, "retained hidden chat keeps the listener");
    assert(server.subscribers.has(subscription), "retained hidden chat keeps the subscription");
    server.emit([msg("hidden-live", "hidden-live", "2")]);
    await flush();
    await app.render(server.sessionId, true);
    assert(server.log.starts.length === 1, "retained revisit requests no snapshot");
    assert(app.messages().some(row => row.id === "hidden-live"), "hidden deltas remain visible on revisit");
    await act(async () => app.root.unmount());
    assert(!server.tailing(), "eviction releases the retained attachment");
    app = await mount(server, true);
    assert(Number(server.log.starts.length) === 2, "evicted chat attaches on remount");
    await app.render(server.sessionId, false);
    server.sessionId = "retained-rotated";
    server.snapshot = [msg("rotated", "rotated", "3")];
    await app.render(server.sessionId, false);
    assert(Number(server.log.starts.length) === 3, "hidden authority change attaches once");
    assert(app.messages().some(row => row.id === "rotated"), "hidden authority change adopts its own snapshot");
    await act(async () => app.root.unmount());
  }

  // --- 1. plain leave/return: exactly one reattach, live deltas resume ---
  {
    const server = new FakeChatServer();
    server.snapshot = [msg("m1", "first", "1")];
    const app = await mount(server);
    const initialStarts: number = server.log.starts.length;
    assert(initialStarts === 1, "initial activation starts once");
    server.emit([msg("m2", "live-1", "2")]);
    await flush();
    assert(app.messages().some((m) => m.content === "live-1"), "live delta lands while active");
    server.emit([msg("stale", "stale-cache-only", "3")]);
    await flush();
    assert(app.messages().some((m) => m.content === "stale-cache-only"), "stale fixture entered the prior epoch");

    await app.render(server.sessionId, false);
    assert(!server.tailing(), "hidden tab must not keep a subscription (no background tail)");
    assert(server.handler === null, "hidden tab detaches its event listener");

    server.snapshot = [msg("m1", "first", "1"), msg("m2", "live-1", "2"), msg("m3", "while-hidden", "3")];
    await app.render(server.sessionId, true);
    const startsAfterReturn: number = server.log.starts.length;
    assert(startsAfterReturn === 2, `return reattaches exactly once (starts=${startsAfterReturn})`);
    assert(
      app.messages().some((m) => m.content === "while-hidden"),
      "accumulated deltas render immediately from the reattach snapshot",
    );
    assert(
      !app.messages().some((m) => m.content === "stale-cache-only"),
      "reattach snapshot replaces the prior epoch instead of preserving stale cached tail",
    );
    server.emit([msg("m4", "live-2", "4")]);
    await flush();
    assert(
      app.messages().some((m) => m.content === "live-2"),
      "live deltas resume after returning to the tab (no view toggle needed)",
    );
    await act(async () => app.root.unmount());
    assert(!server.tailing(), "unmount releases the subscription");
  }

  // --- 2. delta arrives between listener attach and chat_start resolution ---
  {
    const server = new FakeChatServer();
    server.snapshot = [msg("m1", "first", "1")];
    const app = await mount(server);
    await app.render(server.sessionId, false);

    let releaseStart: (() => void) | null = null;
    server.startGate = () =>
      new Promise<void>((resolve) => {
        releaseStart = resolve;
      });
    server.snapshot = [msg("m1", "first", "1"), msg("m2", "while-hidden", "2")];
    // Reactivation completes its render with chat_start still hanging at the gate.
    await app.render(server.sessionId, true);
    assert(server.handler !== null, "harness: reattach listener registered before the racing delta");
    assert(server.log.starts.length >= 2, "harness: reattach chat_start already issued");
    // Live delta races ahead of the chat_start response.
    await act(async () => {
      server.emit([msg("m3", "early-live", "3")]);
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
  }

  // --- 3. leave while chat_start is in flight; stale result must not leak a subscription ---
  {
    const server = new FakeChatServer();
    server.snapshot = [msg("m1", "first", "1")];
    const app = await mount(server);
    await app.render(server.sessionId, false);

    const gate: { release: (() => void) | null } = { release: null };
    server.startGate = () =>
      new Promise<void>((resolve) => {
        gate.release = resolve;
      });
    // Return, then leave again before chat_start resolves.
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

    // Final return still works.
    server.snapshot = [msg("m1", "first", "1"), msg("m2", "late", "2")];
    await app.render(server.sessionId, true);
    server.emit([msg("m3", "live-after", "3")]);
    await flush();
    assert(
      app.messages().some((m) => m.content === "live-after"),
      "live deltas resume after an interrupted reattach cycle",
    );
    await act(async () => app.root.unmount());
  }

  // --- 4. session rotates while hidden: return binds the NEW session's stream ---
  {
    const server = new FakeChatServer();
    server.snapshot = [msg("m1", "old-history", "1")];
    const app = await mount(server);
    await app.render(server.sessionId, false);

    server.sessionId = "sid-2";
    server.snapshot = [msg("n1", "new-history", "5")];
    await app.render("sid-2", true);
    assert(
      app.messages().some((m) => m.content === "new-history"),
      "return after rotation renders the new session snapshot",
    );
    server.emit([msg("n2", "new-live", "6")], "sid-2");
    await flush();
    assert(
      app.messages().some((m) => m.content === "new-live"),
      "live deltas from the rotated session are adopted after return",
    );
    await act(async () => app.root.unmount());
  }

  // --- 5. an advanced bounded window with reused window-local seq keeps the
  // prior completed turn and adopts the new tail instead of replacing rows ---
  {
    const server = new FakeChatServer();
    server.snapshotStart = 1_000;
    server.offset = 1_400;
    server.snapshot = [
      { ...msg("0-0", "older question", "1"), timestamp: undefined, seq: 0 },
      { ...msg("1-0", "prior answer", "2"), timestamp: undefined, seq: 1 },
    ];
    const app = await mount(server);
    await app.render(server.sessionId, false);

    // The source window advanced: same session, new start offset, and the
    // parser restarted its window-local ids and seq from zero.
    server.snapshotStart = 1_200;
    server.offset = 1_800;
    server.snapshot = [
      { ...msg("0-0", "prior answer", "3"), timestamp: undefined, seq: 0 },
      { ...msg("1-0", "new tool run", "4"), timestamp: undefined, seq: 1 },
    ];
    await app.render(server.sessionId, true);
    assert(
      app.messages().map((message) => message.content).join(",") === "prior answer,new tool run",
      `advanced window keeps the prior turn and appends the tail (${app.messages().map((m) => m.content)})`,
    );
    await act(async () => app.root.unmount());
  }

  // --- 6. reattach + live/send race cannot project a duplicate row, and does
  // not collapse genuinely repeated authored content ---
  {
    const server = new FakeChatServer();
    server.snapshotStart = 0;
    server.offset = 300;
    server.snapshot = [
      { ...msg("0-0", "continue", "1"), type: "user", timestamp: undefined, seq: 0 },
      { ...msg("1-0", "continue", "2"), type: "user", timestamp: undefined, seq: 1 },
      { ...msg("2-0", "on it", "3"), timestamp: undefined, seq: 2 },
    ];
    const app = await mount(server);
    server.emit([{ ...msg("300-0", "live answer", "4"), timestamp: undefined, seq: 0 }]);
    await flush();
    await app.render(server.sessionId, false);

    // Reattach: the transport mints new ids for the same bytes and reuses seq.
    server.snapshot = [
      { ...msg("a-0", "continue", "1"), type: "user", timestamp: undefined, seq: 0 },
      { ...msg("a-1", "continue", "2"), type: "user", timestamp: undefined, seq: 1 },
      { ...msg("a-2", "on it", "3"), timestamp: undefined, seq: 2 },
      { ...msg("a-3", "live answer", "4"), timestamp: undefined, seq: 3 },
    ];
    await app.render(server.sessionId, true);
    const projected = app.messages().map((message) => message.content);
    assert(
      projected.join(",") === "continue,continue,on it,live answer",
      `reattachment projects each row once and keeps real repeats (${projected})`,
    );

    // A new send of identical text is a real new row, not a duplicate to drop.
    server.emit([{ ...msg("320-0", "continue", "5"), type: "user", timestamp: undefined, seq: 0 }]);
    await flush();
    assert(
      app.messages().map((message) => message.content).join(",")
        === "continue,continue,on it,live answer,continue",
      "a genuinely repeated send is adopted after the committed turn",
    );
    await act(async () => app.root.unmount());
  }

  // Committed input uses its provider timestamp through reactivation and remount.
  {
    const realNow = Date.now;
    const clock = 1_800_000_000_000;
    Date.now = () => clock;
    try {
      const row = (
        base: number,
        id: string,
        type: NormalizedChatMessage["type"],
        content: string,
        offset: number,
        extra: Partial<NormalizedChatMessage> = {},
      ): NormalizedChatMessage => ({ id, type, content, timestamp: String(base + offset), ...extra });
      const before = Date.now();
      const history = [
        row(before, "h-0", "user", "build it", -60_000),
        row(before, "h-1", "assistant", "starting", -50_000),
      ];
      const beforeSend = [
        row(before, "l-0", "assistant", "reading config", -40_000),
        row(before, "l-1", "tool_call", "Read config.json", -30_000),
        row(before, "l-2", "tool_result", "config ok", -20_000),
      ];
      const expected = [
        "build it",
        "starting",
        "reading config",
        "Read config.json",
        "config ok",
        "also check the logs",
        "running the build",
        "Bash build.sh",
        "build ok",
        "logs are clean",
      ].join("|");
      const contents = (rows: NormalizedChatMessage[]) => rows.map((message) => message.content).join("|");

      const server = new FakeChatServer();
      server.snapshot = history;
      const app = await mount(server);
      server.emit(beforeSend);
      await flush();
      let optimisticId = "";
      const sentAt = Date.now();
      await act(async () => {
        optimisticId = app.addOptimistic("also check the logs");
      });
      const afterSend = [
        row(sentAt, "l-3", "assistant", "running the build", 30_000),
        row(sentAt, "l-4", "tool_call", "Bash build.sh", 40_000),
      ];
      const consumedTurn = [
        row(sentAt, "c-0", "tool_result", "build ok", 50_000),
        row(sentAt, "c-1", "user", "also check the logs", 0, { timelineMarker: { kind: "queued" } }),
        row(sentAt, "c-2", "assistant", "logs are clean", 60_000),
      ];
      server.emit(afterSend);
      await flush();
      assert(
        contents(app.messages()) === [...history, ...beforeSend].map((message) => message.content).concat("also check the logs", ...afterSend.map(message => message.content)).join("|"),
        `a pending mid-turn send precedes later output (${contents(app.messages())})`,
      );

      await app.render(server.sessionId, false);
      server.snapshot = [...history, ...beforeSend, ...afterSend];
      await app.render(server.sessionId, true);
      const snapshotIds = app.messages().filter((message) => message.id !== optimisticId).map((message) => message.id);
      server.emit(consumedTurn);
      await flush();
      const reactivated = app.messages().map((message) => ({ ...message }));
      assert(server.log.starts.length === 2, `leave/return reattaches once without a remount (starts=${server.log.starts.length})`);
      assert(
        contents(reactivated) === expected,
        `re-activation projects committed timestamps (${contents(reactivated)})`,
      );
      assert(!reactivated.some((message) => message.id === optimisticId), "the echo reconciles the pre-leave optimistic row");
      assert(
        new Set(reactivated.map((message) => message.id)).size === reactivated.length,
        "every re-activated row keeps a unique identity",
      );
      assert(
        snapshotIds.every((id) => reactivated.some((message) => message.id === id)),
        "rows hydrated on return keep their identity when the echo commits",
      );
      await act(async () => app.root.unmount());

      const freshServer = new FakeChatServer();
      freshServer.offset = server.offset;
      freshServer.snapshot = [...history, ...beforeSend, ...afterSend, ...consumedTurn];
      const fresh = await mount(freshServer);
      const freshRows = fresh.messages();
      assert(contents(freshRows) === expected, `a fresh mount projects the same order (${contents(freshRows)})`);
      reactivated.forEach((message, index) => {
        if (!snapshotIds.includes(message.id)) return;
        assert(freshRows[index]?.id === message.id, `fresh and re-activated rows share snapshot identity at ${index}`);
      });
      await act(async () => fresh.root.unmount());
    } finally {
      Date.now = realNow;
    }
  }

  // Late echoes replace pending sends at their source positions through remount and restart.
  {
    const { forgetChatSendsInMemory, ensureChatSendTabHydrated } = chatSendStore;
    const realNow = Date.now;
    const base = 1_800_000_000_000;
    let clock = base;
    Date.now = () => clock;
    try {
      const row = (
        id: string,
        type: NormalizedChatMessage["type"],
        content: string,
        offset: number,
        extra: Partial<NormalizedChatMessage> = {},
      ): NormalizedChatMessage => ({ id, type, content, timestamp: String(base + offset), ...extra });
      const queued = { timelineMarker: { kind: "queued" as const } };
      const history = [row("h-0", "user", "ship it", 0), row("h-1", "assistant", "on it", 1_000)];
      const turnA = [row("t-0", "tool_call", "Bash build", 2_000)];
      const turnB = [row("t-1", "tool_result", "build ok", 6_000), row("t-2", "assistant", "linting", 7_000)];
      const turnC = [row("t-3", "tool_call", "Bash lint", 9_000)];
      const lateTail = [row("t-4", "tool_result", "lint ok", 12_000)];
      const echoes = [
        row("e-0", "user", "also run tests", 3_050, queued),
        row("e-1", "user", "then bump version", 8_050, queued),
        row("e-2", "user", "and tag it", 10_050, queued),
      ];
      const finalReply = [row("t-5", "assistant", "all done", 13_000)];
      const expected = [
        "ship it", "on it", "Bash build", "also run tests", "build ok", "linting",
        "then bump version", "Bash lint", "and tag it", "lint ok", "all done",
      ];
      const beforeEchoes = [
        "ship it", "on it", "Bash build", "also run tests", "build ok", "linting",
        "then bump version", "Bash lint", "and tag it",
      ].join("|");
      const contents = (rows: NormalizedChatMessage[]) => rows.map((message) => message.content).join("|");
      const shape = (rows: NormalizedChatMessage[]) => JSON.stringify(rows.map(({ id, type, content }) => ({ id, type, content })));

      const server = new FakeChatServer();
      server.snapshot = history;
      let app = await mount(server);
      server.emit(turnA);
      await flush();
      clock = base + 3_000;
      await act(async () => {
        app.addOptimistic("also run tests");
      });
      server.emit(turnB);
      await flush();
      clock = base + 8_000;
      await act(async () => {
        app.addOptimistic("then bump version");
      });
      server.emit(turnC);
      await flush();
      clock = base + 10_000;
      await act(async () => {
        app.addOptimistic("and tag it");
      });
      await flush();
      assert(contents(app.messages()) === beforeEchoes, `pending sends flow in admission order (${contents(app.messages())})`);

      await app.render(server.sessionId, false);
      server.snapshot = [...history, ...turnA, ...turnB, ...turnC];
      await app.render(server.sessionId, true);
      assert(contents(app.messages()) === beforeEchoes, `away/back keeps pending sends in place (${contents(app.messages())})`);

      await act(async () => app.root.unmount());
      app = await mount(server);
      const committedPlaces = app.messages().filter((message) => !message.id.startsWith("opt-")).map((message) => message.content);
      assert(contents(app.messages()) === beforeEchoes, `a remount keeps pending sends in place (${contents(app.messages())})`);

      server.emit([...lateTail, ...echoes, ...finalReply]);
      await flush();
      const echoed = app.messages();
      assert(contents(echoed) === expected.join("|"), `late echoes keep send order (${contents(echoed)})`);
      assert(
        echoed.filter(message => committedPlaces.includes(message.content)).map(message => message.content).join("|") === committedPlaces.join("|"),
        "late echoes preserve the order of every prior committed row",
      );
      assert(echoed.filter((message) => message.type === "user").length === 4, "late echoes never duplicate a send");
      assert(new Set(echoed.map((message) => message.id)).size === echoed.length, "every echoed row keeps a unique identity");

      server.snapshot = [...history, ...turnA, ...turnB, ...turnC, ...lateTail, ...echoes, ...finalReply];
      await act(async () => app.root.unmount());
      app = await mount(server);
      const remounted = shape(app.messages());
      assert(contents(app.messages()) === expected.join("|"), `a remount hydrates the same order (${contents(app.messages())})`);

      await act(async () => app.root.unmount());
      forgetChatSendsInMemory();
      await ensureChatSendTabHydrated(server.tabId);
      app = await mount(server);
      assert(shape(app.messages()) === remounted, "a restart hydrates byte-for-byte identical rows and identities");
      await act(async () => app.root.unmount());
    } finally {
      Date.now = realNow;
    }
  }

  {
    // Lock items-mode disjoint forward jump + buffered live event flush order while attaching.
    const { readTranscriptWindow, transcriptWindowKey } = await import("./transcriptStore");
    const { transcriptBackfillCursor } = await import("@codeterm/chat-core");
    const tabId = `items-race-${(fakeServerSequence += 1)}`;
    let handler: ChatHandler | null = null;
    let startCall = 0;
    let releaseSecondStart!: () => void;
    const secondStartGate = new Promise<void>((resolve) => {
      releaseSecondStart = resolve;
    });
    const observedFollowTails: Array<unknown> = [];
    (bridge as unknown as {
      __setListenForTest: (fn: unknown) => void;
      __setInvokeForTest: (fn: unknown) => void;
    }).__setListenForTest(async (_event: string, nextHandler: ChatHandler) => {
      handler = nextHandler;
      return () => {
        if (handler === nextHandler) handler = null;
      };
    });
    (bridge as unknown as {
      __setInvokeForTest: (fn: unknown) => void;
    }).__setInvokeForTest(async (command: string, args: Record<string, unknown>) => {
      if (command === "chat_start") {
        startCall += 1;
        observedFollowTails.push(args.followTail);
        if (startCall === 1) {
          return {
            text: "",
            offset_kind: "items",
            start_offset: 0,
            offset: 200,
            pending: false,
            messages: [msg("old-0", "old-0", "1"), msg("old-199", "old-199", "2")],
            source_session_id: "sid-items",
            session_binding_nonce: "nonce-items",
            subscription_id: args.subscriptionId,
          };
        }
        await secondStartGate;
        return {
          text: "",
          offset_kind: "items",
          start_offset: 1800,
          offset: 2000,
          pending: false,
          messages: [msg("tail-1800", "tail-1800", "1800"), msg("tail-1999", "tail-1999", "1999")],
          source_session_id: "sid-items",
          session_binding_nonce: "nonce-items",
          subscription_id: args.subscriptionId,
        };
      }
      if (command === "chat_resume") return { kind: "unsupported", source_kind: "items" };
      return {};
    });

    let messagesView: NormalizedChatMessage[] = [];
    const followRef = { current: true };
    function ItemsHarness({ active }: { active: boolean }) {
      const session = useChatSession({
        tabId,
        agentSessionId: "sid-items",
        sessionBindingNonce: "nonce-items",
        active,
        followTailRef: followRef,
      });
      messagesView = session.allMessages;
      return null;
    }
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => { root.render(createElement(ItemsHarness, { active: true })); });
    await flush();
    assert(messagesView.map((m) => m.id).join(",") === "old-0,old-199", "initial items window loaded");

    // Deactivate and reactivate so a disjoint [1800..2000) snapshot is in flight.
    await act(async () => { root.render(createElement(ItemsHarness, { active: false })); });
    await flush();
    await act(async () => { root.render(createElement(ItemsHarness, { active: true })); });
    await flush();
    assert(startCall === 2, "reactivation starts second items snapshot");

    // Emit a racing live item while attaching before the disjoint snapshot resolves.
    act(() => {
      handler?.({
        payload: {
          tab_id: tabId,
          messages: [msg("live-2000", "live-2000", "2000")],
          source_session_id: "sid-items",
          session_binding_nonce: "nonce-items",
        },
      });
    });

    // Release the disjoint snapshot: stale [0..200) drops, [1800..2000) + racing live-2000 survive.
    releaseSecondStart();
    await flush();
    const ids = messagesView.map((m) => m.id);
    assert(!ids.includes("old-0") && !ids.includes("old-199"), `stale pre-gap items dropped (${ids.join(",")})`);
    assert(ids.includes("tail-1800") && ids.includes("tail-1999"), `tail snapshot items kept (${ids.join(",")})`);
    assert(ids.includes("live-2000"), `racing live item buffered during attach survives disjoint items jump (${ids.join(",")})`);
    assert(
      ids.indexOf("tail-1999") < ids.indexOf("live-2000"),
      `buffered live item flushes after the disjoint items snapshot (${ids.join(",")})`,
    );
    const cursor = transcriptBackfillCursor(readTranscriptWindow(transcriptWindowKey(tabId, "sid-items")).transcript);
    assert(cursor === 1800, `items backfill cursor stays at 1800 (got ${cursor})`);

    // Detached reactivation passes followTail: false on chat_start.
    followRef.current = false;
    await act(async () => { root.render(createElement(ItemsHarness, { active: false })); });
    await flush();
    await act(async () => { root.render(createElement(ItemsHarness, { active: true })); });
    await flush();
    assert(observedFollowTails[observedFollowTails.length - 1] === false, "detached chat_start sends followTail=false");

    await act(async () => root.unmount());
    host.remove();
  }

  console.log("chat reactivation lifecycle checks passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
