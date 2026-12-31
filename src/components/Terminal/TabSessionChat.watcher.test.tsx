// Run: npx tsx src/components/Terminal/TabSessionChat.watcher.test.tsx

import { readFileSync } from "node:fs";
import { mock } from "node:test";
import { act } from "react";
import { Window } from "happy-dom";
import type { Root } from "react-dom/client";
import type { Tab } from "../../lib/types";
import type { PairedPeer } from "../../../gen/PairedPeer";
import { resetRemoteChatStatus, updateRemoteChatPeers } from "../../lib/remoteChatStatus";
import { addChatSend, readChatSends, __setChatSendRepositoryForTest } from "./chatSendStore";
import { reconcileTrackedChatMessages, sendTrackedChatMessage } from "./chatSendStatus";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";
import { MultiplexerActionsContext, MuxStateStoreContext, type MultiplexerActionsContextType } from "../../store/multiplexer/context";
import { createMuxStateStore } from "../../store/multiplexer/selectorStore";
import type { ExtendedState } from "../../store/multiplexer/tree";
import { openChatStatus } from "./chatStatus.testSupport";
import { setEventStreamId } from "../../lib/eventStreamReady";
import { clearHostChatPictures } from "./hostChatPictures";
import { hostChange, hostChatEvent, hostPage, hostStartPage, hostStartPending, hostStartUnavailable, seedHostPicture } from "./hostTranscript.testSupport";

const headerStore = () => createMuxStateStore((): ExtendedState => ({
  workspaces: [], tabs: {}, teams: [], active_workspace_id: null, focused_tab_id: null, notifications: [],
  tabStatuses: {}, toasts: [], activeTabIds: {}, generation: 1, pendingCloses: [],
} as unknown as ExtendedState));

type TestFn = () => void | Promise<void>;
const tests: Array<[string, TestFn]> = [];

function test(name: string, fn: TestFn) {
  tests.push([name, fn]);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function setupDom() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const window = new Window({ url: "http://localhost/" });
  Object.defineProperty(globalThis, "window", { value: window, configurable: true });
  Object.defineProperty(globalThis, "document", { value: window.document, configurable: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: window.navigator });
  Object.defineProperty(globalThis, "HTMLElement", { value: window.HTMLElement, configurable: true });
  Object.defineProperty(globalThis, "HTMLTextAreaElement", { value: window.HTMLTextAreaElement, configurable: true });
  Object.defineProperty(globalThis, "SVGElement", { value: window.SVGElement, configurable: true });
  Object.defineProperty(globalThis, "Element", { value: window.Element, configurable: true });
  Object.defineProperty(globalThis, "Node", { value: window.Node, configurable: true });
  Object.defineProperty(globalThis, "Event", { value: window.Event, configurable: true });
  Object.defineProperty(globalThis, "CustomEvent", { value: window.CustomEvent, configurable: true });
  Object.defineProperty(globalThis, "MutationObserver", { value: window.MutationObserver, configurable: true });
  Object.defineProperty(globalThis, "requestAnimationFrame", {
    configurable: true,
    value: (cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    },
  });
  Object.defineProperty(globalThis, "cancelAnimationFrame", {
    configurable: true,
    value: () => {},
  });
  class StubResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: StubResizeObserver });
  setEventStreamId("fixture-stream");
  return window;
}

function tabBase(id: string, overrides: Partial<Tab> = {}): Tab {
  return {
    id,
    pty_id: null,
    tab_type: "Terminal",
    title: id,
    cwd: null,
    backing: { kind: "chat_backend", plugin_id: "lmstudio", session_id: "sess-1" },
    ...overrides,
  } as Tab;
}

function muxActions(
  overrides: Partial<MultiplexerActionsContextType> = {},
): MultiplexerActionsContextType {
  const noop = () => {};
  const noopAsync = async () => undefined;
  return {
    answerNotification: noop,
    createWorkspace: noopAsync,
    setActiveWorkspace: noop,
    closeWorkspace: noop,
    renameWorkspace: noop,
    setWorkspaceCwd: async () => ({ warnings: [] }),
    moveTab: noop,
    reorderTabs: noop,
    reorderDisplay: noop,
    reorderWorkspaces: noop,
    createTab: noopAsync,
    closeTab: noop,
    reopenClosed: noop,
    reopenGroup: noop,
    restoreOrphaned: noop,
    setActiveTab: noop,
    selectTabByTab: noopAsync,
    setFocusedTab: noop,
    setTabPty: noop,
    upsertToast: noop,
    markRead: noop,
    markAllRead: noop,
    deleteNotification: noop,
    clearNotifications: noop,
    dismissToast: noop,
    renameTab: noop,
    setAgentType: noop,
    updateTabStatus: noop,
    spawnClaudeTab: noop,
    spawnAgentTab: async () => null,
    createOrchestrationPair: async () => {
      throw new Error("not implemented");
    },
    ...overrides,
  };
}

function muxStateFor(tabs: Record<string, Tab>): ExtendedState {
  return {
    workspaces: [],
    tabs,
    teams: [],
    active_workspace_id: null,
    focused_tab_id: Object.keys(tabs)[0] ?? null,
    notifications: [],
    tabStatuses: {},
    toasts: [],
    activeTabIds: {},
    generation: 1,
    pendingCloses: [],
  };
}

async function renderTabSessionChat(
  tabId: string,
  state: ExtendedState,
  chatStart: (args?: Record<string, unknown>) => unknown = (args) => hostStartPage(args?.subscriptionId, hostPage([], { epoch: `epoch-${tabId}` })),
  command?: (name: string, args?: Record<string, unknown>) => unknown,
): Promise<{
  host: HTMLDivElement;
  root: Root;
  commands: string[];
  stopSubscriptions: string[];
  startSubscriptions: string[];
  updateTab: (patch: Partial<Tab>) => void;
  emitChat: (payload: unknown) => void;
}> {
  const { __setInvokeForTest, __setListenForTest } = await import("../../lib/bridge");
  const { TabSessionChat } = await import("./TabSessionChat");

  const commands: string[] = [];
  const stopSubscriptions: string[] = [];
  const startSubscriptions: string[] = [];
  let chatListener: ((event: { payload: unknown }) => void) | null = null;
  __setInvokeForTest((async (cmd: string, args?: Record<string, unknown>) => {
    commands.push(cmd);
    if (cmd === "chat_start" && typeof args?.subscriptionId === "string") startSubscriptions.push(args.subscriptionId);
    if (cmd === "chat_stop" && typeof args?.subscriptionId === "string") stopSubscriptions.push(args.subscriptionId);
    const overridden = await command?.(cmd, args);
    if (overridden !== undefined) return overridden;
    if (cmd === "chat_start") return await chatStart(args);
    if (cmd === "delayed_send_list") return [];
    if (cmd === "system_heartbeat_list") return [];
    return {};
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  }) as any);
  __setListenForTest(async (event, handler) => {
    if (event === `tab-chat-msg-${tabId}`) chatListener = handler as (event: { payload: unknown }) => void;
    return () => {
      if (event === `tab-chat-msg-${tabId}`) chatListener = null;
    };
  });

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const store = createMuxStateStore(() => state);
  await act(async () => {
    root.render(
      <MuxStateStoreContext.Provider value={store}>
        <MultiplexerActionsContext.Provider value={muxActions()}>
          <TabSessionChat
            tabId={tabId}
            chatBackend={state.tabs[tabId]?.backing?.kind === "chat_backend"}
            isVisible
          />
        </MultiplexerActionsContext.Provider>
      </MuxStateStoreContext.Provider>,
    );
  });
  await act(async () => {
    await Promise.resolve();
  });
  return {
    host,
    root,
    commands,
    stopSubscriptions,
    startSubscriptions,
    updateTab: patch => {
      state = { ...state, tabs: { ...state.tabs, [tabId]: { ...state.tabs[tabId], ...patch } } };
      store.notify();
    },
    emitChat: (payload) => chatListener?.({ payload }),
  };
}

