import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { ProviderDescriptor, Tab, ThemeConfig } from "../../lib/types";
import type { UsePtyConnectionOptions } from "../../hooks/terminal/usePtyConnection";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { setAgentDescriptors } from "../../lib/agentDescriptorCache";
import { setClientTabUiMode } from "../../lib/clientTabUiMode";
import { MuxStateStoreContext, MultiplexerActionsContext, type MultiplexerActionsContextType } from "../../store/multiplexer/context";
import { createMuxStateStore } from "../../store/multiplexer/selectorStore";
import type { ExtendedState } from "../../store/multiplexer/tree";
import { TabContent } from "./TabContent";
import { TerminalTab } from "./TerminalTab";
import { FIRST_RUN_GA_TAB_MARKER } from "../AgentPicker/constants";
import { clearTranscriptWindows } from "./transcriptStore";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";
import { __setChatSendRepositoryForTest, readChatSends } from "./chatSendStore";

const lifecycle = vi.hoisted(() => ({ current: null as UsePtyConnectionOptions | null, readinessFailed: false }));
vi.mock("../../hooks/useAgentProviders", () => ({ useAgentProviders: () => ({ providers: [], loading: false, error: null }) }));
vi.mock("../../hooks/terminal", async importOriginal => ({
  ...await importOriginal<typeof import("../../hooks/terminal")>(),
  useXterm: () => ({ termRef: useRef(null), fitAddonRef: useRef(null), searchAddonRef: useRef(null), termReady: false, bellFlash: false }),
  usePtyConnection: (options: UsePtyConnectionOptions) => { lifecycle.current = options; return { writePty: () => {}, readinessFailed: lifecycle.readinessFailed, retryConnection: () => {} }; },
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function mount(chat: boolean, protectedTab = false, sessionId: string | null = null) {
  const tabId = `body-ready-${chat ? "chat" : "terminal"}-${protectedTab}-${sessionId ?? "fresh"}`;
  const descriptor: ProviderDescriptor = {
    schema_version: 1, id: "body-ready-fixture", display_name: "Fixture", transport: "pty", system_prompt_delivery: "external",
    available_models: [], settings_schema: [], notifications_schema: [], supports_lazy_skills: false, has_hooks: false,
    supports_chat_ui: chat, supports_prompt_answers: true,
  };
  let tab: Tab = { id: tabId, title: "Fixture", tab_type: "Terminal", cwd: null, pty_id: null, backing: { kind: "pty" },
    agent_type: descriptor.id, protected: protectedTab, agent_session_id: sessionId, session_binding_nonce: "own-nonce",
    frozen: true, agent_booting: false, slept_at_ms: null, boot_stage: "pty_starting" };
  let state: ExtendedState = { workspaces: [], tabs: { [tabId]: tab }, teams: [], active_workspace_id: null,
    focused_tab_id: tabId, notifications: [], tabStatuses: {}, toasts: [], activeTabIds: {}, generation: 1, pendingCloses: [] };
  const store = createMuxStateStore(() => state);
  const commands: string[] = [];
  __setChatSendRepositoryForTest(new MemoryChatSendRepository());
  __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
    commands.push(command);
    if (command === "chat_start") return { source_session_id: tab.agent_session_id, session_binding_nonce: tab.session_binding_nonce,
      subscription_id: args?.subscriptionId, pending: true, messages: [], text: "", offset: 0 } as T;
    if (["delayed_send_list", "system_heartbeat_list", "chat_send_status", "chat_send_dismissals", "chat_send_admissions", "list_agent_providers"].includes(command)) return [] as T;
    if (command === "plugin_manager_snapshot") return { plugins: [], channels: [], diff: [], marketplace: [] } as T;
    if (command === "plugin_tab_menu") return { items: [], receiverTargets: {} } as T;
    if (command === "chat_send_text") return { send_id: args?.clientToken, correlationId: args?.clientToken,
      tab_id: tabId, state: tab.agent_type ? "written" : "held", error: null, ledger_id: "fixture", sequence: 1, retained_from: 0 } as T;
    return {} as T;
  });
  __setListenForTest(async () => () => {});
  setAgentDescriptors([descriptor], false);
  setClientTabUiMode(tabId, chat ? "chat" : "terminal");
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const actions = new Proxy({}, { get: () => () => {} }) as MultiplexerActionsContextType;
  const view = () => <MuxStateStoreContext.Provider value={store}>
    <MultiplexerActionsContext.Provider value={actions}>
      <TabContent tab={tab} isVisible isFocused onFocusTab={() => {}} onPtySpawned={() => {}}
        theme={{ name: "fixture", background: "#000", foreground: "#fff" } as ThemeConfig} />
    </MultiplexerActionsContext.Provider>
  </MuxStateStoreContext.Provider>;
  await act(async () => root.render(view()));
  return { host, tabId, commands,
    async patch(patch: Partial<Tab>) {
      await act(async () => {
        tab = { ...tab, ...patch };
        state = { ...state, tabs: { [tabId]: tab }, generation: state.generation + 1 };
        store.notify(); root.render(view());
      });
    },
    async dispose() {
      await act(async () => root.unmount()); host.remove();
      __setInvokeForTest(null); __setListenForTest(null); __setChatSendRepositoryForTest(null);
      clearTranscriptWindows(); setAgentDescriptors([], false); lifecycle.current = null;
    },
  };
}

const readyLaunch = { pty_id: "own-pty", binding_nonce: "own-nonce", reason: "opaque",
  awaiting_binding_ack: true, first_turn_input_ready: true, first_turn_payload_written: false };
const enabledComposer = (host: HTMLElement) => [...host.querySelectorAll<HTMLTextAreaElement>('[data-testid="chat-composer"]')]
  .find(editor => !editor.disabled && !editor.closest('[inert], [aria-hidden="true"]'));

async function revealRestore(host: HTMLElement) {
  const presence = host.querySelector('[role="progressbar"]')!.closest('[data-phase]')!;
  const event = new Event("animationstart", { bubbles: true });
  Object.defineProperty(event, "animationName", { value: "ct-presence-enter" });
  await act(async () => { presence.dispatchEvent(event); });
}

it("opens the launch question terminal on one desktop click without a boot overlay", async () => {
  const fixture = await mount(true);
  try {
    await fixture.patch({ frozen: false, pty_id: "own-pty", boot_stage: "awaiting_owner_prompt",
      pending_prompt_kind: "provider", pending_prompt: { question: "Opaque owner decision", options: [
        { label: "Opaque decline", value: "decline" }, { label: "Opaque allow", value: "allow" },
      ] } });
    const open = [...fixture.host.querySelectorAll("button")].find(button => button.textContent === "Open terminal")!;
    expect(open).toBeDefined();
    await act(async () => { open.focus(); open.dispatchEvent(new Event("pointerdown", { bubbles: true })); open.click(); });
    expect(fixture.host.querySelector('[data-testid="terminal-fallback-header"]')).not.toBeNull();
    const close = fixture.host.querySelector<HTMLButtonElement>('[aria-label="Close terminal"]')!;
    expect(document.activeElement).toBe(close);
    await act(async () => { close.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true })); });
    expect(document.activeElement).toBe(close);
    expect(fixture.host.querySelector('[data-testid="terminal-loading-overlay"]')).toBeNull();
    await act(async () => { close.click(); });
    expect(document.activeElement).toBe(open);
    expect(fixture.host.querySelector('[data-testid="terminal-fallback-header"]')).toBeNull();
    expect(fixture.commands).not.toContain("write_pty_string");
  } finally { await fixture.dispose(); }
});

