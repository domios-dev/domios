import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { HostTranscriptRow } from "@codeterm/chat-core";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { setEventStreamId } from "../../lib/eventStreamReady";
import { bindRemoteTabEventsTransport } from "../../lib/remoteTabEvents";
import {
  __setChatSendRepositoryForTest,
  forgetChatSendsInMemory,
} from "./chatSendStore";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";
import { clearHostChatPictures } from "./hostChatPictures";
import { hostPage, hostRow, hostStartPage } from "./hostTranscript.testSupport";
import { useChatSession } from "./useChatSession";
import { switchHandoffForTab, type SwitchHandoffState } from "./useProviderSwitchHold";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  clearHostChatPictures();
  setEventStreamId(null);
  forgetChatSendsInMemory();
  __setChatSendRepositoryForTest(null);
  __setInvokeForTest(null);
  __setListenForTest(null);
  document.body.replaceChildren();
});

function row(id: string, type: "user" | "assistant", content: string, seq: number, sourceSessionId: string): HostTranscriptRow {
  return hostRow(id, seq, content, { type, sourceSessionId });
}

function startReply(
  subscriptionId: unknown,
  epoch: string,
  rows: HostTranscriptRow[],
  opts?: { pending?: boolean; revision?: number },
) {
  const reply = hostStartPage(subscriptionId, hostPage(rows, { epoch, revision: opts?.revision ?? 1 }));
  return opts?.pending ? { ...reply, pending: true } : reply;
}

interface HarnessProps {
  tabId: string;
  sessionId: string | null;
  nonce: string | null;
  switchHandoff?: SwitchHandoffState;
}

