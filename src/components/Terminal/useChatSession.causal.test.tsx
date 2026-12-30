// Run: CODETERM_INSTANCE=chat-stale-h123 npx tsx src/components/Terminal/useChatSession.causal.test.tsx
import type { HostTranscriptRow } from "@codeterm/chat-core";
import {
  act,
  createElement,
  useDeferredValue,
  useLayoutEffect,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import { setEventStreamId } from "../../lib/eventStreamReady";
import { clearHostChatPictures } from "./hostChatPictures";
import {
  hostChange,
  hostChatEvent,
  hostPage,
  hostRow,
  hostStartPage,
} from "./hostTranscript.testSupport";
import type {
  ChatSessionDiagnosticEvent,
  ChatSessionDiagnosticSink,
} from "./useChatSession";

const INSTANCE = process.env.CODETERM_INSTANCE?.trim() || "chat-stale-h123";
const MAX_TIMELINE = 256;

function assert(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(label);
}

function setupHookDom(): void {
  const hookWindow = new Window({ url: "http://localhost/" });
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
    configurable: true,
    value: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "window", { configurable: true, value: hookWindow });
  Object.defineProperty(globalThis, "document", { configurable: true, value: hookWindow.document });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: hookWindow.navigator });
  Object.defineProperty(globalThis, "HTMLElement", {
    configurable: true,
    value: hookWindow.HTMLElement,
  });
  Object.defineProperty(globalThis, "Event", { configurable: true, value: hookWindow.Event });
  Object.defineProperty(globalThis, "CustomEvent", {
    configurable: true,
    value: hookWindow.CustomEvent,
  });
}

type Edge = ChatSessionDiagnosticEvent["edge"] | "server_delta" | "server_eof" | "visible_commit";

interface TimelineEntry {
  seq: number;
  edge: Edge;
  sourceSessionId?: string | null;
  sessionBindingNonce?: string | null;
  messageCount?: number;
  firstMessageId?: string;
  lastMessageId?: string;
  subscriptionCount?: number;
}

class BoundedTimeline {
  readonly entries: TimelineEntry[] = [];
  private readonly edgeCounts = new Map<Edge, number>();
  private sequence = 0;

  push(entry: Omit<TimelineEntry, "seq">): void {
    this.entries.push({ seq: this.sequence, ...entry });
    this.edgeCounts.set(entry.edge, (this.edgeCounts.get(entry.edge) ?? 0) + 1);
    this.sequence += 1;
    if (this.entries.length > MAX_TIMELINE) this.entries.shift();
  }

  diagnostic: ChatSessionDiagnosticSink = (event) => {
    this.push({
      edge: event.edge,
      sourceSessionId: "sourceSessionId" in event ? event.sourceSessionId : undefined,
      sessionBindingNonce:
        "sessionBindingNonce" in event ? event.sessionBindingNonce : undefined,
      messageCount: "messageIds" in event ? event.messageIds.length : undefined,
      firstMessageId: "messageIds" in event ? event.messageIds[0] : undefined,
      lastMessageId:
        "messageIds" in event ? event.messageIds[event.messageIds.length - 1] : undefined,
    });
  };

  count(edge: Edge): number {
    return this.edgeCounts.get(edge) ?? 0;
  }
}

type ChatHandler = (event: { payload: unknown }) => void;

class FakeChatServer {
  readonly subscribers = new Set<string>();
  readonly timeline: BoundedTimeline;
  handler: ChatHandler | null = null;
  sourceSessionId = "session-own";
  sessionBindingNonce = "nonce-a";
  epoch = "epoch-a";
  revision = 1;
  snapshot: HostTranscriptRow[] = [];
  snapshotReads = 0;
  deltaReads = 0;
  eofSignals = 0;
  listens = 0;
  unlistens = 0;
  peakSubscriptions = 0;
  statusListeners = 0;

  constructor(timeline: BoundedTimeline) {
    this.timeline = timeline;
  }

  install(bridge: {
    __setInvokeForTest: (fn: unknown) => void;
    __setListenForTest: (fn: unknown) => void;
  }): void {
    bridge.__setListenForTest(async (event: string, nextHandler: ChatHandler) => {
      if (event === "chat-send-status") {
        this.statusListeners += 1;
        return () => { this.statusListeners -= 1; };
      }
      if (event === "chat-send-queue-changed") return () => {};
      assert(event === "tab-chat-msg-tab", `unexpected event ${event}`);
      this.listens += 1;
      assert(this.handler == null, "H3 falsifier: a second live listener was acquired");
      this.handler = nextHandler;
      return () => {
        this.unlistens += 1;
        if (this.handler === nextHandler) this.handler = null;
      };
    });
    bridge.__setInvokeForTest(async (command: string, args: Record<string, unknown> = {}) => {
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [];
      if (command === "chat_start") {
        this.snapshotReads += 1;
        const subscriptionId = String(args.subscriptionId ?? "");
        this.subscribers.add(subscriptionId);
        this.peakSubscriptions = Math.max(this.peakSubscriptions, this.subscribers.size);
        return hostStartPage(
          subscriptionId,
          hostPage([...this.snapshot], { epoch: this.epoch, revision: this.revision }),
        );
      }
      if (command === "chat_stop") {
        this.subscribers.delete(String(args.subscriptionId ?? ""));
        return {};
      }
      return {};
    });
  }

