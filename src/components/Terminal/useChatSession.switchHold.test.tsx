import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import {
  __setChatSendRepositoryForTest,
  forgetChatSendsInMemory,
} from "./chatSendStore";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";
import { clearTranscriptWindows } from "./transcriptStore";
import type { ChatStartResult } from "./chatSessionAuthority";
import { useChatSession } from "./useChatSession";
import { switchHandoffForTab, type SwitchHandoffState } from "./useProviderSwitchHold";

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
  opts?: { pending?: boolean; archived?: NormalizedChatMessage[] },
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
    subscription_id: `sub:${sessionId ?? "none"}:${nonce ?? "none"}`,
    messages,
    archived_messages: opts?.archived,
  };
}

interface HarnessProps {
  tabId: string;
  sessionId: string | null;
  nonce: string | null;
  switchHandoff?: SwitchHandoffState;
}

function createHarness() {
  __setChatSendRepositoryForTest(new MemoryChatSendRepository());
  __setListenForTest(async () => () => {});

  const observedCounts: number[] = [];
  let latest!: ReturnType<typeof useChatSession>;
  function Harness({ tabId, sessionId, nonce, switchHandoff }: HarnessProps) {
    latest = useChatSession({
      tabId,
      agentSessionId: sessionId,
      sessionBindingNonce: nonce,
      active: true,
      allowUnboundAuthority: true,
      switchHandoff,
    });
    observedCounts.push(latest.enrichedMessages.length);
    return createElement("div", null, latest.enrichedMessages.length);
  }

  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);

  return {
    observedCounts,
    get latest() { return latest; },
    async render(props: HarnessProps) {
      await act(async () => { root!.render(createElement(Harness, props)); });
      await act(async () => { await Promise.resolve(); });
    },
  };
}