function meshPeer(online: boolean) {
  updateRemoteChatPeers({ paired: [{ instance_id: "remote-fixture", instance_name: "ROG", online } as PairedPeer],
    local_instance_name: "Local" });
}

test("remote chat keeps selectable cached rows and the composer when pairing is removed", async () => {
  resetRemoteChatStatus();
  meshPeer(true);
  const { bindRemoteTabEventsTransport } = await import("../../lib/remoteTabEvents");
  const { createTransportClient } = await import("../../lib/transportClient");
  const remoteTransport = createTransportClient({ origin: "http://localhost", token: "fixture" });
  bindRemoteTabEventsTransport({
    ...remoteTransport,
    subscribe(_path, _receive, options = {}) {
      let ended = false;
      const stop = () => { if (!ended) { ended = true; options.onEnd?.({ reason: "abort" }); } };
      options.signal?.addEventListener("abort", stop, { once: true });
      void Promise.resolve().then(() => { if (!options.signal?.aborted) options.onReady?.(); });
      return stop;
    },
  });
  const id = "mesh:remote-fixture/cached";
  const tab = tabBase(id, { remote_peer_id: "remote-fixture", remote_peer_name: "Local label",
    remote_tab_id: "cached", agent_session_id: "session", session_binding_nonce: "nonce",
    remote_channels: { chat: "reconnecting" } });
  const { host, root, commands } = await renderTabSessionChat(id, muxStateFor({ [id]: tab }), (args) => hostStartPage(
    args?.subscriptionId,
    hostPage([{ id: "reply", seq: 1, type: "assistant", content: "cached reply" }], { epoch: "epoch-remote-cached" }),
  ));
  const log = host.querySelector('[role="log"]')!;
  const composer = host.querySelector("textarea")!;
  const placeholder = composer.placeholder;
  try {
    assert(log.textContent?.includes("cached reply"), "initial attachment populated the log");
    assert(!host.querySelector('[data-testid="chat-setup-state"]'), "reconnecting leaves cached chat visible");
    assert(Array.from(host.querySelectorAll('[role="status"]')).some(status => status.textContent === "Reconnecting"), "reconnecting announces its state");
    const draft = "retain this remote draft";
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(testWindow.HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(composer, draft);
      composer.dispatchEvent(new testWindow.Event("input", { bubbles: true }) as unknown as Event);
    });
    await act(async () => updateRemoteChatPeers({ paired: [], local_instance_name: "Local" }));
    const status = await openChatStatus(host);
    const card = status.querySelector('[data-testid="remote-chat-notice"]')!;
    assert(card.getAttribute("role") === "status" && card.getAttribute("aria-label") === "ROG isn't paired with this computer anymore", "one named sentence");
    assert(log.textContent?.includes("cached reply"), "cached transcript stays available");
    assert(host.querySelector("textarea") === composer && composer.placeholder === placeholder && !composer.disabled, "composer stays usable");
    assert(composer.value === draft, "the draft survives loss of pairing");
    const send = host.querySelector<HTMLButtonElement>('[data-testid="composer-send-button"]');
    assert(send?.getAttribute("aria-disabled") === "true" && send.getAttribute("aria-description") === "ROG isn't paired", "unavailable send stays visible with its reason");
    assert(!send.disabled, "unavailable send remains focusable");
    await act(async () => {
      const pointerUp = new testWindow.Event("pointerup", { bubbles: true });
      Object.defineProperty(pointerUp, "button", { value: 0 });
      send.dispatchEvent(pointerUp as unknown as Event);
    });
    assert(composer.value === draft, "an unavailable send does not clear the draft");
    assert(!commands.includes("chat_send_text"), "an unavailable send does not reach chat delivery");
    assert(!card.querySelector("pre"), "technical details never render inline");
    const iconTrigger = card.querySelector<HTMLElement>('[data-testid="recovery-status-icon"]')?.parentElement;
    assert(iconTrigger, "status icon tooltip trigger exists");
    await act(async () => iconTrigger.focus());
    assert(document.querySelector('[role="tooltip"]')?.textContent?.includes("Machine: ROG (remote-f)"), "tooltip names the machine");
    await act(async () => iconTrigger.blur());
    let meshOpens = 0;
    const open = () => { meshOpens++; };
    window.addEventListener("codeterm:open-panel", open, { once: true });
    await act(async () => [...card.querySelectorAll("button")].find(button => button.textContent === "Open Mesh")!.click());
    assert(meshOpens === 1, "the single action opens Mesh");
    await act(async () => meshPeer(true));
    assert(!status.querySelector('[data-testid="remote-chat-notice"]'), "re-pairing clears the notice");
    assert(log.textContent?.includes("cached reply"), "recovery preserves cached text");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    resetRemoteChatStatus();
  }
});

test("remote retry sends proven offline messages on the bubble and reconciles uncertain delivery without blocking the open chat", async () => {
  resetRemoteChatStatus();
  meshPeer(false);
  __setChatSendRepositoryForTest(new MemoryChatSendRepository());
  const id = "mesh:remote-fixture/send";
  const tab = tabBase(id, { remote_peer_id: "remote-fixture", remote_tab_id: "send",
    agent_session_id: "session", session_binding_nonce: "nonce" });
  let writes = 0;
  let admissionEvidence: "unknown" | "absent" = "unknown";
  let uncertainStatuses: Array<Record<string, unknown>> = [];
  const { host, root, commands } = await renderTabSessionChat(id, muxStateFor({ [id]: tab }),
    undefined, (command, args) => {
      if (command === "chat_send_status") return uncertainStatuses;
      if (command === "chat_send_admissions") {
        return ((args?.clientTokens as string[]) ?? []).map(correlationId => ({ correlationId, evidence: admissionEvidence }));
      }
      if (command !== "chat_send_text") return;
      writes++;
      if (args?.text === "uncertain payload") throw new Error("relay request timed out");
      return { tab_id: id, send_id: "one", correlationId: args?.clientToken, state: "delivered", sequence: 1, ledger_id: "fixture", retained_from: 1, error: null };
    });
  const status = await openChatStatus(host);
  const card = () => status.querySelector('[data-testid="remote-chat-notice"]');
  const bubbleButton = (label: string) => [...host.querySelectorAll<HTMLButtonElement>("button"), ...document.querySelectorAll<HTMLButtonElement>('[role="menu"][aria-label="Message actions"] button')].find(button => button.textContent === label);
  try {
    assert(!commands.includes("chat_start"), "known offline skips attachment");
    assert(card() && !bubbleButton("Try again"), "offline has no retry before the machine comes back");
    await act(async () => {
      addChatSend(id, { id: "offline", correlationId: "offline", content: "offline payload", sentAtMs: 1 });
      await sendTrackedChatMessage(id, "offline", "offline payload").catch(() => {});
    });
    assert(writes === 0 && readChatSends(id)[0]?.requestFailed, "offline retains a failed bubble without transport");
    assert(host.querySelector('button[aria-label^="Message actions"][aria-label*="Not sent"]'), "the failed bubble announces Not sent right away");
    await act(async () => meshPeer(true));
    assert(!card(), "peer returning clears the offline notice even while a failed bubble remains");
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label^="Message actions"][aria-label*="Not sent"]')!.click());
    await act(async () => {
      bubbleButton("Retry")!.click();
      for (let tick = 0; tick < 4; tick += 1) await Promise.resolve();
    });
    assert(Number(writes) === 1, "the proven refusal can be resent once from the bubble");
    await act(async () => {
      addChatSend(id, { id: "uncertain", correlationId: "uncertain", content: "uncertain payload", sentAtMs: 2 });
      await sendTrackedChatMessage(id, "uncertain", "uncertain payload").catch(() => {});
    });
    assert(!card(), "a send timeout does not replace the open chat with Couldn't open this chat");
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label^="Message actions"][aria-label*="Delivery unconfirmed"]')!.click());
    assert(document.querySelector('[role="menu"][aria-label="Message actions"]')?.textContent?.includes("Delivery unconfirmed; may have reached the agent"), "uncertain delivery truth is available in its marker");
    assert(bubbleButton("Edit and resend") && !bubbleButton("Retry"), "uncertain send offers Edit and resend, never Retry");
    assert(readChatSends(id).find(send => send.id === "uncertain")?.requestUncertain, "uncertain message stays retained");
    admissionEvidence = "absent";
    await act(async () => { await reconcileTrackedChatMessages(id); });
    assert(Number(writes) === 2, "reconciling ledger absence never auto-resends");
    assert(document.querySelector('[role="menu"][aria-label="Message actions"]')?.textContent?.includes("Delivery unconfirmed; may have reached the agent") && bubbleButton("Edit and resend") && !bubbleButton("Retry"),
      "absent admission keeps uncertain copy and Edit and resend without offering Retry");
    uncertainStatuses = [{ tab_id: "send", send_id: "two", correlationId: "uncertain", state: "delivered", sequence: 2, ledger_id: "fixture", retained_from: 1, error: null }];
    await act(async () => { await reconcileTrackedChatMessages(id); });
    assert(!host.querySelector('button[aria-label^="Message actions"][aria-label*="Delivery unconfirmed"]'), "ledger admission settles uncertain bubble to delivered");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    __setChatSendRepositoryForTest(null);
    resetRemoteChatStatus();
  }
});