  emit(
    messages: HostTranscriptRow[],
    options: { epoch?: string; revision?: number; tabId?: string } = {},
  ): void {
    const epoch = options.epoch ?? this.epoch;
    const revision = options.revision ?? (this.revision + 1);
    if (epoch === this.epoch && revision > this.revision) this.revision = revision;
    this.deltaReads += 1;
    this.timeline.push({
      edge: "server_delta",
      sourceSessionId: this.sourceSessionId,
      sessionBindingNonce: this.sessionBindingNonce,
      messageCount: messages.length,
      firstMessageId: messages[0]?.id,
      lastMessageId: messages[messages.length - 1]?.id,
      subscriptionCount: this.subscribers.size,
    });
    this.handler?.({
      payload: hostChatEvent(
        options.tabId ?? "tab",
        hostChange(revision, { epoch, upserts: messages }),
      ),
    });
  }

  eof(): void {
    this.eofSignals += 1;
    this.timeline.push({
      edge: "server_eof",
      sourceSessionId: this.sourceSessionId,
      sessionBindingNonce: this.sessionBindingNonce,
      subscriptionCount: this.subscribers.size,
    });
  }
}

function msg(id: string, seq: number): HostTranscriptRow {
  return hostRow(id, seq, id, { timestamp: id.slice(1) || "0" });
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
  render: (sessionId: string, nonce: string) => Promise<void>;
  bumpUrgent: () => void;
  committedStateCount: () => number;
  visibleCount: () => number;
}

async function mount(
  server: FakeChatServer,
  timeline: BoundedTimeline,
): Promise<Mounted> {
  const bridge = await import("../../lib/bridge");
  const { useChatSession } = await import("./useChatSession");
  setEventStreamId("fixture-stream");
  clearHostChatPictures();
  server.install(bridge as never);

  let committedStateCount = 0;
  let visibleCount = 0;
  let urgentUpdate: (() => void) | null = null;

  function Harness({ sessionId, nonce }: { sessionId: string; nonce: string }) {
    const [urgentEpoch, setUrgentEpoch] = useState(0);
    urgentUpdate = () => setUrgentEpoch((value) => value + 1);
    const session = useChatSession({
      tabId: "tab",
      agentSessionId: sessionId,
      sessionBindingNonce: nonce,
      active: true,
      diagnosticSink: timeline.diagnostic,
    });
    const deferred = useDeferredValue(session.enrichedMessages);
    useLayoutEffect(() => {
      committedStateCount = session.allMessages.length;
    }, [session.allMessages]);
    useLayoutEffect(() => {
      visibleCount = deferred.length;
      timeline.push({
        edge: "visible_commit",
        messageCount: deferred.length,
        firstMessageId: deferred[0]?.msg.id,
        lastMessageId: deferred[deferred.length - 1]?.msg.id,
      });
    }, [deferred]);
    return createElement("output", { "data-urgent": urgentEpoch }, String(deferred.length));
  }

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const render = async (sessionId: string, nonce: string) => {
    await act(async () => {
      root.render(createElement(Harness, { sessionId, nonce }));
    });
    await flush();
  };
  await render(server.sourceSessionId, server.sessionBindingNonce);
  return {
    root,
    render,
    bumpUrgent: () => urgentUpdate?.(),
    committedStateCount: () => committedStateCount,
    visibleCount: () => visibleCount,
  };
}

