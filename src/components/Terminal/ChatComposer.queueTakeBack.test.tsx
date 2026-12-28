import "./ChatComposer.composition.harness";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { EVENT_STREAM_READY } from "../../lib/eventStreamReady";
import { frontendSignals } from "../../lib/frontendUpdate/appState";
import { DraftPersistence } from "../../lib/frontendUpdate/draftPersistence";
import { DraftPersistenceContext } from "../../lib/usePersistentDraft";
import { createMuxStateStore } from "../../store/multiplexer/selectorStore";
import { MuxStateStoreContext } from "../../store/multiplexer/context";
import type { ExtendedState } from "../../store/multiplexer/tree";
import type { Tab } from "../../lib/types";
import { ChatComposer } from "./ChatComposer";
import { reconcileTrackedChatMessages, refreshComposerSendQueue, type ChatSendStatus } from "./chatSendStatus";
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

let storedBlobCount = 0;
vi.mock("./voice/audio", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./voice/audio")>()),
  storeBlob: async () => `/tmp/stored-quote-${++storedBlobCount}.md`,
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
  extraTabIds?: string[];
  queueEditable?: boolean;
  initialAttachments?: string[];
  initialQueueItems?: QueuedSendItem[];
  persistence?: DraftPersistence;
  onQueueChange: (action: QueuedSendAction) => Promise<QueuedSendOutcome>;
  onQueueRead?: () => ComposerSendQueue | Promise<ComposerSendQueue>;
  onStatusesRead?: () => ChatSendStatus[] | Promise<ChatSendStatus[]>;
  onSend?: (args: { text: string; clientToken: string }) => ChatSendStatus;
}

