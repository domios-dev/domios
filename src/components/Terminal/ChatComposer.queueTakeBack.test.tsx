import "./ChatComposer.composition.harness";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { frontendSignals } from "../../lib/frontendUpdate/appState";
import { DraftPersistence } from "../../lib/frontendUpdate/draftPersistence";
import { DraftPersistenceContext } from "../../lib/usePersistentDraft";
import { createMuxStateStore } from "../../store/multiplexer/selectorStore";
import { MuxStateStoreContext } from "../../store/multiplexer/context";
import type { ExtendedState } from "../../store/multiplexer/tree";
import type { Tab } from "../../lib/types";
import { ChatComposer } from "./ChatComposer";
import type { ChatSendStatus } from "./chatSendStatus";
import {
  __setChatSendRepositoryForTest,
  addChatSend,
  ensureChatSendTabHydrated,
  observeComposerQueue,
  observeDeliveryStatus,
  readChatSends,
  updateChatSendContent,
} from "./chatSendStore";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";
import type { ComposerSendQueue, QueuedSendAction, QueuedSendItem, QueuedSendOutcome } from "./composerQueueModel";
import { replyInComposer } from "./composerReply";

vi.mock("./voice/audio", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./voice/audio")>()),
  storeBlob: async () => "/tmp/stored-quote.md",
}));

let cleanup: (() => Promise<void>) | null = null;
afterEach(async () => {
  await cleanup?.();
  cleanup = null;
  __setChatSendRepositoryForTest(null);
  __setInvokeForTest(null);
  __setListenForTest(null);
});

const flush = () => act(async () => { await new Promise<void>((resolve) => setImmediate(resolve)); });

interface HarnessOptions {
  tabId: string;
  queueEditable?: boolean;
  initialAttachments?: string[];
  initialQueueItems?: QueuedSendItem[];
  onQueueChange: (action: QueuedSendAction) => Promise<QueuedSendOutcome>;
  onQueueRead?: () => ComposerSendQueue;
  onSend?: (args: { text: string; clientToken: string }) => ChatSendStatus;
}