it("hands the visible restore surface to chat startup without a second loading surface", async () => {
  const fixture = await mount(true);
  try {
    expect(fixture.host.querySelectorAll('[role="progressbar"]')).toHaveLength(1);
    await revealRestore(fixture.host);
    await fixture.patch({ frozen: false, pty_id: "own-pty", boot_stage: "agent_launching", agent_booting: true });
    expect(fixture.host.querySelectorAll('[role="progressbar"]')).toHaveLength(1);
    expect(fixture.host.querySelectorAll('[role="alert"]')).toHaveLength(0);
  } finally { await fixture.dispose(); }
});

it.each([true, false])("removes the visible restore loader immediately on host launch failure with frozen=%s", async frozen => {
  const fixture = await mount(true);
  try {
    await revealRestore(fixture.host);
    await fixture.patch({ frozen, pty_id: "own-pty", boot_stage: "spawn_failed", agent_booting: false,
      boot_failure_reason: "SessionBindingNotObserved: launch readiness deadline elapsed" });
    expect(fixture.host.querySelectorAll('[role="progressbar"]')).toHaveLength(0);
    expect(fixture.host.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(fixture.host.textContent).not.toMatch(/taking longer|still pending|Starting terminal/i);
    expect(fixture.host.querySelector('button[aria-label="Open terminal"]')).not.toBeNull();
    expect(fixture.host.querySelector('button[aria-label="Restart the agent"]')).not.toBeNull();
  } finally { await fixture.dispose(); }
});

it.each([
  [false, null], [true, null], [false, "own-session"], [true, "own-session"],
] as const)("reveals the real first-turn composer for General=%s session=%s without fabricating a snapshot", async (general, session) => {
  const fixture = await mount(true, general, session);
  try {
    expect(enabledComposer(fixture.host)).toBeDefined();
    await fixture.patch({ frozen: false, pty_id: "own-pty", boot_stage: "provider_ready", provisional_launch: readyLaunch });
    const editor = enabledComposer(fixture.host);
    expect(editor).toBeDefined();
    const region = fixture.host.querySelector('[data-testid="tab-session-chat"]');
    expect(region?.getAttribute("data-snapshot-ready")).toBe("false");
    expect(region?.getAttribute("data-chat-ready")).toBe("true");
    const text = "opaque first local turn";
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, text);
      editor!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const send = fixture.host.querySelector<HTMLButtonElement>('[data-testid="composer-send-button"]')!;
    expect(send.disabled).toBe(false);
    await act(async () => send.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerType: "mouse" })));
    expect(fixture.commands.filter(command => command === "chat_send_text")).toHaveLength(1);
    expect(readChatSends(fixture.tabId).some(message => message.content === text)).toBe(true);
    await fixture.patch({ provisional_launch: { ...readyLaunch, first_turn_input_ready: false, first_turn_payload_written: true } });
    expect(enabledComposer(fixture.host)).toBeDefined();
    expect(fixture.host.querySelector('[data-testid="tab-session-chat"]')?.getAttribute("data-snapshot-ready")).toBe("false");
    expect([...fixture.host.querySelectorAll("[data-chat-window-row]")].filter(row => row.textContent?.includes(text))).toHaveLength(1);
  } finally { await fixture.dispose(); }
});

