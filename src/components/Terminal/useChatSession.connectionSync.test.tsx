import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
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
import { chatBodyView, chatRowVisible } from "./chatBodyVisibility";
import { clearTranscriptWindows } from "./transcriptStore";
import { useChatSession } from "./useChatSession";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const AUTHORITY = { source_session_id: "claude-sess-1", session_binding_nonce: "nonce-1" };

function runningBashRow(id = "bash-1"): NormalizedChatMessage {
  return {
    id,
    type: "tool_call",
    toolId: id,
    toolName: "Bash",
    toolStatus: "running",
    toolStartedAtMs: 1_000,
    content: "npm test",
    timestamp: "2026-12-17T00:00:01.000Z",
  };
}

function completedBashRow(id = "bash-1"): NormalizedChatMessage {
  return {
    id,
    type: "tool_call",
    toolId: id,
    toolName: "Bash",
    toolStatus: "completed",
    toolStartedAtMs: 1_000,
    toolCompletedAtMs: 2_000,
    toolExitCode: 0,
    toolResult: "all passed",
    content: "npm test",
    timestamp: "2026-12-17T00:00:02.000Z",
  };
}

function assistantRow(id: string, content: string, timestamp = "2026-12-17T00:00:03.000Z"): NormalizedChatMessage {
  return { id, type: "assistant", content, timestamp };
}

