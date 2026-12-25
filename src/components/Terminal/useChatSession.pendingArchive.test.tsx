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
import {
  clearTranscriptWindows,
  readTranscriptWindow,
  transcriptWindowKey,
} from "./transcriptStore";
import type { ChatStartResult } from "./chatSessionAuthority";
import { CHAT_BODY_NONE, chatBodyView, chatRowVisible } from "./chatBodyVisibility";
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

function archivedGap(sessionId: string): NormalizedChatMessage {
  return {
    id: `history-gap:${sessionId}:0`,
    type: "system",
    content: "Earlier history is not loaded.",
    systemSubtype: "history_gap",
    timelineMarker: {
      kind: "history_gap",
      source: "chat_backend",
      session_id: sessionId,
      before_offset: 0,
      cursor: "archived_visit",
    },
  };
}

describe("useChatSession pending and short-segment archived history", () => {
  it("shows the initial archived page while pending, keeps order and bottom scroll on bind, and loads earlier without duplicates", async () => {
    __setChatSendRepositoryForTest(new MemoryChatSendRepository());
    __setListenForTest(async () => () => {});

    const tabId = "switch-pending-tab";
    const gapOlder = archivedGap("0:older");
    const gapPrevBare = archivedGap("1:prev");
    const olderRow: NormalizedChatMessage = {
      id: "provider-session:0:older:u-0",
      sourceSessionId: "claude-older",
      type: "user",
      content: "OLDER-SEGMENT-ROW",
      seq: 0,
    };
    const olderBoundary: NormalizedChatMessage = {
      id: "session-boundary:0:older:1:prev",
      type: "system",
      systemSubtype: "provider_handoff",
      content: "Provider handoff.",
      seq: 1,
    };
    const prevRow: NormalizedChatMessage = {
      id: "provider-session:1:prev:u-0",
      sourceSessionId: "claude-prev",
      type: "user",
      content: "RUQA2-HISTORY-ALDER",
      seq: 0,
    };
    const prevBoundary = (nextSession: string): NormalizedChatMessage => ({
      id: `session-boundary:1:prev:${nextSession}`,
      type: "system",
      systemSubtype: "provider_handoff",
      content: "Provider handoff.",
      seq: 1,
    });
    const codexHandoff: NormalizedChatMessage = {
      id: "codex-handoff-0",
      sourceSessionId: "codex-s1",
      type: "user",
      inboundKind: "system",
      fromContext: "provider-handoff",
      fromLabel: "Codex",
      fromModel: "GPT-6.2-Sol",
      content: "Continued in Codex",
      seq: 0,
    };

    let mode: "pending" | "short" | "grown" = "pending";
    const historyPageCalls: string[] = [];

    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "chat_start") {
        if (mode === "pending") {
          const res: ChatStartResult = {
            kind: "snapshot",
            text: "",
            offset: 0,
            start_offset: 0,
            offset_kind: "bytes",
            pending: true,
            source_session_id: null,
            session_binding_nonce: "codex-nonce",
            subscription_id: String(args?.subscriptionId ?? "sub-pending"),
            messages: [],
            archived_messages: [gapOlder, prevRow, prevBoundary("")],
          };
          return res as T;
        }
        const res: ChatStartResult = {
          kind: "snapshot",
          text: "",
          offset: 128,
          start_offset: 0,
          offset_kind: "bytes",
          pending: false,
          source_session_id: "codex-s1",
          session_binding_nonce: "codex-nonce",
          subscription_id: String(args?.subscriptionId ?? "sub-codex"),
          messages: [codexHandoff],
          archived_messages: mode === "short"
            ? [gapOlder, prevRow, prevBoundary("codex-s1")]
            : [gapPrevBare],
        };
        return res as T;
      }
      if (command === "chat_history_page") {
        const sessionId = String(args?.sessionId);
        historyPageCalls.push(sessionId);
        if (sessionId === "0:older") {
          return { messages: [olderRow, olderBoundary] } as T;
        }
        return { messages: [] } as T;
      }
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [] as T;
      return {} as T;
    });

    const followTailRef = { current: true };
    let latest!: ReturnType<typeof useChatSession>;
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
        followTailRef,
      });
      return createElement("div", null, latest.enrichedMessages.length);
    }

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    // 1. While the new provider is still starting (pending), archived rows are already visible
    //    and held-window authority suppresses the full-screen loading cover.
    //    Synthetic system/provider_handoff boundaries stay suppressed by chatEnrichment (the real
    //    continuation divider is the bound session's user/provider-handoff row).
    await act(async () => {
      root!.render(createElement(Harness, { sessionId: null, nonce: "codex-nonce" }));
    });
    await act(async () => { await Promise.resolve(); });

    expect(latest.attachmentState).toBe("awaiting_store");
    expect(latest.enrichedMessages.map(({ msg }) => msg.id)).toEqual([prevRow.id]);
    expect(latest.committedRows.map((row) => row.id)).toEqual([
      gapOlder.id,
      prevRow.id,
      prevBoundary("").id,
    ]);
    const pendingAuthority = readTranscriptWindow(transcriptWindowKey(tabId, null)).transcript.authority;
    const pendingHasHeldWindow = pendingAuthority != null
      && pendingAuthority.sourceSessionId === null
      && pendingAuthority.sessionBindingNonce === "codex-nonce";
    expect(pendingHasHeldWindow).toBe(true);
    const pendingSetupView = chatBodyView({
      hasTranscript: true,
      hasHeldWindow: pendingHasHeldWindow,
      snapshotReady: latest.snapshotReady,
      chatLoading: true,
      unavailable: null,
      bootView: { kind: "starting", label: "Starting" },
    });
    expect(pendingSetupView).toEqual(CHAT_BODY_NONE);
    expect(
      latest.enrichedMessages.every(({ msg }) => chatRowVisible(msg, {
        setupView: pendingSetupView,
        snapshotReady: latest.snapshotReady,
        hasHeldWindow: pendingHasHeldWindow,
        attachmentState: latest.attachmentState,
        preSnapshotSends: [],
      })),
    ).toBe(true);
    expect(followTailRef.current).toBe(true);

    // 2. Once Codex binds with a short segment, archived rows + Codex handoff divider appear in order
    //    with zero duplicates and bottom scroll preserved.
    mode = "short";
    await act(async () => {
      root!.render(createElement(Harness, { sessionId: "codex-s1", nonce: "codex-nonce" }));
    });
    await act(async () => { await Promise.resolve(); });

    expect(latest.attachmentState).toBe("attached");
    expect(latest.enrichedMessages.map(({ msg }) => msg.id)).toEqual([
      prevRow.id,
      codexHandoff.id,
    ]);
    expect(followTailRef.current).toBe(true);
    expect(historyPageCalls).toEqual([]);

    // 3. Clicking "Load earlier" loads only the older segment above prevRow with zero duplicates.
    await act(async () => { await latest.loadOlder(false); });
    await act(async () => { latest.revealReadRows(); });
    expect(historyPageCalls).toEqual(["0:older"]);
    const afterLoadEarlierIds = latest.enrichedMessages.map(({ msg }) => msg.id);
    expect(afterLoadEarlierIds).toEqual([
      olderRow.id,
      prevRow.id,
      codexHandoff.id,
    ]);
    expect(new Set(afterLoadEarlierIds).size).toBe(afterLoadEarlierIds.length);

    // 4. A later recovery chat_start that reverts to a bare archived_visit gap after growth
    //    never appends a duplicate gap or duplicates rows.
    mode = "grown";
    await act(async () => { latest.retry(); });
    await act(async () => { await Promise.resolve(); });
    const afterRecoveryIds = latest.enrichedMessages.map(({ msg }) => msg.id);
    expect(afterRecoveryIds).toEqual([
      olderRow.id,
      prevRow.id,
      codexHandoff.id,
    ]);
    expect(latest.committedRows.map((row) => row.id)).not.toContain(gapPrevBare.id);
  });

  it("carries pending archived rows across same-tab same-nonce null-to-session bind without blinking, and never across foreign nonces or rollback", async () => {
    __setChatSendRepositoryForTest(new MemoryChatSendRepository());
    __setListenForTest(async () => () => {});

    const tabId = "switch-carry-tab";
    const otherTabId = "switch-other-tab";
    const gapOlder = archivedGap("0:older");
    const oldRow: NormalizedChatMessage = {
      id: "old-live-0",
      sourceSessionId: "old-session",
      type: "user",
      content: "OLD-LIVE-SESSION-ROW",
      seq: 0,
    };
    const prevRow: NormalizedChatMessage = {
      id: "provider-session:1:prev:u-0",
      sourceSessionId: "codex-prev",
      type: "user",
      content: "ARCHIVED-BEFORE-OPENCODE",
      seq: 0,
    };
    const prevBoundary = (nextSession: string): NormalizedChatMessage => ({
      id: `session-boundary:1:prev:${nextSession}`,
      type: "system",
      systemSubtype: "provider_handoff",
      content: "Provider handoff.",
      seq: 1,
    });
    const boundHandoff: NormalizedChatMessage = {
      id: "opencode-handoff-0",
      sourceSessionId: "opencode-s1",
      type: "user",
      inboundKind: "system",
      fromContext: "provider-handoff",
      fromLabel: "OpenCode",
      content: "Continued in OpenCode",
      seq: 0,
    };

    let resolveBoundStart: ((value: ChatStartResult) => void) | null = null;
    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "chat_start") {
        const reqTab = String(args?.tabId ?? "");
        const reqSession = args?.agentSessionId as string | null;
        if (reqTab === tabId && reqSession === "old-session") {
          const res: ChatStartResult = {
            kind: "snapshot",
            text: "",
            offset: 1,
            start_offset: 0,
            offset_kind: "items",
            pending: false,
            source_session_id: "old-session",
            session_binding_nonce: "old-nonce",
            subscription_id: String(args?.subscriptionId ?? "sub-old"),
            messages: [oldRow],
            archived_messages: [],
          };
          return res as T;
        }
        if (reqTab === tabId && reqSession == null) {
          const res: ChatStartResult = {
            kind: "snapshot",
            text: "",
            offset: 0,
            start_offset: 0,
            offset_kind: "bytes",
            pending: true,
            source_session_id: null,
            session_binding_nonce: "target-nonce",
            subscription_id: String(args?.subscriptionId ?? "sub-pending"),
            messages: [],
            archived_messages: [gapOlder, prevRow, prevBoundary("")],
          };
          return res as T;
        }
        if (reqTab === tabId && reqSession === "opencode-s1") {
          return await new Promise<ChatStartResult>((resolve) => {
            resolveBoundStart = resolve;
          }) as T;
        }
        return await new Promise<ChatStartResult>(() => {}) as T;
      }
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [] as T;
      return {} as T;
    });

    let latest!: ReturnType<typeof useChatSession>;
    function Harness({
      currentTabId,
      sessionId,
      nonce,
    }: {
      currentTabId: string;
      sessionId: string | null;
      nonce: string | null;
    }) {
      latest = useChatSession({
        tabId: currentTabId,
        agentSessionId: sessionId,
        sessionBindingNonce: nonce,
        active: true,
        allowUnboundAuthority: true,
      });
      return createElement("div", null, latest.enrichedMessages.length);
    }

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    // 1. Original session is attached before the switch begins.
    await act(async () => {
      root!.render(createElement(Harness, { currentTabId: tabId, sessionId: "old-session", nonce: "old-nonce" }));
    });
    await act(async () => { await Promise.resolve(); });
    expect(latest.enrichedMessages.map(({ msg }) => msg.id)).toEqual([oldRow.id]);

    // 2. Switch reserves target-nonce (unbound session = null); pending chat_start loads archived rows.
    await act(async () => {
      root!.render(createElement(Harness, { currentTabId: tabId, sessionId: null, nonce: "target-nonce" }));
    });
    await act(async () => { await Promise.resolve(); });
    expect(latest.attachmentState).toBe("awaiting_store");
    expect(latest.enrichedMessages.map(({ msg }) => msg.id)).toEqual([prevRow.id]);

    // 3. Target binds opencode-s1 with the SAME target-nonce while its chat_start is STILL IN FLIGHT.
    //    Archived rows must stay visible immediately with held-window authority (no blank frame).
    await act(async () => {
      root!.render(createElement(Harness, { currentTabId: tabId, sessionId: "opencode-s1", nonce: "target-nonce" }));
    });
    const inFlightAuthority = readTranscriptWindow(transcriptWindowKey(tabId, "opencode-s1")).transcript.authority;
    const inFlightHasHeldWindow = inFlightAuthority != null
      && inFlightAuthority.sourceSessionId === "opencode-s1"
      && inFlightAuthority.sessionBindingNonce === "target-nonce";
    expect(inFlightHasHeldWindow).toBe(true);
    expect(latest.enrichedMessages.map(({ msg }) => msg.id)).toEqual([prevRow.id]);
    const inFlightSetupView = chatBodyView({
      hasTranscript: true,
      hasHeldWindow: inFlightHasHeldWindow,
      snapshotReady: latest.snapshotReady,
      chatLoading: true,
      unavailable: null,
      bootView: { kind: "starting", label: "Starting" },
    });
    expect(inFlightSetupView).toEqual(CHAT_BODY_NONE);
    expect(
      latest.enrichedMessages.every(({ msg }) => chatRowVisible(msg, {
        setupView: inFlightSetupView,
        snapshotReady: latest.snapshotReady,
        hasHeldWindow: inFlightHasHeldWindow,
        attachmentState: latest.attachmentState,
        preSnapshotSends: [],
      })),
    ).toBe(true);

    // 4. Once the bound chat_start resolves, rows merge in order with no duplicates or stale unbound boundary.
    await act(async () => {
      resolveBoundStart!({
        kind: "snapshot",
        text: "",
        offset: 1,
        start_offset: 0,
        offset_kind: "items",
        pending: false,
        source_session_id: "opencode-s1",
        session_binding_nonce: "target-nonce",
        subscription_id: "sub-opencode",
        messages: [boundHandoff],
        archived_messages: [gapOlder, prevRow, prevBoundary("opencode-s1")],
      });
      await Promise.resolve();
    });
    expect(latest.attachmentState).toBe("attached");
    expect(latest.enrichedMessages.map(({ msg }) => msg.id)).toEqual([prevRow.id, boundHandoff.id]);
    expect(latest.committedRows.map((row) => row.id)).not.toContain(prevBoundary("").id);
    expect(latest.committedRows.map((row) => row.id)).toContain(prevBoundary("opencode-s1").id);

    // 5. Foreign nonce on the same tab (and another tab with the same nonce) NEVER inherits pending rows.
    await act(async () => {
      root!.render(createElement(Harness, { currentTabId: tabId, sessionId: "foreign-session", nonce: "other-nonce" }));
    });
    expect(readTranscriptWindow(transcriptWindowKey(tabId, "foreign-session")).transcript.authority).toBeNull();
    expect(latest.enrichedMessages).toEqual([]);

    await act(async () => {
      root!.render(createElement(Harness, { currentTabId: otherTabId, sessionId: "other-session", nonce: "target-nonce" }));
    });
    expect(readTranscriptWindow(transcriptWindowKey(otherTabId, "other-session")).transcript.authority).toBeNull();
    expect(latest.enrichedMessages).toEqual([]);

    // 6. Rollback back to (old-session, old-nonce) restores the original chat untouched.
    await act(async () => {
      root!.render(createElement(Harness, { currentTabId: tabId, sessionId: "old-session", nonce: "old-nonce" }));
    });
    expect(latest.enrichedMessages.map(({ msg }) => msg.id)).toEqual([oldRow.id]);
  });
});