it("keeps the composer available during launch and failure while honoring the tab lock", async () => {
  const fixture = await mount(true);
  try {
    await fixture.patch({ frozen: false, pty_id: "own-pty", boot_stage: "provider_ready",
      provisional_launch: { ...readyLaunch, binding_nonce: "foreign-nonce" } });
    expect(enabledComposer(fixture.host)).toBeDefined();
    await fixture.patch({ locked: true, provisional_launch: readyLaunch });
    expect(enabledComposer(fixture.host)).toBeUndefined();
    await fixture.patch({ locked: false, boot_stage: "spawn_failed", boot_failure_reason: "opaque launch error" });
    expect(enabledComposer(fixture.host)).toBeDefined();
  } finally { await fixture.dispose(); }
});

it("keeps one held bubble and offers Restart after the provider returns to its shell", async () => {
  const fixture = await mount(true, false, "own-session");
  try {
    await fixture.patch({ frozen: false, pty_id: "own-pty", boot_stage: "shell_ready",
      agent_type: null, agent_session_id: null, session_binding_nonce: "shell-nonce",
      exited_chat_recipient: { provider_id: "body-ready-fixture", nonce: "own-nonce", session_id: "own-session" },
      prior_session_binding_nonces: [{ nonce: "own-nonce", session_id: "own-session" }] });
    const exited = fixture.host.querySelector('[data-testid="chat-agent-exited"]')!;
    expect(exited).not.toBeNull();
    expect(fixture.host.querySelector('[role="progressbar"]')).toBeNull();
    const editor = enabledComposer(fixture.host)!;
    const text = "opaque held across exit";
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, text);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const send = fixture.host.querySelector<HTMLButtonElement>('[data-testid="composer-send-button"]')!;
    expect(send.disabled).toBe(false);
    await act(async () => send.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerType: "mouse" })));
    expect(editor.value).toBe("");
    expect(readChatSends(fixture.tabId).filter(message => message.content === text).map(message => message.status?.state)).toEqual(["held"]);
    expect([...fixture.host.querySelectorAll("[data-chat-window-row]")].filter(row => row.textContent?.includes(text))).toHaveLength(1);
    await act(async () => exited.querySelector<HTMLButtonElement>('button[aria-label="Restart the agent"]')!.click());
    await fixture.patch({ boot_stage: "pty_starting", agent_booting: true, session_binding_nonce: "new-nonce", agent_type: "body-ready-fixture" });
    expect(fixture.commands.filter(command => command === "restart_agent_tab")).toHaveLength(1);
    expect(fixture.commands.filter(command => command === "chat_send_text")).toHaveLength(1);
    expect(enabledComposer(fixture.host)).toBeDefined();
  } finally { await fixture.dispose(); }
});

