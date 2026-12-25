import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { EVENT_STREAM_READY } from "../../lib/eventStreamReady";
import type { ProviderSwitchStatus } from "../Sidebar/tabProviderMenu";
import {
  __setChatSendRepositoryForTest,
  forgetChatSendsInMemory,
} from "./chatSendStore";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";
import {
  clearTranscriptWindows,
  resetTranscriptWindow,
  transcriptWindowKey,
} from "./transcriptStore";
import type { ChatStartResult } from "./chatSessionAuthority";
import { useChatSession } from "./useChatSession";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  clearTranscriptWindows();
  forgetChatSendsInMemory();
  __setChatSendRepositoryForTest(null);
  __setInvokeForTest(null);
  __setListenForTest(null);
  document.body.replaceChildren();
});

function row(id: string, type: "user" | "assistant", content: string, seq: number, sourceSessionId: string): NormalizedChatMessage {
  return { id, type, content, seq, sourceSessionId };
}

function snapshotResult(
  sessionId: string | null,
  nonce: string | null,
  messages: NormalizedChatMessage[],
  opts?: { pending?: boolean; archived?: NormalizedChatMessage[]; subscriptionId?: string },
): ChatStartResult {
  return {
    kind: "snapshot",
    text: "",
    offset: messages.length * 64,
    start_offset: 0,
    offset_kind: "bytes",
    pending: opts?.pending ?? false,
    source_session_id: sessionId,
    session_binding_nonce: nonce,
    subscription_id: opts?.subscriptionId ?? `sub:${sessionId ?? "none"}:${nonce ?? "none"}`,
    messages,
    archived_messages: opts?.archived,
  };
}

function createHarness() {
  const listeners = new Map<string, Set<(event: { payload: unknown }) => void>>();
  __setChatSendRepositoryForTest(new MemoryChatSendRepository());
  __setListenForTest(async <T,>(event: string, handler: (value: { payload: T }) => void) => {
    let set = listeners.get(event);
    if (!set) {
      set = new Set();
      listeners.set(event, set);
    }
    const wrapped = handler as (value: { payload: unknown }) => void;
    set.add(wrapped);
    return () => { set?.delete(wrapped); };
  });
  const emit = (event: string, payload: unknown) => {
    for (const handler of [...(listeners.get(event) ?? [])]) handler({ payload });
  };
  const emitSwitch = (status: ProviderSwitchStatus) => emit("provider-switch-status", status);

  const observedCounts: number[] = [];
  const observedScrollKeys: string[] = [];
  let latest!: ReturnType<typeof useChatSession>;
  function Harness({ tabId, sessionId, nonce }: { tabId: string; sessionId: string | null; nonce: string | null }) {
    latest = useChatSession({
      tabId,
      agentSessionId: sessionId,
      sessionBindingNonce: nonce,
      active: true,
      allowUnboundAuthority: true,
    });
    observedCounts.push(latest.enrichedMessages.length);
    observedScrollKeys.push(latest.displaySessionKey);
    return createElement("div", null, latest.enrichedMessages.length);
  }

  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);

  return {
    emitSwitch,
    observedCounts,
    observedScrollKeys,
    get latest() { return latest; },
    async render(props: { tabId: string; sessionId: string | null; nonce: string | null }) {
      await act(async () => { root!.render(createElement(Harness, props)); });
      await act(async () => { await Promise.resolve(); });
    },
  };
}

