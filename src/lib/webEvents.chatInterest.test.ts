import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHAT_REATTACHED_EVENT } from "../components/Terminal/chatReattach";
import { TERMINAL_VIEWER_RECONNECTED_EVENT } from "./terminalViewerEvents";
import { configureDaemonTransport } from "./daemonBootstrap";
import { onResync } from "./resync";
import type { ResyncReason } from "./resyncModel";
import { clearRelayTarget } from "./webApi";
import {
  __resetWebEventsForTest,
  bindWebEventsTransport,
  claimChatStartInterest,
  resetWebEvents,
  webEventSeqGaps,
  webListen,
} from "./webEvents";
import { createTabsTransport } from "./transport/tabs";
import { TransportError, type HttpMethod, type StreamEnd, type TransportClient } from "./transportClient";

vi.mock("./streamMux", async importOriginal => ({
  ...await importOriginal<typeof import("./streamMux")>(),
  verifyStreamMuxes: vi.fn(() => Promise.resolve(true)),
  wakeStreamMuxes: vi.fn(),
  streamMuxDiagnostics: () => [],
}));

interface Sub {
  path: string;
  emit(frame: unknown): void;
  ready(): void;
  activity(): void;
  end(outcome?: StreamEnd): void;
}

interface JsonCall {
  method: HttpMethod;
  path: string;
  body: unknown;
}

function flushMicrotasks(): Promise<void> {
  return Promise.resolve().then(() => Promise.resolve());
}