async function mountComposer(options: HarnessOptions) {
  __setChatSendRepositoryForTest(new MemoryChatSendRepository());
  await ensureChatSendTabHydrated(options.tabId);
  const sent: Array<{ text: string; clientToken: string }> = [];
  const cancelCalls: QueuedSendAction[] = [];
  let sequence = 0;

  const persistence = new DraftPersistence({ read: async () => new Map(), write: async () => {} });
  frontendSignals.hydrate({ activeWorkspaceId: null, activeTabId: null, drafts: {}, scroll: {} });

  __setInvokeForTest((async (command: string, args?: Record<string, unknown>) => {
    if (command === "chat_send_text") {
      const payload = { text: String(args?.text ?? ""), clientToken: String(args?.clientToken ?? "") };
      sent.push(payload);
      if (options.onSend) return options.onSend(payload);
      sequence += 1;
      return {
        send_id: `host-${sequence}`,
        tab_id: options.tabId,
        correlationId: payload.clientToken,
        state: "held",
        pending_reason: "held_active_turn",
        ledger_id: "ledger-1",
        sequence,
        retained_from: 1,
        error: null,
      } satisfies ChatSendStatus;
    }
    if (command === "chat_send_queue") {
      return options.onQueueRead?.() ?? { items: [], claimed: [], edits: [] };
    }
    if (command === "chat_send_queue_change") {
      const action = args?.action as QueuedSendAction;
      cancelCalls.push(action);
      return await options.onQueueChange(action);
    }
    if (command === "chat_send_status" || command === "chat_send_dismissals") return [];
    if (command.endsWith("_list") || command === "list_agent_providers") return [];
    return { items: [], receiverTargets: {} };
  }) as never);
  __setListenForTest((async () => () => {}) as never);

  const tab = { id: options.tabId, pty_id: null, tab_type: "Terminal", title: "Chat", cwd: "/work", agent_type: null } as unknown as Tab;
  const refTab = { id: "tab-ref", pty_id: null, tab_type: "Terminal", title: "RefTab", cwd: "/work", agent_type: null } as unknown as Tab;
  const state = {
    workspaces: [],
    tabs: { [tab.id]: tab, [refTab.id]: refTab },
    teams: [],
    active_workspace_id: null,
    focused_tab_id: tab.id,
    notifications: [],
    tabStatuses: {},
    toasts: [],
    activeTabIds: {},
    generation: 1,
    pendingCloses: [],
  } as unknown as ExtendedState;
  const store = createMuxStateStore(() => state);

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);

  let latestAttachments: string[] = [...(options.initialAttachments ?? [])];
  let setQueueItemsState: (items: QueuedSendItem[] | undefined) => void = () => {};
  let setQueueEditableState: (editable: boolean) => void = () => {};
  let optimisticCounter = 0;

  function Harness() {
    const [attachments, setAttachments] = useState<string[]>(options.initialAttachments ?? []);
    const [queueItems, setQueueItems] = useState<QueuedSendItem[] | undefined>(options.initialQueueItems);
    const [queueEditable, setQueueEditable] = useState(options.queueEditable ?? true);
    latestAttachments = attachments;
    setQueueItemsState = setQueueItems;
    setQueueEditableState = setQueueEditable;
    return (
      <MuxStateStoreContext.Provider value={store}>
        <DraftPersistenceContext.Provider value={persistence}>
          <ChatComposer
            tabId={tab.id}
            tabProvider={null}
            pendingPrompt={null}
            attachments={attachments}
            addAttachments={(paths) => setAttachments((prev) => [...new Set([...prev, ...paths])])}
            removeAttachment={(path) => setAttachments((prev) => prev.filter((item) => item !== path))}
            clearAttachments={() => setAttachments([])}
            handlePasteEvent={() => {}}
            onWillSendMessage={() => {}}
            addOptimistic={(content) => {
              optimisticCounter += 1;
              const id = `opt-${optimisticCounter}`;
              addChatSend(tab.id, { id, correlationId: id, content, sentAtMs: 1000 + optimisticCounter });
              return id;
            }}
            updateOptimistic={(id, content) => updateChatSendContent(tab.id, id, content)}
            observeChatSendStatus={(status) => { void observeDeliveryStatus(status); }}
            showComposerError={() => {}}
            queueItems={queueItems}
            queueEditable={queueEditable}
          />
        </DraftPersistenceContext.Provider>
      </MuxStateStoreContext.Provider>
    );
  }

  await act(async () => root.render(<Harness />));
  await flush();

  cleanup = async () => {
    await act(async () => root.unmount());
    host.remove();
  };

  const editor = host.querySelector<HTMLTextAreaElement>('[data-testid="chat-composer"]')!;
  const write = async (text: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, text);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const key = async (code: string, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent("keydown", { key: init.key ?? code, code, bubbles: true, cancelable: true, ...init });
    await act(async () => { editor.dispatchEvent(event); });
    return event;
  };

  return {
    editor,
    host,
    sent,
    cancelCalls,
    attachments: () => latestAttachments,
    write,
    key,
    setQueueItems: (items: QueuedSendItem[] | undefined) => act(async () => setQueueItemsState(items)),
    setQueueEditable: (editable: boolean) => act(async () => setQueueEditableState(editable)),
  };
}