function createHarness() {
  setEventStreamId("fixture-stream");
  __setChatSendRepositoryForTest(new MemoryChatSendRepository());
  const listeners = new Map<string, Set<(e: { payload: unknown }) => void>>();
  __setListenForTest(async <T,>(event: string, handler: (e: { payload: T }) => void) => {
    let set = listeners.get(event);
    if (!set) {
      set = new Set();
      listeners.set(event, set);
    }
    const wrapped = handler as (e: { payload: unknown }) => void;
    set.add(wrapped);
    return () => { set!.delete(wrapped); };
  });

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
    async emit(event: string, payload: unknown) {
      await act(async () => {
        for (const fn of [...(listeners.get(event) ?? [])]) fn({ payload });
        await Promise.resolve();
      });
    },
    async render(props: HarnessProps) {
      await act(async () => {
        root!.render(createElement(Harness, props));
        await Promise.resolve();
      });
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
    let currentSessionId: string | null = "source-s1";
    let pendingSubId: unknown;
    let pendingResolve: ((res: unknown) => void) | null = null;
    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "chat_start") {
        if (currentSessionId === "source-s1") return startReply(args?.subscriptionId, "epoch-s1", sourceRows) as T;
        if (currentSessionId === null) {
          pendingSubId = args?.subscriptionId;
          return await new Promise<unknown>((resolve) => { pendingResolve = resolve; }) as T;
        }
        const targetRows = [
          ...archivedRows,
          { ...row(midSendId, "user", "MID_SWITCH_MSG", 2, "target-s1"), correlationId: midSendId },
        ];
        return startReply(args?.subscriptionId, "epoch-t1", targetRows) as T;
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
    const sourceKey = h.latest.displaySessionKey;
    expect(h.latest.enrichedMessages.map((r) => r.msg.id)).toEqual(["s1-u", "s1-a"]);
    h.observedCounts.length = 0;

    // Switch starts: source archived with provider_handoff, target booting while chat_start is still attaching.
    currentSessionId = null;
    await h.render({ tabId, sessionId: null, nonce: "nonce-2", switchHandoff: activeHandoff });
    expect(h.latest.holdingSwitchWindow).toBe(true);
    expect(h.latest.displaySessionKey).toBe(sourceKey);
    expect(h.latest.enrichedMessages.map((r) => r.msg.id)).toEqual(["s1-u", "s1-a"]);

    // Mid-switch optimistic send is appended once.
    await act(async () => { midSendId = h.latest.addOptimistic("MID_SWITCH_MSG"); });
    expect(h.latest.enrichedMessages.map((r) => r.msg.content)).toEqual(["old-question", "old-answer", "MID_SWITCH_MSG"]);

    // First committed archived rows end the hold and show real rows without empty renders.
    await act(async () => {
      pendingResolve?.(startReply(pendingSubId, "unbound:tab-switch:nonce-2", archivedRows, { pending: true }));
      await Promise.resolve();
    });
    expect(h.latest.holdingSwitchWindow).toBe(false);

    currentSessionId = "target-s1";
    await h.render({ tabId, sessionId: "target-s1", nonce: "nonce-2", switchHandoff: { active: false, sourceSessionId: null, archiveCount: 1 } });
    expect(Math.min(...h.observedCounts)).toBeGreaterThan(0);
    expect(h.latest.holdingSwitchWindow).toBe(false);
    expect(h.latest.displaySessionKey).not.toBe(sourceKey);
    expect(h.latest.enrichedMessages.filter((r) => r.msg.content === "MID_SWITCH_MSG")).toHaveLength(1);
  });

  it("holds target rows on Return switch even when the earlier visit window still holds stale cached rows", async () => {
    const tabId = "tab-return-switch";
    const visit1Rows = [row("v1-u", "user", "visit1-q", 0, "source-s1")];
    const visit2Rows = [
      row("arch:v1-u", "user", "visit1-q", 0, "source-s1"),
      row("v2-u", "user", "visit2-q", 1, "target-s1"),
    ];
    let currentVisit: "v1" | "v2" | "v3" = "v1";
    let returnSubId: unknown;
    let returnResolve: ((res: unknown) => void) | null = null;
    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "chat_start") {
        if (currentVisit === "v1") return startReply(args?.subscriptionId, "epoch-v1", visit1Rows) as T;
        if (currentVisit === "v2") return startReply(args?.subscriptionId, "epoch-v2", visit2Rows) as T;
        returnSubId = args?.subscriptionId;
        return await new Promise<unknown>((resolve) => { returnResolve = resolve; }) as T;
      }
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [] as T;
      return {} as T;
    });

    const h = createHarness();
    await h.render({ tabId, sessionId: "source-s1", nonce: "nonce-1", switchHandoff: { active: false, sourceSessionId: null, archiveCount: 0 } });
    currentVisit = "v2";
    await h.render({ tabId, sessionId: "target-s1", nonce: "nonce-2", switchHandoff: { active: false, sourceSessionId: null, archiveCount: 1 } });
    expect(h.latest.enrichedMessages.map((r) => r.msg.id)).toEqual(["arch:v1-u", "v2-u"]);
    h.observedCounts.length = 0;

    // Return switch back to source-s1 with nonce-3: earlier visit still has stale nonce-1 rows.
    const returnHandoff = switchHandoffForTab({
      agent_booting: true,
      context_epoch_archives: [
        { provider: "p1", cwd: "/tmp", session_id: "source-s1", boundary: "provider_handoff" },
        { provider: "p2", cwd: "/tmp", session_id: "target-s1", boundary: "provider_handoff" },
      ],
    });
    currentVisit = "v3";
    await h.render({ tabId, sessionId: "source-s1", nonce: "nonce-3", switchHandoff: returnHandoff });
    expect(h.latest.holdingSwitchWindow).toBe(true);
    expect(h.latest.enrichedMessages.map((r) => r.msg.id)).toEqual(["arch:v1-u", "v2-u"]);

    await act(async () => {
      returnResolve?.(startReply(returnSubId, "epoch-v3", [...visit2Rows, row("v3-u", "user", "visit3-q", 2, "source-s1")]));
      await Promise.resolve();
    });
    expect(Math.min(...h.observedCounts)).toBeGreaterThan(0);
    expect(h.latest.holdingSwitchWindow).toBe(false);
    expect(h.latest.enrichedMessages.some((r) => r.msg.id === "v3-u")).toBe(true);
  });

  it("drops immediately on New session (unrelated nonce or context_reset archive)", async () => {
    const tabId = "tab-new-session";
    const sourceRows = [row("s1-u", "user", "old-row", 0, "source-s1")];
    let currentSessionId: string | null = "source-s1";
    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "chat_start") {
        if (currentSessionId === "source-s1") return startReply(args?.subscriptionId, "epoch-s1", sourceRows) as T;
        return await new Promise<unknown>(() => {}) as T;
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
    currentSessionId = null;
    await h.render({ tabId, sessionId: null, nonce: "nonce-fresh", switchHandoff: newSessionArchive });
    expect(h.latest.holdingSwitchWindow).toBe(false);
    expect(h.latest.enrichedMessages).toEqual([]);

    // 2. Unrelated nonce after a switch target nonce was locked drops the hold even if handoff metadata lingered.
    currentSessionId = "source-s1";
    await h.render({ tabId, sessionId: "source-s1", nonce: "nonce-1", switchHandoff: { active: false, sourceSessionId: null, archiveCount: 0 } });
    currentSessionId = null;
    await h.render({ tabId, sessionId: null, nonce: "nonce-2", switchHandoff: activeHandoff });
    expect(h.latest.holdingSwitchWindow).toBe(true);
    await h.render({ tabId, sessionId: null, nonce: "nonce-unrelated", switchHandoff: activeHandoff });
    expect(h.latest.holdingSwitchWindow).toBe(false);
    expect(h.latest.enrichedMessages).toEqual([]);
  });

  it("drops immediately when attachment fails or launch ends", async () => {
    const tabId = "tab-attach-fail";
    const sourceRows = [row("s1-u", "user", "old-row", 0, "source-s1")];
    let currentSessionId: string | null = "source-s1";
    let rejectStart: ((err: Error) => void) | null = null;

    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "chat_start") {
        if (currentSessionId === "source-s1") return startReply(args?.subscriptionId, "epoch-s1", sourceRows) as T;
        return await new Promise<unknown>((_resolve, reject) => { rejectStart = reject; }) as T;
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
    currentSessionId = null;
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
    let currentSessionId: string | null = "s-b";

    bindRemoteTabEventsTransport({
      subscribe: (_path: string, _receive: unknown, options?: { signal?: AbortSignal; onReady?: () => void }) => {
        void Promise.resolve().then(() => { if (!options?.signal?.aborted) options?.onReady?.(); });
        return () => {};
      },
    } as never);

    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "chat_start") {
        if (currentSessionId === "s-b") return startReply(args?.subscriptionId, "epoch-b", rowsB) as T;
        if (currentSessionId === "s-remote") return startReply(args?.subscriptionId, "epoch-r", rowsRemote) as T;
        return await new Promise<unknown>(() => {}) as T;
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
    const tabBKey = h.latest.displaySessionKey;
    currentSessionId = null;
    await h.render({ tabId: tabB, sessionId: null, nonce: "nonce-b2", switchHandoff: activeB });
    expect(h.latest.holdingSwitchWindow).toBe(true);

    // Switching to tab A never shows tab B's rows, even if tab A has matching archive metadata.
    await h.render({ tabId: tabA, sessionId: null, nonce: "nonce-a2", switchHandoff: activeB });
    expect(h.latest.holdingSwitchWindow).toBe(false);
    expect(h.latest.displaySessionKey).not.toBe(tabBKey);
    expect(h.latest.enrichedMessages).toEqual([]);

    // Remote tabs are excluded from holding.
    currentSessionId = "s-remote";
    await h.render({ tabId: remoteTab, sessionId: "s-remote", nonce: "nonce-r", switchHandoff: { active: false, sourceSessionId: null, archiveCount: 0 } });
    currentSessionId = null;
    await h.render({ tabId: remoteTab, sessionId: null, nonce: "nonce-r2", switchHandoff: activeRemote });
    expect(h.latest.holdingSwitchWindow).toBe(false);
    expect(h.latest.enrichedMessages).toEqual([]);
  });

  it("replays recorded Claude -> Codex and Codex -> Claude half-retired mux sequences with zero empty renders and no wasted chat_start", async () => {
    for (const scenario of [
      {
        label: "claude-to-codex",
        tabId: "80b03b15",
        opId: "4edd905a-5b6f-4008-a707-b1af66945594",
        sourceSid: "bbabe500-4dab-4763-9d55-440a6e750377",
        sourceNonce: "2a272f22-0f45-44e1-83e1-9fb7ef25669f",
        targetNonce: "6c4f1e46-fd71-4103-aaed-ffa332cedd51",
        halfRetiredArchives: [{ provider: "claude", cwd: "/tmp", session_id: "bbabe500-4dab-4763-9d55-440a6e750377", boundary: "provider_handoff" as const }],
        targetArchives: [{ provider: "claude", cwd: "/tmp", session_id: "bbabe500-4dab-4763-9d55-440a6e750377", boundary: "provider_handoff" as const }],
      },
      {
        label: "codex-to-claude",
        tabId: "e6bb4584",
        opId: "8fe30bf8-5a9f-402f-a32b-2957f7c7f8e0",
        sourceSid: "01a2ae01-eb16-7130-a6c1-028c1c510d13",
        sourceNonce: "3c33b5d4-88f3-47b5-b5b1-4d50d561183f",
        targetNonce: "33e0ca4e-fe2b-4a34-8526-1713b1f4a2d5",
        halfRetiredArchives: [],
        targetArchives: [{ provider: "codex", cwd: "/tmp", session_id: "01a2ae01-eb16-7130-a6c1-028c1c510d13", boundary: "provider_handoff" as const }],
      },
    ]) {
      const sourceRows = [
        row(`${scenario.label}-u1`, "user", "seed prompt", 0, scenario.sourceSid),
        row(`${scenario.label}-a1`, "assistant", "seed reply", 1, scenario.sourceSid),
        row(`${scenario.label}-u2`, "user", "long prompt", 2, scenario.sourceSid),
        row(`${scenario.label}-a2`, "assistant", "partial interrupted reply", 3, scenario.sourceSid),
      ];
      const archivedRows: HostTranscriptRow[] = [
        ...sourceRows.map((m, idx) => ({ ...m, id: `arch:${m.id}`, seq: idx })),
        hostRow(`session-boundary:0:${scenario.label}:`, sourceRows.length, "Provider handoff.", {
          type: "system",
          systemSubtype: "provider_handoff",
        }),
      ];
      let currentSid: string | null = scenario.sourceSid;
      const chatStartSids: Array<string | null> = [];
      let targetSubId: unknown;
      let resolveTargetStart: ((res: unknown) => void) | null = null;
      __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
        if (command === "chat_start") {
          chatStartSids.push(currentSid);
          if (currentSid === scenario.sourceSid) return startReply(args?.subscriptionId, `epoch-${scenario.label}-src`, sourceRows) as T;
          targetSubId = args?.subscriptionId;
          return await new Promise<unknown>((resolve) => { resolveTargetStart = resolve; }) as T;
        }
        if (command === "chat_send_status" || command === "chat_send_dismissals") return [] as T;
        return {} as T;
      });

      const h = createHarness();
      await h.render({
        tabId: scenario.tabId,
        sessionId: scenario.sourceSid,
        nonce: scenario.sourceNonce,
        switchHandoff: switchHandoffForTab({ agent_booting: false, context_epoch_archives: [] }),
      });
      expect(h.latest.enrichedMessages).toHaveLength(4);
      h.observedCounts.length = 0;

      // 1. Daemon publishes provider-switch-status running before half-retired mux snapshot arrives.
      await h.emit("provider-switch-status", { tab_id: scenario.tabId, operation_id: scenario.opId, phase: "pending" });
      await h.emit("provider-switch-status", { tab_id: scenario.tabId, operation_id: scenario.opId, phase: "running", stage: "source_retirement" });

      // 2. Paced RuntimeSignal exposes half-retired mux tab: sid=null, nonce=null, booting=false.
      currentSid = null;
      await h.render({
        tabId: scenario.tabId,
        sessionId: null,
        nonce: null,
        switchHandoff: switchHandoffForTab({ agent_booting: false, context_epoch_archives: scenario.halfRetiredArchives }),
      });
      expect(h.latest.holdingSwitchWindow).toBe(true);
      expect(h.latest.enrichedMessages).toHaveLength(4);
      expect(chatStartSids).toEqual([scenario.sourceSid]);

      // 3. reserve_switch_launch publishes target nonce + booting=true + provider_handoff archive.
      await h.render({
        tabId: scenario.tabId,
        sessionId: null,
        nonce: scenario.targetNonce,
        switchHandoff: switchHandoffForTab({ agent_booting: true, context_epoch_archives: scenario.targetArchives }),
      });
      expect(h.latest.holdingSwitchWindow).toBe(true);
      expect(h.latest.enrichedMessages).toHaveLength(4);
      expect(chatStartSids).toEqual([scenario.sourceSid, null]);

      // 4. Target chat_start returns pending snapshot with archived rows -> hold ends cleanly.
      await act(async () => {
        resolveTargetStart?.(startReply(targetSubId, `unbound:${scenario.tabId}:${scenario.targetNonce}`, archivedRows, { pending: true }));
        await Promise.resolve();
      });
      expect(Math.min(...h.observedCounts)).toBeGreaterThan(0);
      expect(h.latest.holdingSwitchWindow).toBe(false);
      expect(h.latest.enrichedMessages.length).toBeGreaterThanOrEqual(4);
      await h.emit("provider-switch-status", { tab_id: scenario.tabId, operation_id: scenario.opId, phase: "completed" });

      await act(async () => root?.unmount());
      root = null;
      clearHostChatPictures();
      forgetChatSendsInMemory();
    }
  });

  it("releases hold immediately on failed or cancelled switch, ignores late events, isolates other tabs, and supports a second switch right after the first", async () => {
    const tabId = "tab-lifecycle";
    const s1Rows = [row("s1-u", "user", "turn-1", 0, "sid-1")];
    const arch1Rows = [row("arch:s1-u", "user", "turn-1", 0, "sid-1")];
    const s2Rows = [...arch1Rows, row("s2-u", "user", "turn-2", 1, "sid-2")];
    const arch2Rows = [...arch1Rows, row("arch:s2-u", "user", "turn-2", 1, "sid-2")];
    const s3Rows = [...arch2Rows, row("s3-u", "user", "turn-3", 2, "sid-3")];
    let currentSid: string | null = "sid-1";
    let pendingSubId: unknown;
    let pendingTarget: ((res: unknown) => void) | null = null;
    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "chat_start") {
        if (currentSid === "sid-1") return startReply(args?.subscriptionId, "epoch-1", s1Rows) as T;
        if (currentSid === "sid-2") return startReply(args?.subscriptionId, "epoch-2", s2Rows) as T;
        if (currentSid === "sid-3") return startReply(args?.subscriptionId, "epoch-3", s3Rows) as T;
        pendingSubId = args?.subscriptionId;
        return await new Promise<unknown>((resolve) => { pendingTarget = resolve; }) as T;
      }
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [] as T;
      return {} as T;
    });

    const h = createHarness();
    await h.render({ tabId, sessionId: "sid-1", nonce: "n-1", switchHandoff: switchHandoffForTab({ agent_booting: false, context_epoch_archives: [] }) });

    // An event for another tab changes nothing.
    await h.emit("provider-switch-status", { tab_id: "other-tab", operation_id: "op-other", phase: "running" });
    currentSid = null;
    await h.render({ tabId, sessionId: null, nonce: null, switchHandoff: switchHandoffForTab({ agent_booting: false, context_epoch_archives: [] }) });
    expect(h.latest.holdingSwitchWindow).toBe(false);
    expect(h.latest.enrichedMessages).toEqual([]);

    // Failed switch releases hold immediately; late running event for the same op never resurrects hold.
    currentSid = "sid-1";
    await h.render({ tabId, sessionId: "sid-1", nonce: "n-1", switchHandoff: switchHandoffForTab({ agent_booting: false, context_epoch_archives: [] }) });
    await h.emit("provider-switch-status", { tab_id: tabId, operation_id: "op-fail", phase: "running" });
    currentSid = null;
    await h.render({ tabId, sessionId: null, nonce: null, switchHandoff: switchHandoffForTab({ agent_booting: false, context_epoch_archives: [] }) });
    expect(h.latest.holdingSwitchWindow).toBe(true);
    // Unrelated tab failure must not drop this tab's hold.
    await h.emit("provider-switch-status", { tab_id: "other-tab", operation_id: "op-other", phase: "failed" });
    expect(h.latest.holdingSwitchWindow).toBe(true);
    await h.emit("provider-switch-status", { tab_id: tabId, operation_id: "op-fail", phase: "failed" });
    expect(h.latest.holdingSwitchWindow).toBe(false);
    expect(h.latest.enrichedMessages).toEqual([]);
    currentSid = "sid-1";
    await h.render({ tabId, sessionId: "sid-1", nonce: "n-1", switchHandoff: switchHandoffForTab({ agent_booting: false, context_epoch_archives: [] }) });
    await h.emit("provider-switch-status", { tab_id: tabId, operation_id: "op-fail", phase: "running" });
    currentSid = null;
    await h.render({ tabId, sessionId: null, nonce: null, switchHandoff: switchHandoffForTab({ agent_booting: false, context_epoch_archives: [] }) });
    expect(h.latest.holdingSwitchWindow).toBe(false);
    expect(h.latest.enrichedMessages).toEqual([]);

    // Cancelled switch releases hold immediately.
    currentSid = "sid-1";
    await h.render({ tabId, sessionId: "sid-1", nonce: "n-1", switchHandoff: switchHandoffForTab({ agent_booting: false, context_epoch_archives: [] }) });
    await h.emit("provider-switch-status", { tab_id: tabId, operation_id: "op-cancel", phase: "running" });
    currentSid = null;
    await h.render({ tabId, sessionId: null, nonce: null, switchHandoff: switchHandoffForTab({ agent_booting: false, context_epoch_archives: [] }) });
    expect(h.latest.holdingSwitchWindow).toBe(true);
    await h.emit("provider-switch-status", { tab_id: tabId, operation_id: "op-cancel", phase: "cancelled" });
    expect(h.latest.holdingSwitchWindow).toBe(false);

    // Consecutive switches right after each other: op-1 then op-2 with zero empty renders.
    currentSid = "sid-1";
    await h.render({ tabId, sessionId: "sid-1", nonce: "n-1", switchHandoff: switchHandoffForTab({ agent_booting: false, context_epoch_archives: [] }) });
    h.observedCounts.length = 0;
    await h.emit("provider-switch-status", { tab_id: tabId, operation_id: "op-1", phase: "running" });
    currentSid = null;
    await h.render({ tabId, sessionId: null, nonce: null, switchHandoff: switchHandoffForTab({ agent_booting: false, context_epoch_archives: [] }) });
    expect(h.latest.holdingSwitchWindow).toBe(true);
    await h.render({ tabId, sessionId: null, nonce: "n-2", switchHandoff: switchHandoffForTab({ agent_booting: true, context_epoch_archives: [{ provider: "p1", cwd: "/tmp", session_id: "sid-1", boundary: "provider_handoff" }] }) });
    await act(async () => {
      pendingTarget?.(startReply(pendingSubId, "unbound:tab-lifecycle:n-2", arch1Rows, { pending: true }));
      await Promise.resolve();
    });
    currentSid = "sid-2";
    await h.render({ tabId, sessionId: "sid-2", nonce: "n-2", switchHandoff: switchHandoffForTab({ agent_booting: false, context_epoch_archives: [{ provider: "p1", cwd: "/tmp", session_id: "sid-1", boundary: "provider_handoff" }] }) });
    await h.emit("provider-switch-status", { tab_id: tabId, operation_id: "op-1", phase: "completed" });

    // Second switch immediately after the first.
    await h.emit("provider-switch-status", { tab_id: tabId, operation_id: "op-2", phase: "running" });
    currentSid = null;
    await h.render({ tabId, sessionId: null, nonce: null, switchHandoff: switchHandoffForTab({ agent_booting: false, context_epoch_archives: [{ provider: "p1", cwd: "/tmp", session_id: "sid-1", boundary: "provider_handoff" }] }) });
    expect(h.latest.holdingSwitchWindow).toBe(true);
    expect(h.latest.enrichedMessages.map((r) => r.msg.id)).toEqual(["arch:s1-u", "s2-u"]);
    await h.render({ tabId, sessionId: null, nonce: "n-3", switchHandoff: switchHandoffForTab({ agent_booting: true, context_epoch_archives: [{ provider: "p1", cwd: "/tmp", session_id: "sid-1", boundary: "provider_handoff" }, { provider: "p2", cwd: "/tmp", session_id: "sid-2", boundary: "provider_handoff" }] }) });
    await act(async () => {
      pendingTarget?.(startReply(pendingSubId, "unbound:tab-lifecycle:n-3", arch2Rows, { pending: true }));
      await Promise.resolve();
    });
    currentSid = "sid-3";
    await h.render({ tabId, sessionId: "sid-3", nonce: "n-3", switchHandoff: switchHandoffForTab({ agent_booting: false, context_epoch_archives: [{ provider: "p1", cwd: "/tmp", session_id: "sid-1", boundary: "provider_handoff" }, { provider: "p2", cwd: "/tmp", session_id: "sid-2", boundary: "provider_handoff" }] }) });
    await h.emit("provider-switch-status", { tab_id: tabId, operation_id: "op-2", phase: "completed" });
    expect(Math.min(...h.observedCounts)).toBeGreaterThan(0);
    expect(h.latest.holdingSwitchWindow).toBe(false);
    expect(h.latest.enrichedMessages.map((r) => r.msg.id)).toEqual(["arch:s1-u", "arch:s2-u", "s3-u"]);
  });
});