test("an offline remote row offers Close and invokes the shared close handler", async () => {
  resetRemoteChatStatus();
  meshPeer(false);
  const id = "mesh:remote-fixture/halley";
  const halley = tabBase(id, { title: "Halley", remote_peer_id: "remote-fixture", remote_tab_id: "halley", role_profile: "orchestrator" });
  const close = mock.fn();
  const open = mock.fn();
  const { TabItem } = await import("../Sidebar/TabItem");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(
      <TabItem tab={halley} index={0} isActive={false} onClick={open} onClose={close} canClose workspaceId="fixture" />,
    ));
    const activation = host.querySelector<HTMLButtonElement>('button[aria-label^="Halley,"]');
    assert(activation, "the named activation stays available");
    const label = activation.getAttribute("aria-label") ?? "";
    assert(["Orchestrator", "ROG", "offline"].every(part => label.includes(part)), "the activation names its role, machine and state");
    await act(async () => activation.click());
    assert(open.mock.callCount() === 1, "the unavailable tab opens");
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Tab actions"]')!
      .dispatchEvent(new window.KeyboardEvent("keydown", { code: "Enter", key: "Enter", bubbles: true })));
    const command = document.querySelector<HTMLElement>('[role="menuitem"][data-testid="tab-menu-close"]');
    assert(command, "Close remains accessible while the machine is offline");
    await act(async () => command.click());
    assert(close.mock.callCount() === 1, "the row calls the shared close handler");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    resetRemoteChatStatus();
  }
});

const testWindow = setupDom();
let createRoot: typeof import("react-dom/client").createRoot;

test("fresh and resumed ordinary and General lazy PTY chats accept input before binding", async () => {
  for (const [protectedTab, sessionId] of [[false, null], [true, null], [false, "own-resume-session"], [true, "own-resume-session"]] as const) {
    const tabId = `${protectedTab ? "lazy-general" : "lazy-ordinary"}-${sessionId ?? "fresh"}`;
    const state = muxStateFor({ [tabId]: tabBase(tabId, {
      agent_type: "lazy-fixture", backing: { kind: "pty" }, agent_session_id: sessionId,
      protected: protectedTab, agent_booting: false, frozen: false,
      pty_id: "own-pty", session_binding_nonce: "own-nonce", boot_stage: "provider_ready",
      provisional_launch: { pty_id: "own-pty", binding_nonce: "own-nonce", reason: "opaque",
        awaiting_binding_ack: true, first_turn_input_ready: true, first_turn_payload_written: false },
    }) });
    const { host, root, commands, emitChat } = await renderTabSessionChat(tabId, state,
      (args) => hostStartPending(args?.subscriptionId, `unbound:${tabId}`));
    const chat = host.querySelector('[data-testid="tab-session-chat"]');
    assert(chat, "chat region is mounted");
    assert(chat.getAttribute("data-snapshot-ready") === "false", "readiness never fabricates transcript authority");
    assert(chat.getAttribute("aria-busy") === "false", "idle first-turn input is not announced as connecting");
    assert(!host.querySelector('[data-testid="chat-setup-state"]'), "ready composer removes Starting");
    assert(host.querySelector('[data-testid="chat-composer"]'), "composer is available before the first turn");
    await act(async () => emitChat(hostChatEvent(tabId, hostChange(1, { epoch: "foreign-epoch",
      upserts: [{ id: "foreign", seq: 1, type: "assistant", content: "foreign-session-row", timestamp: "1" }] }))));
    await act(async () => emitChat(hostChatEvent("foreign-tab", hostChange(2, { epoch: `unbound:${tabId}`,
      upserts: [{ id: "unbound", seq: 2, type: "assistant", content: "unbound-transcript-row", timestamp: "2" }] }))));
    assert(!host.textContent?.includes("foreign-session-row"), "foreign history is never adopted");
    assert(!host.textContent?.includes("unbound-transcript-row"), "unbound transcript rows remain unauthoritative");
    assert(!commands.includes("restart_agent_tab") && !commands.includes("chat_send"), "readiness performs no restart or synthetic turn");
    await act(async () => root.unmount());
    host.remove();
  }
});

test("first local send stays visible across pending binding, snapshot, and echo", async () => {
  for (const sessionId of [null, "own-session"]) await firstSendTransition(sessionId);
});