it("cancels the newest queued message on ArrowUp, restores text, mentions, attachments and reply with caret at end, and resends as a new message", async () => {
  const queue: ComposerSendQueue = { items: [], claimed: [], edits: [] };
  const chat = await mountComposer({
    tabId: "tab-cancel",
    initialAttachments: ["/work/diagram.png"],
    onSend: ({ text, clientToken }) => {
      const sendId = `host-${queue.items.length + 1}`;
      queue.items.push({ sendId, correlationId: clientToken, version: 0, preview: text });
      return {
        send_id: sendId,
        tab_id: "tab-cancel",
        correlationId: clientToken,
        state: "held",
        pending_reason: "held_active_turn",
        ledger_id: "ledger-1",
        sequence: queue.items.length,
        retained_from: 1,
        error: null,
      };
    },
    onQueueRead: () => ({ items: [...queue.items], claimed: [], edits: [] }),
    onQueueChange: async (action) => {
      queue.items = queue.items.filter((item) => item.sendId !== action.sendId);
      return { outcome: "cancelled" };
    },
  });

  await act(async () => replyInComposer("tab-cancel", {
    label: "Agent", excerpt: "Quoted line", ref: "msg-1", content: "Quoted line",
  }));
  await flush();
  expect(chat.host.querySelector('[data-testid="reply-quote"]')).not.toBeNull();

  await chat.write('Check <domios type="tab" id="tab-ref" /> please');
  expect(chat.editor.value).toBe("Check @RefTab please");

  await chat.key("Enter");
  await flush();
  expect(chat.sent).toHaveLength(1);
  expect(chat.editor.value).toBe("");
  expect(chat.attachments()).toEqual([]);
  expect(chat.host.querySelector('[data-testid="reply-quote"]')).toBeNull();

  // Queue prop was not updated by an event yet; ArrowUp refreshes the host queue once and cancels atomically.
  const up = await chat.key("ArrowUp");
  await flush();
  expect(up.defaultPrevented).toBe(true);
  expect(chat.cancelCalls).toEqual([{
    action: "cancel",
    sendId: "host-1",
    correlationId: chat.sent[0].clientToken,
    version: 0,
  }]);
  expect(chat.editor.value).toBe("Check @RefTab please");
  expect(chat.editor.selectionStart).toBe(chat.editor.value.length);
  expect(chat.editor.selectionEnd).toBe(chat.editor.value.length);
  expect(chat.attachments()).toEqual(["/work/diagram.png"]);
  expect(chat.host.querySelector('[data-testid="reply-quote"]')).not.toBeNull();
  expect(readChatSends("tab-cancel")[0]?.dismissed).toBe(true);

  await chat.write("Check @RefTab updated");
  await chat.key("Enter");
  await flush();
  expect(chat.sent).toHaveLength(2);
  expect(chat.sent[1].clientToken).not.toBe(chat.sent[0].clientToken);
  expect(chat.sent[1].text).toContain('<domios type="tab" id="tab-ref" />');
});

it("keeps the composer empty when the host reports unavailable or errors on cancel", async () => {
  const item: QueuedSendItem = { sendId: "s1", correlationId: "c1", version: 0, preview: "racing" };
  let mode: "unavailable" | "error" = "unavailable";
  const chat = await mountComposer({
    tabId: "tab-race",
    initialQueueItems: [item],
    onQueueChange: async () => {
      if (mode === "error") throw new Error("network down");
      return { outcome: "unavailable" };
    },
  });
  const held: ChatSendStatus = {
    send_id: "s1", tab_id: "tab-race", correlationId: "c1", state: "held",
    ledger_id: "ledger-1", sequence: 1, retained_from: 1, error: null,
  };
  addChatSend("tab-race", { id: "c1", correlationId: "c1", content: "racing message", sentAtMs: 100, status: held });
  observeDeliveryStatus(held);

  await chat.key("ArrowUp");
  await flush();
  expect(chat.cancelCalls).toHaveLength(1);
  expect(chat.editor.value).toBe("");
  expect(readChatSends("tab-race")[0]?.dismissed).not.toBe(true);

  mode = "error";
  await chat.key("ArrowUp");
  await flush();
  expect(chat.cancelCalls).toHaveLength(2);
  expect(chat.editor.value).toBe("");
  expect(readChatSends("tab-race")[0]?.dismissed).not.toBe(true);
});

it("prepends the returned text before text typed while cancel is in flight", async () => {
  const item: QueuedSendItem = { sendId: "s1", correlationId: "c1", version: 0, preview: "first" };
  let finishCancel!: (outcome: QueuedSendOutcome) => void;
  const chat = await mountComposer({
    tabId: "tab-typing",
    initialQueueItems: [item],
    onQueueChange: () => new Promise<QueuedSendOutcome>((resolve) => { finishCancel = resolve; }),
  });
  const held: ChatSendStatus = {
    send_id: "s1", tab_id: "tab-typing", correlationId: "c1", state: "held",
    ledger_id: "ledger-1", sequence: 1, retained_from: 1, error: null,
  };
  addChatSend("tab-typing", { id: "c1", correlationId: "c1", content: "first draft", sentAtMs: 100, status: held });
  observeDeliveryStatus(held);

  await chat.key("ArrowUp");
  expect(chat.cancelCalls).toHaveLength(1);

  await chat.write("typed meanwhile");
  expect(chat.editor.value).toBe("typed meanwhile");

  await act(async () => { finishCancel({ outcome: "cancelled" }); });
  await flush();

  expect(chat.editor.value).toBe("first draft\ntyped meanwhile");
  expect(chat.editor.selectionStart).toBe(chat.editor.value.length);
});