it("leaves a deliberately stopped tab with historical lineage in Terminal", async () => {
  const fixture = await mount(true, false, "own-session");
  try {
    await fixture.patch({ frozen: false, pty_id: null, boot_stage: "shell_ready",
      agent_type: null, agent_session_id: null, session_binding_nonce: null,
      prior_session_binding_nonces: [{ nonce: "own-nonce", session_id: "own-session" }] });
    expect(fixture.host.querySelector('[aria-label="Agent exited"]')).toBeNull();
    expect(enabledComposer(fixture.host)).toBeUndefined();
    expect(fixture.commands.filter(command => command === "wake_tab")).toHaveLength(1);
  } finally { await fixture.dispose(); }
});

it("reveals an empty real TerminalTab only after its current frame and connection acknowledgements", async () => {
  const fixture = await mount(false);
  try {
    await fixture.patch({ frozen: false, pty_id: "own-pty", boot_stage: "agent_ready" });
    const frame = fixture.host.querySelector<HTMLElement>('[data-testid="terminal-frame"]')!;
    expect(frame).not.toBeNull();
    const rows = document.createElement("div"); rows.className = "xterm-rows"; rows.textContent = "prior hidden text"; frame.append(rows);
    await act(async () => {});
    expect(frame.style.visibility).toBe("hidden");
    expect(frame.closest('[inert], [aria-hidden="true"]')).not.toBeNull();
    await act(async () => {
      lifecycle.current!.onConnectionStateChange?.(true);
      lifecycle.current!.onFrameReady?.("foreign-pty");
    });
    expect(frame.getAttribute("data-terminal-ready")).toBe("false");
    expect(frame.closest('[inert], [aria-hidden="true"]')).not.toBeNull();
    rows.textContent = "";
    await act(async () => lifecycle.current!.onFrameReady?.("own-pty"));
    expect(frame.getAttribute("data-terminal-ready")).toBe("true");
    expect(frame.closest('[inert], [aria-hidden="true"]')).toBeNull();
    expect(rows.textContent).toBe("");
  } finally { await fixture.dispose(); }
});