async function mountComposer(options: HarnessOptions) {
  __setChatSendRepositoryForTest(new MemoryChatSendRepository());
  await ensureChatSendTabHydrated(options.tabId);
  for (const extraId of options.extraTabIds ?? []) await ensureChatSendTabHydrated(extraId);
  const sent: Array<{ text: string; clientToken: string }> = [];
  const cancelCalls: QueuedSendAction[] = [];
  let sequence = 0;

  const persistence = options.persistence ?? new DraftPersistence({ read: async () => new Map(), write: async () => {} });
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
      return await options.onQueueRead?.() ?? { items: [], claimed: [], edits: [] };
    }
    if (command === "chat_send_queue_change") {
      const action = args?.action as QueuedSendAction;
      cancelCalls.push(action);
      return await options.onQueueChange(action);
    }
    if (command === "chat_send_status") return await options.onStatusesRead?.() ?? [];
    if (command === "chat_send_dismissals") return [];
    if (command.endsWith("_list") || command === "list_agent_providers") return [];
    return { items: [], receiverTargets: {} };
  }) as never);
  __setListenForTest((async () => () => {}) as never);

  const tab = { id: options.tabId, pty_id: null, tab_type: "Terminal", title: "Chat", cwd: "/work", agent_type: null } as unknown as Tab;
  const refTab = { id: "tab-ref", pty_id: null, tab_type: "Terminal", title: "RefTab", cwd: "/work", agent_type: null } as unknown as Tab;
  const extraTabs = Object.fromEntries((options.extraTabIds ?? []).map((id) => [
    id,
    { id, pty_id: null, tab_type: "Terminal", title: id, cwd: "/work", agent_type: null } as unknown as Tab,
  ]));
  const state = {
    workspaces: [],
    tabs: { [tab.id]: tab, [refTab.id]: refTab, ...extraTabs },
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
  let setActiveTabIdState: (nextTabId: string) => void = () => {};
  let setQueueItemsState: (items: QueuedSendItem[] | undefined) => void = () => {};
  let setQueueEditableState: (editable: boolean) => void = () => {};
  let optimisticCounter = 0;

  function Harness() {
    const [activeTabId, setActiveTabId] = useState(options.tabId);
    const [attachments, setAttachments] = useState<string[]>(options.initialAttachments ?? []);
    const [queueItems, setQueueItems] = useState<QueuedSendItem[] | undefined>(options.initialQueueItems);
    const [queueEditable, setQueueEditable] = useState(options.queueEditable ?? true);
    latestAttachments = attachments;
    setActiveTabIdState = setActiveTabId;
    setQueueItemsState = setQueueItems;
    setQueueEditableState = setQueueEditable;
    return (
      <MuxStateStoreContext.Provider value={store}>
        <DraftPersistenceContext.Provider value={persistence}>
          <ChatComposer
            tabId={activeTabId}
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
              addChatSend(activeTabId, { id, correlationId: id, content, sentAtMs: 1000 + optimisticCounter });
              return id;
            }}
            updateOptimistic={(id, content) => updateChatSendContent(activeTabId, id, content)}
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

  let unmounted = false;
  const unmount = async () => {
    if (unmounted) return;
    unmounted = true;
    await act(async () => root.unmount());
    host.remove();
  };
  cleanup = unmount;

  const editor = () => host.querySelector<HTMLTextAreaElement>('[data-testid="chat-composer"]')!;
  const write = async (text: string) => {
    await act(async () => {
      const target = editor();
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(target, text);
      target.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const key = async (code: string, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent("keydown", { key: init.key ?? code, code, bubbles: true, cancelable: true, ...init });
    await act(async () => { editor().dispatchEvent(event); });
    return event;
  };

  return {
    get editor() { return editor(); },
    host,
    sent,
    cancelCalls,
    persistence,
    attachments: () => latestAttachments,
    write,
    key,
    switchTab: async (nextTabId: string) => { await act(async () => setActiveTabIdState(nextTabId)); await flush(); },
    unmount,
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
      if (action.action !== "cancel") throw new Error("Expected queue cancellation");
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
  await flush();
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
  await flush();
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

it("restores into the originating tab's saved draft when the person switches tabs while cancel runs", async () => {
  const queue: ComposerSendQueue = { items: [], claimed: [], edits: [] };
  let finishCancel!: (outcome: QueuedSendOutcome) => void;
  const chat = await mountComposer({
    tabId: "tab-a",
    extraTabIds: ["tab-b"],
    initialAttachments: ["/work/spec.png"],
    onSend: ({ text, clientToken }) => {
      const sendId = "host-a1";
      queue.items.push({ sendId, correlationId: clientToken, version: 0, preview: text });
      return {
        send_id: sendId,
        tab_id: "tab-a",
        correlationId: clientToken,
        state: "held",
        pending_reason: "held_active_turn",
        ledger_id: "ledger-1",
        sequence: 1,
        retained_from: 1,
        error: null,
      };
    },
    onQueueRead: () => ({ items: [...queue.items], claimed: [], edits: [] }),
    onQueueChange: () => new Promise<QueuedSendOutcome>((resolve) => { finishCancel = resolve; }),
  });

  await act(async () => replyInComposer("tab-a", {
    label: "Agent", excerpt: "Keep this quote", ref: "msg-a", content: "Keep this quote",
  }));
  await flush();
  await chat.write('Check <domios type="tab" id="tab-ref" /> before switch');
  await chat.key("Enter");
  await flush();
  expect(chat.editor.value).toBe("");

  await chat.key("ArrowUp");
  await flush();
  expect(chat.cancelCalls).toHaveLength(1);

  // Type into tab-a while cancel is in flight, then switch to tab-b before cancel finishes.
  await chat.write("existing tab-a note");
  await chat.switchTab("tab-b");
  await chat.write("tab b draft");
  expect(chat.editor.value).toBe("tab b draft");

  await act(async () => { finishCancel({ outcome: "cancelled" }); });
  await flush();

  // Tab B stays completely untouched.
  expect(chat.editor.value).toBe("tab b draft");

  // Returning to Tab A shows the cancelled message ahead of existing draft, with attachment capsule and reply quote.
  await chat.switchTab("tab-a");
  expect(chat.editor.value).toContain("Check @RefTab before switch");
  expect(chat.editor.value).toContain("image");
  expect(chat.editor.value.endsWith("\nexisting tab-a note")).toBe(true);
  expect(chat.host.querySelector('[data-testid="reply-quote"]')).not.toBeNull();
});

it("restores into the originating tab's saved draft when the composer unmounts while cancel runs", async () => {
  const queue: ComposerSendQueue = { items: [], claimed: [], edits: [] };
  let finishCancel!: (outcome: QueuedSendOutcome) => void;
  const records = new Map<string, string>();
  const persistence = new DraftPersistence({
    read: async () => new Map(records),
    write: async (scope, value) => {
      if (value === null) records.delete(scope);
      else records.set(scope, value);
    },
  });

  const first = await mountComposer({
    tabId: "tab-u",
    persistence,
    initialAttachments: ["/work/diagram.png"],
    onSend: ({ text, clientToken }) => {
      const sendId = "host-u1";
      queue.items.push({ sendId, correlationId: clientToken, version: 0, preview: text });
      return {
        send_id: sendId,
        tab_id: "tab-u",
        correlationId: clientToken,
        state: "held",
        pending_reason: "held_active_turn",
        ledger_id: "ledger-1",
        sequence: 1,
        retained_from: 1,
        error: null,
      };
    },
    onQueueRead: () => ({ items: [...queue.items], claimed: [], edits: [] }),
    onQueueChange: () => new Promise<QueuedSendOutcome>((resolve) => { finishCancel = resolve; }),
  });

  await act(async () => replyInComposer("tab-u", {
    label: "Agent", excerpt: "Unmount quote", ref: "msg-u", content: "Unmount quote",
  }));
  await flush();
  await first.write("survives unmount");
  await first.key("Enter");
  await flush();

  await first.key("ArrowUp");
  await flush();
  expect(first.cancelCalls).toHaveLength(1);

  await first.unmount();
  await act(async () => { finishCancel({ outcome: "cancelled" }); });
  await flush();

  expect(records.get("tab-session-chat:tab-u")).toContain("survives unmount");

  const remounted = await mountComposer({
    tabId: "tab-u",
    persistence,
    onQueueChange: async () => ({ outcome: "unavailable" }),
  });
  expect(remounted.editor.value).toContain("survives unmount");
  expect(remounted.editor.value).toContain("image");
  expect(remounted.host.querySelector('[data-testid="reply-quote"]')).not.toBeNull();
});

it("aborts a refresh-backed take-back without cancelling B when B is sent while A's queue refresh is in flight", async () => {
  const queue: ComposerSendQueue = { items: [], claimed: [], edits: [] };
  let finishRefresh!: (value: ComposerSendQueue) => void;
  let refreshCount = 0;
  const chat = await mountComposer({
    tabId: "tab-refresh-race",
    onSend: ({ text, clientToken }) => {
      const sendId = `host-${queue.items.length + 1}`;
      queue.items.push({ sendId, correlationId: clientToken, version: 0, preview: text });
      return {
        send_id: sendId,
        tab_id: "tab-refresh-race",
        correlationId: clientToken,
        state: "held",
        pending_reason: "held_active_turn",
        ledger_id: "ledger-1",
        sequence: queue.items.length,
        retained_from: 1,
        error: null,
      };
    },
    onQueueRead: () => {
      refreshCount += 1;
      if (refreshCount === 1) return new Promise<ComposerSendQueue>((resolve) => { finishRefresh = resolve; });
      return { items: [...queue.items], claimed: [], edits: [] };
    },
    onQueueChange: async () => ({ outcome: "cancelled" }),
  });

  await chat.write("message A");
  await chat.key("Enter");
  await flush();
  expect(chat.sent).toHaveLength(1);

  // Up targets A and triggers the one-shot queue refresh.
  await chat.key("ArrowUp");
  await flush();
  expect(refreshCount).toBe(1);
  expect(chat.cancelCalls).toEqual([]);

  // While A's refresh is in flight, the person types and sends B.
  await chat.write("message B");
  await chat.key("Enter");
  await flush();
  expect(chat.sent).toHaveLength(2);

  // Refresh completes with both A and B queued; because B superseded A, neither is cancelled.
  await act(async () => { finishRefresh({ items: [...queue.items], claimed: [], edits: [] }); });
  await flush();
  expect(chat.cancelCalls).toEqual([]);
  expect(chat.editor.value).toBe("");
});

it("keeps both reply quotes when the person picks Q2 while cancelling message A carrying Q1", async () => {
  const queue: ComposerSendQueue = { items: [], claimed: [], edits: [] };
  let finishCancel!: (outcome: QueuedSendOutcome) => void;
  const chat = await mountComposer({
    tabId: "tab-two-quotes",
    onSend: ({ text, clientToken }) => {
      const sendId = "host-q1";
      queue.items.push({ sendId, correlationId: clientToken, version: 0, preview: text });
      return {
        send_id: sendId,
        tab_id: "tab-two-quotes",
        correlationId: clientToken,
        state: "held",
        pending_reason: "held_active_turn",
        ledger_id: "ledger-1",
        sequence: 1,
        retained_from: 1,
        error: null,
      };
    },
    onQueueRead: () => ({ items: [...queue.items], claimed: [], edits: [] }),
    onQueueChange: () => new Promise<QueuedSendOutcome>((resolve) => { finishCancel = resolve; }),
  });

  await act(async () => replyInComposer("tab-two-quotes", {
    label: "QuoteOne", excerpt: "First excerpt", ref: "m1", content: "First excerpt",
  }));
  await flush();
  await chat.write("message with Q1");
  await chat.key("Enter");
  await flush();
  expect(chat.host.querySelector('[data-testid="reply-quote"]')).toBeNull();

  await chat.key("ArrowUp");
  await flush();
  expect(chat.cancelCalls).toHaveLength(1);

  // Person picks Q2 while A's cancel is in flight.
  await act(async () => replyInComposer("tab-two-quotes", {
    label: "QuoteTwo", excerpt: "Second excerpt", ref: "m2", content: "Second excerpt",
  }));
  await flush();
  expect(chat.host.querySelector('[data-testid="reply-quote"]')?.textContent).toContain("Second excerpt");

  await act(async () => { finishCancel({ outcome: "cancelled" }); });
  await flush();

  // Q2 remains the live docked quote, and Q1 is preserved with A's text as a quote capsule.
  expect(chat.host.querySelector('[data-testid="reply-quote"]')?.textContent).toContain("Second excerpt");
  expect(chat.editor.value).toContain("QuoteOne");
  expect(chat.editor.value).toContain("message with Q1");
});

it("recovers a lost cancel response once reconnect proves user_cancelled_queued_send, blocks Up meanwhile, and settles only once", async () => {
  const queue: ComposerSendQueue = { items: [], claimed: [], edits: [] };
  let online = false;
  let statuses: ChatSendStatus[] = [];
  const chat = await mountComposer({
    tabId: "tab-lost-cancelled",
    initialAttachments: ["/work/dropped.png"],
    onSend: ({ text, clientToken }) => {
      const sendId = "host-lost-1";
      queue.items.push({ sendId, correlationId: clientToken, version: 0, preview: text });
      return {
        send_id: sendId,
        tab_id: "tab-lost-cancelled",
        correlationId: clientToken,
        state: "held",
        pending_reason: "held_active_turn",
        ledger_id: "ledger-1",
        sequence: 1,
        retained_from: 1,
        error: null,
      };
    },
    onQueueRead: () => {
      if (!online) return { items: [...queue.items], claimed: [], edits: [] };
      return { items: [], claimed: [], edits: [] };
    },
    onStatusesRead: () => {
      if (!online) throw new Error("connection lost");
      return statuses;
    },
    onQueueChange: async () => { throw new Error("response lost"); },
  });

  await act(async () => replyInComposer("tab-lost-cancelled", {
    label: "Agent", excerpt: "Lost response quote", ref: "msg-lost", content: "Lost response quote",
  }));
  await flush();
  await chat.write("lost cancel reply");
  await chat.key("Enter");
  await flush();

  // Up fires cancel; host cancels, but the response is lost while offline.
  await chat.key("ArrowUp");
  await flush();
  expect(chat.cancelCalls).toHaveLength(1);
  expect(chat.editor.value).toBe("");

  // While the uncertain take-back is open, another Up in this tab does nothing.
  await chat.key("ArrowUp");
  await flush();
  expect(chat.cancelCalls).toHaveLength(1);

  // Reconnect reconciles the host ledger showing user_cancelled_queued_send.
  const cancelledStatus: ChatSendStatus = {
    send_id: "host-lost-1",
    tab_id: "tab-lost-cancelled",
    correlationId: chat.sent[0].clientToken,
    state: "failed",
    error: "user_cancelled_queued_send",
    ledger_id: "ledger-1",
    sequence: 1,
    retained_from: 1,
  };
  online = true;
  statuses = [cancelledStatus];
  await act(async () => { await reconcileTrackedChatMessages("tab-lost-cancelled"); });
  await flush();

  expect(chat.editor.value).toBe("lost cancel reply");
  expect(chat.editor.selectionStart).toBe(chat.editor.value.length);
  expect(chat.attachments()).toEqual(["/work/dropped.png"]);
  expect(chat.host.querySelector('[data-testid="reply-quote"]')).not.toBeNull();
  expect(readChatSends("tab-lost-cancelled")[0]?.dismissed).toBe(true);

  // Subsequent status or reconcile events never restore a second time.
  await act(async () => {
    observeDeliveryStatus(cancelledStatus);
    await reconcileTrackedChatMessages("tab-lost-cancelled");
  });
  await flush();
  expect(chat.editor.value).toBe("lost cancel reply");
});

it("drops an uncertain take-back and restores nothing when reconnect shows the message is still queued", async () => {
  const item: QueuedSendItem = { sendId: "host-still-1", correlationId: "corr-still-1", version: 0, preview: "still queued" };
  let online = false;
  let shouldFailCancel = true;
  const held: ChatSendStatus = {
    send_id: "host-still-1",
    tab_id: "tab-lost-queued",
    correlationId: "corr-still-1",
    state: "held",
    pending_reason: "held_active_turn",
    ledger_id: "ledger-1",
    sequence: 1,
    retained_from: 1,
    error: null,
  };
  const chat = await mountComposer({
    tabId: "tab-lost-queued",
    initialQueueItems: [item],
    onQueueRead: () => ({ items: [item], claimed: [], edits: [] }),
    onStatusesRead: () => {
      if (!online) throw new Error("connection lost");
      return [held];
    },
    onQueueChange: async () => {
      if (shouldFailCancel) throw new Error("connection lost");
      return { outcome: "cancelled" };
    },
  });
  addChatSend("tab-lost-queued", { id: "corr-still-1", correlationId: "corr-still-1", content: "still queued text", sentAtMs: 100, status: held });
  observeDeliveryStatus(held);

  await chat.key("ArrowUp");
  await flush();
  expect(chat.cancelCalls).toHaveLength(1);
  expect(chat.editor.value).toBe("");

  // Blocked while uncertain.
  await chat.key("ArrowUp");
  await flush();
  expect(chat.cancelCalls).toHaveLength(1);

  // Reconnect proves the message is still held/queued -> drop uncertain operation, keep composer empty.
  online = true;
  await act(async () => { await reconcileTrackedChatMessages("tab-lost-queued"); });
  await flush();
  expect(chat.editor.value).toBe("");
  expect(readChatSends("tab-lost-queued")[0]?.dismissed).not.toBe(true);

  // Now that the uncertain operation settled, a fresh Up works again.
  shouldFailCancel = false;
  await chat.key("ArrowUp");
  await flush();
  expect(chat.cancelCalls).toHaveLength(2);
  expect(chat.editor.value).toBe("still queued text");
});

it("restores into the originating tab's draft when answer is lost, tab is switched, and reconnect proves cancelled", async () => {
  const queue: ComposerSendQueue = { items: [], claimed: [], edits: [] };
  let online = false;
  let statuses: ChatSendStatus[] = [];
  const chat = await mountComposer({
    tabId: "tab-lost-a",
    extraTabIds: ["tab-lost-b"],
    initialAttachments: ["/work/switch-lost.png"],
    onSend: ({ text, clientToken }) => {
      const sendId = "host-lost-a";
      queue.items.push({ sendId, correlationId: clientToken, version: 0, preview: text });
      return {
        send_id: sendId,
        tab_id: "tab-lost-a",
        correlationId: clientToken,
        state: "held",
        pending_reason: "held_active_turn",
        ledger_id: "ledger-1",
        sequence: 1,
        retained_from: 1,
        error: null,
      };
    },
    onQueueRead: () => (online ? { items: [], claimed: [], edits: [] } : { items: [...queue.items], claimed: [], edits: [] }),
    onStatusesRead: () => {
      if (!online) throw new Error("connection lost");
      return statuses;
    },
    onQueueChange: async () => { throw new Error("response lost"); },
  });

  await act(async () => replyInComposer("tab-lost-a", {
    label: "Agent", excerpt: "Switched lost quote", ref: "msg-la", content: "Switched lost quote",
  }));
  await flush();
  await chat.write("lost across tab switch");
  await chat.key("Enter");
  await flush();

  await chat.key("ArrowUp");
  await flush();
  expect(chat.cancelCalls).toHaveLength(1);

  await chat.switchTab("tab-lost-b");
  await chat.write("tab b stays safe");
  expect(chat.editor.value).toBe("tab b stays safe");

  // Reconnect event reconciles tab-lost-a even while the person is on tab-lost-b.
  online = true;
  statuses = [{
    send_id: "host-lost-a",
    tab_id: "tab-lost-a",
    correlationId: chat.sent[0].clientToken,
    state: "failed",
    error: "user_cancelled_queued_send",
    ledger_id: "ledger-1",
    sequence: 1,
    retained_from: 1,
  }];
  await act(async () => { window.dispatchEvent(new Event(EVENT_STREAM_READY)); });
  await flush();

  expect(chat.editor.value).toBe("tab b stays safe");

  await chat.switchTab("tab-lost-a");
  expect(chat.editor.value).toContain("lost across tab switch");
  expect(chat.editor.value).toContain("image");
  expect(chat.host.querySelector('[data-testid="reply-quote"]')).not.toBeNull();
});

it("ignores a reconcile started before cancel that resolves after parking with A held, then restores once when the next reconcile proves cancelled", async () => {
  const item: QueuedSendItem = { sendId: "host-sr-1", correlationId: "corr-sr-1", version: 0, preview: "stale reconcile text" };
  const held: ChatSendStatus = {
    send_id: "host-sr-1", tab_id: "tab-stale-reconcile", correlationId: "corr-sr-1", state: "held",
    pending_reason: "held_active_turn", ledger_id: "ledger-1", sequence: 1, retained_from: 1, error: null,
  };
  let statusReadCount = 0;
  let finishStaleStatus!: (statuses: ChatSendStatus[]) => void;
  let finishFreshStatus!: (statuses: ChatSendStatus[]) => void;
  let finishStaleQueue!: (queue: ComposerSendQueue) => void;
  const chat = await mountComposer({
    tabId: "tab-stale-reconcile",
    initialQueueItems: [item],
    onStatusesRead: () => {
      statusReadCount += 1;
      if (statusReadCount === 1) return new Promise<ChatSendStatus[]>((resolve) => { finishStaleStatus = resolve; });
      return new Promise<ChatSendStatus[]>((resolve) => { finishFreshStatus = resolve; });
    },
    onQueueRead: () => {
      if (statusReadCount === 1) return new Promise<ComposerSendQueue>((resolve) => { finishStaleQueue = resolve; });
      return { items: [], claimed: [], edits: [] };
    },
    onQueueChange: async () => { throw new Error("response lost"); },
  });
  addChatSend("tab-stale-reconcile", { id: "corr-sr-1", correlationId: "corr-sr-1", content: "stale reconcile text", sentAtMs: 100, status: held });
  observeDeliveryStatus(held);

  // Start reconcile #1 BEFORE ArrowUp so its readSeq predates the cancel attempt.
  const reconcilePromise = reconcileTrackedChatMessages("tab-stale-reconcile");
  await flush();
  expect(statusReadCount).toBe(1);

  await chat.key("ArrowUp");
  await flush();
  expect(chat.cancelCalls).toHaveLength(1);
  expect(chat.editor.value).toBe("");

  // Stale reconcile #1 resolves with A still held and queued -> must not drop the parked take-back.
  await act(async () => {
    finishStaleStatus([held]);
    finishStaleQueue({ items: [item], claimed: [], edits: [] });
  });
  await flush();
  expect(statusReadCount).toBe(2);
  expect(chat.editor.value).toBe("");

  // Operation stays open, so another Up does nothing.
  await chat.key("ArrowUp");
  await flush();
  expect(chat.cancelCalls).toHaveLength(1);

  // Post-cancel reconcile #2 proves user_cancelled_queued_send -> restores once.
  const cancelledStatus: ChatSendStatus = { ...held, state: "failed", error: "user_cancelled_queued_send" };
  await act(async () => { finishFreshStatus([cancelledStatus]); });
  await act(async () => { await reconcilePromise; });
  await flush();
  expect(chat.editor.value).toBe("stale reconcile text");
  expect(readChatSends("tab-stale-reconcile")[0]?.dismissed).toBe(true);

  await act(async () => { observeDeliveryStatus(cancelledStatus); });
  await flush();
  expect(chat.editor.value).toBe("stale reconcile text");
});

it("ignores a stale queue read started before cancel that resolves after parking with A still queued, then restores once on reconnect", async () => {
  const item: QueuedSendItem = { sendId: "host-sq-1", correlationId: "corr-sq-1", version: 0, preview: "stale queue text" };
  const held: ChatSendStatus = {
    send_id: "host-sq-1", tab_id: "tab-stale-queue", correlationId: "corr-sq-1", state: "held",
    pending_reason: "held_active_turn", ledger_id: "ledger-1", sequence: 1, retained_from: 1, error: null,
  };
  let online = false;
  let queueReadCount = 0;
  let finishStaleQueue!: (queue: ComposerSendQueue) => void;
  const chat = await mountComposer({
    tabId: "tab-stale-queue",
    initialQueueItems: [item],
    onQueueRead: () => {
      queueReadCount += 1;
      if (queueReadCount === 1) return new Promise<ComposerSendQueue>((resolve) => { finishStaleQueue = resolve; });
      return { items: [], claimed: [], edits: [] };
    },
    onStatusesRead: () => {
      if (!online) throw new Error("connection lost");
      return [{ ...held, state: "failed", error: "user_cancelled_queued_send" }];
    },
    onQueueChange: async () => { throw new Error("response lost"); },
  });
  addChatSend("tab-stale-queue", { id: "corr-sq-1", correlationId: "corr-sq-1", content: "stale queue text", sentAtMs: 100, status: held });
  observeDeliveryStatus(held);

  // Start a queue read BEFORE ArrowUp so its readSeq predates the cancel attempt.
  const staleQueuePromise = refreshComposerSendQueue("tab-stale-queue");
  await flush();
  expect(queueReadCount).toBe(1);

  await chat.key("ArrowUp");
  await flush();
  expect(chat.cancelCalls).toHaveLength(1);
  expect(chat.editor.value).toBe("");

  // Stale queue read resolves with A still queued -> must not drop the parked take-back.
  await act(async () => {
    finishStaleQueue({ items: [item], claimed: [], edits: [] });
    await staleQueuePromise;
  });
  await flush();
  expect(chat.editor.value).toBe("");

  await chat.key("ArrowUp");
  await flush();
  expect(chat.cancelCalls).toHaveLength(1);

  // Reconnect proves user_cancelled_queued_send -> restores once.
  online = true;
  await act(async () => { await reconcileTrackedChatMessages("tab-stale-queue"); });
  await flush();
  expect(chat.editor.value).toBe("stale queue text");
  expect(readChatSends("tab-stale-queue")[0]?.dismissed).toBe(true);
});