it("cancels only one message on rapid double ArrowUp or key repeat", async () => {
  const item1: QueuedSendItem = { sendId: "s1", correlationId: "c1", version: 0, preview: "first" };
  const item2: QueuedSendItem = { sendId: "s2", correlationId: "c2", version: 0, preview: "second" };
  let finishCancel!: (outcome: QueuedSendOutcome) => void;
  const chat = await mountComposer({
    tabId: "tab-double",
    initialQueueItems: [item1, item2],
    onQueueChange: () => new Promise<QueuedSendOutcome>((resolve) => { finishCancel = resolve; }),
  });
  const h1: ChatSendStatus = {
    send_id: "s1", tab_id: "tab-double", correlationId: "c1", state: "held",
    ledger_id: "ledger-1", sequence: 1, retained_from: 1, error: null,
  };
  const h2: ChatSendStatus = {
    send_id: "s2", tab_id: "tab-double", correlationId: "c2", state: "held",
    ledger_id: "ledger-1", sequence: 2, retained_from: 1, error: null,
  };
  addChatSend("tab-double", { id: "c1", correlationId: "c1", content: "first message", sentAtMs: 100, status: h1 });
  addChatSend("tab-double", { id: "c2", correlationId: "c2", content: "second message", sentAtMs: 200, status: h2 });
  observeDeliveryStatus(h1);
  observeDeliveryStatus(h2);
  observeComposerQueue("tab-double", { items: [item1, item2], claimed: [], edits: [] });

  await chat.key("ArrowUp");
  await chat.key("ArrowUp");
  await chat.key("ArrowUp", { repeat: true });
  expect(chat.cancelCalls).toEqual([{ action: "cancel", sendId: "s2", correlationId: "c2", version: 0 }]);

  await act(async () => { finishCancel({ outcome: "cancelled" }); });
  await flush();

  expect(chat.editor.value).toBe("second message");
  expect(readChatSends("tab-double").find((send) => send.id === "c1")?.dismissed).not.toBe(true);
  expect(readChatSends("tab-double").find((send) => send.id === "c2")?.dismissed).toBe(true);
});

it("does nothing on non-empty composer, modifiers, non-editable queue, or ArrowDown, while preserving Ctrl+Shift+S stash", async () => {
  const item: QueuedSendItem = { sendId: "s1", correlationId: "c1", version: 0, preview: "queued" };
  const chat = await mountComposer({
    tabId: "tab-guards",
    initialQueueItems: [item],
    onQueueChange: async () => ({ outcome: "cancelled" }),
  });
  const held: ChatSendStatus = {
    send_id: "s1", tab_id: "tab-guards", correlationId: "c1", state: "held",
    ledger_id: "ledger-1", sequence: 1, retained_from: 1, error: null,
  };
  addChatSend("tab-guards", { id: "c1", correlationId: "c1", content: "queued text", sentAtMs: 100, status: held });
  observeDeliveryStatus(held);

  await chat.write("already typing");
  const typedUp = await chat.key("ArrowUp");
  expect(typedUp.defaultPrevented).toBe(false);
  expect(chat.cancelCalls).toEqual([]);

  // Stash on Ctrl+Shift+S still swaps draft in and out.
  const stashOut = await chat.key("KeyS", { key: "S", ctrlKey: true, shiftKey: true });
  expect(stashOut.defaultPrevented).toBe(true);
  expect(chat.editor.value).toBe("");

  // Modifier keys on ArrowUp never cancel.
  for (const mod of [{ shiftKey: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true }]) {
    const modUp = await chat.key("ArrowUp", mod);
    expect(modUp.defaultPrevented).toBe(false);
  }
  expect(chat.cancelCalls).toEqual([]);

  // ArrowDown does nothing (old recall walk is gone).
  const down = await chat.key("ArrowDown");
  expect(down.defaultPrevented).toBe(false);
  expect(chat.editor.value).toBe("");

  // Non-editable queue (e.g. read-only / remote unavailable) never cancels.
  await chat.setQueueEditable(false);
  const blocked = await chat.key("ArrowUp");
  expect(blocked.defaultPrevented).toBe(false);
  expect(chat.cancelCalls).toEqual([]);

  // Restore stashed draft via Ctrl+Shift+S.
  await chat.key("KeyS", { key: "S", ctrlKey: true, shiftKey: true });
  expect(chat.editor.value).toBe("already typing");
});