describe("webEvents per-stream chat interest", () => {
  let subs: Sub[];
  let jsonCalls: JsonCall[];
  let jsonHandler: (call: JsonCall) => Promise<unknown>;
  let resyncs: ResyncReason[];
  let reattachedTabs: string[];
  let stopResync: () => void;
  let onReattached: (event: Event) => void;
  let client: TransportClient;
  const latestSub = () => subs[subs.length - 1]!;

  beforeEach(() => {
    vi.useFakeTimers();
    configureDaemonTransport({ origin: window.location.origin, token: "fixture-token" });
    __resetWebEventsForTest();
    clearRelayTarget();
    sessionStorage.clear();
    subs = [];
    jsonCalls = [];
    jsonHandler = async () => ({ ok: true, applied: true });
    resyncs = [];
    reattachedTabs = [];
    stopResync = onResync(reason => { resyncs.push(reason); });
    onReattached = (event: Event) => {
      const tabId = (event as CustomEvent<{ tabId?: string }>).detail?.tabId;
      if (tabId) reattachedTabs.push(tabId);
    };
    window.addEventListener(CHAT_REATTACHED_EVENT, onReattached);
    client = {
      origin: () => window.location.origin,
      json: (async <T,>(method: HttpMethod, path: string, body?: unknown) => {
        const call = { method, path, body };
        jsonCalls.push(call);
        return (await jsonHandler(call)) as T;
      }) as TransportClient["json"],
      subscribe(
        path: string,
        onEvent: (name: string, data: unknown) => void,
        opts?: { signal?: AbortSignal; onReady?: () => void; onActivity?: () => void; onEnd?: (end: StreamEnd) => void },
      ) {
        const sub: Sub = {
          path,
          emit: frame => onEvent("message", frame),
          ready: () => opts?.onReady?.(),
          activity: () => opts?.onActivity?.(),
          end: (outcome = { reason: "eof" }) => opts?.onEnd?.(outcome),
        };
        subs.push(sub);
        opts?.signal?.addEventListener("abort", () => opts.onEnd?.({ reason: "abort" }), { once: true });
        return () => {};
      },
    } as unknown as TransportClient;
    bindWebEventsTransport(client);
  });

  afterEach(() => {
    window.removeEventListener(CHAT_REATTACHED_EVENT, onReattached);
    stopResync();
    clearRelayTarget();
    __resetWebEventsForTest();
    sessionStorage.clear();
    vi.useRealTimers();
  });

  it("opens unfiltered before ready and narrows once on placement-stream-ready without reattaching chats opened before ready", async () => {
    const unlistenA = webListen("tab-chat-msg-tab-a", () => {});
    expect(latestSub().path).toBe("/api/events/stream");

    // Chat tab-b opens and runs chat_start BEFORE placement-stream-ready.
    const unlistenB = webListen("tab-chat-msg-tab-b", () => {});
    const tabs = createTabsTransport(client);
    await tabs.chat_start({ tabId: "tab-b", subscriptionId: "sub-b" });
    expect(jsonCalls[0]).toEqual({
      method: "POST",
      path: "/api/tabs/tab-b/chat-raw/start",
      body: { host_transcript: true, subscriptionId: "sub-b" },
    });

    // Stream becomes ready -> sends ONE best-effort narrow with both open tabs; zero second attach, zero resync.
    latestSub().emit({ event_type: "placement-stream-ready", data: { stream_id: "s-1" } });
    await flushMicrotasks();
    expect(jsonCalls[1]).toEqual({
      method: "POST",
      path: "/api/events/stream/s-1/chat-tabs/narrow",
      body: { tabIds: ["tab-a", "tab-b"] },
    });
    expect(reattachedTabs).toEqual([]);
    expect(resyncs).toEqual([]);

    unlistenA();
    unlistenB();
  });

  it("carries inline interest on chat_start (including knownCut) even while narrow is still in flight or fails", async () => {
    const unlistenA = webListen("tab-chat-msg-tab-a", () => {});
    let rejectNarrow!: (err: unknown) => void;
    jsonHandler = call => {
      if (call.path.endsWith("/chat-tabs/narrow")) {
        return new Promise((_resolve, reject) => { rejectNarrow = reject; });
      }
      return Promise.resolve({ ok: true });
    };

    latestSub().emit({ event_type: "placement-stream-ready", data: { stream_id: "s-1" } });
    expect(jsonCalls[0]).toEqual({
      method: "POST",
      path: "/api/events/stream/s-1/chat-tabs/narrow",
      body: { tabIds: ["tab-a"] },
    });

    // Between ready and narrow settling: switch from tab-a to tab-b, then re-attach with knownCut.
    const tabs = createTabsTransport(client);
    unlistenA();
    const unlistenB = webListen("tab-chat-msg-tab-b", () => {});
    await tabs.chat_start({ tabId: "tab-b", subscriptionId: "sub-b" });
    await tabs.chat_start({ tabId: "tab-b", subscriptionId: "sub-b-2", knownCut: { epoch: "ep-1", revision: 2 } });

    // Even if narrow fails with 503, nothing breaks and filtering stays enabled.
    rejectNarrow(new TransportError(503, "/api/events/stream/s-1/chat-tabs/narrow", "Unavailable"));
    await flushMicrotasks();

    expect(jsonCalls).toEqual([
      {
        method: "POST",
        path: "/api/events/stream/s-1/chat-tabs/narrow",
        body: { tabIds: ["tab-a"] },
      },
      {
        method: "DELETE",
        path: "/api/events/stream/s-1/chat-tabs/tab-a?generation=0",
        body: undefined,
      },
      {
        method: "POST",
        path: "/api/tabs/tab-b/chat-raw/start",
        body: {
          host_transcript: true,
          subscriptionId: "sub-b",
          eventStreamId: "s-1",
          chatTabGeneration: 1,
          chatTabs: ["tab-b"],
        },
      },
      {
        method: "POST",
        path: "/api/tabs/tab-b/chat-raw/start",
        body: {
          host_transcript: true,
          subscriptionId: "sub-b-2",
          known_cut: { epoch: "ep-1", revision: 2 },
          eventStreamId: "s-1",
          chatTabGeneration: 2,
          chatTabs: ["tab-b"],
        },
      },
    ]);
    expect(resyncs).toEqual([]);
    expect(reattachedTabs).toEqual([]);

    unlistenB();
    expect(jsonCalls[4]).toEqual({
      method: "DELETE",
      path: "/api/events/stream/s-1/chat-tabs/tab-b?generation=2",
      body: undefined,
    });
  });

  it("numbers leaves per chat start so a late leave carries an older generation than a reopen", async () => {
    const unlistenA1 = webListen("tab-chat-msg-tab-a", () => {});
    latestSub().emit({ event_type: "placement-stream-ready", data: { stream_id: "s-1" } });

    expect(claimChatStartInterest("tab-a")).toEqual({
      eventStreamId: "s-1",
      chatTabGeneration: 1,
      chatTabs: ["tab-a"],
    });

    unlistenA1();
    const unlistenA2 = webListen("tab-chat-msg-tab-a", () => {});
    expect(claimChatStartInterest("tab-a")).toEqual({
      eventStreamId: "s-1",
      chatTabGeneration: 2,
      chatTabs: ["tab-a"],
    });
    expect(jsonCalls.filter(call => call.method === "DELETE")).toEqual([
      {
        method: "DELETE",
        path: "/api/events/stream/s-1/chat-tabs/tab-a?generation=1",
        body: undefined,
      },
    ]);

    unlistenA2();
    expect(jsonCalls.filter(call => call.method === "DELETE")[1]).toEqual({
      method: "DELETE",
      path: "/api/events/stream/s-1/chat-tabs/tab-a?generation=2",
      body: undefined,
    });
  });

  it("treats a lost leave (503) as harmless extra traffic and keeps leave independent of an aborted chat_start", async () => {
    let failFirstStart = true;
    jsonHandler = async call => {
      if (call.method === "DELETE") {
        throw new TransportError(503, call.path, "Service Unavailable");
      }
      if (call.path.endsWith("/chat-raw/start") && failFirstStart) {
        failFirstStart = false;
        throw new DOMException("Aborted", "AbortError");
      }
      return { ok: true };
    };
    const unlistenA = webListen("tab-chat-msg-tab-a", () => {});
    latestSub().emit({ event_type: "placement-stream-ready", data: { stream_id: "s-1" } });

    const tabs = createTabsTransport(client);
    unlistenA();
    const unlistenB = webListen("tab-chat-msg-tab-b", () => {});
    await expect(tabs.chat_start({ tabId: "tab-b", subscriptionId: "sub-b-1" })).rejects.toThrow();
    await flushMicrotasks();

    expect(jsonCalls.filter(call => call.method === "DELETE")).toEqual([
      { method: "DELETE", path: "/api/events/stream/s-1/chat-tabs/tab-a?generation=0", body: undefined },
    ]);
    expect(resyncs).toEqual([]);

    // Retry of chat_start(tab-b) gets a strictly higher generation.
    await tabs.chat_start({ tabId: "tab-b", subscriptionId: "sub-b-2" });
    const starts = jsonCalls.filter(call => call.path.endsWith("/chat-raw/start"));
    expect(starts[1]!.body).toEqual({
      host_transcript: true,
      subscriptionId: "sub-b-2",
      eventStreamId: "s-1",
      chatTabGeneration: 2,
      chatTabs: ["tab-b"],
    });

    unlistenB();
    await flushMicrotasks();
    expect(jsonCalls.filter(call => call.method === "DELETE")).toHaveLength(2);
    expect(resyncs).toEqual([]);
  });

  it("keeps a tab subscribed while multiple listeners (e.g. SessionMcpDetails) hold it open", () => {
    const unlistenA = webListen("tab-chat-msg-tab-a", () => {});
    const unlistenB1 = webListen("tab-chat-msg-tab-b", () => {});
    latestSub().emit({ event_type: "placement-stream-ready", data: { stream_id: "s-two" } });
    const unlistenB2 = webListen("tab-chat-msg-tab-b", () => {});

    unlistenA();
    expect(jsonCalls.filter(call => call.method === "DELETE")).toEqual([
      { method: "DELETE", path: "/api/events/stream/s-two/chat-tabs/tab-a?generation=0", body: undefined },
    ]);

    unlistenB1();
    expect(jsonCalls.filter(call => call.method === "DELETE")).toHaveLength(1);
    unlistenB2();
    expect(jsonCalls.filter(call => call.method === "DELETE")).toEqual([
      { method: "DELETE", path: "/api/events/stream/s-two/chat-tabs/tab-a?generation=0", body: undefined },
      { method: "DELETE", path: "/api/events/stream/s-two/chat-tabs/tab-b?generation=0", body: undefined },
    ]);
  });

  it("reconnects unfiltered with since, narrows on ready with zero seq gaps, and recovers on boot-changed", async () => {
    const unlistenA = webListen("tab-chat-msg-tab-a", () => {});
    const sub1 = latestSub();
    sub1.emit({ event_type: "placement-stream-ready", data: { stream_id: "s-1" } });
    sub1.ready();
    sub1.emit({ boot: "boot-1", seq: 2, prev_seq: null, event_type: "tab-chat-msg-tab-a", data: {} });
    sub1.emit({ boot: "boot-1", seq: 5, prev_seq: 2, event_type: "tab-chat-msg-tab-a", data: {} });
    expect(webEventSeqGaps()).toBe(0);

    const unlistenB = webListen("tab-chat-msg-tab-b", () => {});
    sub1.end({ reason: "eof" });
    await vi.advanceTimersByTimeAsync(5_000);

    expect(latestSub().path).toBe("/api/events/stream?since=boot-1%3A5");

    const sub2 = latestSub();
    sub2.emit({ event_type: "placement-stream-ready", data: { stream_id: "s-2" } });
    expect(jsonCalls[jsonCalls.length - 1]).toEqual({
      method: "POST",
      path: "/api/events/stream/s-2/chat-tabs/narrow",
      body: { tabIds: ["tab-a", "tab-b"] },
    });
    expect(reattachedTabs).toEqual([]);
    expect(resyncs).toEqual([]);

    sub2.emit({ event_type: "overflow", data: { reason: "boot-changed", boot: "boot-2", next_seq: 1 } });
    expect(resyncs).toEqual(["epoch_changed"]);
    expect(claimChatStartInterest("tab-b")).toEqual({
      eventStreamId: "s-2",
      chatTabGeneration: 1,
      chatTabs: ["tab-a", "tab-b"],
    });

    unlistenA();
    unlistenB();
  });

  it("stops sending narrow/DELETE without resync when an older daemon returns 404, and re-enables on boot-changed", async () => {
    jsonHandler = async call => {
      if (call.path.includes("/chat-tabs")) {
        throw new TransportError(404, call.path, "Not Found");
      }
      return { ok: true };
    };
    const unlistenA = webListen("tab-chat-msg-tab-a", () => {});
    latestSub().emit({ event_type: "placement-stream-ready", data: { stream_id: "s-old" } });
    await flushMicrotasks();

    expect(jsonCalls).toHaveLength(1);
    expect(resyncs).toEqual([]);
    expect(reattachedTabs).toEqual([]);

    // Subsequent leaves and chat_starts send zero extra requests and attach no inline fields.
    unlistenA();
    const unlistenB = webListen("tab-chat-msg-tab-b", () => {});
    expect(claimChatStartInterest("tab-b")).toBeNull();
    unlistenB();
    await flushMicrotasks();
    expect(jsonCalls).toHaveLength(1);

    // After daemon upgrade (boot-changed), interest negotiation re-enables cleanly.
    jsonHandler = async () => ({ ok: true, applied: true });
    latestSub().end({ reason: "eof" });
    await vi.advanceTimersByTimeAsync(5_000);
    latestSub().emit({ event_type: "placement-stream-ready", data: { stream_id: "s-upgraded" } });
    latestSub().emit({ event_type: "overflow", data: { reason: "boot-changed", boot: "boot-new", next_seq: 1 } });
    const unlistenC = webListen("tab-chat-msg-tab-c", () => {});
    expect(claimChatStartInterest("tab-c")).toEqual({
      eventStreamId: "s-upgraded",
      chatTabGeneration: 1,
      chatTabs: ["tab-c"],
    });

    resetWebEvents();
    latestSub().emit({ event_type: "placement-stream-ready", data: { stream_id: "s-reset" } });
    expect(jsonCalls[jsonCalls.length - 1]).toEqual({
      method: "POST",
      path: "/api/events/stream/s-reset/chat-tabs/narrow",
      body: { tabIds: ["tab-c"] },
    });
    unlistenC();
  });

  it("defers TERMINAL_VIEWER_RECONNECTED_EVENT on reconnect until placement-stream-ready publishes the new stream id, with activity fallback", async () => {
    const claimedAtReconnect: Array<string | null> = [];
    const onReconnected = () => {
      claimedAtReconnect.push(claimChatStartInterest("tab-a")?.eventStreamId ?? null);
    };
    window.addEventListener(TERMINAL_VIEWER_RECONNECTED_EVENT, onReconnected);
    const unlistenA = webListen("tab-chat-msg-tab-a", () => {});
    try {
      const sub1 = latestSub();
      sub1.ready();
      sub1.emit({ event_type: "placement-stream-ready", data: { stream_id: "s-1" } });
      expect(claimedAtReconnect).toEqual([]);

      // Reconnect #1: onReady arrives before placement-stream-ready(s-2).
      sub1.end({ reason: "eof" });
      await vi.advanceTimersByTimeAsync(5_000);
      const sub2 = latestSub();
      sub2.ready();
      expect(claimedAtReconnect).toEqual([]);
      sub2.emit({ event_type: "placement-stream-ready", data: { stream_id: "s-2" } });
      expect(claimedAtReconnect).toEqual(["s-2"]);

      // Reconnect #2: keepalive activity without placement-stream-ready still flushes reconnect cleanly.
      sub2.end({ reason: "eof" });
      await vi.advanceTimersByTimeAsync(5_000);
      const sub3 = latestSub();
      sub3.ready();
      expect(claimedAtReconnect).toEqual(["s-2"]);
      sub3.activity();
      expect(claimedAtReconnect).toEqual(["s-2", null]);

      // Reconnect #3: non-placement chat frame flushes TERMINAL_VIEWER_RECONNECTED_EVENT BEFORE delivering the frame.
      const order: string[] = [];
      const onReconnectOrder = () => order.push("reconnected");
      const unlistenOrder = webListen("tab-chat-msg-tab-order", () => order.push("chat-msg"));
      const stopResyncOrder = onResync(reason => order.push(`resync:${reason}`));
      window.addEventListener(TERMINAL_VIEWER_RECONNECTED_EVENT, onReconnectOrder);
      try {
        sub3.end({ reason: "eof" });
        await vi.advanceTimersByTimeAsync(5_000);
        const sub4 = latestSub();
        sub4.ready();
        sub4.emit({ event_type: "placement-stream-ready", data: { stream_id: "s-4" } });
        order.length = 0;

        sub4.end({ reason: "eof" });
        await vi.advanceTimersByTimeAsync(5_000);
        const sub5 = latestSub();
        sub5.ready();
        expect(order).toEqual([]);
        sub5.emit({ event_type: "tab-chat-msg-tab-order", data: { messages: [] } });
        expect(order).toEqual(["reconnected", "chat-msg"]);

        // Reconnect #4: overflow frame flushes TERMINAL_VIEWER_RECONNECTED_EVENT BEFORE runFullResync.
        order.length = 0;
        sub5.end({ reason: "eof" });
        await vi.advanceTimersByTimeAsync(5_000);
        const sub6 = latestSub();
        sub6.ready();
        expect(order).toEqual([]);
        sub6.emit({ event_type: "overflow", data: { reason: "lagged", boot: "boot-1", next_seq: 10 } });
        expect(order).toEqual(["reconnected", "resync:overflow"]);
      } finally {
        window.removeEventListener(TERMINAL_VIEWER_RECONNECTED_EVENT, onReconnectOrder);
        stopResyncOrder();
        unlistenOrder();
      }
    } finally {
      window.removeEventListener(TERMINAL_VIEWER_RECONNECTED_EVENT, onReconnected);
      unlistenA();
    }
  });
});
