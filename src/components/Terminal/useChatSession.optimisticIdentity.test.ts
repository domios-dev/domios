// addOptimistic reaches memoized rows: identity survives streaming, the send key is captured once.
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import type { ChatSendStatus } from "./chatSendStatus";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { test } from "vitest";
import { setEventStreamId } from "../../lib/eventStreamReady";
import { deliverySendForRow } from "./chatDeliveryModel";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";
import { clearHostChatPictures } from "./hostChatPictures";
import {
  DEFAULT_HOST_EPOCH,
  hostChange,
  hostChatEvent,
  hostPage,
  hostRow,
  hostStartPage,
} from "./hostTranscript.testSupport";

function assert(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(label);
}

function setupHookDom(): void {
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });
}

function msg(id: string, content: string, seq: number) {
  return hostRow(id, seq, content, { timestamp: String(1_700_000_000_000 + seq * 1000) });
}

type Handler = (event: { payload: unknown }) => void;

interface HookView {
  addOptimistic: (content: string) => string;
  allMessages: NormalizedChatMessage[];
  observeChatSendStatus: (status: ChatSendStatus) => void;
}

test("optimistic chat session preserves committed send identity across stream updates", async () => {
  setupHookDom();
  setEventStreamId("fixture-stream");
  clearHostChatPictures();
  const bridge = await import("../../lib/bridge");
  const sendStore = await import("./chatSendStore");
  const { useChatSession } = await import("./useChatSession");
  sendStore.forgetChatSendsInMemory();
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
    async (command: string, args: Record<string, unknown> = {}) => {
      if (command === "chat_start") {
        return hostStartPage(
          args.subscriptionId,
          hostPage([msg("a-0", "hello", 0)], { epoch: DEFAULT_HOST_EPOCH, revision: 1 }),
        );
      }
      if (command === "chat_send_status") {
        ledgerReads++;
        return confirmedStatuses;
      }
      if (command === "chat_send_dismissals") return [];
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
  try {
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
    assert(chipToken !== "send-chip", "local admission ID differs from canonical host send ID");
    confirmedStatuses = [{
      send_id: "send-chip",
      tab_id: "tab",
      state: "delivered",
      error: null,
      ledger_id: "ledger",
      sequence: 2,
      retained_from: 1,
      correlationId: chipToken,
    }];
    // The host announces delivery before the change that carries the canonical row.
    await act(async () => { v().observeChatSendStatus(confirmedStatuses[0]!); });
    await flush();
    const ledgerReadsBeforeChunks = ledgerReads;
    await act(async () => {
      for (const handler of listeners.get("tab-chat-msg-tab") ?? []) {
        handler({
          payload: hostChatEvent("tab", hostChange(2, {
            epoch: DEFAULT_HOST_EPOCH,
            upserts: [hostRow("send-chip", 1, "◆ task_x — enriched chip label ◆", {
              type: "user",
              timestamp: String(Date.now()),
            })],
          })),
        });
      }
      await Promise.resolve();
    });
    await flush();
    const chipRows = v().allMessages.filter((row) => row.type === "user");
    assert(chipRows.length === 1, "chip-divergent optimistic and committed turns render one bubble");
    assert(chipRows[0]?.id === "send-chip", "the committed item wins by its canonical host send identity");
    assert(
      deliverySendForRow(sendStore.readChatSends("tab"), chipRows[0]!)?.id === chipToken,
      "the canonical row retains its exact receipt binding",
    );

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
          payload: hostChatEvent("tab", hostChange(3, {
            epoch: DEFAULT_HOST_EPOCH,
            upserts: [msg("a-1", "streamed", 2)],
          })),
        });
      }
    });
    await flush();
    assert(
      v().allMessages.some((row) => row.content === "streamed"),
      "the streamed delta landed (order assertions below depend on it)",
    );
    assert(ledgerReads === ledgerReadsBeforeChunks, "the canonical row and streamed chunks commit locally without re-reading the send ledger");
    assert(
      v().allMessages.findIndex((row) => row.id === "send-chip") < v().allMessages.findIndex((row) => row.id === "a-1"),
      "host seq order places the canonical user turn before the streamed reply",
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
    assert(typeof secondKey === "string", "the second send projects with its own key");
    assert(
      Number(secondKey) >= Number(firstKey),
      `a later send never takes an earlier key (${firstKey} -> ${secondKey})`,
    );
    assert(
      rows.findIndex((row) => row.id === firstId) < rows.findIndex((row) => row.id === secondId),
      "two pending sends project in send order",
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
    clearHostChatPictures();
    setEventStreamId(null);
    sendStore.forgetChatSendsInMemory();
    sendStore.__setChatSendRepositoryForTest(null);
    (bridge as { __setInvokeForTest: (fn: unknown) => void }).__setInvokeForTest(null);
    (bridge as { __setListenForTest: (fn: unknown) => void }).__setListenForTest(null);
  }
});
