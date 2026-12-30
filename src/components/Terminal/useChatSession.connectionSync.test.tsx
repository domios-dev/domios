import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HOST_LOADED_ROW_LIMIT, type HostTranscriptRow } from "@codeterm/chat-core";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { setEventStreamId } from "../../lib/eventStreamReady";
import { fireResync } from "../../lib/resync";
import { OutcomeUnknown, RetryableMuxError } from "../../lib/streamMux";
import { TERMINAL_VIEWER_RECONNECTED_EVENT } from "../../lib/terminalViewerEvents";
import type { StreamEnd, TransportClient } from "../../lib/transportClient";
import {
  __resetWebEventsForTest,
  bindWebEventsTransport,
  claimChatStartInterest,
  webListen,
} from "../../lib/webEvents";
import { clearHostChatPictures } from "./hostChatPictures";
import {
  DEFAULT_HOST_EPOCH,
  hostBackfillPage,
  hostChange,
  hostChatEvent,
  hostPage,
  hostPageResult,
  hostRow,
  hostStartChanges,
  hostStartPage,
} from "./hostTranscript.testSupport";
import { useChatSession } from "./useChatSession";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const AUTHORITY = { source_session_id: "claude-sess-1", session_binding_nonce: "nonce-1" };

function runningBashRow(id = "bash-1", seq = 1): HostTranscriptRow {
  return hostRow(id, seq, "npm test", {
    type: "tool_call",
    toolId: id,
    toolName: "Bash",
    toolStatus: "running",
    toolStartedAtMs: 1_000,
    timestamp: "2026-12-17T00:00:01.000Z",
  });
}

function completedBashRow(id = "bash-1", seq = 1): HostTranscriptRow {
  return hostRow(id, seq, "npm test", {
    type: "tool_call",
    toolId: id,
    toolName: "Bash",
    toolStatus: "completed",
    toolStartedAtMs: 1_000,
    toolCompletedAtMs: 2_000,
    toolExitCode: 0,
    toolResult: "all passed",
    timestamp: "2026-12-17T00:00:02.000Z",
  });
}

function assistantRow(id: string, content: string, seq = 2, timestamp = "2026-12-17T00:00:03.000Z"): HostTranscriptRow {
  return hostRow(id, seq, content, { timestamp });
}

function pageReply(
  subscriptionId: unknown,
  rows: HostTranscriptRow[],
  options: { epoch?: string; revision?: number; start?: number; end?: number; older?: "available" | "complete" | "lost" } = {},
) {
  return hostStartPage(subscriptionId, hostPage(rows, {
    epoch: options.epoch ?? DEFAULT_HOST_EPOCH,
    revision: options.revision ?? 1,
    start: options.start ?? 0,
    end: options.end ?? rows.length,
    older: options.older ?? "complete",
  }));
}

function setDocumentVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  Object.defineProperty(document, "hidden", { value: state === "hidden", configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
}

async function flush() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe("useChatSession connection sync & recovery", () => {
  let host: HTMLDivElement;
  let root: Root;
  let latest: ReturnType<typeof useChatSession> | undefined;
  let tabSeq = 0;

  function mountSession(tabId: string, active = true) {
    function Harness({ isActive }: { isActive: boolean }) {
      latest = useChatSession({
        tabId,
        agentSessionId: AUTHORITY.source_session_id,
        sessionBindingNonce: AUTHORITY.session_binding_nonce,
        active: isActive,
        retainAttachment: true,
      });
      return null;
    }
    return {
      render: async (isActive = active) => {
        await act(async () => {
          root.render(<Harness isActive={isActive} />);
        });
        await flush();
      },
    };
  }

  beforeEach(() => {
    clearHostChatPictures();
    setEventStreamId("fixture-stream");
    __resetWebEventsForTest();
    setDocumentVisibility("visible");
    latest = undefined;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    __setInvokeForTest(null);
    __setListenForTest(null);
    __resetWebEventsForTest();
    clearHostChatPictures();
    setEventStreamId(null);
  });

  it("forwards AbortSignal to chat_start and aborts it on unmount", async () => {
    const tabId = `conn-signal-${++tabSeq}`;
    const signals: unknown[] = [];
    __setListenForTest(async () => () => {});
    __setInvokeForTest((async (cmd: string, args: Record<string, unknown>) => {
      if (cmd !== "chat_start") return [];
      signals.push(args.signal);
      return new Promise(() => {});
    }) as never);

    const view = mountSession(tabId);
    await view.render(true);
    expect(signals).toHaveLength(1);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect((signals[0] as AbortSignal).aborted).toBe(false);

    await act(async () => root.unmount());
    expect((signals[0] as AbortSignal).aborted).toBe(true);
    root = createRoot(host);
  });

  it("recovers once when chat_start settles with TimeoutError instead of dropping into failed", async () => {
    const tabId = `conn-timeout-${++tabSeq}`;
    let starts = 0;
    __setListenForTest(async () => () => {});
    __setInvokeForTest((async (cmd: string, args: Record<string, unknown>) => {
      if (cmd !== "chat_start") return [];
      starts += 1;
      if (starts === 1) return pageReply(args.subscriptionId, [runningBashRow()], { revision: 1 });
      if (starts === 2) throw new DOMException("The operation timed out.", "TimeoutError");
      return pageReply(args.subscriptionId, [completedBashRow(), assistantRow("a-timeout", "Recovered after timeout", 2)], { revision: 2 });
    }) as never);

    const view = mountSession(tabId);
    await view.render(true);
    expect(latest?.attachmentState).toBe("attached");

    await act(async () => {
      setDocumentVisibility("hidden");
      setDocumentVisibility("visible");
    });
    await flush();

    expect(starts).toBe(3);
    expect(latest?.attachmentState).toBe("attached");
    expect(latest?.allMessages.find(m => m.id === "bash-1")?.toolStatus).toBe("completed");
  });

  it("aborts a hung attach when a wake/reconnect raises the wanted generation", async () => {
    const tabId = `conn-hung-supersede-${++tabSeq}`;
    const startCalls: Array<{ subscriptionId: unknown; signal: unknown }> = [];
    __setListenForTest(async () => () => {});
    __setInvokeForTest((async (cmd: string, args: Record<string, unknown>) => {
      if (cmd !== "chat_start") return [];
      startCalls.push({ subscriptionId: args.subscriptionId, signal: args.signal });
      if (startCalls.length === 1) return pageReply(args.subscriptionId, [runningBashRow()], { revision: 1 });
      if (startCalls.length === 2) return new Promise(() => {});
      return pageReply(args.subscriptionId, [completedBashRow(), assistantRow("a-1", "Done long ago", 2)], { revision: 2 });
    }) as never);

    const view = mountSession(tabId);
    await view.render(true);
    expect(latest?.attachmentState).toBe("attached");
    expect(latest?.allMessages[0]?.toolStatus).toBe("running");

    await act(async () => {
      setDocumentVisibility("hidden");
      setDocumentVisibility("visible");
    });
    await flush();
    expect(startCalls).toHaveLength(2);
    expect(latest?.attachmentState).toBe("attaching");
    expect((startCalls[1].signal as AbortSignal).aborted).toBe(false);

    await act(async () => {
      window.dispatchEvent(new Event(TERMINAL_VIEWER_RECONNECTED_EVENT));
    });
    await flush();
    expect((startCalls[1].signal as AbortSignal).aborted).toBe(true);
    expect(startCalls).toHaveLength(3);
    expect(latest?.attachmentState).toBe("attached");
    expect(latest?.allMessages.find(m => m.id === "bash-1")?.toolStatus).toBe("completed");
    expect(latest?.allMessages.some(m => m.id === "a-1")).toBe(true);
  });

  it("surfaces lasting failure after two consecutive interrupted reads and still adopts live updates", async () => {
    const tabId = `conn-double-interrupted-${++tabSeq}`;
    let starts = 0;
    let liveHandler: ((ev: { payload: unknown }) => void) | null = null;
    __setListenForTest(async (event, handler) => {
      if (event === `tab-chat-msg-${tabId}`) liveHandler = handler as (ev: { payload: unknown }) => void;
      return () => {};
    });
    __setInvokeForTest((async (cmd: string, args: Record<string, unknown>) => {
      if (cmd !== "chat_start") return [];
      starts += 1;
      if (starts === 1) return pageReply(args.subscriptionId, [runningBashRow()], { revision: 1 });
      if (starts === 2) throw new RetryableMuxError(`/api/tabs/${tabId}/chat-raw/start`, "Carrier lost");
      if (starts === 3) throw new OutcomeUnknown("POST", `/api/tabs/${tabId}/chat-raw/start`, "Reconnect drop");
      return pageReply(args.subscriptionId, [completedBashRow(), assistantRow("a-ok", "Recovered", 2)], { revision: 2 });
    }) as never);

    const view = mountSession(tabId);
    await view.render(true);
    expect(latest?.attachmentState).toBe("attached");

    await act(async () => {
      setDocumentVisibility("hidden");
      setDocumentVisibility("visible");
    });
    await flush();
    expect(starts).toBe(3);
    expect(latest?.attachmentState).toBe("failed");
    expect(latest?.error).toBeTruthy();

    await act(async () => {
      liveHandler?.({
        payload: hostChatEvent(tabId, hostChange(3, {
          epoch: DEFAULT_HOST_EPOCH,
          upserts: [completedBashRow(), assistantRow("a-live", "Live update after interruption", 3)],
        })),
      });
    });
    await flush();
    // Live event in "failed" must NOT attach without a snapshot: it buffers, triggers snapshot #4,
    // commits snapshot ("a-ok") FIRST, and replays "a-live" AFTER it.
    expect(starts).toBe(4);
    expect(latest?.attachmentState).toBe("attached");
    expect(latest?.error).toBeNull();
    expect(latest?.allMessages.find(m => m.id === "bash-1")?.toolStatus).toBe("completed");
    expect(latest?.allMessages.map(m => m.id)).toContain("a-ok");
    expect(latest?.allMessages.map(m => m.id)).toContain("a-live");
    const okIdx = latest!.allMessages.findIndex(m => m.id === "a-ok");
    const liveIdx = latest!.allMessages.findIndex(m => m.id === "a-live");
    expect(okIdx).toBeLessThan(liveIdx);
  });

  it("never marks a failed chat attached from a live event before snapshot lands, and bounds retries when recovery keeps failing", async () => {
    const tabId = `conn-failed-live-bounded-${++tabSeq}`;
    let starts = 0;
    let resolveRecovery!: (value: unknown) => void;
    let liveHandler: ((ev: { payload: unknown }) => void) | null = null;
    __setListenForTest(async (event, handler) => {
      if (event === `tab-chat-msg-${tabId}`) liveHandler = handler as (ev: { payload: unknown }) => void;
      return () => {};
    });
    __setInvokeForTest((async (cmd: string, args: Record<string, unknown>) => {
      if (cmd !== "chat_start") return [];
      starts += 1;
      if (starts === 1) return pageReply(args.subscriptionId, [runningBashRow()], { revision: 1 });
      if (starts === 2) throw new Error("server_unavailable");
      if (starts === 3) return new Promise((_resolve, reject) => { resolveRecovery = reject; });
      return pageReply(args.subscriptionId, [completedBashRow()], { revision: 2 });
    }) as never);

    const view = mountSession(tabId);
    await view.render(true);
    await act(async () => {
      setDocumentVisibility("hidden");
      setDocumentVisibility("visible");
    });
    await flush();
    expect(starts).toBe(2);
    expect(latest?.attachmentState).toBe("failed");

    // Live event while failed buffers (does not paint or markAttached) and starts ONE recovery chat_start (#3).
    await act(async () => {
      liveHandler?.({
        payload: hostChatEvent(tabId, hostChange(2, {
          epoch: DEFAULT_HOST_EPOCH,
          upserts: [assistantRow("a-buffered", "Buffered during failed", 2)],
        })),
      });
    });
    await flush();
    expect(starts).toBe(3);
    expect(latest?.attachmentState).toBe("attaching");
    expect(latest?.allMessages.some(m => m.id === "a-buffered")).toBe(false);

    // Recovery #3 also fails -> returns to failed; further live events must NOT spin chat_start.
    await act(async () => {
      resolveRecovery(new Error("still_unavailable"));
    });
    await flush();
    expect(latest?.attachmentState).toBe("failed");

    await act(async () => {
      liveHandler?.({
        payload: hostChatEvent(tabId, hostChange(3, {
          epoch: DEFAULT_HOST_EPOCH,
          upserts: [assistantRow("a-buffered-2", "Second live event", 3)],
        })),
      });
    });
    await flush();
    expect(starts).toBe(3);
    expect(latest?.attachmentState).toBe("failed");
    expect(latest?.allMessages.some(m => m.id === "a-buffered-2")).toBe(false);
  });

  it("surfaces lasting failure after two consecutive AbortErrors without parking silently in idle", async () => {
    const tabId = `conn-double-abort-${++tabSeq}`;
    let starts = 0;
    __setListenForTest(async () => () => {});
    __setInvokeForTest((async (cmd: string, args: Record<string, unknown>) => {
      if (cmd !== "chat_start") return [];
      starts += 1;
      if (starts === 1) return pageReply(args.subscriptionId, [runningBashRow()], { revision: 1 });
      if (starts <= 3) throw new DOMException("Aborted", "AbortError");
      return pageReply(args.subscriptionId, [completedBashRow()], { revision: 2 });
    }) as never);

    const view = mountSession(tabId);
    await view.render(true);
    await act(async () => {
      setDocumentVisibility("hidden");
      setDocumentVisibility("visible");
    });
    await flush();

    expect(starts).toBe(3);
    expect(latest?.attachmentState).toBe("failed");
    expect(latest?.error).toBeTruthy();

    await act(async () => latest?.retry());
    await flush();
    expect(starts).toBe(4);
    expect(latest?.attachmentState).toBe("attached");
    expect(latest?.allMessages.find(m => m.id === "bash-1")?.toolStatus).toBe("completed");
  });

  it("supersedes an in-flight attach when overflow resync arrives", async () => {
    const tabId = `conn-overflow-attaching-${++tabSeq}`;
    let resolveSecondStart!: (value: unknown) => void;
    let secondSubId: unknown;
    let starts = 0;
    __setListenForTest(async () => () => {});
    __setInvokeForTest((async (cmd: string, args: Record<string, unknown>) => {
      if (cmd !== "chat_start") return [];
      starts += 1;
      if (starts === 1) return pageReply(args.subscriptionId, [runningBashRow()], { revision: 1 });
      if (starts === 2) {
        secondSubId = args.subscriptionId;
        return new Promise(resolve => { resolveSecondStart = resolve; });
      }
      return pageReply(args.subscriptionId, [completedBashRow(), assistantRow("a-post-overflow", "Post-overflow answer", 2)], { revision: 2 });
    }) as never);

    const view = mountSession(tabId);
    await view.render(true);

    await act(async () => {
      setDocumentVisibility("hidden");
      setDocumentVisibility("visible");
    });
    await flush();
    expect(starts).toBe(2);
    expect(latest?.attachmentState).toBe("attaching");

    await act(async () => {
      fireResync("overflow");
    });
    await flush();

    await act(async () => {
      resolveSecondStart(pageReply(secondSubId, [runningBashRow()], { revision: 1 }));
    });
    await flush();

    expect(starts).toBe(3);
    expect(latest?.attachmentState).toBe("attached");
    expect(latest?.allMessages.find(m => m.id === "bash-1")?.toolStatus).toBe("completed");
  });

  it("caps live events queued during attaching and runs one follow-up attach after overflow", async () => {
    const tabId = `conn-pending-overflow-${++tabSeq}`;
    let resolveSecondStart!: (value: unknown) => void;
    let secondSubId: unknown;
    let liveHandler: ((ev: { payload: unknown }) => void) | null = null;
    let starts = 0;
    __setListenForTest(async (event, handler) => {
      if (event === `tab-chat-msg-${tabId}`) liveHandler = handler as (ev: { payload: unknown }) => void;
      return () => {};
    });
    __setInvokeForTest((async (cmd: string, args: Record<string, unknown>) => {
      if (cmd !== "chat_start") return [];
      starts += 1;
      if (starts === 1) return pageReply(args.subscriptionId, [runningBashRow()], { revision: 1 });
      if (starts === 2) {
        secondSubId = args.subscriptionId;
        return new Promise(resolve => { resolveSecondStart = resolve; });
      }
      return pageReply(args.subscriptionId, [completedBashRow(), assistantRow("a-final", "Fresh after overflow", 2)], { revision: 700 });
    }) as never);

    const view = mountSession(tabId);
    await view.render(true);

    await act(async () => {
      setDocumentVisibility("hidden");
      setDocumentVisibility("visible");
    });
    await flush();
    expect(latest?.attachmentState).toBe("attaching");

    await act(async () => {
      for (let i = 0; i < 300; i++) {
        liveHandler?.({
          payload: hostChatEvent(tabId, hostChange(2 + i, {
            epoch: DEFAULT_HOST_EPOCH,
            upserts: [assistantRow(`live-${i}`, `chunk ${i}`, 10 + i, `2026-12-17T01:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`)],
          })),
        });
      }
    });
    await flush();

    await act(async () => {
      resolveSecondStart(pageReply(secondSubId, [runningBashRow()], { revision: 1 }));
    });
    await flush();

    expect(starts).toBe(3);
    expect(latest?.attachmentState).toBe("attached");
    expect(latest?.allMessages.find(m => m.id === "bash-1")?.toolStatus).toBe("completed");
  });

  it("does not double-read on a normal wake", async () => {
    const tabId = `conn-single-wake-${++tabSeq}`;
    let starts = 0;
    __setListenForTest(async () => () => {});
    __setInvokeForTest((async (cmd: string, args: Record<string, unknown>) => {
      if (cmd !== "chat_start") return [];
      starts += 1;
      return pageReply(args.subscriptionId, [completedBashRow()], { revision: 1 });
    }) as never);

    const view = mountSession(tabId);
    await view.render(true);
    expect(starts).toBe(1);

    await act(async () => {
      setDocumentVisibility("hidden");
      setDocumentVisibility("visible");
    });
    await flush();
    expect(starts).toBe(2);
    expect(latest?.attachmentState).toBe("attached");
  });

  it("supersedes an in-flight attach when SSE reconnects with a new stream_id (s-1 -> s-2)", async () => {
    const tabId = `conn-stream-id-race-${++tabSeq}`;
    setEventStreamId(null);
    interface Sub {
      emit: (frame: unknown) => void;
      ready: () => void;
      end: (outcome: StreamEnd) => void;
    }
    const subs: Sub[] = [];
    const mockClient = {
      origin: () => "http://127.0.0.1:7686",
      currentToken: () => "tok",
      json: async () => ({ ok: true, applied: true }),
      subscribe: (_path: string, handler: (name: string, data: unknown) => void, init?: { onReady?: () => void; onEnd?: (e: StreamEnd) => void }) => {
        const sub: Sub = {
          emit: frame => handler("message", frame),
          ready: () => init?.onReady?.(),
          end: outcome => init?.onEnd?.(outcome),
        };
        subs.push(sub);
        return () => {};
      },
    } as unknown as TransportClient;
    bindWebEventsTransport(mockClient);

    let resolveSecondStart!: (value: unknown) => void;
    let secondSubId: unknown;
    const claimedStreams: Array<string | null> = [];
    let starts = 0;

    __setListenForTest(async (event, handler) => webListen(event, handler as (e: { payload: unknown }) => void));
    __setInvokeForTest((async (cmd: string, args: Record<string, unknown>) => {
      if (cmd !== "chat_start") return [];
      starts += 1;
      claimedStreams.push(claimChatStartInterest(tabId)?.eventStreamId ?? null);
      if (starts === 1) return pageReply(args.subscriptionId, [runningBashRow()], { revision: 1 });
      if (starts === 2) {
        secondSubId = args.subscriptionId;
        return new Promise(resolve => { resolveSecondStart = resolve; });
      }
      return pageReply(args.subscriptionId, [completedBashRow(), assistantRow("a-s2", "Anchored to s-2", 2)], { revision: 2 });
    }) as never);

    const view = mountSession(tabId);
    await view.render(true);
    await act(async () => {
      subs[0].ready();
      subs[0].emit({ event_type: "placement-stream-ready", data: { stream_id: "s-1" } });
    });
    await flush();

    await act(async () => {
      setDocumentVisibility("hidden");
      setDocumentVisibility("visible");
    });
    await flush();
    expect(starts).toBe(2);
    expect(claimedStreams[1]).toBe("s-1");
    expect(latest?.attachmentState).toBe("attaching");

    await act(async () => {
      subs[0].end({ reason: "eof" });
    });
    await flush();
    await act(async () => {
      setDocumentVisibility("hidden");
      setDocumentVisibility("visible");
    });
    await flush();
    expect(subs.length).toBeGreaterThanOrEqual(2);

    await act(async () => {
      subs[subs.length - 1].ready();
      subs[subs.length - 1].emit({ event_type: "placement-stream-ready", data: { stream_id: "s-2" } });
    });
    await flush();

    await act(async () => {
      resolveSecondStart(pageReply(secondSubId, [runningBashRow()], { revision: 1 }));
    });
    await flush();

    expect(claimedStreams).toContain("s-2");
    expect(latest?.allMessages.find(m => m.id === "bash-1")?.toolStatus).toBe("completed");
  });

  it("defers reconnect chat_start on onReady until placement-stream-ready publishes the new stream id", async () => {
    const tabId = `conn-onready-stream-id-${++tabSeq}`;
    setEventStreamId(null);
    interface Sub {
      emit: (frame: unknown) => void;
      ready: () => void;
      end: (outcome: StreamEnd) => void;
    }
    const subs: Sub[] = [];
    const mockClient = {
      origin: () => "http://127.0.0.1:7686",
      currentToken: () => "tok",
      json: async () => ({ ok: true, applied: true }),
      subscribe: (_path: string, handler: (name: string, data: unknown) => void, init?: { onReady?: () => void; onEnd?: (e: StreamEnd) => void }) => {
        const sub: Sub = {
          emit: frame => handler("message", frame),
          ready: () => init?.onReady?.(),
          end: outcome => init?.onEnd?.(outcome),
        };
        subs.push(sub);
        return () => {};
      },
    } as unknown as TransportClient;
    bindWebEventsTransport(mockClient);

    const claimedStreams: Array<string | null> = [];
    __setListenForTest(async (event, handler) => webListen(event, handler as (e: { payload: unknown }) => void));
    __setInvokeForTest((async (cmd: string, args: Record<string, unknown>) => {
      if (cmd !== "chat_start") return [];
      claimedStreams.push(claimChatStartInterest(tabId)?.eventStreamId ?? null);
      return pageReply(args.subscriptionId, [completedBashRow()], { revision: 1 });
    }) as never);

    const view = mountSession(tabId);
    await view.render(true);
    await act(async () => {
      subs[0].ready();
      subs[0].emit({ event_type: "placement-stream-ready", data: { stream_id: "s-1" } });
    });
    await flush();
    const startsBeforeReconnect = claimedStreams.length;

    // Network reconnect without visibility toggle: onReady arrives before placement-stream-ready(s-2).
    await act(async () => {
      subs[0].end({ reason: "eof" });
    });
    await flush();
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    const { wakeWebEvents } = await import("../../lib/webEvents");
    await act(async () => {
      wakeWebEvents();
    });
    await flush();
    expect(subs.length).toBe(2);

    // onReady fires BEFORE placement-stream-ready: must NOT run a premature chat_start with null stream id.
    await act(async () => {
      subs[1].ready();
    });
    await flush();
    expect(claimedStreams).toHaveLength(startsBeforeReconnect);

    // placement-stream-ready(s-2) arrives -> ONE reconnect chat_start runs claiming s-2.
    await act(async () => {
      subs[1].emit({ event_type: "placement-stream-ready", data: { stream_id: "s-2" } });
    });
    await flush();
    expect(claimedStreams).toHaveLength(startsBeforeReconnect + 1);
    expect(claimedStreams[claimedStreams.length - 1]).toBe("s-2");

    // Reconnect where first frame is overflow (no placement-stream-ready): coalesces into ONE chat_start (never two).
    const startsBeforeOverflow = claimedStreams.length;
    await act(async () => {
      subs[1].end({ reason: "eof" });
    });
    await flush();
    await act(async () => {
      wakeWebEvents();
    });
    await flush();
    expect(subs.length).toBe(3);
    await act(async () => {
      subs[2].ready();
      subs[2].emit({ event_type: "overflow", data: { reason: "lagged", boot: "boot-1", next_seq: 10 } });
    });
    await flush();
    expect(claimedStreams).toHaveLength(startsBeforeOverflow + 1);
  });

  it("wires epoch transitions on chat_start pages, live events, and replayed buffered events", async () => {
    const tabId = `conn-item-cursor-${++tabSeq}`;
    let liveHandler: ((ev: { payload: unknown }) => void) | null = null;
    let resolveSecondStart!: (value: unknown) => void;
    let secondSubId: unknown;
    let starts = 0;
    __setListenForTest(async (event, handler) => {
      if (event === `tab-chat-msg-${tabId}`) liveHandler = handler as (ev: { payload: unknown }) => void;
      return () => {};
    });
    __setInvokeForTest((async (cmd: string, args: Record<string, unknown>) => {
      if (cmd !== "chat_start") return [];
      starts += 1;
      if (starts === 1) {
        return pageReply(args.subscriptionId, [runningBashRow()], { epoch: "epoch-1", revision: 1 });
      }
      if (starts === 2) {
        secondSubId = args.subscriptionId;
        return new Promise(resolve => { resolveSecondStart = resolve; });
      }
      return pageReply(
        args.subscriptionId,
        [completedBashRow(), assistantRow("a-e2", "Fresh epoch-2", 2), assistantRow("a-fresh-e2", "Fresh epoch-2 live", 3)],
        { epoch: "epoch-2", revision: 2 },
      );
    }) as never);

    const view = mountSession(tabId);
    await view.render(true);
    expect(latest?.allMessages.find(m => m.id === "bash-1")?.toolStatus).toBe("running");

    await act(async () => {
      liveHandler?.({
        payload: hostChatEvent(tabId, hostChange(2, {
          epoch: "epoch-1",
          upserts: [assistantRow("a-e1-live", "Epoch 1 live", 2)],
        })),
      });
    });
    await flush();
    expect(latest?.allMessages.map(m => m.id)).toContain("a-e1-live");

    await act(async () => {
      setDocumentVisibility("hidden");
      setDocumentVisibility("visible");
    });
    await flush();
    expect(starts).toBe(2);

    // Stale epoch-1 live event arrives while attach #2 is in flight, followed by fresh epoch-2 live event.
    await act(async () => {
      liveHandler?.({
        payload: hostChatEvent(tabId, hostChange(3, {
          epoch: "epoch-1",
          upserts: [assistantRow("a-stale-e1", "Stale epoch-1", 3)],
        })),
      });
      liveHandler?.({
        payload: hostChatEvent(tabId, hostChange(2, {
          epoch: "epoch-2",
          upserts: [assistantRow("a-fresh-e2", "Fresh epoch-2 live", 3)],
        })),
      });
    });

    await act(async () => {
      resolveSecondStart(pageReply(
        secondSubId,
        [completedBashRow(), assistantRow("a-e2", "Fresh epoch-2", 2)],
        { epoch: "epoch-2", revision: 1 },
      ));
    });
    await flush();

    // Epoch-2 snapshot supersedes epoch-1 rows and replay keeps epoch-2 live event without losing completion.
    expect(latest?.allMessages.find(m => m.id === "bash-1")?.toolStatus).toBe("completed");
    expect(latest?.allMessages.map(m => m.id)).toContain("a-e2");
    expect(latest?.allMessages.map(m => m.id)).toContain("a-fresh-e2");
    expect(latest?.allMessages.map(m => m.id)).not.toContain("a-stale-e1");
  });

  it("keeps held messages immediately visible on tab switch and revalidates via knownCut", async () => {
    const tabId = `conn-warm-switch-${++tabSeq}`;
    let starts = 0;
    const seenKnown: unknown[] = [];
    let secondSubId: unknown;
    let resolveSecondStart!: (value: unknown) => void;
    __setListenForTest(async () => () => {});
    __setInvokeForTest((async (cmd: string, args: Record<string, unknown>) => {
      if (cmd !== "chat_start") return [];
      starts += 1;
      seenKnown.push(args.knownCut);
      if (starts === 1) {
        return pageReply(args.subscriptionId, [assistantRow("m-1", "Earlier", 1), assistantRow("m-2", "Latest", 2)], {
          epoch: "ep-warm",
          revision: 1,
          start: 10,
          end: 12,
        });
      }
      secondSubId = args.subscriptionId;
      return new Promise((resolve) => {
        resolveSecondStart = resolve;
      });
    }) as never);

    const view = mountSession(tabId);
    await view.render(true);
    expect(latest?.loading).toBe(false);
    expect(latest?.attachmentState).toBe("attached");
    expect(latest?.allMessages.map(m => m.id)).toEqual(["m-1", "m-2"]);

    // Switch away to another tab, then switch back.
    await view.render(false);
    await view.render(true);

    // Even before chat_start #2 resolves, the held window is already visible.
    expect(starts).toBe(2);
    expect(latest?.hasHeldWindow).toBe(true);
    expect(latest?.allMessages.map(m => m.id)).toEqual(["m-1", "m-2"]);
    expect(seenKnown[1]).toEqual({ epoch: "ep-warm", revision: 1 });

    // Server answers zero changes; held messages remain intact and attachment settles cleanly.
    await act(async () => {
      resolveSecondStart(hostStartChanges(secondSubId, "ep-warm", 1, []));
    });
    await flush();
    expect(latest?.loading).toBe(false);
    expect(latest?.attachmentState).toBe("attached");
    expect(latest?.allMessages.map(m => m.id)).toEqual(["m-1", "m-2"]);
  });

  it.each([1, 2])("lets the owning host decide a retained cut against revision floor %s", async floor => {
    const tabId = `conn-evicted-tail-${++tabSeq}`;
    let starts = 0;
    const seenKnown: unknown[] = [];
    let oldestRevision = 1;
    const total = HOST_LOADED_ROW_LIMIT + 100;
    const allRows = Array.from({ length: total }, (_, index) =>
      assistantRow(`row-${index}`, `Row ${index}`, index),
    );
    __setListenForTest(async () => () => {});
    __setInvokeForTest((async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === "chat_start") {
        starts += 1;
        seenKnown.push(args.knownCut);
        if (starts === 1) {
          return pageReply(args.subscriptionId, allRows, { epoch: "ep-evict", revision: 1, start: 0, end: total, older: "complete" });
        }
        const known = args.knownCut as { epoch: string; revision: number } | undefined;
        if (known?.epoch === "ep-evict" && known.revision >= oldestRevision) {
          return hostStartChanges(args.subscriptionId, "ep-evict", 1, []);
        }
        return pageReply(args.subscriptionId, [assistantRow("fresh-tail", "Fresh server tail", total)], {
          epoch: "ep-evict",
          revision: 2,
          start: total,
          end: total + 1,
          older: "available",
        });
      }
      if (cmd === "chat_page") {
        return hostPageResult(hostPage(allRows.slice(0, 100), { epoch: "ep-evict", revision: 1, start: 0, end: 100, older: "complete" }));
      }
      if (cmd === "chat_backfill") {
        return hostBackfillPage(hostPage(allRows.slice(0, 100), { epoch: "ep-evict", revision: 1, start: 0, end: 100, older: "complete" }));
      }
      return [];
    }) as never);

    const view = mountSession(tabId);
    await view.render(true);
    expect(starts).toBe(1);
    expect(latest?.attachmentState).toBe("attached");

    // Page into older history so the newer tail is evicted (afterId != null).
    await act(async () => { latest?.loadOlder(false); });
    await flush();
    expect(latest?.hasNewerMessages).toBe(true);

    const readingWindow = latest!.allMessages.map(message => message.id);
    oldestRevision = floor;
    await view.render(false);
    await view.render(true);
    expect(starts).toBe(2);
    expect(seenKnown[1]).toEqual({ epoch: "ep-evict", revision: 1 });
    if (floor === 1) expect(latest?.allMessages.map(m => m.id)).toEqual(readingWindow);
    else expect(latest?.allMessages.map(m => m.id)).toContain("fresh-tail");
  });
});