async function firstSendTransition(sessionId: string | null) {
  const sends = await import("./chatSendStore");
  const { MemoryChatSendRepository } = await import("./chatSendRepository.testSupport");
  sends.__setChatSendRepositoryForTest(new MemoryChatSendRepository());
  const tabId = `first-turn-send-transition-${sessionId ?? "fresh"}`;
  const state = muxStateFor({ [tabId]: tabBase(tabId, {
    agent_type: "lazy-fixture", backing: { kind: "pty" }, agent_session_id: sessionId,
    agent_booting: false, frozen: false, pty_id: "own-pty", session_binding_nonce: "own-nonce",
    boot_stage: "provider_ready",
    provisional_launch: { pty_id: "own-pty", binding_nonce: "own-nonce", reason: "opaque",
      awaiting_binding_ack: true, first_turn_input_ready: true, first_turn_payload_written: false },
  }) });
  await sends.ensureChatSendTabHydrated(tabId);
  sends.addChatSend(tabId, { id: "cached-send", correlationId: "cached-send", content: "cached-prior-send", sentAtMs: 1,
    localAttempt: { ptyId: "prior-pty", bindingNonce: "prior-nonce" } });
  sends.observeDeliveryStatus({ tab_id: tabId, send_id: "cached-native-send", correlationId: "cached-send", state: "delivered",
    error: null, ledger_id: "prior-ledger", sequence: 1, retained_from: 1 });
  let bound = false;
  let pendingSubId: unknown;
  let resolveSnapshot!: (value: unknown) => void;
  // A resumed binding keeps its SID/nonce, so its existing attach must stay pending.
  const snapshot = new Promise<unknown>(resolve => { resolveSnapshot = resolve; });
  let pendingSnapshotRequests = 0;
  let token = "";
  const text = "opaque-first-user-value";
  const { host, root, updateTab, commands, emitChat } = await renderTabSessionChat(tabId, state,
    (args) => {
      if (!bound && sessionId == null) return hostStartPending(args?.subscriptionId, `unbound:${tabId}`);
      pendingSnapshotRequests += 1;
      pendingSubId = args?.subscriptionId;
      return snapshot;
    },
    (name, args) => {
      if (name === "chat_send_status" || name === "chat_send_dismissals" || name === "chat_send_admissions") return [];
      if (name === "chat_send_text") {
        token = String(args?.clientToken);
        return { send_id: token, correlationId: token, tab_id: tabId, state: "written",
          error: null, ledger_id: "ledger", sequence: 1, retained_from: 0 };
      }
      return undefined;
    });
  const bubbleCount = () => [...host.querySelectorAll("[data-chat-window-row]")].filter(row => row.textContent?.includes(text)).length;
  try {
    assert(!host.textContent?.includes("cached-prior-send"), "cached prior-attempt send is hidden");
    const composer = host.querySelector<HTMLTextAreaElement>('[data-testid="chat-composer"]');
    assert(composer, "empty-ready composer is usable");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(composer, text);
      composer.dispatchEvent(new testWindow.Event("input", { bubbles: true }) as unknown as Event);
    });
    const sendButton = host.querySelector<HTMLButtonElement>('[data-testid="composer-send-button"]');
    assert(sendButton && !sendButton.disabled, "typed draft enables the first user send");
    await act(async () => sendButton.dispatchEvent(new testWindow.PointerEvent("pointerup", { bubbles: true, button: 0, pointerType: "mouse" }) as unknown as PointerEvent));
    assert(composer.value === "", "composer clears on the first user send");
    assert(commands.filter(name => name === "chat_send_text").length === 1, "one send reached the mocked admission port");
    assert(bubbleCount() === 1, "one local bubble remains visible before any session or snapshot");
    assert(!host.querySelector('[data-testid="chat-setup-state"]'), "first send never restores Starting");
    assert(host.querySelector('[data-testid="tab-session-chat"]')?.getAttribute("aria-busy") === "false", "pending binding remains interactive");
    assert(host.querySelector('[data-testid="tab-session-chat"]')?.getAttribute("data-snapshot-ready") === "false", "local send never fabricates snapshot authority");
    await act(async () => emitChat(hostChatEvent(tabId, hostChange(1, { epoch: "foreign-epoch",
      upserts: [{ id: "foreign", seq: 1, type: "assistant", content: "foreign-first-turn-row", timestamp: "2" }] }))));
    assert(!host.textContent?.includes("foreign-first-turn-row"), "foreign event is not rendered");
    await act(async () => updateTab({ session_binding_nonce: "replacement-nonce" }));
    await act(async () => updateTab({ session_binding_nonce: "own-nonce" }));
    assert(bubbleCount() === 1, "the original attempt retains its single local send");
    bound = true;
    await act(async () => updateTab({ agent_session_id: "own-session", reported_session_binding_nonce: "own-nonce",
      boot_stage: "agent_ready", provisional_launch: null }));
    assert(bubbleCount() === 1, "binding does not hide the bubble while the snapshot is pending");
    const local = sends.readChatSends(tabId).find(send => send.correlationId === token);
    assert(local, "own local record remains retained");
    assert(pendingSnapshotRequests > 0, "the current session has requested its deferred snapshot");
    const echo = { id: token, seq: 1, type: "user" as const, content: text, timestamp: String(local.sentAtMs + 1), correlationId: token };
    await act(async () => resolveSnapshot(hostStartPage(pendingSubId, hostPage([echo], { epoch: `epoch-${tabId}`, revision: 1 }))));
    assert(host.querySelector('[data-testid="tab-session-chat"]')?.getAttribute("data-snapshot-ready") === "true", "the bound session adopts its authoritative snapshot");
    assert(bubbleCount() === 1, "snapshot echo replaces the local projection without a duplicate");
    await act(async () => emitChat(hostChatEvent(tabId, hostChange(2, { epoch: `epoch-${tabId}`, upserts: [echo] }))));
    assert(bubbleCount() === 1, "live echo keeps the same logical send once");
    assert(commands.filter(name => name === "chat_send_text").length === 1, "binding and echo never replay the payload");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    sends.__setChatSendRepositoryForTest(null);
  }
}

test("lazy PTY chat with stale composer authority still waits for its own launch", async () => {
  const tabId = "stale-lazy-composer";
  const state = muxStateFor({ [tabId]: tabBase(tabId, {
    agent_type: "lazy-fixture", backing: { kind: "pty" }, agent_session_id: null,
    agent_booting: false, pty_id: "current-pty", session_binding_nonce: "current-nonce",
    boot_stage: "provider_ready",
    provisional_launch: { pty_id: "old-pty", binding_nonce: "old-nonce", reason: "opaque",
      awaiting_binding_ack: true, first_turn_input_ready: true, first_turn_payload_written: false },
  }) });
  const { host, root } = await renderTabSessionChat(tabId, state,
    (args) => hostStartPending(args?.subscriptionId, `unbound:${tabId}`));
  assert(host.querySelector('[data-testid="chat-setup-state"]'), "foreign readiness cannot remove the setup overlay");
  await act(async () => root.unmount());
  host.remove();
});

