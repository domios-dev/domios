import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { EVENT_STREAM_READY } from "../../lib/eventStreamReady";
import { __setChatSendRepositoryForTest, forgetChatSendsInMemory } from "./chatSendStore";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";
import { clearTranscriptWindows } from "./transcriptStore";
import type { ChatStartResult } from "./chatSessionAuthority";
import { CHAT_BODY_NONE, chatBodyView, chatRowVisible } from "./chatBodyVisibility";
import { clearProviderSwitchHoldStore } from "./providerSwitchHoldStore";
import { useChatSession } from "./useChatSession";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  clearProviderSwitchHoldStore();
  clearTranscriptWindows();
  forgetChatSendsInMemory();
  __setChatSendRepositoryForTest(null);
  __setInvokeForTest(null);
  __setListenForTest(null);
  document.body.replaceChildren();
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeMessage(id: string, content: string, seq: number, sourceSessionId: string): NormalizedChatMessage {
  return { id, type: "user", content, seq, sourceSessionId };
}

function setupListeners() {
  const listeners = new Map<string, Set<(event: { payload: unknown }) => void>>();
  __setListenForTest(async <T,>(event: string, handler: (event: { payload: T }) => void) => {
    const forward = (ev: { payload: unknown }) => handler({ payload: ev.payload as T });
    let set = listeners.get(event);
    if (!set) {
      set = new Set();
      listeners.set(event, set);
    }
    set.add(forward);
    return () => {
      set?.delete(forward);
    };
  });
  return {
    emit(event: string, payload: unknown) {
      for (const handler of listeners.get(event) ?? []) handler({ payload });
    },
  };
}