it("never renders PTY readiness alerts or Terminal starting on a chat_backend tab", async () => {
  const tabId = "chat-backend-no-pty-readiness";
  const tab: Tab = {
    id: tabId, title: "Main", tab_type: "Terminal", cwd: null, pty_id: null,
    backing: { kind: "chat_backend", plugin_id: "fixture-runtime", session_id: "" },
    agent_type: "fixture-runtime", protected: true, role_profile: "general_agent",
    boot_stage: "agent_launching", agent_booting: true,
  };
  const state: ExtendedState = {
    workspaces: [], tabs: { [tabId]: tab }, teams: [], active_workspace_id: null,
    focused_tab_id: tabId, notifications: [], tabStatuses: {}, toasts: [], activeTabIds: {}, generation: 1, pendingCloses: [],
  };
  const store = createMuxStateStore(() => state);
  const actions = new Proxy({}, { get: () => () => {} }) as MultiplexerActionsContextType;
  const commands: string[] = [];
  __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
    commands.push(command);
    if (command === "chat_start") return { source_session_id: null, session_binding_nonce: null, subscription_id: args?.subscriptionId, pending: true, messages: [], text: "", offset: 0 } as T;
    if (["delayed_send_list", "system_heartbeat_list", "chat_send_status", "chat_send_dismissals", "chat_send_admissions", "list_agent_providers"].includes(command)) return [] as T;
    if (command === "plugin_manager_snapshot") return { plugins: [], channels: [], diff: [], marketplace: [] } as T;
    return {} as T;
  });
  __setListenForTest(async () => () => {});
  setClientTabUiMode(tabId, "terminal");
  lifecycle.readinessFailed = true;
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(
      <MuxStateStoreContext.Provider value={store}>
        <MultiplexerActionsContext.Provider value={actions}>
          <TabContent tab={tab} isVisible isFocused onFocusTab={() => {}} onPtySpawned={() => {}}
            theme={{ name: "fixture", background: "#000", foreground: "#fff" } as ThemeConfig} />
        </MultiplexerActionsContext.Provider>
      </MuxStateStoreContext.Provider>,
    ));
    expect(host.querySelector('[data-testid="terminal-start-failure"]')).toBeNull();
    expect(host.querySelector('[data-testid="terminal-loading-overlay"]')).toBeNull();
    expect(host.textContent).not.toContain("Terminal output did not arrive");
    expect(host.textContent).not.toContain("Terminal starting");
    expect(host.textContent).not.toContain("Starting terminal");
    expect(commands).not.toContain("spawn_pty");

    await act(async () => root.render(
      <MuxStateStoreContext.Provider value={store}>
        <MultiplexerActionsContext.Provider value={actions}>
          <TerminalTab tabId={tabId} ptyId={null} isVisible isFocused
            theme={{ name: "fixture", background: "#000", foreground: "#fff" } as ThemeConfig} />
        </MultiplexerActionsContext.Provider>
      </MuxStateStoreContext.Provider>,
    ));
    expect(lifecycle.current?.ioEnabled).toBe(false);
    expect(lifecycle.current?.renderEnabled).toBe(false);
    expect(host.querySelector('[data-testid="terminal-start-failure"]')).toBeNull();
    expect(host.querySelector('[data-testid="terminal-loading-overlay"]')).toBeNull();
    expect(host.textContent).not.toContain("Terminal output did not arrive");
    expect(host.textContent).not.toContain("Terminal starting");
    expect(host.textContent).not.toContain("Starting terminal");
  } finally {
    lifecycle.readinessFailed = false;
    lifecycle.current = null;
    await act(async () => root.unmount());
    host.remove();
    __setInvokeForTest(null);
    __setListenForTest(null);
    clearTranscriptWindows();
  }
});

it("shows a remote peer's unchosen General as unfinished setup rather than a terminal", async () => {
  const fixture = await mount(false, true);
  try {
    await fixture.patch({ description: FIRST_RUN_GA_TAB_MARKER, remote_peer_id: "peer", remote_peer_name: "Box", pty_id: null, agent_type: null, frozen: false });
    expect(fixture.host.querySelector('[data-testid="remote-setup-pending"]')?.textContent).toContain("Box");
    expect(fixture.host.querySelector('[data-testid="terminal-tab"]')).toBeNull();
  } finally { await fixture.dispose(); }
});