test("store Tab action doubles preserve invocation contracts", async () => {
  const activations: Array<[string, string]> = [];
  const moves: Array<[string, string, string]> = [];
  const creates: Array<[string, string | undefined]> = [];
  const closes: Array<[string, string]> = [];
  const claudeSpawns: Array<[string, string | undefined]> = [];
  const agentSpawns: Array<[string, string, string | undefined, string | undefined]> = [];
  const createdTabResult = { id: "created-tab" } as Awaited<
    ReturnType<MultiplexerActionsContextType["createTab"]>
  >;
  const actions = muxActions({
    moveTab: (tabId, fromWorkspaceId, toWorkspaceId) => {
      moves.push([tabId, fromWorkspaceId, toWorkspaceId]);
    },
    createTab: async (workspaceId, cwd) => {
      creates.push([workspaceId, cwd]);
      return createdTabResult;
    },
    closeTab: (workspaceId, tabId) => {
      closes.push([workspaceId, tabId]);
    },
    setActiveTab: (workspaceId, tabId) => {
      activations.push([workspaceId, tabId]);
    },
    spawnClaudeTab: (workspaceId, cwd) => {
      claudeSpawns.push([workspaceId, cwd]);
    },
    spawnAgentTab: async (workspaceId, agentId, cwd, model) => {
      agentSpawns.push([workspaceId, agentId, cwd, model]);
      return null;
    },
  });

  actions.moveTab("tab-2", "workspace-1", "workspace-2");
  const created = await actions.createTab("workspace-1", "/repo/new");
  actions.closeTab("workspace-1", "tab-2");
  actions.setActiveTab("workspace-1", "tab-2");
  actions.spawnClaudeTab("workspace-1", "/repo/claude");
  await actions.spawnAgentTab("workspace-1", "codex", "/repo/codex", "gpt-5");

  assert(moves.length === 1, `move called ${moves.length} times`);
  assert(
    moves[0]?.[0] === "tab-2"
      && moves[0]?.[1] === "workspace-1"
      && moves[0]?.[2] === "workspace-2",
    "move receives tabId, fromWorkspaceId, and toWorkspaceId",
  );
  assert(creates.length === 1, `create called ${creates.length} times`);
  assert(
    creates[0]?.[0] === "workspace-1" && creates[0]?.[1] === "/repo/new",
    "create receives workspaceId and cwd",
  );
  assert(created === createdTabResult, "create promise result is honoured");
  assert(closes.length === 1, `close called ${closes.length} times`);
  assert(
    closes[0]?.[0] === "workspace-1" && closes[0]?.[1] === "tab-2",
    "close receives workspaceId and tabId",
  );
  assert(activations.length === 1, `activation called ${activations.length} times`);
  assert(
    activations[0]?.[0] === "workspace-1" && activations[0]?.[1] === "tab-2",
    "activation receives workspaceId and tabId",
  );
  assert(claudeSpawns.length === 1, `Claude spawn called ${claudeSpawns.length} times`);
  assert(
    claudeSpawns[0]?.[0] === "workspace-1"
      && claudeSpawns[0]?.[1] === "/repo/claude",
    "Claude spawn receives expected arguments",
  );
  assert(agentSpawns.length === 1, `agent spawn called ${agentSpawns.length} times`);
  assert(
    agentSpawns[0]?.[0] === "workspace-1"
      && agentSpawns[0]?.[1] === "codex"
      && agentSpawns[0]?.[2] === "/repo/codex"
      && agentSpawns[0]?.[3] === "gpt-5",
    "agent spawn receives expected arguments",
  );
});

test("watcher Tab mounts read-only bar and no composer input", async () => {
  const tabId = "watcher-tab";
  const state = muxStateFor({
    [tabId]: tabBase(tabId, {
      watcher: {
        charter: "Observe health.",
        policy: { tick_interval_secs: 120, nudge_cooldown_secs: 600, max_actions_per_tick: 3 },
      },
    }),
  });
  const { host, root } = await renderTabSessionChat(tabId, state);
  assert(host.querySelector('[data-testid="watcher-readonly-bar"]'), "read-only bar mounted");
  assert(!host.querySelector('[data-testid="chat-composer"]'), "composer absent");
  assert(!host.querySelector('[data-testid="chat-composer-shell"]'), "composer shell absent");
  assert(!host.querySelector("textarea"), "no composer textarea");
  await act(async () => root.unmount());
});

test("concierge keeps model management and routes the owner to the friend conversation", async () => {
  const { setAgentDescriptors } = await import("../../lib/agentDescriptorCache");
  const { __setTabModelApiForTest } = await import("../Sidebar/tabModelApi");
  const { isInputBlockedTab } = await import("../../lib/tabInputPolicy");
  const tabId = "opaque-role-tab";
  const friendship = "opaque-friendship";
  const tab = tabBase(tabId, { agent_type: "fixture", agent_session_model: "fast", pty_id: "own-pty",
    neighbor_authority: { uid: "opaque-user", friendship_id: friendship, root_tab_id: null } });
  setAgentDescriptors([{ schema_version:1, system_prompt_delivery:"external",settings_schema:[],notifications_schema:[],supports_lazy_skills:false,has_hooks:false,id: "fixture", display_name: "Fixture", transport: "pty", model_switch: "next_turn",
    available_models: [{ id: "fast", display_name: "Fast", reasoning_efforts: [] }, { id: "deep", display_name: "Deep", reasoning_efforts: [] }],
  } satisfies import("../../lib/types").ProviderDescriptor]);
  const switched: string[] = [];
  __setTabModelApiForTest({ switchModel: async (_tab, model) => {
    switched.push(model);
    return { mode_used: "next_turn", model_confirmation: "pending" };
  } });
  const fetchMock = mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({
    [friendship]: { friend_display_name: "Ada", tab_id: tabId },
  }), { headers: { "content-type": "application/json" } }));
  const opened: string[] = [];
  const onOpen = (event: Event) => opened.push((event as CustomEvent<{ panel: string }>).detail.panel);
  window.addEventListener("codeterm:open-panel", onOpen);
  const { host, root } = await renderTabSessionChat(tabId, muxStateFor({ [tabId]: tab }));
  try {
    assert(isInputBlockedTab(tab, { locked: false }), "concierge input policy blocks terminal keys and paste");
    assert(!host.querySelector('textarea, [contenteditable="true"], [aria-label="Message composer"]'), "no owner composer mounted");
    const picker = (await openChatStatus(host)).querySelector<HTMLButtonElement>('[aria-label^="Change model, currently"]');
    assert(picker && !picker.disabled, "model picker remains available");
    await act(async () => picker.click());
    const deep = document.querySelector<HTMLButtonElement>('[role="option"][aria-label="Deep"]');
    assert(deep, "picker exposes model choices");
    await act(async () => deep.click());
    const apply = [...document.querySelectorAll("button")].find(button => button.textContent === "Apply");
    assert(apply, "model selection can be applied");
    await act(async () => apply.click());
    assert(switched.length === 1 && switched[0] === "deep", "model change reaches its management API once");
    const hint = host.querySelector<HTMLAnchorElement>(`a[href="domios://neighbor/${friendship}"]`);
    assert(hint, "friend conversation link is available");
    await act(async () => hint.click());
    assert(opened.length === 1 && opened[0] === `neighbor:${friendship}`, "hint opens exactly the friend's chat");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    fetchMock.mock.restore();
    window.removeEventListener("codeterm:open-panel", onOpen);
    __setTabModelApiForTest(null);
    setAgentDescriptors([]);
  }
});

test("normal chat_backend Tab keeps composer and hides read-only bar", async () => {
  const tabId = "chat-tab";
  const state = muxStateFor({
    [tabId]: tabBase(tabId, { agent_type: "codex" }),
  });
  const { host, root } = await renderTabSessionChat(tabId, state);
  const chat = host.querySelector('[data-testid="tab-session-chat"]');
  const messages = host.querySelector('[data-testid="tab-session-chat-messages"]');
  const composer = host.querySelector('[data-testid="chat-composer"]');
  assert(chat?.getAttribute("role") === "region", "chat is an accessible region");
  assert(chat?.getAttribute("aria-label") === "Tab chat: chat-tab", "chat region is named");
  assert(messages?.getAttribute("role") === "log", "conversation is an accessible log");
  assert(messages?.getAttribute("aria-label") === "Conversation", "conversation log is named");
  assert(composer?.getAttribute("aria-label") === "Message composer", "composer is named");
  assert(composer?.getAttribute("data-tab-id") === tabId, "composer exposes stable Tab scope");
  assert(!host.querySelector('[data-testid="watcher-readonly-bar"]'), "read-only bar absent");
  const emptyState = host.querySelector('[data-testid="chat-empty-state"]');
  assert(emptyState?.getAttribute("aria-hidden") === "true", "decorative empty state stays out of accessibility output");
  assert(emptyState.textContent?.trim() === "", "empty chat avoids redundant copy");
  assert(emptyState.querySelector('.agent-icon'), "empty chat keeps the provider mark centered");
  await act(async () => root.unmount());
});