describe("useChatSession provider-switch held transcript window", () => {
  it("Claude to Codex holds previous rows across the retirement gap with zero empty renders and keeps mid-switch send once", async () => {
    __setChatSendRepositoryForTest(new MemoryChatSendRepository());
    const bus = setupListeners();

    const tabId = "tab-switch-1";
    const claudeRows = [
      makeMessage("claude-u1", "CLAUDE-USER-1", 0, "claude-s1"),
      { id: "claude-a1", type: "assistant" as const, content: "CLAUDE-REPLY-1", seq: 1, sourceSessionId: "claude-s1" },
    ];
    const archivedClaudeRows: NormalizedChatMessage[] = [
      { id: "provider-session:0:claude:u1", type: "user", content: "CLAUDE-USER-1", seq: 0, sourceSessionId: "claude-s1" },
      { id: "provider-session:0:claude:a1", type: "assistant", content: "CLAUDE-REPLY-1", seq: 1, sourceSessionId: "claude-s1" },
      {
        id: "session-boundary:0:claude:",
        type: "system",
        content: "Switched provider",
        systemSubtype: "context_epoch_boundary",
        seq: 2,
      },
    ];

    const pendingStartDeferred = createDeferred<ChatStartResult>();
    const codexStartDeferred = createDeferred<ChatStartResult>();
    let phase: "claude" | "retired" | "reserved" | "codex" = "claude";

    __setInvokeForTest((async (command: string, args?: Record<string, unknown>) => {
      if (command === "chat_send_status") return [];
      if (command === "chat_start") {
        if (phase === "claude") {
          return {
            kind: "snapshot",
            text: "",
            source_session_id: "claude-s1",
            session_binding_nonce: "n1",
            subscription_id: "sub-claude",
            start_offset: 0,
            offset: 2,
            offset_kind: "items",
            messages: claudeRows,
          } satisfies ChatStartResult;
        }
        if (phase === "retired") {
          return {
            kind: "snapshot",
            text: "",
            offset: 0,
            pending: true,
            source_session_id: null,
            session_binding_nonce: null,
            subscription_id: "sub-retired",
            messages: [],
          } satisfies ChatStartResult;
        }
        if (phase === "reserved") return pendingStartDeferred.promise;
        return codexStartDeferred.promise;
      }
      if (command === "chat_stop") return { ok: true, ...(args ?? {}) };
      return {};
    }) as never);

    let latest!: ReturnType<typeof useChatSession>;
    const observedCountsDuringSwitch: number[] = [];
    let trackSwitchRenders = false;

    function Harness({
      sessionId,
      nonce,
    }: {
      sessionId: string | null;
      nonce: string | null;
    }) {
      latest = useChatSession({
        tabId,
        agentSessionId: sessionId,
        sessionBindingNonce: nonce,
        active: true,
        allowUnboundAuthority: true,
      });
      if (trackSwitchRenders) observedCountsDuringSwitch.push(latest.enrichedMessages.length);
      return createElement("div", null, latest.enrichedMessages.map((entry) => entry.msg.content).join("|"));
    }

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    // 1. Loaded on Claude.
    await act(async () => {
      root!.render(createElement(Harness, { sessionId: "claude-s1", nonce: "n1" }));
    });
    expect(latest.enrichedMessages.map((row) => row.msg.content)).toEqual(["CLAUDE-USER-1", "CLAUDE-REPLY-1"]);
    expect(latest.holdingSwitchWindow).toBe(false);

    // 2. Switch starts and source retirement clears session/nonce (the 78 ms gap).
    trackSwitchRenders = true;
    await act(async () => {
      bus.emit("provider-switch-status", {
        operation_id: "op-switch-1",
        tab_id: tabId,
        provider: "codex",
        phase: "running",
        stage: "source_retirement",
        outcome: null,
        error: null,
      });
    });
    phase = "retired";
    await act(async () => {
      root!.render(createElement(Harness, { sessionId: null, nonce: null }));
    });
    expect(latest.holdingSwitchWindow).toBe(true);
    expect(latest.enrichedMessages.map((row) => row.msg.content)).toEqual(["CLAUDE-USER-1", "CLAUDE-REPLY-1"]);

    // TabSessionChat must keep rows visible even while bootSetupView transiently reports "exited".
    const bodyView = chatBodyView({
      hasTranscript: latest.enrichedMessages.length > 0,
      hasHeldWindow: latest.holdingSwitchWindow,
      snapshotReady: latest.snapshotReady,
      chatLoading: latest.loading,
      unavailable: latest.transcriptUnavailable,
      bootView: latest.holdingSwitchWindow ? CHAT_BODY_NONE : { kind: "exited" },
    });
    expect(bodyView).toEqual(CHAT_BODY_NONE);
    expect(
      latest.enrichedMessages.every(({ msg }) =>
        chatRowVisible(msg, {
          setupView: bodyView,
          snapshotReady: latest.snapshotReady,
          hasHeldWindow: latest.holdingSwitchWindow,
          attachmentState: latest.attachmentState,
          showRemoteState: false,
          preSnapshotSends: [],
        }),
      ),
    ).toBe(true);

    // 3. A message sent during the switch goes through the normal optimistic path and shows once.
    await act(async () => {
      latest.addOptimistic("MID-SWITCH-MSG");
    });
    expect(latest.enrichedMessages.filter((row) => row.msg.content === "MID-SWITCH-MSG")).toHaveLength(1);

    // 4. Target nonce reserved; chat_start is still in flight -> still held, no empty render.
    phase = "reserved";
    await act(async () => {
      root!.render(createElement(Harness, { sessionId: null, nonce: "n2" }));
    });
    expect(latest.holdingSwitchWindow).toBe(true);

    // 5. Pending chat_start returns archived page -> real window takes over, hold drops cleanly.
    await act(async () => {
      pendingStartDeferred.resolve({
        kind: "snapshot",
        text: "",
        offset: 0,
        pending: true,
        source_session_id: null,
        session_binding_nonce: "n2",
        subscription_id: "sub-n2",
        messages: [],
        archived_messages: archivedClaudeRows,
      });
    });
    expect(latest.holdingSwitchWindow).toBe(false);
    expect(latest.enrichedMessages.map((row) => row.msg.content)).toContain("CLAUDE-REPLY-1");
    expect(latest.enrichedMessages.filter((row) => row.msg.content === "MID-SWITCH-MSG")).toHaveLength(1);

    // 6. Codex binds and switch completes -> zero empty renders throughout the entire transition.
    phase = "codex";
    await act(async () => {
      root!.render(createElement(Harness, { sessionId: "codex-s1", nonce: "n2" }));
    });
    await act(async () => {
      codexStartDeferred.resolve({
        kind: "snapshot",
        text: "",
        source_session_id: "codex-s1",
        session_binding_nonce: "n2",
        subscription_id: "sub-codex",
        start_offset: 0,
        offset: 1,
        offset_kind: "items",
        messages: [{ ...makeMessage("codex-u1", "MID-SWITCH-MSG", 0, "codex-s1"), timestamp: new Date(Date.now() + 1000).toISOString() }],
        archived_messages: archivedClaudeRows,
      });
      bus.emit("provider-switch-status", {
        operation_id: "op-switch-1",
        tab_id: tabId,
        provider: "codex",
        phase: "completed",
        stage: "handoff",
        outcome: { handoff_delivered: true, binding_restored: true },
        error: null,
      });
    });

    expect(Math.min(...observedCountsDuringSwitch)).toBeGreaterThan(0);
    expect(latest.holdingSwitchWindow).toBe(false);
    expect(latest.enrichedMessages.filter((row) => row.msg.content === "MID-SWITCH-MSG")).toHaveLength(1);
  });

  it("completed switch to a genuinely empty target ends the hold immediately instead of showing old rows", async () => {
    __setChatSendRepositoryForTest(new MemoryChatSendRepository());
    const bus = setupListeners();

    const tabId = "tab-empty-target";
    let mode: "claude" | "empty" = "claude";
    __setInvokeForTest((async (command: string) => {
      if (command === "chat_send_status") return [];
      if (command === "chat_start") {
        if (mode === "claude") {
          return {
            kind: "snapshot",
            text: "",
            source_session_id: "claude-s1",
            session_binding_nonce: "n1",
            subscription_id: "sub-1",
            start_offset: 0,
            offset: 1,
            offset_kind: "items",
            messages: [makeMessage("c1", "OLD-ROW", 0, "claude-s1")],
          } satisfies ChatStartResult;
        }
        return {
          kind: "snapshot",
          text: "",
          offset: 0,
          source_session_id: "target-empty",
          session_binding_nonce: "n2",
          subscription_id: "sub-2",
          messages: [],
        } satisfies ChatStartResult;
      }
      return {};
    }) as never);

    let latest!: ReturnType<typeof useChatSession>;
    function Harness({ sessionId, nonce }: { sessionId: string | null; nonce: string | null }) {
      latest = useChatSession({ tabId, agentSessionId: sessionId, sessionBindingNonce: nonce, active: true, allowUnboundAuthority: true });
      return null;
    }

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(createElement(Harness, { sessionId: "claude-s1", nonce: "n1" }));
    });
    expect(latest.enrichedMessages.map((r) => r.msg.content)).toEqual(["OLD-ROW"]);

    await act(async () => {
      bus.emit("provider-switch-status", {
        operation_id: "op-empty",
        tab_id: tabId,
        provider: "codex",
        phase: "running",
        stage: "source_retirement",
        outcome: null,
        error: null,
      });
    });
    mode = "empty";
    await act(async () => {
      root!.render(createElement(Harness, { sessionId: "target-empty", nonce: "n2" }));
    });
    expect(latest.holdingSwitchWindow).toBe(true);
    expect(latest.enrichedMessages.map((r) => r.msg.content)).toEqual(["OLD-ROW"]);

    await act(async () => {
      bus.emit("provider-switch-status", {
        operation_id: "op-empty",
        tab_id: tabId,
        provider: "codex",
        phase: "completed",
        stage: "handoff",
        outcome: { handoff_delivered: true, binding_restored: true },
        error: null,
      });
    });
    expect(latest.holdingSwitchWindow).toBe(false);
    expect(latest.enrichedMessages).toEqual([]);
  });

  it("failed switch keeps held rows across the rollback gap until the restored session returns, then clears for later new sessions", async () => {
    __setChatSendRepositoryForTest(new MemoryChatSendRepository());
    const bus = setupListeners();

    const tabId = "tab-rollback";
    __setInvokeForTest((async (command: string, args?: Record<string, unknown>) => {
      if (command === "chat_send_status") return [];
      if (command === "chat_start") {
        if (args?.agentSessionId === "claude-s1") {
          return {
            kind: "snapshot",
            text: "",
            source_session_id: "claude-s1",
            session_binding_nonce: "n1",
            subscription_id: "sub-claude",
            start_offset: 0,
            offset: 1,
            offset_kind: "items",
            messages: [makeMessage("c1", "KEPT-CLAUDE-ROW", 0, "claude-s1")],
          } satisfies ChatStartResult;
        }
        return {
          kind: "snapshot",
          text: "",
          offset: 0,
          pending: true,
          source_session_id: null,
          session_binding_nonce: null,
          subscription_id: "sub-empty",
          messages: [],
        } satisfies ChatStartResult;
      }
      return {};
    }) as never);

    let latest!: ReturnType<typeof useChatSession>;
    const switchCounts: number[] = [];
    let recording = false;

    function Harness({ sessionId, nonce }: { sessionId: string | null; nonce: string | null }) {
      latest = useChatSession({ tabId, agentSessionId: sessionId, sessionBindingNonce: nonce, active: true, allowUnboundAuthority: true });
      if (recording) switchCounts.push(latest.enrichedMessages.length);
      return null;
    }

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(createElement(Harness, { sessionId: "claude-s1", nonce: "n1" }));
    });
    expect(latest.enrichedMessages.map((r) => r.msg.content)).toEqual(["KEPT-CLAUDE-ROW"]);

    recording = true;
    await act(async () => {
      bus.emit("provider-switch-status", {
        operation_id: "op-fail",
        tab_id: tabId,
        provider: "codex",
        phase: "running",
        stage: "source_retirement",
        outcome: null,
        error: null,
      });
    });
    await act(async () => {
      root!.render(createElement(Harness, { sessionId: null, nonce: null }));
    });
    expect(latest.holdingSwitchWindow).toBe(true);

    // Failed status arrives ~90ms BEFORE AgentRestart restores claude-s1 -> must NOT blink empty!
    await act(async () => {
      bus.emit("provider-switch-status", {
        operation_id: "op-fail",
        tab_id: tabId,
        provider: "codex",
        phase: "failed",
        stage: "source_retirement",
        outcome: null,
        error: "provider_switch_history_unavailable: opaque",
      });
    });
    expect(latest.holdingSwitchWindow).toBe(true);
    expect(latest.enrichedMessages.map((r) => r.msg.content)).toEqual(["KEPT-CLAUDE-ROW"]);

    // Restored session returns -> real Claude window takes over and rollback hold clears.
    await act(async () => {
      root!.render(createElement(Harness, { sessionId: "claude-s1", nonce: "n1" }));
    });
    expect(Math.min(...switchCounts)).toBeGreaterThan(0);
    expect(latest.holdingSwitchWindow).toBe(false);
    expect(latest.enrichedMessages.map((r) => r.msg.content)).toEqual(["KEPT-CLAUDE-ROW"]);

    // A later "New session" after rollback recovery must NOT hold old rows.
    recording = false;
    await act(async () => {
      root!.render(createElement(Harness, { sessionId: null, nonce: "n-fresh" }));
    });
    expect(latest.holdingSwitchWindow).toBe(false);
    expect(latest.enrichedMessages).toEqual([]);
  });

  it("new session without a switch shows nothing old, and tab change during a switch never leaks rows", async () => {
    __setChatSendRepositoryForTest(new MemoryChatSendRepository());
    const bus = setupListeners();

    __setInvokeForTest((async (command: string, args?: Record<string, unknown>) => {
      if (command === "chat_send_status") return [];
      if (command === "chat_start") {
        if (args?.tabId === "tab-a" && args?.agentSessionId === "session-a") {
          return {
            kind: "snapshot",
            text: "",
            source_session_id: "session-a",
            session_binding_nonce: "na",
            subscription_id: "sub-a",
            start_offset: 0,
            offset: 1,
            offset_kind: "items",
            messages: [makeMessage("a1", "TAB-A-SECRET", 0, "session-a")],
          } satisfies ChatStartResult;
        }
        return {
          kind: "snapshot",
          text: "",
          offset: 0,
          pending: true,
          source_session_id: (args?.agentSessionId as string | null) ?? null,
          session_binding_nonce: null,
          subscription_id: "sub-empty",
          messages: [],
        } satisfies ChatStartResult;
      }
      return {};
    }) as never);

    let latest!: ReturnType<typeof useChatSession>;
    function Harness({ tabId, sessionId, nonce }: { tabId: string; sessionId: string | null; nonce: string | null }) {
      latest = useChatSession({ tabId, agentSessionId: sessionId, sessionBindingNonce: nonce, active: true, allowUnboundAuthority: true });
      return null;
    }

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    // 1. New session without any provider switch immediately clears.
    await act(async () => {
      root!.render(createElement(Harness, { tabId: "tab-a", sessionId: "session-a", nonce: "na" }));
    });
    expect(latest.enrichedMessages.map((r) => r.msg.content)).toEqual(["TAB-A-SECRET"]);

    await act(async () => {
      root!.render(createElement(Harness, { tabId: "tab-a", sessionId: "brand-new", nonce: "na2" }));
    });
    expect(latest.holdingSwitchWindow).toBe(false);
    expect(latest.enrichedMessages).toEqual([]);

    // 2. Active switch on tab-a holds rows for tab-a, but switching to tab-b never leaks tab-a rows.
    await act(async () => {
      root!.render(createElement(Harness, { tabId: "tab-a", sessionId: "session-a", nonce: "na" }));
    });
    await act(async () => {
      bus.emit("provider-switch-status", {
        operation_id: "op-tab-a",
        tab_id: "tab-a",
        provider: "codex",
        phase: "running",
        stage: "source_retirement",
        outcome: null,
        error: null,
      });
    });
    await act(async () => {
      root!.render(createElement(Harness, { tabId: "tab-a", sessionId: null, nonce: null }));
    });
    expect(latest.holdingSwitchWindow).toBe(true);
    expect(latest.enrichedMessages.map((r) => r.msg.content)).toEqual(["TAB-A-SECRET"]);

    await act(async () => {
      root!.render(createElement(Harness, { tabId: "tab-b", sessionId: null, nonce: null }));
    });
    expect(latest.holdingSwitchWindow).toBe(false);
    expect(latest.enrichedMessages).toEqual([]);
  });

  it("reconciles an active hold with the daemon on reconnect when a terminal status event was lost", async () => {
    __setChatSendRepositoryForTest(new MemoryChatSendRepository());
    const bus = setupListeners();

    const tabId = "tab-lost-event";
    let statusQueries = 0;
    __setInvokeForTest((async (command: string, args?: Record<string, unknown>) => {
      if (command === "chat_send_status") return [];
      if (command === "provider_switch_status") {
        statusQueries += 1;
        expect(args).toEqual({ tabId, operationId: "op-lost", wait: false });
        return {
          operation_id: "op-lost",
          tab_id: tabId,
          provider: "codex",
          phase: "completed",
          stage: "handoff",
          outcome: { handoff_delivered: true, binding_restored: true },
          error: null,
        };
      }
      if (command === "chat_start") {
        if (args?.agentSessionId === "claude-s1") {
          return {
            kind: "snapshot",
            text: "",
            source_session_id: "claude-s1",
            session_binding_nonce: "n1",
            subscription_id: "sub-1",
            start_offset: 0,
            offset: 1,
            offset_kind: "items",
            messages: [makeMessage("c1", "HELD-BEFORE-LOST-EVENT", 0, "claude-s1")],
          } satisfies ChatStartResult;
        }
        return {
          kind: "snapshot",
          text: "",
          offset: 0,
          source_session_id: "target-empty",
          session_binding_nonce: "n2",
          subscription_id: "sub-2",
          messages: [],
        } satisfies ChatStartResult;
      }
      return {};
    }) as never);

    let latest!: ReturnType<typeof useChatSession>;
    function Harness({ sessionId, nonce }: { sessionId: string | null; nonce: string | null }) {
      latest = useChatSession({ tabId, agentSessionId: sessionId, sessionBindingNonce: nonce, active: true, allowUnboundAuthority: true });
      return null;
    }

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(createElement(Harness, { sessionId: "claude-s1", nonce: "n1" }));
    });
    await act(async () => {
      bus.emit("provider-switch-status", {
        operation_id: "op-lost",
        tab_id: tabId,
        provider: "codex",
        phase: "running",
        stage: "source_retirement",
        outcome: null,
        error: null,
      });
    });
    await act(async () => {
      root!.render(createElement(Harness, { sessionId: "target-empty", nonce: "n2" }));
    });
    expect(latest.holdingSwitchWindow).toBe(true);
    expect(latest.enrichedMessages.map((r) => r.msg.content)).toEqual(["HELD-BEFORE-LOST-EVENT"]);

    // Terminal event was lost; event stream reconnects and reconciles the exact operation with the daemon.
    await act(async () => {
      window.dispatchEvent(new Event(EVENT_STREAM_READY));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(statusQueries).toBe(1);
    expect(latest.holdingSwitchWindow).toBe(false);
    expect(latest.enrichedMessages).toEqual([]);
  });
});
