import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHAT_REATTACHED_EVENT } from "../components/Terminal/chatReattach";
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
        opts?: { signal?: AbortSignal; onReady?: () => void; onEnd?: (end: StreamEnd) => void },
      ) {
        const sub: Sub = {
          path,
          emit: frame => onEvent("message", frame),
          ready: () => opts?.onReady?.(),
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

  it("carries stream id and per-chat generation on chat_start (including followTail: false) with zero PUTs and best-effort DELETE on leave", async () => {
    const unlistenA = webListen("tab-chat-msg-tab-a", () => {});
    expect(new URL(latestSub().path, window.location.origin).searchParams.get("chat_tabs")).toBe("tab-a");

    latestSub().emit({ event_type: "placement-stream-ready", data: { stream_id: "s-1" } });
    latestSub().ready();

    const tabs = createTabsTransport(client);
    // Switch from tab-a to scrolled-up tab-b (followTail: false): inline add applies anyway, leave sends DELETE.
    unlistenA();
    const unlistenB = webListen("tab-chat-msg-tab-b", () => {});
    await tabs.chat_start({ tabId: "tab-b", subscriptionId: "sub-b", followTail: false });
    await flushMicrotasks();

    expect(jsonCalls.filter(call => call.method === "PUT")).toHaveLength(0);
    expect(jsonCalls).toEqual([
      {
        method: "DELETE",
        path: "/api/events/stream/s-1/chat-tabs/tab-a?generation=0",
        body: undefined,
      },
      {
        method: "POST",
        path: "/api/tabs/tab-b/chat-raw/start",
        body: {
          subscriptionId: "sub-b",
          followTail: false,
          eventStreamId: "s-1",
          chatTabGeneration: 1,
          chatTabs: ["tab-b"],
        },
      },
    ]);

    // Leaving tab-b sends DELETE citing start generation 1.
    unlistenB();
    await flushMicrotasks();
    expect(jsonCalls[2]).toEqual({
      method: "DELETE",
      path: "/api/events/stream/s-1/chat-tabs/tab-b?generation=1",
      body: undefined,
    });
  });

  it("numbers leaves per chat start so a late leave carries an older generation than a reopen", async () => {
    const unlistenA1 = webListen("tab-chat-msg-tab-a", () => {});
    latestSub().emit({ event_type: "placement-stream-ready", data: { stream_id: "s-1" } });

    const firstStart = claimChatStartInterest("tab-a");
    expect(firstStart).toEqual({
      eventStreamId: "s-1",
      chatTabGeneration: 1,
      chatTabs: ["tab-a"],
    });

    // Leave tab-a (DELETE generation=1), then reopen tab-a (chat_start generation=2).
    unlistenA1();
    const unlistenA2 = webListen("tab-chat-msg-tab-a", () => {});
    const reopenStart = claimChatStartInterest("tab-a");
    expect(reopenStart).toEqual({
      eventStreamId: "s-1",
      chatTabGeneration: 2,
      chatTabs: ["tab-a"],
    });
    expect(jsonCalls).toEqual([
      {
        method: "DELETE",
        path: "/api/events/stream/s-1/chat-tabs/tab-a?generation=1",
        body: undefined,
      },
    ]);

    unlistenA2();
    expect(jsonCalls[1]).toEqual({
      method: "DELETE",
      path: "/api/events/stream/s-1/chat-tabs/tab-a?generation=2",
      body: undefined,
    });
  });

  it("treats a lost leave (503 / network error) as harmless extra traffic without disabling filtering or resyncing", async () => {
    jsonHandler = async call => {
      if (call.method === "DELETE") {
        throw new TransportError(503, call.path, "Service Unavailable");
      }
      return { ok: true };
    };
    const unlistenA = webListen("tab-chat-msg-tab-a", () => {});
    latestSub().emit({ event_type: "placement-stream-ready", data: { stream_id: "s-1" } });

    unlistenA();
    await flushMicrotasks();
    expect(resyncs).toEqual([]);
    expect(reattachedTabs).toEqual([]);

    // Filtering stays enabled (503 != 404); opening tab-b still carries inline interest and next leave still fires.
    const unlistenB = webListen("tab-chat-msg-tab-b", () => {});
    expect(claimChatStartInterest("tab-b")).toEqual({
      eventStreamId: "s-1",
      chatTabGeneration: 1,
      chatTabs: ["tab-b"],
    });
    unlistenB();
    await flushMicrotasks();
    expect(jsonCalls.filter(call => call.method === "DELETE")).toHaveLength(2);
    expect(resyncs).toEqual([]);
  });

  it("keeps leave independent when chat_start fails or aborts and assigns a higher generation on retry", async () => {
    let failFirstStart = true;
    jsonHandler = async call => {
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

    // Leave for tab-a was NOT cancelled by the aborted chat_start.
    expect(jsonCalls[0]).toEqual({
      method: "DELETE",
      path: "/api/events/stream/s-1/chat-tabs/tab-a?generation=0",
      body: undefined,
    });

    // Retry of chat_start(tab-b) gets a strictly higher generation.
    await tabs.chat_start({ tabId: "tab-b", subscriptionId: "sub-b-2" });
    expect(jsonCalls[2]!.body).toEqual({
      subscriptionId: "sub-b-2",
      eventStreamId: "s-1",
      chatTabGeneration: 2,
      chatTabs: ["tab-b"],
    });
    unlistenB();
  });

  it("reattaches only the unconfirmed chat tab once after ready with zero global fireResync, and skips second attach on normal cold start", async () => {
    // Normal cold start: stream opens with ?chat_tabs=tab-a, becomes ready before chat_start(tab-a).
    const unlistenA = webListen("tab-chat-msg-tab-a", () => {});
    expect(new URL(latestSub().path, window.location.origin).searchParams.get("chat_tabs")).toBe("tab-a");

    // tab-b opens AND runs chat_start BEFORE stream is ready (stream URL only had tab-a).
    const unlistenB = webListen("tab-chat-msg-tab-b", () => {});
    expect(claimChatStartInterest("tab-b")).toBeNull();
    expect(reattachedTabs).toEqual([]);
    expect(resyncs).toEqual([]);

    // Leave tab-a while stream is still connecting so ready also sends best-effort DELETE for tab-a.
    unlistenA();

    latestSub().emit({ event_type: "placement-stream-ready", data: { stream_id: "s-ready" } });
    await flushMicrotasks();

    // Only tab-b gets a targeted reattach (no global fireResync storm); tab-a gets a best-effort DELETE.
    expect(reattachedTabs).toEqual(["tab-b"]);
    expect(resyncs).toEqual([]);
    expect(jsonCalls).toEqual([
      {
        method: "DELETE",
        path: "/api/events/stream/s-ready/chat-tabs/tab-a?generation=0",
        body: undefined,
      },
    ]);

    // A chat that starts AFTER placement-stream-ready gets inline interest with zero second attach.
    const unlistenC = webListen("tab-chat-msg-tab-c", () => {});
    expect(claimChatStartInterest("tab-c")).toEqual({
      eventStreamId: "s-ready",
      chatTabGeneration: 1,
      chatTabs: ["tab-b", "tab-c"],
    });
    expect(reattachedTabs).toEqual(["tab-b"]);
    expect(resyncs).toEqual([]);

    unlistenB();
    unlistenC();
  });

  it("keeps a tab subscribed while multiple listeners (e.g. SessionMcpDetails) hold it open", async () => {
    const unlistenA = webListen("tab-chat-msg-tab-a", () => {});
    const unlistenB1 = webListen("tab-chat-msg-tab-b", () => {});
    latestSub().emit({ event_type: "placement-stream-ready", data: { stream_id: "s-two" } });
    const unlistenB2 = webListen("tab-chat-msg-tab-b", () => {});

    unlistenA();
    expect(jsonCalls).toEqual([
      { method: "DELETE", path: "/api/events/stream/s-two/chat-tabs/tab-a?generation=0", body: undefined },
    ]);

    // Closing one of two listeners on tab-b sends no DELETE until the last listener closes.
    unlistenB1();
    expect(jsonCalls).toHaveLength(1);
    unlistenB2();
    expect(jsonCalls).toHaveLength(2);
    expect(jsonCalls[1]).toEqual({
      method: "DELETE",
      path: "/api/events/stream/s-two/chat-tabs/tab-b?generation=0",
      body: undefined,
    });
  });

  it("replays with since and current chat_tabs on reconnect, targets reattach on zero-cursor reconnect, and recovers on boot-changed", async () => {
    const unlistenA = webListen("tab-chat-msg-tab-a", () => {});
    const sub1 = latestSub();
    sub1.emit({ event_type: "placement-stream-ready", data: { stream_id: "s-1" } });
    sub1.ready();
    sub1.emit({ boot: "boot-1", seq: 2, prev_seq: null, event_type: "tab-chat-msg-tab-a", data: {} });
    sub1.emit({ boot: "boot-1", seq: 5, prev_seq: 2, event_type: "tab-chat-msg-tab-a", data: {} });
    expect(webEventSeqGaps()).toBe(0);

    const unlistenB = webListen("tab-chat-msg-tab-b", () => {});
    expect(claimChatStartInterest("tab-b")).toEqual({
      eventStreamId: "s-1",
      chatTabGeneration: 1,
      chatTabs: ["tab-a", "tab-b"],
    });
    sub1.end({ reason: "eof" });
    await vi.advanceTimersByTimeAsync(5_000);

    const sub2Url = new URL(latestSub().path, window.location.origin);
    expect(sub2Url.searchParams.get("since")).toBe("boot-1:5");
    expect(sub2Url.searchParams.get("chat_tabs")).toBe("tab-a,tab-b");

    // Reconnect with cursor covers tab-a and tab-b in replay -> zero extra reattach.
    const sub2 = latestSub();
    sub2.emit({ event_type: "placement-stream-ready", data: { stream_id: "s-2" } });
    expect(reattachedTabs).toEqual([]);
    expect(resyncs).toEqual([]);

    // Daemon restart -> boot-changed triggers epoch_changed resync and new stream accepts generation 1.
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

  it("targets only active chats on a zero-cursor reconnect without firing global resync", async () => {
    const unlistenA = webListen("tab-chat-msg-tab-a", () => {});
    const sub1 = latestSub();
    sub1.emit({ event_type: "placement-stream-ready", data: { stream_id: "s-1" } });
    sub1.ready();
    // Disconnect before any sequenced frame established a replay cursor.
    sub1.end({ reason: "eof" });
    await vi.advanceTimersByTimeAsync(5_000);

    latestSub().emit({ event_type: "placement-stream-ready", data: { stream_id: "s-2" } });
    expect(reattachedTabs).toEqual(["tab-a"]);
    expect(resyncs).toEqual([]);
    unlistenA();
  });

  it("stops sending DELETEs without resync when an older daemon returns 404, and re-enables on boot-changed", async () => {
    jsonHandler = async call => {
      if (call.method === "DELETE") {
        throw new TransportError(404, call.path, "Not Found");
      }
      return { ok: true };
    };
    const unlistenA = webListen("tab-chat-msg-tab-a", () => {});
    latestSub().emit({ event_type: "placement-stream-ready", data: { stream_id: "s-old" } });

    unlistenA();
    await flushMicrotasks();
    expect(jsonCalls.filter(call => call.method === "DELETE")).toHaveLength(1);
    expect(resyncs).toEqual([]);
    expect(reattachedTabs).toEqual([]);

    const unlistenB = webListen("tab-chat-msg-tab-b", () => {});
    expect(claimChatStartInterest("tab-b")).toBeNull();
    unlistenB();
    await flushMicrotasks();
    expect(jsonCalls.filter(call => call.method === "DELETE")).toHaveLength(1);

    // After daemon upgrade (boot-changed), interest negotiation re-enables cleanly.
    jsonHandler = async () => ({ ok: true, applied: true });
    latestSub().end({ reason: "eof" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(new URL(latestSub().path, window.location.origin).searchParams.get("chat_tabs")).toBeNull();
    latestSub().emit({ event_type: "placement-stream-ready", data: { stream_id: "s-upgraded" } });
    latestSub().emit({ event_type: "overflow", data: { reason: "boot-changed", boot: "boot-new", next_seq: 1 } });
    const unlistenC = webListen("tab-chat-msg-tab-c", () => {});
    expect(claimChatStartInterest("tab-c")).toEqual({
      eventStreamId: "s-upgraded",
      chatTabGeneration: 1,
      chatTabs: ["tab-c"],
    });

    resetWebEvents();
    expect(new URL(latestSub().path, window.location.origin).searchParams.get("chat_tabs")).toBe("tab-c");
    unlistenC();
  });
});