async function main(): Promise<void> {
  setupHookDom();
  assert(
    INSTANCE === "chat-stale-h123",
    `isolated capture requires CODETERM_INSTANCE=chat-stale-h123 (got ${INSTANCE})`,
  );

  const timeline = new BoundedTimeline();
  const server = new FakeChatServer(timeline);
  server.snapshot = [msg("m0", 0)];
  const app = await mount(server, timeline);
  try {
    assert(server.snapshotReads === 1, "attach performs exactly one snapshot read");
    assert(server.subscribers.size === 1, "H3 falsifier: attach owns one subscription");

    // T-H2: stale revisions and foreign-tab deltas cannot change projection or force a snapshot.
    await act(async () => {
      server.emit([msg("m1", 1)], { revision: 1 });
      server.emit([msg("m1-foreign", 1)], { revision: 2, tabId: "other-tab" });
    });
    assert(app.visibleCount() === 1, "H2 falsifier: stale or foreign-tab delta changed projection");
    assert(server.snapshotReads === 1, "steady-state stale delta triggered a forbidden snapshot");

    server.sourceSessionId = "session-next";
    server.sessionBindingNonce = "nonce-b";
    server.epoch = "epoch-b";
    server.revision = 1;
    server.snapshot = [msg("m0", 0), msg("m1", 1), msg("m2", 2)];
    await app.render(server.sourceSessionId, server.sessionBindingNonce);
    assert(Number(server.snapshotReads) === 2, "an actual session roll did not perform one snapshot");
    assert(server.subscribers.size === 1, "session roll duplicated the live subscription");

    // T-H3: event-driven EOF is a no-read edge and ownership remains singular.
    const readsAtEof = server.deltaReads;
    server.eof();
    await flush();
    assert(server.deltaReads === readsAtEof, "EOF performed a provider read");
    assert(Number(server.snapshotReads) === 2, "EOF triggered a snapshot read");

    // T-H1: transcript ingestion stays urgent while downstream projection remains deferred.
    const baselineStateCommits = timeline.count("state_commit");
    const baselineVisibleCommits = timeline.count("visible_commit");
    const baselineStateCount = app.committedStateCount();
    const baselineVisibleCount = app.visibleCount();
    const streamCount = 48;
    let stateCommitsDuringLoad = -1;
    let visibleCommitsDuringLoad = -1;
    await act(async () => {
      for (let index = 0; index < streamCount; index += 1) {
        server.emit([msg(`m${index + 3}`, index + 3)]);
        flushSync(app.bumpUrgent);
        assert(
          app.committedStateCount() === baselineStateCount + index + 1,
          `T-H1 stale ingestion after delta ${index + 1}: committed=${app.committedStateCount()} expected=${baselineStateCount + index + 1}`,
        );
        assert(
          app.visibleCount() === baselineVisibleCount,
          "downstream deferred projection advanced while urgent work continuously preempted it",
        );
      }
      stateCommitsDuringLoad = timeline.count("state_commit") - baselineStateCommits;
      visibleCommitsDuringLoad = timeline.count("visible_commit") - baselineVisibleCommits;
    });

    assert(
      stateCommitsDuringLoad === streamCount,
      "T-H1 urgent ingestion did not commit each live delta during urgent load",
    );
    assert(
      visibleCommitsDuringLoad === 0,
      `downstream deferred projection committed ${visibleCommitsDuringLoad} times during urgent load`,
    );

    assert(
      app.committedStateCount() === streamCount + 3,
      "deferred state did not commit the complete stream batch",
    );
    assert(
      app.visibleCount() === streamCount + 3,
      "visible projection did not catch up as one complete batch",
    );
    assert(
      timeline.count("state_commit") === baselineStateCommits + streamCount,
      "urgent ingestion should commit every stream delta before urgent load ends",
    );
    assert(
      timeline.count("visible_commit") === baselineVisibleCommits + 1,
      "stream should collapse into one visible commit after urgent load ends",
    );
    assert(server.peakSubscriptions === 1, "H3 falsifier: overlapping live subscriptions observed");
    assert(server.subscribers.size === 1, "H3 falsifier: live subscription was lost");
    assert(Number(server.snapshotReads) === 2, "streaming steady state fell back to a snapshot");

    await act(async () => app.root.unmount());
    await flush();
    assert(Number(server.subscribers.size) === 0, "unmount leaked the live subscription");
    assert(server.listens === server.unlistens, "listener ownership was not balanced on unmount");
    assert(server.statusListeners === 0, "unmount leaked the delivery-status listener");

    const summary = {
      instance: INSTANCE,
      classification: "H1",
      counters: {
        serverDeltas: server.deltaReads,
        stateCommitsDuringLoad,
        stateCommitsAfterRelease:
          timeline.count("state_commit") - baselineStateCommits - stateCommitsDuringLoad,
        visibleCommitsDuringLoad,
        visibleCommitsAfterRelease:
          timeline.count("visible_commit") - baselineVisibleCommits - visibleCommitsDuringLoad,
        snapshots: server.snapshotReads,
        eofSignals: server.eofSignals,
        peakSubscriptions: server.peakSubscriptions,
      },
      falsifiers: {
        "T-H1": "own-session transcript ingestion lags an urgent commit",
        "T-H2": "a stale revision or foreign-tab delta is adopted",
        "T-H3": "live subscription cardinality differs from one",
      },
      timelineTail: timeline.entries.slice(-24),
    };
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await act(async () => app.root.unmount());
    clearHostChatPictures();
    setEventStreamId(null);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