test("bound-session pending snapshot uses the shared loading door", async () => {
  const tabId = "recovering-tab";
  const state = muxStateFor({
    [tabId]: tabBase(tabId, { agent_session_id: "bound-session" }),
  });
  const { host, root } = await renderTabSessionChat(
    tabId,
    state,
    (args) => hostStartPending(args?.subscriptionId, `unbound:${tabId}`),
  );
  assert(host.querySelector('[data-testid="chat-setup-state"] [role="progressbar"]'), "snapshot loading uses the shared progress panel");
  assert(!host.querySelector('[data-chat-window-row]'), "unloaded rows cannot paint");
  assert(!host.querySelector('[data-testid="chat-recovering-state"]'), "duplicate recovery loader absent");
  assert(!host.querySelector('[data-testid="chat-empty-state"]'), "false empty state absent");
  assert(host.querySelector('[data-testid="chat-composer"]'), "chat remains interactive");
  await act(async () => root.unmount());
});

test("a host that names no transcript source is reported, and a reported chat is not busy", async () => {
  const tabId = "sourceless-tab";
  const state = muxStateFor({
    [tabId]: tabBase(tabId, { agent_session_id: "bound-session" }),
  });
  const { host, root } = await renderTabSessionChat(
    tabId,
    state,
    (args) => hostStartUnavailable(args?.subscriptionId, "no_source"),
  );
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  const chat = host.querySelector('[role="region"][aria-label="Tab chat: sourceless-tab"]');
  assert((await openChatStatus(host)).querySelector('[data-testid="chat-transcript-unavailable"]'), "a sourceless bound session is reported");
  assert(!host.querySelector('[data-testid="chat-setup-state"]'), "a reported chat never keeps the loader");
  // aria-busy silences the live region until it flips back; a wait that has
  // already ended in failure would silence it forever.
  assert(chat?.getAttribute("aria-busy") === "false", "a reported chat is not announced as busy");
  assert(host.querySelector('[data-testid="chat-composer"]'), "a reported chat remains interactive");
  await act(async () => root.unmount());
});

test("fresh unbound PTY launch failure exposes recovery", async () => {
  const tabId = "fresh-unbound-chat";
  const state = muxStateFor({
    [tabId]: tabBase(tabId, {
      backing: { kind: "pty" },
      agent_type: "codex",
      boot_stage: "spawn_failed",
      boot_failure_reason: "late stale failure",
      protected: true,
    }),
  });
  const { host, root } = await renderTabSessionChat(
    tabId,
    state,
    (args) => hostStartPending(args?.subscriptionId, `unbound:${tabId}`),
  );
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  const chat = host.querySelector('[role="region"][aria-label="Tab chat: fresh-unbound-chat"]');
  const composer = host.querySelector('[aria-label="Message composer"]');
  assert(chat?.getAttribute("aria-busy") === "false", "fresh unbound PTY authority is not announced as recovering");
  assert(!host.querySelector('[data-testid="chat-recovering-state"]'), "fresh chat has no recovery placeholder");
  assert(!host.querySelector('[data-testid="chat-empty-state"]'), "fresh chat has no empty-history placeholder");
  assert(composer && !composer.closest("[inert]"), "failed launch keeps the named composer usable");
  assert(composer.querySelector('textarea, [role="textbox"]'), "failed launch keeps its composer textbox");
  assert(!host.querySelector('[data-testid="chat-setup-state"]'), "an observed failure ends loading");
  assert((await openChatStatus(host)).querySelector('[role="alert"]'), "the shared failure is available through the announced status control");
  await act(async () => root.unmount());
});

test("a failed relaunch of a bound session keeps its transcript and composer", async () => {
  const tabId = "attached-stale-failure";
  const state = muxStateFor({
    [tabId]: tabBase(tabId, {
      agent_session_id: "bound-session",
      boot_stage: "spawn_failed",
      boot_failure_reason: "stale result",
      protected: true,
    }),
  });
  const { host, root } = await renderTabSessionChat(tabId, state);
  assert(host.querySelector('[role="log"][aria-label="Conversation"]'), "the conversation stays mounted");
  assert(host.querySelector('textarea, [role="textbox"]'), "the composer and its draft stay available");
  assert(!host.querySelector('[data-testid="chat-launch-failed"]'), "the failure never replaces the body");
  await act(async () => root.unmount());
});

test("an attached current session never shows a failure surface", async () => {
  const tabId = "attached-reattached";
  const state = muxStateFor({
    [tabId]: tabBase(tabId, {
      agent_session_id: "current-session",
      boot_stage: "pty_reattached",
      protected: true,
    }),
  });
  const { host, root } = await renderTabSessionChat(tabId, state);
  assert(host.querySelector('[data-testid="chat-composer"]'), "current attached chat remains usable");
  assert(!host.querySelector('[data-testid="chat-launch-failed"]'), "reattach clears any failure presentation");
  await act(async () => root.unmount());
});

test("the durable session rejects stale launch nonces and attaches to current authority", async () => {
  const tabId = "binding-epoch-tab";
  const state = muxStateFor({
    [tabId]: tabBase(tabId, {
      backing: { kind: "pty" },
      agent_session_id: "bound-session",
      session_binding_nonce: "current-epoch",
      boot_stage: "agent_launching",
      protected: true,
    }),
  });
  let bound = false;
  const currentRow = { id: "current-session-event", seq: 1, type: "assistant" as const, content: "attached", timestamp: "2" };
  const currentEpoch = "epoch:bound-session:current-epoch";
  const { host, root, emitChat } = await renderTabSessionChat(
    tabId,
    state,
    (args) => bound
      ? hostStartPage(args?.subscriptionId, hostPage([currentRow], { epoch: currentEpoch, revision: 1 }))
      : hostStartPending(args?.subscriptionId, `unbound:${tabId}:current-epoch`),
  );
  const composer = host.querySelector('[data-testid="chat-composer"]');
  assert(host.querySelector('[data-testid="chat-setup-state"]'), "pre-attach state remains neutral loading");

  await act(async () => {
    emitChat(hostChatEvent(tabId, hostChange(1, {
      epoch: "epoch:bound-session:previous-epoch",
      upserts: [{ id: "same-session-event", seq: 1, type: "assistant", content: "attached", timestamp: "1" }],
    })));
  });
  assert(host.querySelector('[data-testid="chat-setup-state"]'), "stale launch nonce cannot claim current authority");
  assert(!host.textContent?.includes("attached"), "stale launch nonce cannot alter the transcript");

  bound = true;
  await act(async () => {
    emitChat(hostChatEvent(tabId, hostChange(1, { epoch: currentEpoch, upserts: [currentRow] })));
  });
  assert(!host.querySelector('[data-testid="chat-launch-failed"]'), "current authority never exposes a failure surface");
  assert(host.textContent?.includes("attached"), "current-authority event updates the transcript");

  await act(async () => {
    emitChat(hostChatEvent(tabId, hostChange(2, {
      epoch: "epoch:foreign-session:current-epoch",
      upserts: [{ id: "foreign-event", seq: 2, type: "assistant", content: "foreign", timestamp: "3" }],
    })));
  });
  assert(host.querySelector('[data-testid="chat-composer"]') === composer, "attachment keeps the composer mounted");
  assert(!host.textContent?.includes("foreign"), "a different session cannot alter the transcript");
  await act(async () => root.unmount());
});

