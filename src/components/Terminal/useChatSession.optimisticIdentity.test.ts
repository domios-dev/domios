// addOptimistic reaches memoized rows: identity survives streaming, the send key is captured once.
import { transcriptRows, type NormalizedChatMessage } from "@codeterm/chat-core";
import type { ChatSendStatus } from "./chatSendStatus";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { test } from "vitest";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";

function assert(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(label);
}

function setupHookDom(): void {
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });
}

function msg(id: string, content: string, seq: number): NormalizedChatMessage {
  return { id, type: "assistant", content, timestamp: String(1_700_000_000_000 + seq * 1000), seq };
}

type Handler = (event: { payload: unknown }) => void;

interface HookView {
  addOptimistic: (content: string) => string;
  allMessages: NormalizedChatMessage[];
  observeChatSendStatus: (status: ChatSendStatus) => void;
}

test("optimistic chat session preserves committed send identity across stream updates", async () => {
  setupHookDom();
  const bridge = await import("../../lib/bridge");
  const sendStore = await import("./chatSendStore");
  const { useChatSession } = await import("./useChatSession");
  const transcriptStore = await import("./transcriptStore");
  sendStore.__setChatSendRepositoryForTest(new MemoryChatSendRepository());
  await sendStore.ensureChatSendTabHydrated("tab");

  const listeners = new Map<string, Set<Handler>>();
  let confirmedStatuses: ChatSendStatus[] = [];
  let ledgerReads = 0;
  (bridge as { __setListenForTest: (fn: unknown) => void }).__setListenForTest(
    async (event: string, handler: Handler) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(handler);
      return () => {
        set?.delete(handler);
      };
    },
  );
  (bridge as { __setInvokeForTest: (fn: unknown) => void }).__setInvokeForTest(
    async (command: string) => {
      if (command === "chat_start") {
        return {
          text: "",
          start_offset: 0,
          offset: 0,
          pending: false,
          messages: [msg("a-0", "hello", 0)],
          source_session_id: "sid-1",
          session_binding_nonce: "nonce-1",
        };
      }
      if (command === "chat_send_status") {
        ledgerReads++;
        return confirmedStatuses;
      }
      return {};
    },
  );

  let view: HookView | null = null;
  const v = (): HookView => {
    if (!view) throw new Error("hook view not rendered");
    return view;
  };
  function Harness() {
    const session = useChatSession({
      tabId: "tab",
      agentSessionId: "sid-1",
      sessionBindingNonce: "nonce-1",
      active: true,
    });
    view = {
      addOptimistic: session.addOptimistic,
      allMessages: session.allMessages,
      observeChatSendStatus: session.observeChatSendStatus,
    };
    return null;
  }
  const flush = async (): Promise<void> => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(createElement(Harness));
  });
  await flush();

  const mountedIdentity = v().addOptimistic;
  let chipToken = "";
  await act(async () => {
    chipToken = v().addOptimistic("see task_x");
    v().observeChatSendStatus({
      send_id: "send-chip",
      tab_id: "tab",
      state: "held",
      error: null,
      ledger_id: "ledger",
      sequence: 1,
      retained_from: 1,
      correlationId: chipToken,
    });
  });
  confirmedStatuses = [{
    send_id: "send-chip",
    tab_id: "tab",
    state: "delivered",
    error: null,
    ledger_id: "ledger",
    sequence: 1,
    retained_from: 1,
    correlationId: chipToken,
    matched_row: {
      source: { source_session_id: "sid-1", record: {
        kind: "structured", thread_id: "sid-1", item_id: "chip-echo",
      } },
      ordinal: 1,
    },
  }];
  // The host announces delivery before the chunk that carries the echo row.
  await act(async () => { v().observeChatSendStatus(confirmedStatuses[0]!); });
  await flush();
  const ledgerReadsBeforeChunks = ledgerReads;
  await act(async () => {
    for (const handler of listeners.get("tab-chat-msg-tab") ?? []) {
      handler({
        payload: {
          tab_id: "tab",
          source_session_id: "sid-1",
          session_binding_nonce: "nonce-1",
          messages: [{
            id: "chip-echo",
            type: "user",
            content: "◆ task_x — enriched chip label ◆",
            timestamp: String(Date.now()),
          }],
        },
      });
    }
    await Promise.resolve();
  });
  await flush();
  const chipRows = v().allMessages.filter((row) => row.type === "user");
  assert(chipRows.length === 1, "chip-divergent optimistic and committed turns render one bubble");
  assert(chipRows[0]?.id === "chip-echo", "the committed item wins by its matched row identity");
  const committedEcho = transcriptRows(transcriptStore.readTranscriptWindow(transcriptStore.transcriptWindowKey("tab", "sid-1")).transcript)
    .find((row) => row.id === "chip-echo");
  assert(committedEcho?.correlationId === chipToken, "the echo chunk's commit stamps the status announced before it");

  let firstId = "";
  await act(async () => {
    firstId = v().addOptimistic("first");
  });
  await flush();
  const firstKey = v().allMessages.find((row) => row.id === firstId)?.timestamp;
  assert(typeof firstKey === "string", "a pending send projects with its captured send key");

  await act(async () => {
    for (const handler of listeners.get("tab-chat-msg-tab") ?? []) {
      handler({
        payload: {
          tab_id: "tab",
          source_session_id: "sid-1",
          session_binding_nonce: "nonce-1",
          messages: [msg("a-1", "streamed", 1)],
        },
      });
    }
  });
  await flush();
  assert(
    v().allMessages.some((row) => row.content === "streamed"),
    "the streamed delta landed (ordinal assertions below depend on it)",
  );
  assert(ledgerReads === ledgerReadsBeforeChunks, "the echo and streamed chunks stamp locally without re-reading the send ledger");
  assert(
    v().allMessages.findIndex((row) => row.id === "a-1") < v().allMessages.findIndex((row) => row.id === "chip-echo"),
    "display chronology places the latest appended row before the prior echo",
  );

  assert(
    v().addOptimistic === mountedIdentity,
    "addOptimistic keeps identity across streamed transcript updates",
  );
  assert(
    v().allMessages.find((row) => row.id === firstId)?.timestamp === firstKey,
    "streamed output never rewrites a pending send's key",
  );

  let secondId = "";
  await act(async () => {
    secondId = v().addOptimistic("second");
  });
  await flush();
  const rows = v().allMessages;
  const secondKey = rows.find((row) => row.id === secondId)?.timestamp;
  const { readChatSends } = await import("./chatSendStore");
  const boundary = readChatSends("tab").find((send) => send.id === secondId)?.echoBoundary;
  assert(boundary?.lastRowId === "a-1", "the stable send callback captures the append boundary");
  assert(boundary.sourceSessionId === "sid-1" && boundary.sessionBindingNonce === "nonce-1", "the boundary belongs to the attached session");
  assert(typeof secondKey === "string", "the second send projects with its own key");
  assert(
    Number(secondKey) >= Number(firstKey),
    `a later send never takes an earlier key (${firstKey} -> ${secondKey})`,
  );
  assert(
    rows.findIndex((row) => row.id === firstId) < rows.findIndex((row) => row.id === secondId),
    "two pending sends project in send order",
  );

  try {
    await act(async () => root.unmount());
  } finally {
    host.remove();
    sendStore.__setChatSendRepositoryForTest(null);
  }
});