function itemSnapshot(subscriptionId: unknown, messages: NormalizedChatMessage[], start = 0, end = messages.length) {
  return {
    ...AUTHORITY,
    subscription_id: subscriptionId,
    kind: "snapshot",
    offset_kind: "items",
    start_offset: start,
    offset: end,
    pending: false,
    text: "",
    messages,
  };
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
    clearTranscriptWindows();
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
    clearTranscriptWindows();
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
      if (starts === 1) return itemSnapshot(args.subscriptionId, [runningBashRow()]);
      if (starts === 2) throw new DOMException("The operation timed out.", "TimeoutError");
      return itemSnapshot(args.subscriptionId, [completedBashRow(), assistantRow("a-timeout", "Recovered after timeout")]);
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
      if (startCalls.length === 1) return itemSnapshot(args.subscriptionId, [runningBashRow()]);
      if (startCalls.length === 2) return new Promise(() => {});
      return itemSnapshot(args.subscriptionId, [completedBashRow(), assistantRow("a-1", "Done long ago")]);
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
      if (starts === 1) return itemSnapshot(args.subscriptionId, [runningBashRow()]);
      if (starts === 2) throw new RetryableMuxError(`/api/tabs/${tabId}/chat-raw/start`, "Carrier lost");
      if (starts === 3) throw new OutcomeUnknown("POST", `/api/tabs/${tabId}/chat-raw/start`, "Reconnect drop");
      return itemSnapshot(args.subscriptionId, [completedBashRow(), assistantRow("a-ok", "Recovered")]);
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
        payload: {
          tab_id: tabId,
          ...AUTHORITY,
          messages: [completedBashRow(), assistantRow("a-live", "Live update after interruption")],
        },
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
      if (starts === 1) return itemSnapshot(args.subscriptionId, [runningBashRow()]);
      if (starts === 2) throw new Error("server_unavailable");
      if (starts === 3) return new Promise((_resolve, reject) => { resolveRecovery = reject; });
      return itemSnapshot(args.subscriptionId, [completedBashRow()]);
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
        payload: {
          tab_id: tabId,
          ...AUTHORITY,
          messages: [assistantRow("a-buffered", "Buffered during failed")],
        },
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
        payload: {
          tab_id: tabId,
          ...AUTHORITY,
          messages: [assistantRow("a-buffered-2", "Second live event")],
        },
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
      if (starts === 1) return itemSnapshot(args.subscriptionId, [runningBashRow()]);
      if (starts <= 3) throw new DOMException("Aborted", "AbortError");
      return itemSnapshot(args.subscriptionId, [completedBashRow()]);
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

  it("exits attaching on unadoptable snapshot with unchanged authority, shows notice beside kept rows, and allows retry", async () => {
    const tabId = `conn-mismatch-${++tabSeq}`;
    let starts = 0;
    __setListenForTest(async () => () => {});
    __setInvokeForTest((async (cmd: string, args: Record<string, unknown>) => {
      if (cmd !== "chat_start") return [];
      starts += 1;
      if (starts === 1) return itemSnapshot(args.subscriptionId, [runningBashRow()]);
      if (starts === 2) {
        return {
          ...itemSnapshot(args.subscriptionId, []),
          source_session_id: "stale-other-session",
          session_binding_nonce: "other-nonce",
        };
      }
      return itemSnapshot(args.subscriptionId, [completedBashRow(), assistantRow("a-m", "Recovered")]);
    }) as never);

    const view = mountSession(tabId);
    await view.render(true);
    expect(latest?.snapshotReady).toBe(true);

    await act(async () => {
      setDocumentVisibility("hidden");
      setDocumentVisibility("visible");
    });
    await flush();

    const renderedView = chatBodyView({
      snapshotReady: latest?.snapshotReady,
      hasTranscript: (latest?.allMessages.length ?? 0) > 0,
      chatLoading: latest?.loading ?? false,
      unavailable: latest?.transcriptUnavailable ?? null,
      bootView: { kind: "none" },
      attachmentError: latest?.attachmentState === "failed" ? latest?.error : null,
    });
    expect(latest?.attachmentState).toBe("failed");
    expect(renderedView).toEqual({ kind: "failed", reason: "authority_mismatch" });
    expect(chatRowVisible(latest!.allMessages[0]!, {
      setupView: renderedView,
      showRemoteState: false,
      snapshotReady: latest!.snapshotReady,
      hasHeldWindow: false,
      firstTurnReady: false,
      attachmentState: latest!.attachmentState,
      localFirstTurnSends: [],
      undelivered: [],
    })).toBe(true);

    await act(async () => latest?.retry());
    await flush();
    expect(starts).toBe(3);
    expect(latest?.attachmentState).toBe("attached");
    expect(latest?.transcriptUnavailable).toBeNull();
    expect(latest?.allMessages.find(m => m.id === "bash-1")?.toolStatus).toBe("completed");
  });

  it("supersedes an in-flight attach when overflow resync arrives", async () => {
    const tabId = `conn-overflow-attaching-${++tabSeq}`;
    let resolveSecondStart!: (value: unknown) => void;
    let starts = 0;
    __setListenForTest(async () => () => {});
    __setInvokeForTest((async (cmd: string, args: Record<string, unknown>) => {
      if (cmd !== "chat_start") return [];
      starts += 1;
      if (starts === 1) return itemSnapshot(args.subscriptionId, [runningBashRow()]);
      if (starts === 2) return new Promise(resolve => { resolveSecondStart = resolve; });
      return itemSnapshot(args.subscriptionId, [completedBashRow(), assistantRow("a-post-overflow", "Post-overflow answer")]);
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
      resolveSecondStart(itemSnapshot("sub-pre-overflow", [runningBashRow()]));
    });
    await flush();

    expect(starts).toBe(3);
    expect(latest?.attachmentState).toBe("attached");
    expect(latest?.allMessages.find(m => m.id === "bash-1")?.toolStatus).toBe("completed");
  });

  it("caps live events queued during attaching and runs one follow-up attach after overflow", async () => {
    const tabId = `conn-pending-overflow-${++tabSeq}`;
    let resolveSecondStart!: (value: unknown) => void;
    let liveHandler: ((ev: { payload: unknown }) => void) | null = null;
    let starts = 0;
    __setListenForTest(async (event, handler) => {
      if (event === `tab-chat-msg-${tabId}`) liveHandler = handler as (ev: { payload: unknown }) => void;
      return () => {};
    });
    __setInvokeForTest((async (cmd: string, args: Record<string, unknown>) => {
      if (cmd !== "chat_start") return [];
      starts += 1;
      if (starts === 1) return itemSnapshot(args.subscriptionId, [runningBashRow()]);
      if (starts === 2) return new Promise(resolve => { resolveSecondStart = resolve; });
      return itemSnapshot(args.subscriptionId, [completedBashRow(), assistantRow("a-final", "Fresh after overflow")]);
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
      for (let i = 0; i < 600; i++) {
        liveHandler?.({
          payload: {
            tab_id: tabId,
            ...AUTHORITY,
            messages: [assistantRow(`live-${i}`, `chunk ${i}`, `2026-12-17T01:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`)],
          },
        });
      }
    });
    await flush();
    expect(starts).toBe(2);

    await act(async () => {
      resolveSecondStart(itemSnapshot("sub-2", [runningBashRow()]));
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
      return itemSnapshot(args.subscriptionId, [completedBashRow()]);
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
    const claimedStreams: Array<string | null> = [];
    let starts = 0;

    __setListenForTest(async (event, handler) => webListen(event, handler as (e: { payload: unknown }) => void));
    __setInvokeForTest((async (cmd: string, args: Record<string, unknown>) => {
      if (cmd !== "chat_start") return [];
      starts += 1;
      claimedStreams.push(claimChatStartInterest(tabId)?.eventStreamId ?? null);
      if (starts === 1) return itemSnapshot(args.subscriptionId, [runningBashRow()]);
      if (starts === 2) return new Promise(resolve => { resolveSecondStart = resolve; });
      return itemSnapshot(args.subscriptionId, [completedBashRow(), assistantRow("a-s2", "Anchored to s-2")]);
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
      resolveSecondStart(itemSnapshot("sub-stale", [runningBashRow()]));
    });
    await flush();

    expect(claimedStreams).toContain("s-2");
    expect(latest?.allMessages.find(m => m.id === "bash-1")?.toolStatus).toBe("completed");
  });

  it("defers reconnect chat_start on onReady until placement-stream-ready publishes the new stream id", async () => {
    const tabId = `conn-onready-stream-id-${++tabSeq}`;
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
      return itemSnapshot(args.subscriptionId, [completedBashRow()]);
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
    // Open stream 2 via wakeWebEvents (simulated by visibilitychange hidden->visible or direct wake):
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

  it("wires item-counting cursors on chat_start snapshots, live events, and replayed buffered events", async () => {
    const tabId = `conn-item-cursor-${++tabSeq}`;
    let liveHandler: ((ev: { payload: unknown }) => void) | null = null;
    let resolveSecondStart!: (value: unknown) => void;
    let starts = 0;
    __setListenForTest(async (event, handler) => {
      if (event === `tab-chat-msg-${tabId}`) liveHandler = handler as (ev: { payload: unknown }) => void;
      return () => {};
    });
    __setInvokeForTest((async (cmd: string, args: Record<string, unknown>) => {
      if (cmd !== "chat_start") return [];
      starts += 1;
      if (starts === 1) {
        return {
          ...itemSnapshot(args.subscriptionId, [runningBashRow()], 0, 1),
          cursor: JSON.stringify({ kind: "items", epoch: "epoch-1" }),
        };
      }
      if (starts === 2) {
        return new Promise(resolve => { resolveSecondStart = resolve; });
      }
      return {
        ...itemSnapshot(args.subscriptionId, [completedBashRow(), assistantRow("a-e2", "Fresh epoch-2")], 0, 2),
        cursor: JSON.stringify({ kind: "items", epoch: "epoch-2" }),
      };
    }) as never);

    const view = mountSession(tabId);
    await view.render(true);
    expect(latest?.allMessages.find(m => m.id === "bash-1")?.toolStatus).toBe("running");

    // Live delta with an epoch-1 end advances cleanly, then wake triggers attach #2 while a stale epoch-1
    // event buffers during attaching and replays after an epoch-2 snapshot.
    await act(async () => {
      liveHandler?.({
        payload: {
          tab_id: tabId,
          ...AUTHORITY,
          cursor: JSON.stringify({ kind: "items", epoch: "epoch-1", end: 2 }),
          messages: [assistantRow("a-e1-live", "Epoch 1 live")],
        },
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
        payload: {
          tab_id: tabId,
          ...AUTHORITY,
          cursor: JSON.stringify({ kind: "items", epoch: "epoch-1", end: 3 }),
          messages: [assistantRow("a-stale-e1", "Stale epoch-1")],
        },
      });
      liveHandler?.({
        payload: {
          tab_id: tabId,
          ...AUTHORITY,
          cursor: JSON.stringify({ kind: "items", epoch: "epoch-2", end: 3 }),
          messages: [assistantRow("a-fresh-e2", "Fresh epoch-2 live")],
        },
      });
    });

    await act(async () => {
      resolveSecondStart({
        ...itemSnapshot("sub-e2", [completedBashRow(), assistantRow("a-e2", "Fresh epoch-2")], 0, 2),
        cursor: JSON.stringify({ kind: "items", epoch: "epoch-2" }),
      });
    });
    await flush();

    // Epoch-2 snapshot supersedes epoch-1 rows and replay keeps epoch-2 live event without losing completion.
    expect(latest?.allMessages.find(m => m.id === "bash-1")?.toolStatus).toBe("completed");
    expect(latest?.allMessages.map(m => m.id)).toContain("a-e2");
    expect(latest?.allMessages.map(m => m.id)).toContain("a-fresh-e2");
  });

  it("keeps held messages immediately visible with loading=false on tab switch and revalidates items windows via knownWindow", async () => {
    const tabId = `conn-warm-switch-${++tabSeq}`;
    let starts = 0;
    const seenKnown: unknown[] = [];
    let resolveSecondStart!: (value: unknown) => void;
    __setListenForTest(async () => () => {});
    __setInvokeForTest((async (cmd: string, args: Record<string, unknown>) => {
      if (cmd !== "chat_start") return [];
      starts += 1;
      seenKnown.push(args.knownWindow);
      if (starts === 1) {
        return {
          ...itemSnapshot(args.subscriptionId, [assistantRow("m-1", "Earlier"), assistantRow("m-2", "Latest")], 10, 12),
          file_length: 42,
          cursor: JSON.stringify({ kind: "items", epoch: "ep-warm" }),
        };
      }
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

    // Even before chat_start #2 resolves, the held window is already visible with loading=false.
    expect(starts).toBe(2);
    expect(latest?.loading).toBe(false);
    expect(latest?.snapshotReady).toBe(true);
    expect(latest?.allMessages.map(m => m.id)).toEqual(["m-1", "m-2"]);
    expect(seenKnown[1]).toEqual({
      source_session_id: AUTHORITY.source_session_id,
      session_binding_nonce: AUTHORITY.session_binding_nonce,
      end_offset: 12,
      file_length: 42,
      cursor: JSON.stringify({ kind: "items", epoch: "ep-warm" }),
    });

    // Server answers Unchanged (0 rows); held messages remain intact and attachment settles cleanly.
    await act(async () => {
      resolveSecondStart({
        kind: "unchanged",
        file_length: 42,
        text: "",
        offset_kind: "items",
        start_offset: 12,
        offset: 12,
        pending: false,
        messages: [],
        cursor: JSON.stringify({ kind: "items", epoch: "ep-warm" }),
        ...AUTHORITY,
        subscription_id: "sub-unchanged",
      });
    });
    await flush();
    expect(latest?.loading).toBe(false);
    expect(latest?.attachmentState).toBe("attached");
    expect(latest?.allMessages.map(m => m.id)).toEqual(["m-1", "m-2"]);
  });

  it("drops stale knownWindow and requests a full Snapshot when retention evicted the ranged tail", async () => {
    const tabId = `conn-evicted-tail-${++tabSeq}`;
    let starts = 0;
    const seenKnown: unknown[] = [];
    let liveHandler: ((ev: { payload: unknown }) => void) | null = null;
    const byteCursor = JSON.stringify({
      kind: "bytes",
      epoch: AUTHORITY,
      incarnation: "boot-1|t:abc|m:100",
      offset: 2_000,
    });
    __setListenForTest(async (event, handler) => {
      if (event === `tab-chat-msg-${tabId}`) liveHandler = handler as (ev: { payload: unknown }) => void;
      return () => {};
    });
    __setInvokeForTest((async (cmd: string, args: Record<string, unknown>) => {
      if (cmd !== "chat_start") return [];
      starts += 1;
      seenKnown.push(args.knownWindow);
      if (starts === 1) {
        return {
          kind: "snapshot",
          file_length: 2_000,
          text: "",
          offset_kind: "bytes",
          start_offset: 1_000,
          offset: 2_000,
          pending: false,
          messages: [assistantRow("snap-1", "Initial tail")],
          cursor: byteCursor,
          ...AUTHORITY,
          subscription_id: args.subscriptionId,
        };
      }
      return {
        kind: "snapshot",
        file_length: 40_000,
        text: "",
        offset_kind: "bytes",
        start_offset: 30_000,
        offset: 40_000,
        pending: false,
        messages: [assistantRow("fresh-tail", "Fresh server tail")],
        cursor: JSON.stringify({ kind: "bytes", epoch: AUTHORITY, incarnation: "boot-1|t:def|m:200", offset: 40_000 }),
        ...AUTHORITY,
        subscription_id: args.subscriptionId,
      };
    }) as never);

    const view = mountSession(tabId);
    await view.render(true);
    expect(starts).toBe(1);
    expect(latest?.attachmentState).toBe("attached");

    // Push 470 strictly newer live rows so retention evicts the ranged window and sets detachedUnit="bytes".
    const baseMs = Date.parse("2026-04-01T12:00:00.000Z");
    const liveBurst = Array.from({ length: 470 }, (_, index) => ({
      id: `live-${index}`,
      type: "assistant" as const,
      content: `Live row ${index}`,
      timestamp: new Date(baseMs + index * 1_000).toISOString(),
      seq: 1_000 + index,
    }));
    await act(async () => {
      liveHandler?.({
        payload: {
          tab_id: tabId,
          ...AUTHORITY,
          messages: liveBurst,
        },
      });
    });
    await flush();

    // Switching away and returning must NOT send the stale knownWindow after ranged-tail eviction.
    await view.render(false);
    await view.render(true);
    expect(starts).toBe(2);
    expect(seenKnown[1]).toBeUndefined();
    expect(latest?.allMessages.map(m => m.id)).toContain("fresh-tail");
  });
});