test("launch failure uses the shared failure surface without an automatic retry", async () => {
  const tabId = "generic-retry-tab";
  const state = muxStateFor({
    [tabId]: tabBase(tabId, {
      backing: { kind: "pty" },
      boot_stage: "spawn_failed",
      boot_failure_reason: "launch failed",
      protected: true,
    }),
  });
  const { host, root, commands } = await renderTabSessionChat(
    tabId,
    state,
    (args) => hostStartPending(args?.subscriptionId, `unbound:${tabId}`),
  );
  assert(!host.querySelector('[data-testid="chat-setup-state"]'), "boot failure ends the loader");
  assert(!host.querySelector('[data-testid="chat-launch-retry"]'), "inline retry is absent");
  assert((await openChatStatus(host)).querySelector('[data-testid="chat-launch-failed"]'), "shared failure card is present in status");
  assert(!commands.includes("restart_agent_tab"), "loading UI does not mutate agent lifecycle");
  await act(async () => root.unmount());
});

test("T7 awaiting-store keeps the ready composer identity, draft, and focus", async () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  try {
    const tabId = "pending-composer-tab";
    const state = muxStateFor({
      [tabId]: tabBase(tabId, {
        backing: { kind: "pty" }, agent_type: "lazy-fixture", agent_session_id: "bound-session",
        pty_id: "own-pty", session_binding_nonce: "own-nonce", boot_stage: "provider_ready",
      }),
    });
    const { host, root, commands, updateTab } = await renderTabSessionChat(
      tabId,
      state,
      (args) => hostStartPending(args?.subscriptionId, `unbound:${tabId}`),
    );
    const composer = host.querySelector('[data-testid="chat-composer"]') as HTMLTextAreaElement | null;
    assert(composer, "empty chat keeps its composer available");
    assert(!composer.closest("[inert]"), "startup keeps the pre-ready composer usable");
    composer.focus();
    assert(document.activeElement === composer, "pre-ready composer takes focus");
    await act(async () => updateTab({
      provisional_launch: { pty_id: "own-pty", binding_nonce: "own-nonce", reason: "opaque",
        awaiting_binding_ack: true, first_turn_input_ready: true, first_turn_payload_written: false },
    }));
    assert(!composer.closest("[inert]"), "composer remains usable while the snapshot loads");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(composer, "typing without reset");
      composer.dispatchEvent(new Event("input", { bubbles: true }));
      composer.setSelectionRange(7, 7);
      composer.focus();
    });
    assert(document.activeElement === composer, "ready composer took focus before the pending update");

    await act(async () => mock.timers.tick(1_100));

    const currentComposer = host.querySelector('[data-testid="chat-composer"]') as HTMLTextAreaElement | null;
    assert(currentComposer === composer, "pending empty chat did not remount the composer");
    assert(currentComposer.value === "typing without reset", "typed draft survived pending chat state");
    assert(currentComposer.selectionStart === 7, "caret position survived pending chat state");
    assert(document.activeElement === composer, "composer focus survived pending chat state");
    assert(commands.filter((command) => command === "chat_start").length === 1, "awaiting-store chat does not poll or remount");
    await act(async () => root.unmount());
  } finally {
    mock.timers.reset();
  }
});

test("snapshot failure shows a retryable failure instead of Connecting", async () => {
  const tabId = "failed-tab";
  const state = muxStateFor({
    [tabId]: tabBase(tabId, { agent_session_id: "bound-session" }),
  });
  const { host, root } = await renderTabSessionChat(tabId, state, () => {
    throw new Error("snapshot unavailable");
  });
  assert(!host.querySelector('[data-testid="chat-setup-state"]'), "failed attach releases the loader");
  const status = await openChatStatus(host);
  assert(status.querySelector('[data-testid="chat-recovery-error"]'), "failure is visible in status");
  assert(status.querySelector('[data-testid="chat-retry"]'), "Retry is available");
  assert(!host.querySelector('[data-testid="chat-empty-state"]'), "failure is not shown as empty");
  await act(async () => root.unmount());
});

test("Retry attaches after a mount failure without releasing a shared tailer", async () => {
  const tabId = "reattach-tab";
  const state = muxStateFor({
    [tabId]: tabBase(tabId, { agent_session_id: "bound-session" }),
  });
  let starts = 0;
  const { host, root, commands, startSubscriptions, stopSubscriptions } = await renderTabSessionChat(tabId, state, (args) => {
    starts += 1;
    if (starts === 1) throw new Error("snapshot unavailable");
    return hostStartPage(args?.subscriptionId, hostPage(
      [{ id: "history-1", seq: 1, type: "assistant", content: "restored history" }],
      { epoch: "epoch-reattach" },
    ));
  });
  assert(!host.querySelector('[data-testid="chat-setup-state"]'), "failed attach releases the loader");
  const status = await openChatStatus(host);
  const retry = status.querySelector<HTMLButtonElement>('[data-testid="chat-retry"]');
  assert(retry, "Retry is available");
  assert(stopSubscriptions.every((id) => startSubscriptions.includes(id)), "manual reconnect never releases another view lease");
  assert(commands.filter((command) => command === "chat_start").length === 1, "mount performs one attach attempt");
  await act(async () => retry.click());
  assert(starts === 2, "Retry requests one fresh snapshot");
  assert(host.querySelector('[data-testid="chat-message"]')?.textContent?.includes("restored history"), "Retry renders the transcript");
  assert(!status.querySelector('[data-testid="chat-retry"]'), "successful attachment clears failure");
  await act(async () => root.unmount());
});

function headerTabMenu(menuTab: import("../../lib/types").Tab): import("./TabTopBar").HeaderTabMenu {
  return {
    tab: menuTab,
    context: { status: null, descriptor: undefined, descriptors: [], activity: null, orchestrators: undefined },
  };
}

test("Tab header reconnect control requests a hook-owned reattach", async () => {
  const { createRequire } = await import("node:module");
  const require = createRequire(__filename);
  require.extensions[".css"] = () => {};
  const { __setInvokeForTest } = await import("../../lib/bridge");
  const { TabTopBar } = await import("./TabTopBar");
  const commands: string[] = [];
  let reattachEvents = 0;
  window.addEventListener("codeterm:chat-reattached", () => {
    reattachEvents += 1;
  });
  __setInvokeForTest((async (cmd: string) => {
    commands.push(cmd);
    if (cmd === "system_heartbeat_list") return [];
    return {};
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  }) as any);

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <MuxStateStoreContext.Provider value={headerStore()}>
        <MultiplexerActionsContext.Provider value={muxActions()}>
        <TabTopBar
          tabId="header-tab"
          cwd={null}
          showSwitch={false}
          tabMenu={headerTabMenu({ id: "header-tab", pty_id: null, tab_type: "Terminal", title: "Header", cwd: null, backing: { kind: "chat_backend", plugin_id: "fixture", session_id: "session" } })}
          isActive={true}
        />
      </MultiplexerActionsContext.Provider>
      </MuxStateStoreContext.Provider>,
    );
  });
  const trigger = host.querySelector('[data-testid="tab-actions-trigger"]') as HTMLButtonElement | null;
  assert(trigger, "compact tab actions control is visible");
  await act(async () => trigger.parentElement?.dispatchEvent(new window.Event("pointerdown", { bubbles: true })));
  const reconnect = document.querySelector('[data-testid="chat-reconnect"]') as HTMLButtonElement | null;
  assert(reconnect, "reconnect is available inside tab actions");
  await act(async () => reconnect.click());
  assert(!commands.includes("chat_stop"), "reconnect leaves shared tailer ownership to mounted views");
  assert(reattachEvents === 1, "reconnect asks the mounted chat hook to attach once");
  const shortcut = new window.KeyboardEvent("keydown", {
    code: "KeyR",
    key: "r",
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  await act(async () => window.dispatchEvent(shortcut));
  assert(shortcut.defaultPrevented, "Ctrl+R prevents a WebView reload");
  assert(!commands.includes("chat_stop"), "Ctrl+R reattaches without releasing shared tailer ownership");
  await act(async () => root.unmount());
  host.remove();
});