describe("useChatSession minimal local-tab provider switch hold", () => {
  it("shows held rows during an active switch, keeps the scroll key, appends mid-switch sends once, and drops on target rows", async () => {
    const tabId = "tab-switch";
    const sourceRows = [
      row("s1-u", "user", "old-question", 0, "source-s1"),
      row("s1-a", "assistant", "old-answer", 1, "source-s1"),
    ];
    const archivedRows = [
      row("arch:s1-u", "user", "old-question", 0, "source-s1"),
      row("arch:s1-a", "assistant", "old-answer", 1, "source-s1"),
    ];

    let midSendId = "";
    let pendingResolve: ((res: ChatStartResult) => void) | null = null;
    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "chat_start") {
        const sid = (args?.agentSessionId as string | null) ?? null;
        if (sid === "source-s1") return snapshotResult("source-s1", "nonce-1", sourceRows) as T;
        if (sid === null) return await new Promise<ChatStartResult>((resolve) => { pendingResolve = resolve; }) as T;
        const targetRows = [{ ...row("t1-u", "user", "MID_SWITCH_MSG", 0, "target-s1"), correlationId: midSendId }];
        return snapshotResult("target-s1", "nonce-2", targetRows, { archived: archivedRows }) as T;
      }
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [] as T;
      return {} as T;
    });

    const idleHandoff = switchHandoffForTab({ agent_booting: false, context_epoch_archives: [] });
    const activeHandoff = switchHandoffForTab({
      agent_booting: true,
      context_epoch_archives: [{ provider: "source", cwd: "/tmp", session_id: "source-s1", boundary: "provider_handoff" }],
    });

    const h = createHarness();
    await h.render({ tabId, sessionId: "source-s1", nonce: "nonce-1", switchHandoff: idleHandoff });
    expect(h.latest.enrichedMessages.map((r) => r.msg.id)).toEqual(["s1-u", "s1-a"]);
    h.observedCounts.length = 0;

    // Switch starts: source archived with provider_handoff, target booting while chat_start is still attaching.
    await h.render({ tabId, sessionId: null, nonce: "nonce-2", switchHandoff: activeHandoff });
    expect(h.latest.holdingSwitchWindow).toBe(true);
    expect(h.latest.displaySessionKey).toBe(`${tabId}:source-s1`);
    expect(h.latest.enrichedMessages.map((r) => r.msg.id)).toEqual(["s1-u", "s1-a"]);

    // Mid-switch optimistic send is appended once.
    await act(async () => { midSendId = h.latest.addOptimistic("MID_SWITCH_MSG"); });
    expect(h.latest.enrichedMessages.map((r) => r.msg.content)).toEqual(["old-question", "old-answer", "MID_SWITCH_MSG"]);

    // First committed archived rows end the hold and show real rows without empty renders.
    await act(async () => {
      pendingResolve?.(snapshotResult(null, "nonce-2", [], { pending: true, archived: archivedRows }));
      await Promise.resolve();
    });
    expect(h.latest.holdingSwitchWindow).toBe(false);

    await h.render({ tabId, sessionId: "target-s1", nonce: "nonce-2", switchHandoff: { active: false, sourceSessionId: null, archiveCount: 1 } });
    expect(Math.min(...h.observedCounts)).toBeGreaterThan(0);
    expect(h.latest.holdingSwitchWindow).toBe(false);
    expect(h.latest.displaySessionKey).toBe(`${tabId}:target-s1`);
    expect(h.latest.enrichedMessages.filter((r) => r.msg.content === "MID_SWITCH_MSG")).toHaveLength(1);
  });

  it("holds target rows on Return switch even when the earlier visit window still holds stale cached rows", async () => {
    const tabId = "tab-return-switch";
    const visit1Rows = [row("v1-u", "user", "visit1-q", 0, "source-s1")];
    const visit2Rows = [
      row("arch:v1-u", "user", "visit1-q", 0, "source-s1"),
      row("v2-u", "user", "visit2-q", 1, "target-s1"),
    ];
    let sourceCalls = 0;
    let returnResolve: ((res: ChatStartResult) => void) | null = null;
    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "chat_start") {
        const sid = (args?.agentSessionId as string | null) ?? null;
        if (sid === "source-s1" && sourceCalls++ === 0) return snapshotResult("source-s1", "nonce-1", visit1Rows) as T;
        if (sid === "target-s1") return snapshotResult("target-s1", "nonce-2", visit2Rows) as T;
        return await new Promise<ChatStartResult>((resolve) => { returnResolve = resolve; }) as T;
      }
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [] as T;
      return {} as T;
    });

    const h = createHarness();
    await h.render({ tabId, sessionId: "source-s1", nonce: "nonce-1", switchHandoff: { active: false, sourceSessionId: null, archiveCount: 0 } });
    await h.render({ tabId, sessionId: "target-s1", nonce: "nonce-2", switchHandoff: { active: false, sourceSessionId: null, archiveCount: 1 } });
    expect(h.latest.enrichedMessages.map((r) => r.msg.id)).toEqual(["arch:v1-u", "v2-u"]);
    h.observedCounts.length = 0;

    // Return switch back to source-s1 with nonce-3: window tab:source-s1 still has stale nonce-1 rows.
    const returnHandoff = switchHandoffForTab({
      agent_booting: true,
      context_epoch_archives: [
        { provider: "p1", cwd: "/tmp", session_id: "source-s1", boundary: "provider_handoff" },
        { provider: "p2", cwd: "/tmp", session_id: "target-s1", boundary: "provider_handoff" },
      ],
    });
    await h.render({ tabId, sessionId: "source-s1", nonce: "nonce-3", switchHandoff: returnHandoff });
    expect(h.latest.holdingSwitchWindow).toBe(true);
    expect(h.latest.enrichedMessages.map((r) => r.msg.id)).toEqual(["arch:v1-u", "v2-u"]);

    await act(async () => {
      returnResolve?.(snapshotResult("source-s1", "nonce-3", [row("v3-u", "user", "visit3-q", 2, "source-s1")], { archived: visit2Rows }));
      await Promise.resolve();
    });
    expect(Math.min(...h.observedCounts)).toBeGreaterThan(0);
    expect(h.latest.holdingSwitchWindow).toBe(false);
    expect(h.latest.enrichedMessages.some((r) => r.msg.id === "v3-u")).toBe(true);
  });

  it("drops immediately on New session (unrelated nonce or context_reset archive)", async () => {
    const tabId = "tab-new-session";
    const sourceRows = [row("s1-u", "user", "old-row", 0, "source-s1")];
    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "chat_start") {
        const sid = (args?.agentSessionId as string | null) ?? null;
        if (sid === "source-s1") return snapshotResult("source-s1", "nonce-1", sourceRows) as T;
        return await new Promise<ChatStartResult>(() => {}) as T;
      }
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [] as T;
      return {} as T;
    });

    const activeHandoff = switchHandoffForTab({
      agent_booting: true,
      context_epoch_archives: [{ provider: "source", cwd: "/tmp", session_id: "source-s1", boundary: "provider_handoff" }],
    });
    const newSessionArchive = switchHandoffForTab({
      agent_booting: true,
      context_epoch_archives: [{ provider: "source", cwd: "/tmp", session_id: "source-s1", boundary: "context_reset" }],
    });

    const h = createHarness();
    await h.render({ tabId, sessionId: "source-s1", nonce: "nonce-1", switchHandoff: { active: false, sourceSessionId: null, archiveCount: 0 } });
    expect(h.latest.enrichedMessages.map((r) => r.msg.id)).toEqual(["s1-u"]);

    // 1. Plain New session (context_reset) never holds.
    await h.render({ tabId, sessionId: null, nonce: "nonce-fresh", switchHandoff: newSessionArchive });
    expect(h.latest.holdingSwitchWindow).toBe(false);
    expect(h.latest.enrichedMessages).toEqual([]);

    // 2. Unrelated nonce after a switch target nonce was locked drops the hold even if handoff metadata lingered.
    await h.render({ tabId, sessionId: "source-s1", nonce: "nonce-1", switchHandoff: { active: false, sourceSessionId: null, archiveCount: 0 } });
    await h.render({ tabId, sessionId: null, nonce: "nonce-2", switchHandoff: activeHandoff });
    expect(h.latest.holdingSwitchWindow).toBe(true);
    await h.render({ tabId, sessionId: null, nonce: "nonce-unrelated", switchHandoff: activeHandoff });
    expect(h.latest.holdingSwitchWindow).toBe(false);
    expect(h.latest.enrichedMessages).toEqual([]);
  });

  it("drops immediately when attachment fails or launch ends", async () => {
    const tabId = "tab-attach-fail";
    const sourceRows = [row("s1-u", "user", "old-row", 0, "source-s1")];
    let rejectStart: ((err: Error) => void) | null = null;

    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "chat_start") {
        const sid = (args?.agentSessionId as string | null) ?? null;
        if (sid === "source-s1") return snapshotResult("source-s1", "nonce-1", sourceRows) as T;
        return await new Promise<ChatStartResult>((_resolve, reject) => { rejectStart = reject; }) as T;
      }
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [] as T;
      return {} as T;
    });

    const activeHandoff = switchHandoffForTab({
      agent_booting: true,
      context_epoch_archives: [{ provider: "source", cwd: "/tmp", session_id: "source-s1", boundary: "provider_handoff" }],
    });

    const h = createHarness();
    await h.render({ tabId, sessionId: "source-s1", nonce: "nonce-1", switchHandoff: { active: false, sourceSessionId: null, archiveCount: 0 } });
    await h.render({ tabId, sessionId: null, nonce: "nonce-2", switchHandoff: activeHandoff });
    expect(h.latest.holdingSwitchWindow).toBe(true);

    await act(async () => {
      rejectStart?.(new Error("chat_snapshot_failed"));
      await Promise.resolve();
    });
    expect(h.latest.attachmentState).toBe("failed");
    expect(h.latest.holdingSwitchWindow).toBe(false);
    expect(h.latest.enrichedMessages).toEqual([]);
  });

  it("never shows tab B rows in tab A on tab change, and excludes remote tabs", async () => {
    const tabA = "tab-a";
    const tabB = "tab-b";
    const remoteTab = "mesh:peer/remote-tab";
    const rowsB = [row("b-1", "user", "tab-b-secret", 0, "s-b")];
    const rowsRemote = [row("r-1", "user", "remote-row", 0, "s-remote")];

    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "chat_start") {
        const sid = (args?.agentSessionId as string | null) ?? null;
        if (sid === "s-b") return snapshotResult("s-b", "nonce-b", rowsB) as T;
        if (sid === "s-remote") return snapshotResult("s-remote", "nonce-r", rowsRemote) as T;
        return await new Promise<ChatStartResult>(() => {}) as T;
      }
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [] as T;
      return {} as T;
    });

    const activeB = switchHandoffForTab({
      agent_booting: true,
      context_epoch_archives: [{ provider: "source", cwd: "/tmp", session_id: "s-b", boundary: "provider_handoff" }],
    });
    const activeRemote = switchHandoffForTab({
      agent_booting: true,
      context_epoch_archives: [{ provider: "source", cwd: "/tmp", session_id: "s-remote", boundary: "provider_handoff" }],
    });

    const h = createHarness();
    await h.render({ tabId: tabB, sessionId: "s-b", nonce: "nonce-b", switchHandoff: { active: false, sourceSessionId: null, archiveCount: 0 } });
    await h.render({ tabId: tabB, sessionId: null, nonce: "nonce-b2", switchHandoff: activeB });
    expect(h.latest.holdingSwitchWindow).toBe(true);

    // Switching to tab A never shows tab B's rows, even if tab A has matching archive metadata.
    await h.render({ tabId: tabA, sessionId: null, nonce: "nonce-a2", switchHandoff: activeB });
    expect(h.latest.holdingSwitchWindow).toBe(false);
    expect(h.latest.displaySessionKey).toBe(`${tabA}:`);
    expect(h.latest.enrichedMessages).toEqual([]);

    // Remote tabs are excluded from holding.
    await h.render({ tabId: remoteTab, sessionId: "s-remote", nonce: "nonce-r", switchHandoff: { active: false, sourceSessionId: null, archiveCount: 0 } });
    await h.render({ tabId: remoteTab, sessionId: null, nonce: "nonce-r2", switchHandoff: activeRemote });
    expect(h.latest.holdingSwitchWindow).toBe(false);
    expect(h.latest.enrichedMessages).toEqual([]);
  });
});
