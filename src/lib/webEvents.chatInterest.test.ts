import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  let stopResync: () => void;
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
    stopResync = onResync(reason => { resyncs.push(reason); });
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
    stopResync();
    clearRelayTarget();
    __resetWebEventsForTest();
    sessionStorage.clear();
    vi.useRealTimers();
  });

  it("carries stream id, chat set, and monotonic version inline on chat_start with zero extra PUT", async () => {
    const unlistenA = webListen("tab-chat-msg-tab-a", () => {});
    expect(new URL(latestSub().path, window.location.origin).searchParams.get("chat_tabs")).toBe("tab-a");

    latestSub().emit({ event_type: "placement-stream-ready", data: { stream_id: "s-1" } });
    latestSub().ready();

    const tabs = createTabsTransport(client);
    // Switch from tab-a to tab-b in the same tick: chat_start claims the interest inline with no PUT.
    unlistenA();
    const unlistenB = webListen("tab-chat-msg-tab-b", () => {});
    await tabs.chat_start({ tabId: "tab-b", subscriptionId: "sub-b" });
    await flushMicrotasks();

    const puts = jsonCalls.filter(call => call.method === "PUT");
    const starts = jsonCalls.filter(call => call.path.endsWith("/chat-raw/start"));
    expect(puts).toHaveLength(0);
    expect(starts).toHaveLength(1);
    expect(starts[0]!.body).toEqual({
      subscriptionId: "sub-b",
      eventStreamId: "s-1",
      chatTabs: ["tab-b"],
      chatTabsVersion: 1,
    });

    // Leaving tab-b without opening another chat sends one non-awaited PUT with a higher version.
    unlistenB();
    await flushMicrotasks();
    const afterLeavePuts = jsonCalls.filter(call => call.method === "PUT");
    expect(afterLeavePuts).toEqual([
      {
        method: "PUT",
        path: "/api/events/stream/s-1/chat-tabs",
        body: { tabIds: [], version: 2 },
      },
    ]);
  });

  it("assigns strictly growing versions across leave PUT and subsequent chat_start", async () => {
    const unlistenA = webListen("tab-chat-msg-tab-a", () => {});
    latestSub().emit({ event_type: "placement-stream-ready", data: { stream_id: "s-1" } });

    // Leave tab-a first (flushes PUT with version 1), then open tab-b (chat_start carries version 2).
    unlistenA();
    await flushMicrotasks();

    const unlistenB = webListen("tab-chat-msg-tab-b", () => {});
    const interest = claimChatStartInterest("tab-b");
    await flushMicrotasks();

    expect(jsonCalls.filter(call => call.method === "PUT")).toEqual([
      {
        method: "PUT",
        path: "/api/events/stream/s-1/chat-tabs",
        body: { tabIds: [], version: 1 },
      },
    ]);
    expect(interest).toEqual({
      eventStreamId: "s-1",
      chatTabs: ["tab-b"],
      chatTabsVersion: 2,
    });
    unlistenB();
  });

  it("keeps the remaining chat active when two chats are open and one closes", async () => {
    const unlistenA = webListen("tab-chat-msg-tab-a", () => {});
    const unlistenB = webListen("tab-chat-msg-tab-b", () => {});
    latestSub().emit({ event_type: "placement-stream-ready", data: { stream_id: "s-two" } });
    await flushMicrotasks();

    // Stream opened on tab-a, then tab-b joined before ready -> reconciled to both via PUT v1.
    expect(new URL(latestSub().path, window.location.origin).searchParams.get("chat_tabs")).toBe("tab-a");
    expect(jsonCalls.filter(call => call.method === "PUT")).toEqual([
      {
        method: "PUT",
        path: "/api/events/stream/s-two/chat-tabs",
        body: { tabIds: ["tab-a", "tab-b"], version: 1 },
      },
    ]);

    // Closing tab-a keeps tab-b in the interest set.
    unlistenA();
    await flushMicrotasks();
    expect(jsonCalls.filter(call => call.method === "PUT")).toHaveLength(2);
    expect(jsonCalls[1]!.body).toEqual({ tabIds: ["tab-b"], version: 2 });

    // A second listener on tab-b (e.g. SessionMcpDetails) adds no extra PUT until all listeners leave.
    const unlistenB2 = webListen("tab-chat-msg-tab-b", () => {});
    await flushMicrotasks();
    expect(jsonCalls.filter(call => call.method === "PUT")).toHaveLength(2);
    unlistenB();
    await flushMicrotasks();
    expect(jsonCalls.filter(call => call.method === "PUT")).toHaveLength(2);
    unlistenB2();
    await flushMicrotasks();
    expect(jsonCalls.filter(call => call.method === "PUT")).toHaveLength(3);
    expect(jsonCalls[2]!.body).toEqual({ tabIds: [], version: 3 });
  });

  it("reconciles a chat opened while the stream was connecting with PUT then resync once confirmed", async () => {
    const unlistenA = webListen("tab-chat-msg-tab-a", () => {});
    expect(new URL(latestSub().path, window.location.origin).searchParams.get("chat_tabs")).toBe("tab-a");

    // Stream has NOT emitted placement-stream-ready yet. Open tab-b and start its snapshot.
    const unlistenB = webListen("tab-chat-msg-tab-b", () => {});
    let resolvePut!: (value: unknown) => void;
    jsonHandler = call => {
      if (call.method === "PUT") {
        return new Promise(resolve => { resolvePut = resolve; });
      }
      return Promise.resolve({ ok: true });
    };

    const interestWhileConnecting = claimChatStartInterest("tab-b");
    expect(interestWhileConnecting).toBeNull();
    expect(resyncs).toEqual([]);

    // Stream now connects with old ?chat_tabs=tab-a; client immediately sends PUT with tab-a + tab-b.
    latestSub().emit({ event_type: "placement-stream-ready", data: { stream_id: "s-late" } });
    expect(jsonCalls).toEqual([
      {
        method: "PUT",
        path: "/api/events/stream/s-late/chat-tabs",
        body: { tabIds: ["tab-a", "tab-b"], version: 1 },
      },
    ]);
    // Resync waits until PUT is confirmed by the daemon so the reattach sees the active filter.
    expect(resyncs).toEqual([]);
    resolvePut({ ok: true, applied: true });
    await flushMicrotasks();
    expect(resyncs).toEqual(["overflow"]);

    unlistenA();
    unlistenB();
  });

  it("replays with since and current chat_tabs on reconnect, and recovers cleanly on daemon boot-changed", async () => {
    const unlistenA = webListen("tab-chat-msg-tab-a", () => {});
    const sub1 = latestSub();
    sub1.emit({ event_type: "placement-stream-ready", data: { stream_id: "s-1" } });
    sub1.ready();
    // Filtered server frames keep prev_seq contiguous across skipped seqs (zero seq gaps).
    sub1.emit({ boot: "boot-1", seq: 2, prev_seq: null, event_type: "tab-chat-msg-tab-a", data: {} });
    sub1.emit({ boot: "boot-1", seq: 5, prev_seq: 2, event_type: "tab-chat-msg-tab-a", data: {} });
    expect(webEventSeqGaps()).toBe(0);

    // Open tab-b on live stream, then drop the stream.
    const unlistenB = webListen("tab-chat-msg-tab-b", () => {});
    expect(claimChatStartInterest("tab-b")).toEqual({
      eventStreamId: "s-1",
      chatTabs: ["tab-a", "tab-b"],
      chatTabsVersion: 1,
    });
    sub1.end({ reason: "eof" });
    await vi.advanceTimersByTimeAsync(5_000);

    // Reconnect carries both ?since=boot-1:5 and ?chat_tabs=tab-a,tab-b.
    expect(subs.length).toBeGreaterThanOrEqual(2);
    const sub2Url = new URL(latestSub().path, window.location.origin);
    expect(sub2Url.searchParams.get("since")).toBe("boot-1:5");
    expect(sub2Url.searchParams.get("chat_tabs")).toBe("tab-a,tab-b");

    // Daemon restarted in between -> placement-stream-ready + boot-changed overflow -> epoch_changed resync.
    const sub2 = latestSub();
    sub2.emit({ event_type: "placement-stream-ready", data: { stream_id: "s-2" } });
    sub2.emit({ event_type: "overflow", data: { reason: "boot-changed", boot: "boot-2", next_seq: 1 } });
    expect(resyncs).toEqual(["epoch_changed"]);
    expect(claimChatStartInterest("tab-b")).toEqual({
      eventStreamId: "s-2",
      chatTabs: ["tab-a", "tab-b"],
      chatTabsVersion: 1,
    });

    unlistenA();
    unlistenB();
  });

  it("stops sending PUTs without resync or delay when an older daemon returns 404, and re-enables on boot-changed", async () => {
    jsonHandler = async call => {
      if (call.method === "PUT") {
        throw new TransportError(404, call.path, "Not Found");
      }
      return { ok: true };
    };
    const unlistenA = webListen("tab-chat-msg-tab-a", () => {});
    latestSub().emit({ event_type: "placement-stream-ready", data: { stream_id: "s-old" } });

    // Leaving tab-a triggers one PUT which gets 404 from an older daemon.
    unlistenA();
    await flushMicrotasks();
    expect(jsonCalls.filter(call => call.method === "PUT")).toHaveLength(1);
    expect(resyncs).toEqual([]);

    // Subsequent chat opens/closes send zero PUTs and attach nothing to chat_start.
    const unlistenB = webListen("tab-chat-msg-tab-b", () => {});
    expect(claimChatStartInterest("tab-b")).toBeNull();
    await flushMicrotasks();
    unlistenB();
    await flushMicrotasks();
    expect(jsonCalls.filter(call => call.method === "PUT")).toHaveLength(1);
    expect(resyncs).toEqual([]);

    // After daemon restart/upgrade, new stream emits placement-stream-ready then boot-changed;
    // interest negotiation re-enables immediately with version 1 on the new stream.
    jsonHandler = async () => ({ ok: true, applied: true });
    latestSub().end({ reason: "eof" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(new URL(latestSub().path, window.location.origin).searchParams.get("chat_tabs")).toBeNull();
    latestSub().emit({ event_type: "placement-stream-ready", data: { stream_id: "s-upgraded" } });
    latestSub().emit({ event_type: "overflow", data: { reason: "boot-changed", boot: "boot-new", next_seq: 1 } });
    const unlistenC = webListen("tab-chat-msg-tab-c", () => {});
    expect(claimChatStartInterest("tab-c")).toEqual({
      eventStreamId: "s-upgraded",
      chatTabs: ["tab-c"],
      chatTabsVersion: 1,
    });

    // Resetting webEvents also clears the unsupported flag.
    resetWebEvents();
    expect(new URL(latestSub().path, window.location.origin).searchParams.get("chat_tabs")).toBe("tab-c");
    unlistenC();
  });
});
