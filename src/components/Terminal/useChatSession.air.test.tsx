import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, test } from "vitest";
import { authority, owner, ownerId, rows } from "../../../tests/fixtures/chat/airTranscript";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { setEventStreamId } from "../../lib/eventStreamReady";
import { deliverySendForRow } from "./chatDeliveryModel";
import { __setChatSendRepositoryForTest, ensureChatSendTabHydrated, forgetChatSendsInMemory, readChatSends } from "./chatSendStore";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";
import { clearHostChatPictures } from "./hostChatPictures";
import {
  hostChange,
  hostChatEvent,
  hostPage,
  hostRows,
  hostStartPage,
} from "./hostTranscript.testSupport";
import { useChatSession } from "./useChatSession";

let mounted: Root | null = null;
afterEach(async () => {
  await act(async () => mounted?.unmount());
  mounted = null;
  clearHostChatPictures();
  setEventStreamId(null);
  forgetChatSendsInMemory();
  __setChatSendRepositoryForTest(null);
  __setInvokeForTest(null);
  __setListenForTest(null);
  document.body.replaceChildren();
});

test("air frontend remount retains one image send while its host row races the new snapshot", async () => {
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });
  setEventStreamId("fixture-stream");
  const repository = new MemoryChatSendRepository();
  __setChatSendRepositoryForTest(repository);
  const handlers = new Map<string, Set<(event: { payload: unknown }) => void>>();
  __setListenForTest(async <T,>(event: string, handler: (event: { payload: T }) => void) => {
    const forward = (event: { payload: unknown }) => handler({ payload: event.payload as T });
    const listeners = handlers.get(event) ?? new Set();
    listeners.add(forward);
    handlers.set(event, listeners);
    return () => { listeners.delete(forward); };
  });
  const tabId = "air-remount";
  const epoch = "air-epoch";
  const prefix = hostRows(rows.slice(0, rows.indexOf(owner)), 0);
  const ownerRow = hostRows([owner], prefix.length)[0]!;
  let response: ((value: unknown) => void) | null = null;
  let request: Record<string, unknown> = {};
  const invokeFixture = async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
    if (command === "chat_start") {
      request = args ?? {};
      return new Promise<unknown>(resolve => { response = resolve; });
    }
    if (command === "chat_send_status" || command === "chat_send_dismissals") return [];
    return {};
  };
  __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => await invokeFixture(command, args) as T);
  let view: ReturnType<typeof useChatSession> | null = null;
  function Harness() {
    const current = useChatSession({ tabId, agentSessionId: authority.sourceSessionId,
      sessionBindingNonce: authority.sessionBindingNonce, active: true });
    view = current;
    return createElement("div", null, current.enrichedMessages.map(({ msg }) =>
      createElement("article", { key: msg.id, "data-row-id": msg.sourceMessageId ?? msg.id }, msg.content)));
  }
  const mount = async () => {
    const host = document.createElement("div");
    document.body.append(host);
    mounted = createRoot(host);
    await act(async () => {
      mounted!.render(createElement(Harness));
      await Promise.resolve();
    });
    expect(response).not.toBeNull();
  };
  const completePage = async (pageRows: typeof prefix, revision: number) => {
    await act(async () => {
      response!(hostStartPage(request.subscriptionId, hostPage(pageRows, { epoch, revision })));
      response = null;
      await ensureChatSendTabHydrated(tabId);
    });
  };
  await mount();
  await completePage(prefix, 1);
  const readView = () => view as unknown as ReturnType<typeof useChatSession>;
  const prefixAssistants = prefix.filter(row => row.type === "assistant").map(row => row.id);
  expect(readView().allMessages.filter(row => row.type === "assistant").map(row => row.id)).toEqual(prefixAssistants);
  let localId = "";
  await act(async () => {
    localId = readView().addOptimistic(owner.content);
    readView().observeChatSendStatus({
      tab_id: tabId,
      send_id: ownerId,
      correlationId: localId,
      state: "written",
      error: null,
      ledger_id: "air-ledger",
      sequence: 1,
      retained_from: 1,
    });
  });
  expect(localId).not.toBe(ownerId);
  await act(async () => { mounted!.unmount(); });
  mounted = null;
  clearHostChatPictures();
  forgetChatSendsInMemory();
  await mount();
  await act(async () => {
    for (const handler of handlers.get(`tab-chat-msg-${tabId}`) ?? []) {
      handler({ payload: hostChatEvent(tabId, hostChange(2, { epoch, upserts: [ownerRow] })) });
    }
  });
  await completePage(prefix, 1);
  expect(readView().allMessages.filter(row => row.content === owner.content).map(row => row.id)).toEqual([ownerId]);
  expect(document.querySelectorAll(`[data-row-id="${ownerId}"]`)).toHaveLength(1);
  const matched = readView().allMessages.find(row => row.id === ownerId)!;
  expect(deliverySendForRow(readChatSends(tabId), matched)?.id).toBe(localId);
});
