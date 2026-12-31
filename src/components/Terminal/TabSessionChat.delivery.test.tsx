import { act, Profiler } from "react";
import { proveStoppedChatOpening } from "./chatOpening.testSupport";
import { setupDeliveryDom } from "./deliveryDom.testSupport";
import { proveRelayReceiptHandoff, proveRowlessDeliveredHistory } from "./relayReceiptHandoff.testSupport";
import type { Root } from "react-dom/client";
import type { AgentRuntimeState } from "../../lib/agentRuntimeState";
import type { Tab, ProviderDescriptor } from "../../lib/types";
import { setAgentDescriptors } from "../../lib/agentDescriptorCache";
import {
  MultiplexerActionsContext,
  MuxStateStoreContext,
  type MultiplexerActionsContextType,
} from "../../store/multiplexer/context";
import { createMuxStateStore } from "../../store/multiplexer/selectorStore";
import type { ExtendedState } from "../../store/multiplexer/tree";
import { addChatSend, readChatSends, failChatSendRequest, setChatSendDraft,
  __setChatSendRepositoryForTest, ensureChatSendTabHydrated, chatSendTabHydrationState, forgetChatSendsInMemory,
  observeChatSendDismissal, observeDeliveryStatus } from "./chatSendStore";
import { encodeChatSend } from "./chatSendDurableModel";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";
import { reconcileTrackedChatMessages, sendTrackedChatMessage, type ChatSendStatus } from "./chatSendStatus";
import type { ComposerSendQueue } from "./composerQueueModel";
import { CHAT_TOOL_SHOW_DELAY_MS } from "./chatTranscriptActivity";
import { withChatToolClock } from "./chatTranscriptActivity.testSupport";
import { deliveryMarker, heldSendBeforeDegrade, openChatStatus, openDeliveryActions } from "./chatStatus.testSupport";
import { setEventStreamId } from "../../lib/eventStreamReady";
import { clearHostChatPictures } from "./hostChatPictures";
import { hostChange, hostChatEvent, hostPage, hostStartPage, hostStartUnavailable } from "./hostTranscript.testSupport";
import type { HostTranscriptRow } from "@codeterm/chat-core";

type TestFn = () => void | Promise<void>;
const tests: Array<[string, TestFn]> = [];
function test(name: string, fn: TestFn) {
  tests.push([name, fn]);
}
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function typeDraft(editor: HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(editor, value);
  editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
  editor.dispatchEvent(new Event("change", { bubbles: true }));
}
test("stopped history paints once through boot completion, owner replacement and restart", () => proveStoppedChatOpening(renderChat));
for (const sameId of [false, true]) for (const statusFirst of [false, true])
  test(`sixteen relays hand off once while folded (sameId=${sameId}, statusFirst=${statusFirst})`, () => proveRelayReceiptHandoff(renderChat, sameId, statusFirst));
for (const working of [false, true]) test(`rowless delivered outcomes remain inspectable without Retry (working=${working})`, () => proveRowlessDeliveredHistory(renderChat, working));