describe("useChatSession ref-based provider switch hold", () => {
  it("holds previous rows with zero empty renders, keeps reader scroll key, and shows a mid-switch send once", async () => {
    const tabId = "tab-switch-1";
    const sourceRows = [
      row("s1-u", "user", "old-question", 0, "source-s1"),
      row("s1-a", "assistant", "old-answer", 1, "source-s1"),
    ];
    const targetRows = [
      row("t1-u", "user", "MID_SWITCH_MSG", 0, "target-s1"),
    ];
    const archivedRows = [
      row("arch:s1-u", "user", "old-question", 0, "source-s1"),
      row("arch:s1-a", "assistant", "old-answer", 1, "source-s1"),
    ];

    let pendingResolve: ((res: ChatStartResult) => void) | null = null;
    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "chat_start") {
        const sid = (args?.agentSessionId as string | null) ?? null;
        if (sid === "source-s1") return snapshotResult("source-s1", "nonce-1", sourceRows) as T;
        if (sid === null) {
          return await new Promise<ChatStartResult>((resolve) => { pendingResolve = resolve; }) as T;
        }
        return snapshotResult("target-s1", "nonce-2", targetRows, { archived: archivedRows }) as T;
      }
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [] as T;
      return {} as T;
    });

    const h = createHarness();
    await h.render({ tabId, sessionId: "source-s1", nonce: "nonce-1" });
    expect(h.latest.enrichedMessages.map((r) => r.msg.id)).toEqual(["s1-u", "s1-a"]);
    expect(h.latest.displaySessionKey).toBe(`${tabId}:source-s1`);

    h.observedCounts.length = 0;
    h.observedScrollKeys.length = 0;

    await act(async () => {
      h.emitSwitch({ operation_id: "op-1", tab_id: tabId, provider: "target", phase: "running", outcome: null, error: null });
    });

    // Source retired -> unbound gap while target chat_start is still in flight.
    await h.render({ tabId, sessionId: null, nonce: "nonce-2" });
    expect(h.latest.holdingSwitchWindow).toBe(true);
    expect(h.latest.enrichedMessages.map((r) => r.msg.id)).toEqual(["s1-u", "s1-a"]);
    // Reader's scroll key stays with the held source session during the gap.
    expect(h.latest.displaySessionKey).toBe(`${tabId}:source-s1`);

    // Mid-switch user send appears once alongside held rows.
    await act(async () => {
      h.latest.addOptimistic("MID_SWITCH_MSG");
    });
    expect(h.latest.enrichedMessages.filter((r) => r.msg.content === "MID_SWITCH_MSG")).toHaveLength(1);
    expect(h.latest.enrichedMessages.map((r) => r.msg.content)).toEqual(["old-question", "old-answer", "MID_SWITCH_MSG"]);

    // Resolve pending empty start (still switching -> hold continues) then bind target with real rows.
    await act(async () => {
      pendingResolve?.(snapshotResult(null, "nonce-2", [], { pending: true }));
      await Promise.resolve();
    });
    expect(h.latest.holdingSwitchWindow).toBe(true);

    await h.render({ tabId, sessionId: "target-s1", nonce: "nonce-2" });
    await act(async () => {
      h.emitSwitch({
        operation_id: "op-1", tab_id: tabId, provider: "target", phase: "completed",
        outcome: { tab_id: tabId, provider: "target", session_id: "target-s1", previous_provider: "source", previous_session_id: "source-s1", previous_history_path: "", binding_restored: true, handoff_delivered: true },
        error: null,
      });
    });

    expect(Math.min(...h.observedCounts)).toBeGreaterThan(0);
    expect(h.latest.holdingSwitchWindow).toBe(false);
    expect(h.latest.displaySessionKey).toBe(`${tabId}:target-s1`);
    expect(h.latest.enrichedMessages.filter((r) => r.msg.content === "MID_SWITCH_MSG")).toHaveLength(1);
  });

  it("ends failed-switch hold once restored window settles (even when empty) and drops immediately on New session", async () => {
    const tabId = "tab-fail-1";
    const sourceRows = [row("s1-u", "user", "before-fail", 0, "source-s1")];
    let rollbackResolve: ((res: ChatStartResult) => void) | null = null;
    let rollbackPhase = false;

    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "chat_start") {
        const sid = (args?.agentSessionId as string | null) ?? null;
        if (sid === "source-s1" && !rollbackPhase) return snapshotResult("source-s1", "nonce-1", sourceRows) as T;
        if (sid === "source-s1" && rollbackPhase) {
          return await new Promise<ChatStartResult>((resolve) => { rollbackResolve = resolve; }) as T;
        }
        return snapshotResult(sid, (args?.sessionBindingNonce as string | null) ?? null, [], { pending: sid === null }) as T;
      }
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [] as T;
      return {} as T;
    });

    const h = createHarness();
    await h.render({ tabId, sessionId: "source-s1", nonce: "nonce-1" });
    expect(h.latest.enrichedMessages.map((r) => r.msg.id)).toEqual(["s1-u"]);

    await act(async () => {
      h.emitSwitch({ operation_id: "op-fail-empty", tab_id: tabId, provider: "target", phase: "running", outcome: null, error: null });
    });
    await h.render({ tabId, sessionId: null, nonce: "nonce-2" });
    expect(h.latest.holdingSwitchWindow).toBe(true);

    // Clear stored window to simulate cold rollback; emit failed -> hold persists while rollback attach is in flight.
    clearTranscriptWindows();
    rollbackPhase = true;
    await act(async () => {
      h.emitSwitch({ operation_id: "op-fail-empty", tab_id: tabId, provider: "target", phase: "failed", outcome: null, error: "failed" });
    });
    await h.render({ tabId, sessionId: "source-s1", nonce: "nonce-1" });
    expect(h.latest.holdingSwitchWindow).toBe(true);
    expect(h.latest.enrichedMessages.map((r) => r.msg.id)).toEqual(["s1-u"]);

    // Settled empty restored window ends the hold immediately (does not stay stuck showing old rows).
    await act(async () => {
      rollbackResolve?.(snapshotResult("source-s1", "nonce-1", []));
      await Promise.resolve();
    });
    expect(h.latest.holdingSwitchWindow).toBe(false);
    expect(h.latest.enrichedMessages).toEqual([]);

    // Part 2: New session after a failed switch drops the hold immediately even before settlement.
    rollbackPhase = false;
    await h.render({ tabId, sessionId: "source-s1", nonce: "nonce-1" });
    await act(async () => {
      h.emitSwitch({ operation_id: "op-fail-new", tab_id: tabId, provider: "target", phase: "running", outcome: null, error: null });
    });
    await h.render({ tabId, sessionId: null, nonce: "nonce-2" });
    await act(async () => {
      h.emitSwitch({ operation_id: "op-fail-new", tab_id: tabId, provider: "target", phase: "failed", outcome: null, error: "failed" });
    });
    expect(h.latest.holdingSwitchWindow).toBe(true);
    await h.render({ tabId, sessionId: null, nonce: "nonce-new-session" });
    expect(h.latest.holdingSwitchWindow).toBe(false);
    expect(h.latest.enrichedMessages).toEqual([]);
  });

  it("never holds on New session, transcript reset, or tab change, and ends hold on completed empty target", async () => {
    const tabA = "tab-a";
    const tabB = "tab-b";
    const rowsA = [row("a-1", "user", "tab-a-row", 0, "s-a")];
    let targetCompleteResolve: ((res: ChatStartResult) => void) | null = null;

    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "chat_start") {
        const sid = (args?.agentSessionId as string | null) ?? null;
        if (sid === "s-a") return snapshotResult("s-a", "nonce-a", rowsA) as T;
        if (sid === "empty-target") {
          return await new Promise<ChatStartResult>((resolve) => { targetCompleteResolve = resolve; }) as T;
        }
        return snapshotResult(sid, null, [], { pending: sid === null }) as T;
      }
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [] as T;
      return {} as T;
    });

    const h = createHarness();
    await h.render({ tabId: tabA, sessionId: "s-a", nonce: "nonce-a" });
    expect(h.latest.enrichedMessages.map((r) => r.msg.id)).toEqual(["a-1"]);

    // 1. Plain New session (no switch) shows nothing old.
    await h.render({ tabId: tabA, sessionId: null, nonce: "nonce-fresh" });
    expect(h.latest.holdingSwitchWindow).toBe(false);
    expect(h.latest.enrichedMessages).toEqual([]);

    // 2. Explicit transcript reset drops hold immediately.
    await h.render({ tabId: tabA, sessionId: "s-a", nonce: "nonce-a" });
    await act(async () => {
      h.emitSwitch({ operation_id: "op-reset", tab_id: tabA, provider: "target", phase: "running", outcome: null, error: null });
    });
    await act(async () => {
      resetTranscriptWindow(transcriptWindowKey(tabA, "s-a"));
    });
    expect(h.latest.holdingSwitchWindow).toBe(false);
    expect(h.latest.enrichedMessages).toEqual([]);

    // 3. Tab change during an active switch immediately drops hold and updates displaySessionKey.
    await h.render({ tabId: tabA, sessionId: "s-a", nonce: "nonce-a" });
    await act(async () => {
      h.emitSwitch({ operation_id: "op-tab-change", tab_id: tabA, provider: "target", phase: "running", outcome: null, error: null });
    });
    await h.render({ tabId: tabA, sessionId: null, nonce: "nonce-switch" });
    expect(h.latest.holdingSwitchWindow).toBe(true);
    await h.render({ tabId: tabB, sessionId: null, nonce: "nonce-b" });
    expect(h.latest.holdingSwitchWindow).toBe(false);
    expect(h.latest.displaySessionKey).toBe(`${tabB}:`);
    expect(h.latest.enrichedMessages).toEqual([]);

    // 4. Completed switch whose target genuinely has 0 rows drops hold as soon as target settles.
    await h.render({ tabId: tabA, sessionId: "s-a", nonce: "nonce-a" });
    await act(async () => {
      h.emitSwitch({ operation_id: "op-empty-target", tab_id: tabA, provider: "target", phase: "running", outcome: null, error: null });
    });
    await h.render({ tabId: tabA, sessionId: "empty-target", nonce: "nonce-t" });
    await act(async () => {
      h.emitSwitch({
        operation_id: "op-empty-target", tab_id: tabA, provider: "target", phase: "completed",
        outcome: { tab_id: tabA, provider: "target", session_id: "empty-target", previous_provider: "source", previous_session_id: "s-a", previous_history_path: "", binding_restored: true, handoff_delivered: true },
        error: null,
      });
    });
    expect(h.latest.holdingSwitchWindow).toBe(true);
    await act(async () => {
      targetCompleteResolve?.(snapshotResult("empty-target", "nonce-t", []));
      await Promise.resolve();
    });
    expect(h.latest.holdingSwitchWindow).toBe(false);
    expect(h.latest.enrichedMessages).toEqual([]);
  });

  it("ignores a late status answer or event from an earlier operation", async () => {
    const tabId = "tab-late-op";
    const sourceRows = [row("l-1", "user", "old-op-row", 0, "s-old")];
    let lateStatusResolve: ((status: ProviderSwitchStatus | null) => void) | null = null;

    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "chat_start") {
        const sid = (args?.agentSessionId as string | null) ?? null;
        if (sid === "s-old") return snapshotResult("s-old", "nonce-old", sourceRows) as T;
        return snapshotResult(sid, null, [], { pending: sid === null }) as T;
      }
      if (command === "provider_switch_status" && args?.operationId === "op-earlier") {
        return await new Promise<ProviderSwitchStatus | null>((resolve) => { lateStatusResolve = resolve; }) as T;
      }
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [] as T;
      return {} as T;
    });

    const h = createHarness();
    await h.render({ tabId, sessionId: "s-old", nonce: "nonce-old" });
    expect(h.latest.enrichedMessages.map((r) => r.msg.id)).toEqual(["l-1"]);

    // Start op-earlier and trigger a reconnect status fetch that stays in flight.
    await act(async () => {
      h.emitSwitch({ operation_id: "op-earlier", tab_id: tabId, provider: "target", phase: "running", outcome: null, error: null });
      window.dispatchEvent(new Event(EVENT_STREAM_READY));
    });

    // op-earlier completes and the user starts a fresh New session.
    await act(async () => {
      h.emitSwitch({
        operation_id: "op-earlier", tab_id: tabId, provider: "target", phase: "completed",
        outcome: { tab_id: tabId, provider: "target", session_id: "s-next", previous_provider: "source", previous_session_id: "s-old", previous_history_path: "", binding_restored: true, handoff_delivered: true },
        error: null,
      });
    });
    await h.render({ tabId, sessionId: null, nonce: "nonce-brand-new" });
    expect(h.latest.holdingSwitchWindow).toBe(false);
    expect(h.latest.enrichedMessages).toEqual([]);

    // Both the late HTTP/IPC status reply AND a late event for op-earlier must be ignored.
    await act(async () => {
      lateStatusResolve?.({ operation_id: "op-earlier", tab_id: tabId, provider: "target", phase: "running", outcome: null, error: null });
      await Promise.resolve();
      h.emitSwitch({ operation_id: "op-earlier", tab_id: tabId, provider: "target", phase: "running", outcome: null, error: null });
    });
    expect(h.latest.holdingSwitchWindow).toBe(false);
    expect(h.latest.enrichedMessages).toEqual([]);
  });
});