test("Tab actions restart the agent session and copy its ID", async () => {
  const { __setInvokeForTest } = await import("../../lib/bridge");
  const { TabTopBar } = await import("./TabTopBar");
  const commands: string[] = [];
  let copied = "";
  __setInvokeForTest((async (cmd: string) => {
    commands.push(cmd);
    if (cmd === "system_heartbeat_list") return [];
    return {};
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  }) as any);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (value: string) => { copied = value; } },
  });

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <MuxStateStoreContext.Provider value={headerStore()}>
        <MultiplexerActionsContext.Provider value={muxActions()}>
        <TabTopBar
          tabId="agent-tab"
          cwd={null}
          showSwitch={false}
          tabMenu={headerTabMenu({ id: "agent-tab", pty_id: "pty-agent", tab_type: "Terminal", title: "Agent", cwd: null, agent_type: "claude", agent_session_id: "session-123" })}
        />
      </MultiplexerActionsContext.Provider>
      </MuxStateStoreContext.Provider>,
    );
  });

  const trigger = host.querySelector('[data-testid="tab-actions-trigger"]') as HTMLButtonElement;
  assert(trigger.getAttribute("aria-haspopup") === "menu", "tab actions expose menu semantics");
  await act(async () => trigger.parentElement?.dispatchEvent(new window.Event("pointerdown", { bubbles: true })));
  const menu = document.querySelector('[data-testid="tab-actions-menu"]');
  assert(menu?.getAttribute("role") === "menu", "tab actions render an accessible menu");
  assert(menu.textContent?.includes("session-123"), "menu identifies the current session");
  const copy = menu.querySelector('[data-testid="tab-menu-copy-session-id"]') as HTMLButtonElement;
  assert(copy.getAttribute("aria-label") === "Copy session ID", "session ID has an accessible adjacent copy icon");
  assert(copy.textContent?.trim() === "", "copy control is icon-only beside the session ID");
  await act(async () => copy.click());
  assert(copied === "session-123", "copy action writes the current session ID");

  const restart = document.querySelector('[data-testid="tab-menu-restart-session"]') as HTMLButtonElement;
  await act(async () => restart.click());
  assert(commands.includes("restart_agent_tab"), "restart action uses the generic session-preserving restart");

  await act(async () => root.unmount());
  host.remove();
});

test("Tab header does not repeat the mobile top safe area", async () => {
  const { TabTopBar } = await import("./TabTopBar");
  const stylesheet = document.createElement("style");
  stylesheet.textContent = readFileSync(new URL("./tabTopBar.css", import.meta.url), "utf8");
  document.head.append(stylesheet);
  document.documentElement.style.setProperty("--ct-safe-top", "44px");
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <MuxStateStoreContext.Provider value={headerStore()}>
        <MultiplexerActionsContext.Provider value={muxActions()}>
        <TabTopBar
          tabId="mobile-header-tab"
          cwd={null}
          showSwitch={false}
        />
      </MultiplexerActionsContext.Provider>
      </MuxStateStoreContext.Provider>,
    );
  });
  const header = host.querySelector('[data-testid="tab-top-bar"]') as HTMLDivElement | null;
  assert(header, "Tab header renders");
  const style = window.getComputedStyle(header);
  const topPadding = Number.parseFloat(style.paddingTop);
  assert(!Number.isFinite(topPadding) || topPadding < 44, "titlebar safe-area space is not added a second time above the tab header");
  await act(async () => root.unmount());
  host.remove();
  stylesheet.remove();
  document.documentElement.style.removeProperty("--ct-safe-top");
});

test("a cached authority window paints before a revisit attach resolves", async () => {
  clearHostChatPictures();
  const tabId = "cached-revisit";
  const tab = tabBase(tabId, { agent_session_id: "held-session", session_binding_nonce: "held-nonce" });
  const row = { id: "held-row", seq: 1, type: "assistant" as const, content: "cached answer", timestamp: "1700000000000" };
  seedHostPicture(tabId, "held-session", "held-nonce", hostPage([row], { epoch: "epoch-held" }));
  let subId: unknown;
  let resolveAttach!: (value: unknown) => void;
  const attach = new Promise((resolve) => { resolveAttach = resolve; });
  const rendered = await renderTabSessionChat(tabId, muxStateFor({ [tabId]: tab }), (args) => { subId = args?.subscriptionId; return attach; });
  try {
    assert(rendered.commands.includes("chat_start"), "revisit attach started");
    assert(rendered.host.querySelector('[role="log"]')?.textContent?.includes(row.content), "held rows visible while attach is unresolved");
    await act(async () => { resolveAttach(hostStartPage(subId, hostPage([row], { epoch: "epoch-held" }))); });
    assert(rendered.host.querySelector('[role="log"]')?.textContent?.includes(row.content), "rows remain after reconciliation");
  } finally {
    await act(async () => { resolveAttach(hostStartPage(subId, hostPage([row], { epoch: "epoch-held" }))); rendered.root.unmount(); });
    rendered.host.remove();
    clearHostChatPictures();
  }
});

test("a held window from an older binding stays hidden during attach", async () => {
  clearHostChatPictures();
  const tabId = "rebound-revisit";
  const tab = tabBase(tabId, { agent_session_id: "held-session", session_binding_nonce: "new-nonce" });
  seedHostPicture(tabId, "held-session", "old-nonce", hostPage(
    [{ id: "stale-row", seq: 1, type: "assistant", content: "stale answer", timestamp: "1700000000000" }],
    { epoch: "epoch-old" },
  ));
  let subId: unknown;
  let resolveAttach!: (value: unknown) => void;
  const attach = new Promise((resolve) => { resolveAttach = resolve; });
  const rendered = await renderTabSessionChat(tabId, muxStateFor({ [tabId]: tab }), (args) => { subId = args?.subscriptionId; return attach; });
  try {
    assert(rendered.commands.includes("chat_start"), "new binding attach started");
    assert(!rendered.host.querySelector('[role="log"]')?.textContent?.includes("stale answer"), "old binding rows remain hidden");
  } finally {
    await act(async () => { resolveAttach(hostStartPage(subId, hostPage([], { epoch: "epoch-new" }))); rendered.root.unmount(); });
    rendered.host.remove();
    clearHostChatPictures();
  }
});

async function main() {
  // React DOM captures input-event support at import time, after the DOM must exist.
  ({ createRoot } = await import("react-dom/client"));
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`PASS ${name}`);
    } catch (error) {
      failed += 1;
      console.error(`FAIL ${name}`, error);
    }
  }
  if (failed > 0) throw new Error(`${failed} test(s) failed`);
  const { __setInvokeForTest, __setListenForTest } = await import("../../lib/bridge");
  __setInvokeForTest(null);
  __setListenForTest(null);
  clearHostChatPictures();
  setEventStreamId(null);
  await testWindow.happyDOM.abort();
  testWindow.close();
}

main().then(() => process.exit(0)).catch((error) => {
  console.error(error);
  process.exit(1);
});