test("a local preparation failure exposes its retained reason under the original bubble", async () => {
  const tabId = "local-image-refusal";
  const { host, root } = await renderChat(tabId);
  try {
    await act(async () => {
      addChatSend(tabId, { id: "local-image", correlationId: "local-image", content: "inspect", sentAtMs: 1 });
      failChatSendRequest(tabId, "local-image", new Error("Image upload could not be read"));
    });
    const bubble = host.querySelector('[data-testid="user-bubble-row"]');
    assert(deliveryMarker(bubble)?.getAttribute("aria-label")?.includes("Image upload could not be read"), "local reason reaches the accessible marker");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

function tabState(tabId: string, runtimeState?: AgentRuntimeState, working = false): ExtendedState {
  const tab = {
    id: tabId,
    agent_runtime_state: runtimeState,
    ...(working ? { agent_state: { state: "working" } } : {}),
    pty_id: null,
    tab_type: "Terminal",
    title: "Delivery test",
    cwd: null,
    agent_session_id: "session-1",
    session_binding_nonce: "nonce-1",
    backing: { kind: "chat_backend", plugin_id: "lmstudio", session_id: "session-1" },
  } as Tab;
  return {
    workspaces: [],
    tabs: { [tabId]: tab },
    teams: [],
    active_workspace_id: null,
    focused_tab_id: tabId,
    notifications: [],
    tabStatuses: working ? { [tabId]: "Working" } : {},
    toasts: [],
    activeTabIds: {},
    generation: 1,
    pendingCloses: [],
  };
}

function muxActions(): MultiplexerActionsContextType {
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
  };
}

type ChatEventHandler = (event: { payload: unknown }) => void;

async function renderChat(tabId = "delivery-tab", runtimeState?: AgentRuntimeState, sessionIntent?: { title: string; goal: string }, chatError?: string,
  seed: { messages?: unknown[]; working?: boolean; statuses?: unknown[]; general?: boolean; pty?: boolean; queue?: ComposerSendQueue; authority?: Partial<Pick<Tab, "managed" | "neighbor_authority" | "agent_type" | "role" | "role_profile" | "agent_booting" | "context_epoch_archives">>; start?: (args: Record<string, unknown>) => unknown; onCommit?: (host: HTMLDivElement) => void } = {}): Promise<{
  host: HTMLDivElement;
  root: Root;
  dispatch: (event: string, payload: unknown) => void;
  calls: string[];
  setWorking: (working: boolean) => void;
  setManaged: (managed: Tab["managed"]) => void;
  setRuntime: (runtime: AgentRuntimeState) => void;
  setTabAccess: (patch: Partial<Tab>) => void;
}> {
  setAgentDescriptors([{ id: "lmstudio", available_models: [], agent_runtime: { goals: { actions: ["read"] } } }] as unknown as ProviderDescriptor[]);
  const { __setInvokeForTest, __setListenForTest } = await import("../../lib/bridge");
  const { createRoot } = await import("react-dom/client");
  const { TabSessionChat } = await import("./TabSessionChat");
  const calls: string[] = [];
  __setInvokeForTest((async (command: string, args?: Record<string, unknown>) => {
    calls.push(command);
    if (command === "agent_runtime_goal") return { supported: true, intent: sessionIntent, actions: [] };
    if (command === "agent_runtime_retry") return { state: "loaded", epoch: 3 };
    if (command === "chat_start") {
      if (seed.start) return seed.start(args ?? {});
      if (chatError) {
        if (chatError.includes("chat_backend_plugin_removed")) return hostStartUnavailable(args?.subscriptionId, "provider_removed", chatError);
        throw new Error(chatError);
      }
      const rows = (seed.messages ?? (sessionIntent ? [{ id: "intent", type: "custom", content: "", timestamp: "1", sessionIntent }] : [])) as HostTranscriptRow[];
      return hostStartPage(args?.subscriptionId, hostPage(rows, { epoch: `epoch-${tabId}`, startSeq: 1 }));
    }
    if (command === "chat_send_status") return seed.statuses ?? [];
    if (command === "chat_send_queue") return seed.queue;
    if (command === "delayed_send_list" || command === "system_heartbeat_list") return [];
    return {};
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  }) as any);
  const listeners = new Map<string, Set<ChatEventHandler>>();
  __setListenForTest(async <T,>(event: string, typedHandler: (e: { payload: T }) => void) => {
    const handler = typedHandler as unknown as ChatEventHandler;
    const set = listeners.get(event) ?? new Set<ChatEventHandler>();
    set.add(handler);
    listeners.set(event, set);
    return () => { set.delete(handler); };
  });

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  let state = tabState(tabId, runtimeState, seed.working);
  if (seed.authority) state.tabs[tabId] = { ...state.tabs[tabId], ...seed.authority };
  if (seed.pty) state.tabs[tabId] = { ...state.tabs[tabId], backing: { kind: "pty" } };
  if (seed.general) {
    state.tabs.general = { ...state.tabs[tabId], id: "general", protected: true };
    state.workspaces = [{ id: "general-workspace", protected: true, tabs: ["general"] }] as ExtendedState["workspaces"];
  }
  const store = createMuxStateStore(() => state);
  await act(async () => {
    const chat = <MuxStateStoreContext.Provider value={store}>
        <MultiplexerActionsContext.Provider value={muxActions()}>
          <TabSessionChat tabId={tabId} chatBackend={!seed.pty} isVisible />
        </MultiplexerActionsContext.Provider>
      </MuxStateStoreContext.Provider>;
    root.render(seed.onCommit ? <Profiler id="opening" onRender={() => seed.onCommit?.(host)}>{chat}</Profiler> : chat);
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  return {
    host,
    root,
    calls,
    setRuntime: runtime => {
      state = { ...state, tabs: { ...state.tabs, [tabId]: { ...state.tabs[tabId], agent_runtime_state: runtime } } };
      store.notify();
    },
    setWorking: working => {
      state = { ...state, tabs: { ...state.tabs, [tabId]: { ...state.tabs[tabId], agent_state: { state: working ? "working" : "idle" } } },
        tabStatuses: { ...state.tabStatuses, [tabId]: working ? "Working" : "Idle" } };
      store.notify();
    },
    setManaged: managed => {
      state = { ...state, tabs: { ...state.tabs, [tabId]: { ...state.tabs[tabId], managed } } };
      store.notify();
    },
    setTabAccess: patch => {
      state = { ...state, tabs: { ...state.tabs, [tabId]: { ...state.tabs[tabId], ...patch } } };
      store.notify();
    },
    dispatch: (event, payload) => {
      for (const handler of listeners.get(event) ?? []) handler({ payload });
    },
  };
}

test("composer feedback follows the durable queue and the written receipt until settlement", async () => {
  __setChatSendRepositoryForTest(new MemoryChatSendRepository());
  const tabId = "composer-feedback";
  const held: ChatSendStatus = { tab_id: tabId, send_id: "held-tx", state: "held", sequence: 1, ledger_id: "ledger",
    retained_from: 1, error: null, correlationId: "feedback-token", pending_reason: "held_active_turn" };
  const seed = {
    statuses: [held],
    queue: { items: [{ sendId: held.send_id, correlationId: held.correlationId!, version: 0, preview: "message" }],
      claimed: [], edits: [] } satisfies ComposerSendQueue as ComposerSendQueue,
  };
  const { host, root, dispatch, setManaged } = await renderChat(tabId, { state: "loaded", epoch: 3, last_turn_duration_ms: 12000 },
    undefined, undefined, seed);
  try {
    await act(async () => { await reconcileTrackedChatMessages(tabId); });
    // The live status sits in the composer toolbar, which remounts when management hands the composer back.
    const status = () => host.querySelector('[data-testid="agent-state"]')!;
    const surface = await openChatStatus(host);
    const append = () => surface.querySelector<HTMLButtonElement>('button[aria-label="Append to queued message 1"]');
    assert(append() && !append()!.disabled, "the durable queue supplies the edit control through status");
    assert(!status().textContent?.includes("Last turn"), "held input suppresses stale timing");
    await act(async () => setManaged({ manager_tab_id: "manager", manager_name: "Manager", manager_closed: false }));
    assert(!host.querySelector('[data-testid="chat-composer"]'), "management hides the composer");
    assert(append()?.disabled, "management preserves the held count and disables editing");
    await act(async () => setManaged(undefined));
    assert(surface.querySelectorAll('button[aria-label="Append to queued message 1"]').length === 1, "the restored composer shows one queue editor");
    seed.queue = { ...seed.queue, items: [], claimed: [held.send_id] };
    await act(async () => dispatch("chat-send-queue-changed", { tab_id: tabId }));
    assert(!status().textContent?.includes("Sending…"), "composer does not render a Sending row above the input");
    assert(!status().textContent?.includes("Last turn"), "claimed input suppresses stale timing");
    assert(!append(), "a claim removes the edit controls");
    seed.queue = { ...seed.queue, claimed: [] };
    seed.statuses = [{ ...held, state: "written", pending_reason: undefined }];
    await act(async () => dispatch("chat-send-status", seed.statuses[0]));
    assert(!status().textContent?.includes("Sending…"), "written input does not render a Sending row above the input");
    assert(!status().textContent?.includes("Last turn"), "written input keeps suppressing stale timing");
    seed.statuses = [{ ...held, state: "delivered", pending_reason: undefined }];
    await act(async () => dispatch("chat-send-status", seed.statuses[0]));
    assert(!status().textContent?.includes("Sending…"), "delivery settles the composer");
    assert(status().textContent?.includes("Last turn 12s"), "the confirmed last turn can return");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    __setChatSendRepositoryForTest(null);
  }
});

const activeManager = { manager_tab_id: "manager", manager_name: "Manager", manager_closed: false };
const conciergeAuthority = { uid: "neighbor", friendship_id: "friendship", root_tab_id: null };

for (const [kind, authority, editable] of [
  ["ordinary", {}, true],
  ["managed", { managed: activeManager }, false],
  ["released", { managed: { ...activeManager, manager_closed: true } }, true],
  ["concierge", { neighbor_authority: conciergeAuthority }, false],
] as const) {
  test(`queue count and edit authority on ${kind} tabs`, async () => {
    __setChatSendRepositoryForTest(new MemoryChatSendRepository());
    const tabId = `queue-authority-${kind}`;
    const { host, root } = await renderChat(tabId, { state: "loaded", epoch: 3 }, undefined, undefined, {
      authority,
      queue: { items: [{ sendId: "held", correlationId: "token", version: 0, preview: "message" }], claimed: [], edits: [] },
    });
    try {
      await act(async () => { await reconcileTrackedChatMessages(tabId); });
      const surface = await openChatStatus(host);
      assert((host.textContent + surface.textContent).includes("Queued · 1"), "the queue count stays available when live work owns the strip text");
      const dialog = surface.querySelector('[role="group"][aria-label="Queued messages"]');
      assert(dialog, "the queue remains inspectable through status");
      const append = dialog.querySelector<HTMLButtonElement>('button[aria-label="Append to queued message 1"]');
      const cancel = dialog.querySelector<HTMLButtonElement>('button[aria-label="Cancel queued message 1"]');
      assert(append && cancel, "the queue exposes both named actions");
      assert(append.disabled === !editable && cancel.disabled === !editable, "both queue actions retain the tab's edit authority");
    } finally {
      await act(async () => root.unmount());
      host.remove();
      __setChatSendRepositoryForTest(null);
    }
  });
}

for (const narrow of [false, true]) {
  test(`session goal is reachable in the composer (narrow: ${narrow})`, async () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = (query) => ({
      media: query, matches: narrow, onchange: null,
      addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => true,
    });
    const intent = { title: "fixture-title", goal: "fixture-goal" };
    const { host, root } = await renderChat("delivery-tab", undefined, intent);
    try {
      const surface = await openChatStatus(host);
      const composer = surface.querySelector('[data-testid="composer-context-header"]');
      const goal = composer?.querySelector<HTMLButtonElement>('button[aria-label="Session goal"]');
      assert(goal, "composer exposes the session goal control");
      assert(goal.closest('[role="group"][aria-label="Linked to this tab"]'), "goal shares the linked controls row");
      assert(!host.querySelector('[role="group"][aria-label="Session intent"]'), "chat has no intent strip");
      assert(!host.querySelector('[role="log"] [aria-label="Session goal"]'), "goal is outside the transcript");
      await act(async () => { goal.click(); });
      const details = surface.querySelector('[role="dialog"][aria-label="Session goal"]');
      assert(details?.textContent?.includes(intent.title) && details.textContent.includes(intent.goal), "opening the goal reveals both supplied values");
      await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape", bubbles: true })); });
      assert(!document.querySelector('[role="dialog"][aria-label="Session goal"]'), "Escape closes the containing status surface");
    } finally {
      await act(async () => { root.unmount(); });
      host.remove();
      window.matchMedia = originalMatchMedia;
    }
  });
}

test("removed plugin details are reachable from the composer status bubble", async () => {
  const error = JSON.stringify({ code: "chat_backend_plugin_removed", plugin_id: "fixture-plugin" });
  const { host, root } = await renderChat("delivery-tab", undefined, undefined, error);
  try {
    const surface = await openChatStatus(host);
    const composer = surface.querySelector('[data-testid="composer-context-header"]');
    const status = composer?.querySelector<HTMLButtonElement>('button[aria-label="Plugin removed"]');
    assert(status, "composer exposes the removed plugin status");
    assert(status.textContent === "", "plugin status trigger is icon-only");
    assert(surface.querySelectorAll('[aria-label="Plugin removed"]').length === 1, "there is one removed-plugin opener in status");
    await act(async () => { status.click(); });
    const details = document.querySelector('[role="dialog"][aria-label="Plugin removed"]');
    assert(details?.querySelector('[aria-label="Plugin removed"]'), "status opens the existing error notice with its details and actions");
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape", bubbles: true })); });
    assert(!document.querySelector('[role="dialog"][aria-label="Plugin removed"]'), "Escape dismisses plugin details");
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
  }
});

for (const touch of [false, true]) {
  for (const state of ["degraded", "unloaded", "loading"] as const) {
    test(`runtime ${state} uses the shared recovery surface (touch: ${touch})`, async () => {
      const originalMatchMedia = window.matchMedia;
      window.matchMedia = (query) => ({
        media: query, matches: touch && (query === "(pointer: coarse)" || query === "(hover: none)"), onchange: null,
        addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => true,
      });
      const tabId = `runtime-${state}-${touch}`;
      const { host, root, calls, dispatch } = await renderChat(tabId, { state, epoch: 2, reason: "opaque-overflow" });
      try {
        const surface = await openChatStatus(host);
        const card = surface.querySelector('[data-testid="runtime-chat-notice"]');
        assert(host.querySelector('textarea'), "composer remains available during runtime recovery");
        if (state === "loading") {
          assert(!card, "transient loading has no recovery card");
          await act(async () => dispatch("agent-runtime-state", {
            tab_id: tabId, session_binding_nonce: "nonce-1", state: { state: "loaded", epoch: 3 },
          }));
        } else {
          const recover = [...(card?.querySelectorAll("button") ?? [])].find(button => state === "degraded"
            ? button.getAttribute("aria-label") === "Restart the agent" : button.textContent === "Try again");
          assert(recover && !recover.disabled, "runtime recovery action is available");
          await act(async () => recover.click());
          const command = state === "degraded" ? "restart_agent_tab" : "agent_runtime_retry";
          assert(calls.filter(call => call === command).length === 1, "the offered action reaches its recovery route once");
          if (state === "degraded") await act(async () => dispatch("agent-runtime-state", {
            tab_id: tabId, session_binding_nonce: "nonce-1", state: { state: "loaded", epoch: 3 },
          }));
        }
        assert(!surface.querySelector('[data-testid="runtime-chat-notice"]'), "loaded runtime clears the recovery card");
        assert(host.querySelector('textarea'), "loaded runtime restores the shared composer");
      } finally {
        await act(async () => root.unmount()); host.remove();
        window.matchMedia = originalMatchMedia;
      }
    });
  }
}

test("mobile held and written sends retain one bubble beside runtime recovery", async () => {
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = (query) => ({
    media: query, matches: true, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => true,
  });
  const tabId = "mobile-held-send";
  const { __setInvokeForTest } = await import("../../lib/bridge");
  const { host, root, dispatch } = await renderChat(tabId, { state: "degraded", epoch: 2, reason: "opaque-fault" });
  try {
    await act(async () => addChatSend(tabId, { id: "mobile-send", correlationId: "mobile-send", content: "opaque-input", sentAtMs: Date.now() }));
    const bubble = () => host.querySelectorAll('[data-message-role="user"]');
    for (const [state, sequence] of [["held", 1], ["written", 2]] as const) {
      const status = {
        tab_id: tabId, send_id: "mobile-tx", correlationId: "mobile-send", state, sequence,
        ledger_id: "ledger", retained_from: 1, error: null,
      };
      __setInvokeForTest(async <T,>(command: string) => (command === "chat_send_status" ? [status] : []) as T);
      await act(async () => dispatch("chat-send-status", status));
      assert(bubble().length === 1, "mobile delivery updates one row");
      assert(bubble()[0]?.querySelector('[role="status"]'), "shared delivery model reaches the bubble");
      assert(![...(bubble()[0]?.querySelectorAll("button") ?? [])].some(button => button.textContent === "Retry"
        || button.textContent === "Edit and resend"), "held and written sends never offer replay");
      assert((await openChatStatus(host)).querySelector('[data-testid="runtime-chat-notice"]'), "runtime recovery remains available through status beside the log");
    }
  } finally {
    await act(async () => root.unmount()); host.remove();
    window.matchMedia = originalMatchMedia;
  }
});

test("mobile runtime sign-in uses the shared account card", async () => {
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = (query) => ({
    media: query, matches: true, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => true,
  });
  const { host, root } = await renderChat("mobile-login", {
    state: "unloaded", epoch: 2, auth: "signedOut", loginMethods: ["apiKey"], loginProviderName: "Fixture",
  });
  try {
    const card = host.querySelector('[role="group"][aria-label="Sign in to Fixture"]');
    assert(card, "provider account card is mounted");
    assert(host.querySelector('textarea'), "sign-in keeps composer available");
    await act(async () => Array.from(card.querySelectorAll("button")).find(button => button.textContent === "Other ways")!.click());
    const keyButton = Array.from(document.querySelectorAll('[role="dialog"][aria-label="Other ways"] button')).find(button => button.textContent?.includes("API key")) as HTMLButtonElement | undefined;
    assert(keyButton, "provider method is available");
    await act(async () => keyButton.click());
    assert(card.querySelector('input[type="password"][aria-label="API key"]'), "API key stays masked");
  } finally {
    await act(async () => root.unmount()); host.remove();
    window.matchMedia = originalMatchMedia;
  }
});

function assertNoDeliveryUi(host: ParentNode): void {
  const text = host.textContent ?? "";
  assert(!/sending…|submission confirmed|submission unconfirmed|delivery failed/i.test(text), "no delivery copy");
  assert(
    !Array.from(host.querySelectorAll("button")).some((button) => /retry/i.test(button.textContent ?? "")),
    "no delivery Retry action",
  );
  assert(!host.querySelector('[role="alert"]'), "no delivery alert");
}

test("Chat has no delivery status surface", async () => {
  const { host, root } = await renderChat();

  assertNoDeliveryUi(host);

  await act(async () => root.unmount());
  host.remove();
});

test("composer accepts a live send during hydration and keeps its newer local record", async () => {
  const tabId = "send-during-hydration";
  let finishHydration!: () => void;
  let finishPersistence!: () => void;
  const repository = new MemoryChatSendRepository();
  repository.hydrationGate = new Promise<void>((resolve) => { finishHydration = resolve; });
  repository.persistGate = new Promise<void>((resolve) => { finishPersistence = resolve; });
  repository.records.set(JSON.stringify([tabId, "live-send"]), encodeChatSend(tabId, {
    id: "live-send", correlationId: "live-send", content: "older persisted value", sentAtMs: 1,
  }));
  __setChatSendRepositoryForTest(repository);
  const { host, root } = await renderChat(tabId);
  try {
    const editor = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message composer"]');
    assert(editor, "composer stays available while the ledger is pending");
    assert(chatSendTabHydrationState(tabId) === "pending", "ledger remains explicitly pending");
    await act(async () => typeDraft(editor, "local edit during hydration"));
    assert(editor.value === "local edit during hydration", "typing updates immediately while persistence is pending");
    assert(host.querySelector('textarea[aria-label="Message composer"]') === editor, "input keeps the mounted composer node");
    await act(async () => addChatSend(tabId, {
      id: "live-send", correlationId: "live-send", content: "current live value", sentAtMs: 2,
    }));
    assert(host.textContent?.includes("current live value"), "live optimistic row renders during hydration");
    assert(editor.value === "local edit during hydration", `live row update keeps the local draft (${editor.value})`);
    const { __setInvokeForTest } = await import("../../lib/bridge");
    const status = {
      tab_id: tabId, send_id: "transaction-live", correlationId: "live-send", state: "written" as const,
      sequence: 1, ledger_id: "ledger", retained_from: 1, error: null,
    };
    let sendRequests = 0;
    __setInvokeForTest(async <T,>(command: string) => {
      if (command === "chat_send_text") { sendRequests++; return status as T; }
      if (command === "chat_send_status") return [status] as T;
      return [] as T;
    });
    await act(async () => {
      await sendTrackedChatMessage(tabId, "live-send", "current live value");
    });
    assert(sendRequests === 1, "send admission is not gated on persistence hydration");
    assert(host.querySelector('textarea[aria-label="Message composer"]') === editor, "send status keeps the composer mounted");
    assert(editor.value === "local edit during hydration", `send status keeps the local draft (${editor.value})`);
    await act(async () => {
      finishHydration();
      await ensureChatSendTabHydrated(tabId);
    });
    const live = readChatSends(tabId).find((send) => send.id === "live-send");
    assert(live?.content === "current live value", "late hydration does not replace the current live send");
    assert(live.status?.state === "written", "late hydration preserves the live delivery evidence");
    assert(chatSendTabHydrationState(tabId) === "ready", "successful hydration reaches ready");
    assert(host.querySelector('textarea[aria-label="Message composer"]') === editor, "hydration keeps the focused composer node");
    assert(editor.value === "local edit during hydration", `hydration preserves the current composer draft (${editor.value})`);
  } finally {
    finishHydration();
    finishPersistence();
    await act(async () => root.unmount());
    host.remove();
    __setChatSendRepositoryForTest(null);
  }
});
test("failed ledger hydration leaves the chat composer and send path usable", async () => {
  const tabId = "send-after-hydration-error";
  const repository = new MemoryChatSendRepository();
  repository.failHydration = true;
  __setChatSendRepositoryForTest(repository);
  const { host, root } = await renderChat(tabId);
  try {
    await act(async () => ensureChatSendTabHydrated(tabId));
    assert(chatSendTabHydrationState(tabId) === "error", "storage failure is exposed as an error state");
    const editor = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message composer"]');
    assert(editor, "storage failure does not remove the composer");
    await act(async () => typeDraft(editor, "draft after storage error"));
    await act(async () => addChatSend(tabId, {
      id: "still-live", correlationId: "still-live", content: "usable after error", sentAtMs: 3,
    }));
    assert(host.textContent?.includes("usable after error"), "current-session send row remains visible after storage error");
    assert(readChatSends(tabId).find((send) => send.id === "still-live")?.status == null,
      "storage failure does not invent a delivery result");
    const { __setInvokeForTest } = await import("../../lib/bridge");
    let sendRequests = 0;
    __setInvokeForTest(async <T,>(command: string) => {
      if (command === "chat_send_text") {
        sendRequests++;
        return { tab_id: tabId, send_id: "still-live", correlationId: "still-live", state: "written",
          sequence: 1, ledger_id: "ledger", retained_from: 1, error: null } as T;
      }
      return [] as T;
    });
    await act(async () => { await sendTrackedChatMessage(tabId, "still-live", "usable after error"); });
    assert(sendRequests === 1, "storage failure does not gate live send admission");
    assert(host.querySelector('textarea[aria-label="Message composer"]') === editor, "storage failure keeps the same composer node");
    assert(editor.value === "draft after storage error", `storage failure preserves the local draft (${editor.value})`);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    __setChatSendRepositoryForTest(null);
  }
});

test("three optimistic sends reconcile to ordered parts of one provider turn", async () => {
  const tabId = "merged-delivery-tab";
  const { host, root, dispatch } = await renderChat(tabId);
  const bodies = ["opaque-first", "opaque-second", "opaque-third"];
  const sentAtMs = Date.now();

  await act(async () => {
    bodies.forEach((content, index) => addChatSend(tabId, {
      id: `send-${index}`,
      content,
      sentAtMs: sentAtMs + index,
      correlationId: `send-${index}`,
    }));
  });
  await act(async () => {
    dispatch(`tab-chat-msg-${tabId}`, hostChatEvent(tabId, hostChange(2, {
      epoch: `epoch-${tabId}`,
      upserts: bodies.map((content, index) => ({ id: `send-${index}`, seq: index + 1, type: "user" as const, content, timestamp: String(sentAtMs + 100) })),
    })));
    await Promise.resolve();
    await Promise.resolve();
  });

  const bubbles = host.querySelectorAll('[data-testid="chat-message"][data-message-role="user"]');
  assert(bubbles.length === bodies.length, "merged turn renders each supplied part once");
  bodies.forEach((body, index) => {
    assert(bubbles[index]?.textContent?.includes(body), "ordered parts retain their supplied payload");
    assert(bubbles[index]?.getAttribute("data-message-id") === `send-${index}`, "committed parts retain their own send row identity");
  });

  await act(async () => root.unmount());
  host.remove();
});

test("runtime early user row keeps two image chips through source echo", async () => {
  const tabId = "runtime-image-delivery";
  const { host, root, dispatch } = await renderChat(tabId);
  const content = 'inspect <domios type="attachment" kind="image" path="/opaque/first.png" /> <domios type="attachment" kind="image" path="/opaque/second.png" />';
  const attachments = ["first", "second"].map(name => ({ id: name, mimeType: "image/png", path: `/opaque/${name}.png`, data: "AQID" }));
  const assertImages = () => {
    const bubbles = host.querySelectorAll('[data-testid="chat-message"][data-message-role="user"]');
    assert(bubbles.length === 1, "one user row retains both attachments");
    for (const name of ["first", "second"]) {
      assert(bubbles[0].querySelector(`[aria-label="Open image ${name}.png"]`), `${name} image remains accessible`);
    }
  };
  try {
    await act(async () => addChatSend(tabId, { id: "image-send", correlationId: "image-send", content, sentAtMs: Date.now() }));
    assertImages();
    let rev = 1;
    for (const runtimeSourceItemId of [undefined, "provider-image-row"]) {
      await act(async () => dispatch(`tab-chat-msg-${tabId}`, hostChatEvent(tabId, hostChange(++rev, {
        epoch: `epoch-${tabId}`,
        upserts: [{ id: "image-send", seq: 1, type: "user", content, attachments,
          runtimeSourceItemId, timestamp: String(Date.now()) }],
      }))));
      assertImages();
    }
  } finally {
    await act(async () => root.unmount()); host.remove();
  }
});

test("runtime image capability refusal is visible inside its retained bubble", async () => {
  const tabId = "runtime-image-refusal";
  const { host, root, dispatch } = await renderChat(tabId);
  try {
    await act(async () => addChatSend(tabId, { id: "refused-image", correlationId: "refused-image",
      content: 'inspect <domios type="attachment" kind="image" path="/opaque/image.png" />', sentAtMs: Date.now() }));
    const reason = "Provider refused: This ACP agent did not declare image support. Remove image attachments before sending.";
    await act(async () => dispatch("chat-send-status", { tab_id: tabId, send_id: "refused-image", correlationId: "refused-image",
      state: "failed", error: `tab_busy_refused: Tab ${tabId} refused delivery (nothing written): runtime_rejected_before_write: ${reason}`, sequence: 1, ledger_id: "ledger", retained_from: 1 }));
    const bubble = host.querySelector('[data-testid="chat-message"][data-message-role="user"]');
    assert(deliveryMarker(bubble)?.getAttribute("aria-label")?.includes(reason), "the refusal reason reaches the accessible marker");
    assert(bubble?.querySelector('[aria-label="Open image image.png"]'), "refused input retains its attachment chip");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

test("a written prompt the agent refused while busy says so without offering Retry", async () => {
  const tabId = "runtime-busy-refusal";
  const { host, root, dispatch } = await renderChat(tabId);
  try {
    await act(async () => addChatSend(tabId, { id: "busy-refused", correlationId: "busy-refused",
      content: "opaque-busy-message", sentAtMs: Date.now() }));
    const reason = "opaque-refusal-reason";
    await act(async () => dispatch("chat-send-status", { tab_id: tabId, send_id: "busy-refused", correlationId: "busy-refused",
      state: "submit_unconfirmed", error: `agent_refused_while_busy: ${reason}`, sequence: 1, ledger_id: "ledger", retained_from: 1 }));
    const bubble = host.querySelector('[data-testid="chat-message"][data-message-role="user"]');
    const status = deliveryMarker(bubble);
    assert(status?.getAttribute("aria-label")?.includes("Delivery unconfirmed"), "the refused written prompt stays unconfirmed");
    assert(status?.getAttribute("aria-label")?.includes(reason), "the refusal reason reaches the accessible status");
    assert(status?.textContent === "", "the refused send has no visible label");
    await openDeliveryActions(bubble!);
    assert(![...document.querySelectorAll('[role="menu"][aria-label="Message actions"] button')].some((button) => button.textContent === "Retry"),
      "written input never offers Retry");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

for (const pty of [true, false]) {
  test(`an own ${pty ? "queued" : "steered"} send keeps one row through delivery release and transcript handoff`, () => withChatToolClock(async (timers) => {
    const tabId = `turn-end-${pty}`;
    const at = Date.now();
    const record = (offset: number) => ({ kind: "jsonl" as const, incarnation: "own-file", record_start: offset, record_row: 0 });
    const tool = { id: "turn-tool", seq: 2, type: "tool_call" as const, content: "", toolId: "turn-tool", toolKind: "command" as const,
      sourceRecord: record(20),
      toolInput: { cmd: "opaque-command" }, toolStatus: "running" as const, toolStartedAtMs: at - 1000, timestamp: String(at - 1000) };
    const turn = [
      { id: "turn-prompt", seq: 1, type: "user" as const, content: "opaque-prompt", timestamp: String(at - 2000) },
      tool,
      { id: "turn-answer", seq: 3, type: "assistant" as const, content: "opaque-stream", sourceRecord: record(30), timestamp: String(pty ? at + 1 : at - 500) },
    ];
    const { host, root, dispatch, setWorking } = await renderChat(tabId, undefined, undefined, undefined, { messages: turn, working: true, pty });
    const { __setInvokeForTest } = await import("../../lib/bridge");
    const status = (state: "written" | "submit_unconfirmed" | "delivered", sequence: number) => ({
      tab_id: tabId, send_id: "turn-tx", correlationId: "turn-send", state, sequence,
      ledger_id: "ledger", retained_from: 1, error: null,
      ...(state === "delivered" ? { matched_row: { source: { source_session_id: "session-1", record: record(40) }, ordinal: 1 } } : {}),
    });
    let latest = status("written", 1);
    __setInvokeForTest(async <T,>(command: string) => (command === "chat_send_status" ? [latest] : []) as T);
    let revision = 1;
    const emit = (upserts: HostTranscriptRow[]) => dispatch(`tab-chat-msg-${tabId}`, hostChatEvent(tabId, hostChange(++revision, {
      epoch: `epoch-${tabId}`, upserts,
    })));
    try {
      await act(async () => addChatSend(tabId, { id: "turn-send", correlationId: "turn-send", content: "opaque-send", sentAtMs: at }));
      if (!pty) await act(async () => timers.tick(CHAT_TOOL_SHOW_DELAY_MS));
      const bubble = host.querySelector('[data-message-id="turn-send"]');
      const toolRow = host.querySelector('[data-chat-window-row="turn-tool"]');
      assert(bubble && toolRow, "send and running tool render");
      let expectedId = "turn-send";
      const stable = () => {
        assert(host.querySelector(`[data-message-id="${expectedId}"]`) === bubble, "the bubble node never unmounts");
        assert(host.querySelector('[data-chat-window-row="turn-tool"]') === toolRow, "the tool keeps its source row");
        assert(toolRow.compareDocumentPosition(bubble) & Node.DOCUMENT_POSITION_FOLLOWING, "the running and finished tool stay before the send");
        const answer = host.querySelector('[data-message-id="turn-answer"]');
        assert(answer, "the answer is rendered");
        assert(answer.compareDocumentPosition(bubble) & Node.DOCUMENT_POSITION_FOLLOWING,
          "delivery receipts preserve placement until the source echo owns its transcript slot");
      };
      stable();
      expectedId = "turn-tx";
      for (const [state, sequence] of [["written", 2], ["submit_unconfirmed", 3]] as const) {
        latest = status(state, sequence);
        await act(async () => dispatch("chat-send-status", latest));
        stable();
      }
      if (!pty) {
        latest = status("delivered", 4);
        await act(async () => dispatch("chat-send-status", latest));
        stable();
      }
      await act(async () => emit([{ ...turn[2], content: "opaque-stream\n".repeat(600) }]));
      stable();
      await act(async () => {
        emit([{ ...tool, toolStatus: "interrupted" as const, toolDurationMs: 7000 }]);
        setWorking(false);
      });
      stable();
      latest = status("delivered", 5);
      await act(async () => dispatch("chat-send-status", latest));
      stable();
      const position = () => [...host.querySelectorAll('[data-chat-window-row]')]
        .findIndex(row => row.contains(bubble));
      const handoffPositions = [position()];
      const echo: HostTranscriptRow = { id: "turn-tx", seq: 4, type: "user", content: "opaque-send", sourceRecord: record(40), timestamp: String(at + 2000),
        segments: [{ type: "text", text: "opaque-send" }] };
      await act(async () => emit([echo]));
      handoffPositions.push(position());
      assert(host.querySelector('[data-source-message-id="turn-tx"]') === bubble, "a segmented source echo takes over the same bubble node");
      assert(host.querySelectorAll('[data-source-message-id="turn-tx"]').length === 1, "handoff renders exactly one bubble");
      assert(host.querySelector('[data-chat-window-row="turn-tool"]') === toolRow, "source handoff keeps the finished tool row");
      const answer = host.querySelector('[data-message-id="turn-answer"]');
      assert(answer && answer.compareDocumentPosition(bubble) & Node.DOCUMENT_POSITION_FOLLOWING,
        "the committed source echo takes its transcript position after the answer");
      await act(async () => dispatch("chat-send-status", latest));
      handoffPositions.push(position());
      assert(handoffPositions.every(index => index === handoffPositions[0]), "delivery and echo keep the same transcript slot without flicker");
      assert(host.querySelector('[data-source-message-id="turn-tx"]') === bubble, "settled delivery keeps the original DOM node");
    } finally { await act(async () => root.unmount()); host.remove(); }
  }));
}

const degradedRuntime: AgentRuntimeState = { state: "degraded", epoch: 2, failureCode: "provider_refused",
  reason: "opaque deadline exceeded; runtime recovery required" };

const heldBubble = (host: ParentNode) => host.querySelector('[data-testid="chat-message"][data-message-id="held-tx"]');

test("a held send stays one Queued bubble across a degraded runtime and a reload", async () => {
  const tabId = "held-across-degrade";
  const repository = new MemoryChatSendRepository();
  await heldSendBeforeDegrade(tabId, repository);
  const first = await renderChat(tabId, { state: "loaded", epoch: 1 }, undefined, undefined, { messages: [{ id: "row", type: "assistant", content: "opaque" }] });
  try {
    await act(async () => {
      first.setRuntime(degradedRuntime);
      first.dispatch("agent-runtime-state", { tab_id: tabId, session_binding_nonce: "nonce-1", state: degradedRuntime });
    });
    assert(deliveryMarker(heldBubble(first.host))?.getAttribute("aria-label")?.includes("Queued"), "the degrade keeps the Queued bubble");
  } finally {
    await act(async () => first.root.unmount()); first.host.remove();
  }
  await act(async () => { forgetChatSendsInMemory(); });
  const reloaded = await renderChat(tabId, degradedRuntime, undefined, undefined, { messages: [{ id: "row", type: "assistant", content: "opaque" }] });
  try {
    await act(async () => { await ensureChatSendTabHydrated(tabId); });
    const bubbles = reloaded.host.querySelectorAll('[data-message-id="held-tx"]');
    assert(bubbles.length === 1, "the reload restores one bubble");
    const queued = deliveryMarker(bubbles[0] ?? null);
    assert(queued, "the reloaded bubble still says Queued");
    assert(queued.getAttribute("aria-label")?.endsWith("Queued for the agent"), "a failed runtime is not described as a running turn");
    const rows = Array.from(reloaded.host.querySelectorAll("[data-chat-window-row]"));
    assert(rows[rows.length - 1]?.contains(bubbles[0]), "the held send is still the tail row");
  } finally {
    await act(async () => reloaded.root.unmount()); reloaded.host.remove();
    __setChatSendRepositoryForTest(null);
  }
});

test("a message waiting for a large chat says so once, offers Stop, and stops saying so when the chat is open", async () => {
  const tabId = "held-while-opening";
  const repository = new MemoryChatSendRepository();
  const held = await heldSendBeforeDegrade(tabId, repository);
  const { host, root, dispatch } = await renderChat(tabId, { state: "loading", epoch: 2, openingLarge: true }, undefined, undefined, { statuses: [held] });
  const opening = () => Array.from(host.querySelectorAll('[role="status"]')).filter((line) => line.textContent?.includes("Opening a large chat"));
  try {
    assert(opening().length === 1 && heldBubble(host)?.contains(opening()[0]), "the line stands beside the waiting message");
    assert(host.querySelector('button[aria-label^="Stop"]'), "Stop is offered while the chat opens");
    await act(async () => dispatch("agent-runtime-state", { tab_id: tabId, session_binding_nonce: "nonce-1", state: { state: "loaded", epoch: 2 } }));
    assert(opening().length === 0, "the line leaves once the chat is open");
  } finally {
    await act(async () => root.unmount()); host.remove();
    __setChatSendRepositoryForTest(null);
  }
});

test("a never-written send settled by a degrade offers Retry across a reload and leaves when dismissed", async () => {
  const tabId = "failed-across-reload";
  const repository = new MemoryChatSendRepository();
  const held = await heldSendBeforeDegrade(tabId, repository);
  const settled = { ...held, state: "failed" as const, sequence: 2, pending_reason: undefined, error: "launch_degraded_before_write" };
  await act(async () => observeDeliveryStatus(settled));
  await act(async () => { forgetChatSendsInMemory(); });
  const { host, root } = await renderChat(tabId, degradedRuntime, undefined, undefined, { statuses: [settled] });
  try {
    await act(async () => { await ensureChatSendTabHydrated(tabId); });
    const bubble = heldBubble(host);
    assert(deliveryMarker(bubble)?.getAttribute("aria-label")?.includes("Not delivered: the agent did not start."), "the reloaded bubble explains the proven launch failure");
    await openDeliveryActions(bubble!);
    assert(document.querySelector('[role="menu"][aria-label="Message actions"]')?.textContent?.includes("Retry"), "never-written input offers Retry");
    await act(async () => observeChatSendDismissal(tabId, { send_id: "held-tx", send: { id: "held-send", correlationId: "held-send", content: "йо", sentAtMs: 1 } }));
    assert(!heldBubble(host), "dismissal is what removes it");
  } finally {
    await act(async () => root.unmount()); host.remove();
    __setChatSendRepositoryForTest(null);
  }
});

test("a chat that cannot attach keeps undelivered bubbles beside its error and hides the rest", async () => {
  const tabId = "held-without-attachment";
  const repository = new MemoryChatSendRepository();
  await heldSendBeforeDegrade(tabId, repository);
  const { host, root } = await renderChat(tabId, degradedRuntime, undefined, "opaque-attach-refusal");
  try {
    await act(async () => { await Promise.resolve(); });
    // The attach failure and the degraded runtime share one cause, so the dock shows one card for both.
    const cards = (await openChatStatus(host)).querySelectorAll('section');
    assert(cards.length === 1 && cards[0].getAttribute("role") === "alert", "the failure is shown once");
    const error = cards[0];
    const bubble = heldBubble(host);
    assert(deliveryMarker(bubble)?.getAttribute("aria-label")?.includes("Queued"), "the Queued bubble survives the failed attach");
    const log = host.querySelector('[role="log"]');
    assert(log?.contains(bubble) && !log.contains(error), "the bubble stays in the log and the error docks outside it, so neither covers the other");
    assert(document.body.contains(error), "the failure is reachable above the chat through status");
  } finally {
    await act(async () => root.unmount()); host.remove();
    __setChatSendRepositoryForTest(null);
  }
});

test("a held send from another window is at least counted", async () => {
  const tabId = "held-elsewhere";
  const repository = new MemoryChatSendRepository();
  __setChatSendRepositoryForTest(repository);
  await ensureChatSendTabHydrated(tabId);
  const { host, root } = await renderChat(tabId);
  let surface: Element = host;
  const notice = () => surface.querySelector('[data-testid="chat-unowned-held"]');
  try {
    assert(!notice(), "nothing is queued yet");
    const held = { tab_id: tabId, send_id: "other-tx", correlationId: "other-token", state: "held" as const, sequence: 1,
      ledger_id: "ledger", retained_from: 1, error: null };
    await act(async () => observeDeliveryStatus(held));
    surface = await openChatStatus(host);
    assert(notice()?.getAttribute("role") === "status", "the owner can see something is pending");
    await act(async () => observeDeliveryStatus({ ...held, state: "written", sequence: 2 }));
    assert(!notice(), "the notice ends with the hold");
  } finally {
    await act(async () => root.unmount()); host.remove();
    __setChatSendRepositoryForTest(null);
  }
});

test("one bubble follows event state and Retry reuses it", async () => {
  const tabId = "bubble-delivery-states";
  const { __setInvokeForTest } = await import("../../lib/bridge");
  const { host, root, dispatch } = await renderChat(tabId);
  const status = (state: "held" | "written" | "failed" | "delivered", sequence: number, send_id = "tx-one") => ({
    tab_id: tabId, send_id, state, sequence, ledger_id: "ledger", retained_from: 1,
    error: null, correlationId: readChatSends(tabId)[0]?.correlationId ?? "bubble-one",
  });
  let latest = status("held", 1);
  let requests = 0;
  __setInvokeForTest(async <T,>(command: string) => {
    if (command === "chat_send_status") return [latest] as T;
    if (command === "chat_send_text") { requests++; latest = status("written", 5, "tx-two"); return latest as T; }
    return [] as T;
  });
  try {
    await act(async () => addChatSend(tabId, { id: "bubble-one", correlationId: "bubble-one", content: "opaque-message", sentAtMs: Date.now() }));
    const bubble = () => host.querySelectorAll('[data-testid="chat-message"][data-message-role="user"]');
    assert(bubble().length === 1, "one optimistic row");
    const initialBubble = bubble()[0];
    assert(initialBubble?.querySelector('[role="status"]')?.getAttribute("aria-live") === "polite", "subtle accessible status");
    for (const [state, sequence] of [["held", 2], ["failed", 4]] as const) {
      latest = status(state, sequence);
      await act(async () => { dispatch("chat-send-status", latest); });
      assert(bubble().length === 1 && bubble()[0] === initialBubble, "state changes never add or remount a row");
    }
    await openDeliveryActions(bubble()[0]);
    const retry = Array.from(document.querySelectorAll("button")).find((button) => button.textContent === "Retry");
    assert(retry, "failed send offers Retry");
    await act(async () => { retry.click(); retry.click(); });
    assert(requests === 1, "Retry admits once");
    assert(readChatSends(tabId).length === 1, "Retry keeps one send record");
    assert(bubble()[0] === initialBubble && bubble()[0]?.getAttribute("data-message-id") === "tx-two", "Retry retains the bubble DOM node under its canonical send id");
    latest = status("delivered", 6, "tx-two");
    await act(async () => { dispatch("chat-send-status", latest); });
    assert(!Array.from(document.querySelectorAll('[role="menu"][aria-label="Message actions"] button')).some((button) => button.textContent === "Retry"), "delivery removes Retry");
    await act(async () => dispatch(`tab-chat-msg-${tabId}`, hostChatEvent(tabId, hostChange(2, {
      epoch: `epoch-${tabId}`,
      upserts: [{ id: "tx-two", seq: 1, type: "user", content: "opaque-message", timestamp: String(Date.now()) }],
    }))));
    assert(bubble().length === 1, "provider echo reconciles to one row");
  } finally {
    await act(async () => root.unmount()); host.remove();
  }
});

for (const reducedMotion of [false, true]) {
  test(`voice progress is wired inside its bubble (reduced motion: ${reducedMotion})`, async () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = (query) => ({
      media: query, matches: reducedMotion, onchange: null,
      addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
      dispatchEvent: () => true,
    });
    const tabId = `voice-progress-${reducedMotion}`;
    const { host, root } = await renderChat(tabId, undefined, undefined, undefined, { general: true });
    const { __setInvokeForTest } = await import("../../lib/bridge");
    const { prepareChatDelivery } = await import("./chatDeliveryPreparation");
    const sends: Array<{ tabId: string; text: string }> = [];
    let focused: unknown;
    const onFocus = (event: Event) => { focused = (event as CustomEvent).detail; };
    window.addEventListener("codeterm:focus-tab", onFocus);
    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "transcribe_voice_attachment") throw new Error("transcriber is unavailable");
      if (command === "chat_send_text") sends.push(args as { tabId: string; text: string });
      return [] as T;
    });
    try {
      await act(async () => {
        addChatSend(tabId, {
          id: "voice", correlationId: "voice", content: "opaque-placeholder", sentAtMs: Date.now(),
        });
        setChatSendDraft(tabId, "voice", {
          text: "", attachments: ["/voice.wav"], recordedVoiceAttachments: ["/voice.wav"],
          voiceTranscribing: true, capsules: {}, reply: null,
        });
      });
      const bubble = host.querySelector('[data-testid="chat-message"][data-message-id="voice"]')!;
      const progress = bubble.querySelector('[role="status"][aria-busy="true"]');
      assert(progress?.getAttribute("aria-label"), "progress has an accessible name");
      assert(progress?.getAttribute("data-motion") === (reducedMotion ? "reduced" : "animated"), "motion preference reaches progress");
      await act(async () => {
        await prepareChatDelivery(tabId, readChatSends(tabId).find(send => send.id === "voice")!, text => ({ kind: "expanded", text }))
          .then(() => { throw new Error("transcription should fail"); }, () => {});
      });
      assert(!bubble.querySelector('[aria-busy="true"]'), "failure removes progress from the same bubble");
      const marker = await openDeliveryActions(bubble);
      const menu = document.querySelector('[role="menu"][aria-label="Message actions"]')!;
      const buttons = [...menu.querySelectorAll("button")];
      assert(buttons.some(button => button.textContent === "Set up transcriber"), "transcription failure retains setup action");
      assert(menu.textContent?.includes("transcriber is unavailable"), "transcription reason remains available in the marker");
      assert([...menu.querySelectorAll('button')].some(button => button.textContent === "Retry"),
        "transcription failure retains a retry action");
      await act(async () => buttons.find(button => button.textContent === "Set up transcriber")!.click());
      if (marker.getAttribute("aria-expanded") === "true") await act(async () => marker.click());
      assert(sends.length === 1 && sends[0].tabId === "general" && sends[0].text.includes("transcriber"), "setup sends one request to General");
      assert((focused as { tabId: string; workspaceId: string })?.tabId === "general"
        && (focused as { workspaceId: string })?.workspaceId === "general-workspace", "setup brings General forward");
      assert(readChatSends(tabId).find(send => send.id === "voice")?.requestFailed, "setup leaves original failure unreplayed");
      await act(async () => failChatSendRequest(tabId, "voice", "Transport unavailable"));
      await openDeliveryActions(bubble);
      const transportControls = [...document.querySelectorAll('[role="menu"][aria-label="Message actions"] button')].map(button => button.textContent);
      assert(transportControls.includes("Retry") && transportControls.includes("Remove")
        && !transportControls.includes("Set up transcriber"), "ordinary voice send failures retain delivery recovery");
    } finally {
      await act(async () => root.unmount());
      host.remove();
      window.matchMedia = originalMatchMedia;
      window.removeEventListener("codeterm:focus-tab", onFocus);
      __setInvokeForTest(null);
    }
  });
}

test("hydrated tokenless input exposes recovery and stays removed after reload", async () => {
  const tabId = "hydrated-tokenless";
  const repository = new MemoryChatSendRepository();
  repository.records.set(JSON.stringify([tabId, "tokenless"]), encodeChatSend(tabId, {
    id: "tokenless", content: "opaque stored input", sentAtMs: Date.now(),
  }));
  __setChatSendRepositoryForTest(repository);
  const { host, root } = await renderChat(tabId);
  const { __setInvokeForTest } = await import("../../lib/bridge");
  let requests = 0;
  __setInvokeForTest(async <T,>() => { requests++; return [] as T; });
  try {
    await act(async () => { await ensureChatSendTabHydrated(tabId); });
    const bubble = host.querySelector('[data-message-id="tokenless"]');
    assert(bubble && deliveryMarker(bubble)?.getAttribute("aria-label")?.includes("Delivery unconfirmed"), "restored input has a reason");
    await openDeliveryActions(bubble);
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('[role="menu"][aria-label="Message actions"] button')];
    assert(buttons.some(button => button.textContent === "Edit and resend"), "restored input is editable");
    assert(!buttons.some(button => button.textContent === "Retry"), "restored input never offers replay");
    const remove = buttons.find(button => button.textContent === "Remove");
    assert(remove, "restored input is removable");
    await act(async () => remove.click());
    assert(!host.querySelector('[data-message-id="tokenless"]'), "local receipt removes the bubble");
    await act(async () => { forgetChatSendsInMemory(); await ensureChatSendTabHydrated(tabId); });
    assert(!host.querySelector('[data-message-id="tokenless"]'), "removal survives rehydration");
    assert(requests === 0, "local recovery sends no host request");
  } finally {
    __setInvokeForTest(null);
    await act(async () => root.unmount()); host.remove();
    __setChatSendRepositoryForTest(null);
  }
});

for (const state of ["failed", "submit_unconfirmed"] as const) test(`${state} image send with an early host row keeps its verdict and recovery`, async () => {
  const tabId = `${state}-image-identity`;
  const { host, root, dispatch } = await renderChat(tabId);
  const content = 'inspect <domios type="attachment" kind="image" path="/opaque/first.png" /> <domios type="attachment" kind="image" path="/opaque/second.png" />';
  try {
    await act(async () => addChatSend(tabId, { id: "image-send", correlationId: "image-send", content, sentAtMs: Date.now() }));
    await act(async () => dispatch(`tab-chat-msg-${tabId}`, hostChatEvent(tabId, hostChange(2, {
      epoch: `epoch-${tabId}`,
      upserts: [{ id: "image-tx", seq: 1, type: "user", content, timestamp: String(Date.now()),
        attachments: ["first", "second"].map(name => ({ id: name, mimeType: "image/png", path: `/opaque/${name}.png`, data: "AQID" })) }],
    }))));
    await act(async () => dispatch("chat-send-status", { tab_id: tabId, send_id: "image-tx", correlationId: "image-send",
      state, error: state === "submit_unconfirmed" ? "agent_may_have_read: opaque" : null, sequence: 1, ledger_id: "ledger", retained_from: 1 }));
    const bubbles = host.querySelectorAll('[data-testid="chat-message"][data-message-role="user"]');
    assert(bubbles.length === 1, "same identity stays one bubble after failure");
    const marker = deliveryMarker(bubbles[0]);
    const markerState = marker?.querySelector("svg[data-state]")?.getAttribute("data-state") ?? null;
    assert(markerState === (state === "failed" ? "failed" : "uncertain"),
      `publishing a host row never substitutes delivered for the ledger's failed or uncertain verdict (marker=${JSON.stringify(markerState)}, button=${JSON.stringify(marker?.getAttribute("data-state") ?? null)}, label=${JSON.stringify(marker?.getAttribute("aria-label") ?? null)})`);
    await openDeliveryActions(bubbles[0]);
    const controls = [...document.querySelectorAll('[role="menu"][aria-label="Message actions"] button')].map(button => button.textContent);
    if (state === "failed") assert(controls.includes("Retry") && controls.includes("Remove"), "failure offers both visible exits");
    else assert(!controls.includes("Retry") && controls.some(label => label?.startsWith("Edit and resend")) && controls.includes("Remove"),
      "uncertainty exposes explicit recovery without claiming safe Retry");
    assert(bubbles[0].querySelector('[aria-label="Open image first.png"]'), "first image remains");
    assert(bubbles[0].querySelector('[aria-label="Open image second.png"]'), "second image remains");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

test("Edit and resend restores text and images without sending and submits a fresh identity", async () => {
  const tabId = "edit-uncertain-images";
  const { host, root, dispatch } = await renderChat(tabId);
  const { __setInvokeForTest } = await import("../../lib/bridge");
  let requests = 0;
  let newToken: unknown;
  const content = 'inspect <domios type="attachment" kind="image" path="/opaque/first.png" /> <domios type="attachment" kind="image" path="/opaque/second.png" />';
  try {
    await act(async () => setAgentDescriptors([{ id: "lmstudio", attachments: { imagePaths: true, filePaths: true, inlineText: true },
      agent_runtime: { goals: { actions: ["read"] } } }] as unknown as ProviderDescriptor[]));
    await act(async () => addChatSend(tabId, { id: "original", correlationId: "original", content, sentAtMs: Date.now() }));
    await act(async () => dispatch("chat-send-status", { tab_id: tabId, send_id: "original-tx", correlationId: "original",
      state: "submit_unconfirmed", error: null, sequence: 1, ledger_id: "ledger", retained_from: 1 }));
    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "chat_send_text") {
        requests++;
        newToken = args?.clientToken;
        assert(String(args?.text).includes("first.png") && String(args?.text).includes("second.png"), "new payload retains both attachments");
        return { tab_id: tabId, send_id: "new-tx", correlationId: newToken, state: "written",
          error: null, sequence: 2, ledger_id: "ledger", retained_from: 1 } as T;
      }
      return [] as T;
    });
    await openDeliveryActions(host.querySelector('[data-message-id="original-tx"]')!);
    const edit = [...document.querySelectorAll("button")].find(button => button.textContent === "Edit and resend");
    assert(edit, "uncertain bubble exposes edit");
    assert(![...host.querySelectorAll("button")].some(button => button.textContent === "Retry"), "no replay control");
    await act(async () => edit.click());
    const editor = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message composer"]');
    assert(editor && editor.value.includes("inspect"), "text restored");
    assert(requests === 0, "editing performs no send");
    await act(async () => editor.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true })));
    assert(Number(requests) === 1, "ordinary submit writes once");
    assert(newToken !== "original" && typeof newToken === "string", "new send has its own token");
    assert(readChatSends(tabId).some(send => send.id === "original" && send.status?.state === "submit_unconfirmed"), "original never replays");
  } finally { __setInvokeForTest(null); await act(async () => root.unmount()); host.remove(); }
});
test("credential loss offers explicit in-chat sign-in while preserving the draft", async () => {
  const { __setInvokeForTest } = await import("../../lib/bridge");
  for (const delivery of ["direct", "late", "unrelated"]) {
    const tabId = `credential-${delivery}`;
    const lost = "tab_busy_refused: Tab fixture refused delivery (nothing written): runtime_auth_refused: access_sign_in: Sign in with the original subscription account.";
    const binding = { tabId, providerId: "lmstudio", account: "default", sessionId: "session-1", nonce: "nonce-1", epoch: 3 };
    const state: AgentRuntimeState = {
      state: "loaded", epoch: 3, auth: "signedIn", loginBinding: binding, preferredLoginMethod: { method: "browser", apiKey: false },
      authAuthority: { billingMode: "subscription", cliAuth: "authenticated", sdkAuth: "authorized",
        entitlement: "not_required", skipLogin: true, allowedForInference: true },
    };
    const { host, root, setTabAccess, dispatch } = await renderChat(tabId, state, undefined, undefined, {
      authority: { agent_type: "lmstudio", role: "Manager", role_profile: "general_agent" },
      messages: [{ id: "earlier-answer", type: "assistant", content: "Opaque earlier reply" }] });
    const draft = "opaque draft";
    let sendCount = 0;
    let loginCount = 0;
    let firstStart: string | undefined;
    let missing = true;
    let receipt: ChatSendStatus | undefined;
    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "chat_send_text") {
        sendCount++;
        if (delivery !== "late") throw new Error(delivery === "direct" ? lost : "runtime_auth_refused: Account access could not be verified.");
        receipt = { tab_id: tabId, send_id: "accepted-send", correlationId: String(args?.clientToken),
          state: "held", error: null, sequence: 2, ledger_id: "recheck-ledger", retained_from: 1 };
        return receipt as T;
      }
      if (command === "agent_runtime_login") {
        loginCount++;
        const request = args?.request as { action?: string; providerId?: string; binding?: unknown; startId?: string; replacesStartId?: string; ownerConfirmed?: boolean };
        assert(args?.tabId === tabId && request.action === (loginCount === 1 ? "recover_send_login" : "replace") && request.providerId === binding.providerId,
          "only explicit sign-in targets the current local tab and provider");
        assert(request.startId && (loginCount === 1 || request.ownerConfirmed && request.replacesStartId === firstStart && request.startId !== firstStart), "manual retry replaces only its failed attempt with a fresh start");
        if (loginCount === 1) firstStart = request.startId;
        assert(JSON.stringify(request.binding) === JSON.stringify(binding), "sign-in passes the complete current session binding");
        if (missing) throw new Error("Account sign-in did not finish.");
        dispatch("agent-runtime-state", { tab_id: tabId, session_binding_nonce: binding.nonce,
          state: { ...state, login: { loginId: "new-login", status: "completed" } } });
        return {} as T;
      }
      return [] as T;
    });
    try {
      const editor = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message composer"]');
      assert(editor, "composer is available with signed-in allowed state");
      await act(async () => typeDraft(editor, draft));
      await act(async () => editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true })));
      const actions = () => [...host.querySelectorAll("button")].filter(button => button.textContent === "Sign in");
      if (delivery === "late") {
        assert(receipt && !editor.value && host.querySelector('[data-testid="user-bubble-row"]'), "admission leaves an optimistic send above the empty composer");
        receipt = { ...receipt, state: "failed", sequence: 3, error: lost };
        await act(async () => dispatch("chat-send-status", receipt));
        assert(!host.querySelector('[data-testid="user-bubble-row"]') && host.textContent?.includes("Opaque earlier reply"), "late refusal removes the optimistic tail and leaves the earlier reply");
      }
      assert(sendCount === 1 && editor.value === draft, "zero-write refusal restores the original draft");
      assert(loginCount === 0, "credential loss never starts sign-in automatically");
      assert(actions().length === Number(delivery !== "unrelated"), `only credential loss offers one Sign in button (${delivery}: ${actions().length})`);
      assert(host.querySelectorAll('[data-testid="chat-sign-in"]').length === Number(delivery !== "unrelated"), "only credential loss mounts one sign-in card");
      assert(host.querySelector('textarea[aria-label="Message composer"]') === editor, "the restored draft stays in the original editor under the card");
      assert(Boolean(editor.closest("[inert]")) === (delivery !== "unrelated"), "only the sign-in card covers and disables the editor");
      if (delivery !== "unrelated") {
        await act(async () => setTabAccess({ locked: true }));
        assert(actions().length === 0, "locked input offers no sign-in");
        await act(async () => setTabAccess({ locked: false, remote_peer_id: "peer" }));
        assert(actions().length === 0, "a remote projection offers no direct sign-in");
        await act(async () => setTabAccess({ remote_peer_id: undefined }));
        await act(async () => actions()[0].click());
        const retry = [...host.querySelectorAll<HTMLButtonElement>("button")].filter(button => button.textContent === "Start again");
        assert(retry.length === 1 && !retry[0].disabled && host.textContent?.includes("We couldn't sign you in"), "failed sign-in leaves one actionable retry");
        missing = false;
        await act(async () => retry[0].click());
        assert(actions().length === 0 && Number(loginCount) === 2, "successful sign-in dismisses the refusal");
        if (receipt) await act(async () => dispatch("chat-send-status", receipt));
        assert(actions().length === 0, "a duplicate ledger failure cannot reopen the refusal");
        assert(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message composer"]')?.value === draft,
          "sign-in leaves the draft in the composer");
      }
      assert(Number(sendCount) === 1, "sign-in performs no send");
    } finally { __setInvokeForTest(null); await act(async () => root.unmount()); host.remove(); }
  }
});
async function main() {
  const window = setupDeliveryDom();
  try {
    for (const [name, fn] of tests) {
      try {
        await fn();
        console.log(`✓ ${name}`);
      } catch (error) {
        console.error(`✗ ${name}`);
        throw error;
      }
    }
  } finally {
    clearHostChatPictures();
    setEventStreamId(null);
    await window.happyDOM.abort();
  }
}

void main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);

