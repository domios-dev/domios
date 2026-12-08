// Measurement harness (opt-in): renders per streamed chunk, keystroke, app cycle and status tick, per tab and component.
// Run: DOMIOS_FANOUT_TABLE=<out.json> pnpm vitest run src/components/Terminal/chatStreamFanout.perf.test.tsx
import { writeFileSync } from "node:fs";
import { act, memo, useCallback, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { NormalizedChatMessage } from "@codeterm/chat-core";

const counter = await vi.hoisted(async () => {
  const { installFiberCommitCounter, tabScope } = await import("../../test/fiberCommitCounter");
  return installFiberCommitCounter(tabScope);
});

import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { setAgentDescriptors } from "../../lib/agentDescriptorCache";
import type { ProviderDescriptor, Tab, ThemeConfig } from "../../lib/types";
import type { ActiveAppInstance } from "../../lib/workspaceApps";
import { MuxStateStoreContext, MultiplexerActionsContext, type MultiplexerActionsContextType } from "../../store/multiplexer/context";
import { useMuxSelector } from "../../store/multiplexer/hooks";
import { createMuxStateStore } from "../../store/multiplexer/selectorStore";
import type { ExtendedState } from "../../store/multiplexer/tree";
import { installRegistrationLedger, ledgerGrowth } from "../../test/registrationLedger";
import { WorkspaceAppView } from "../Apps/WorkspaceAppView";
import { TabContent } from "./TabContent";
import { clearTranscriptWindows } from "./transcriptStore";

vi.mock("../../hooks/useAgentProviders", () => ({ useAgentProviders: () => ({ providers: [], loading: false, error: null }) }));
vi.mock("../../hooks/terminal/useXterm", () => ({ useXterm: () => ({
  termRef: useRef(null), fitAddonRef: useRef(null), searchAddonRef: useRef(null), termReady: false, bellFlash: false,
}) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const OUT = process.env.DOMIOS_FANOUT_TABLE;
const TABS = 5;
const CHUNKS = 40;
const KEYSTROKES = 20;
const APP_CYCLES = 10;
const HISTORY = 30;

const descriptor: ProviderDescriptor = {
  schema_version: 1, id: "fanout-fixture", display_name: "Fanout fixture", transport: "pty", system_prompt_delivery: "external",
  available_models: [], settings_schema: [], notifications_schema: [], supports_lazy_skills: false, has_hooks: false,
  supports_chat_ui: true, supports_prompt_answers: true,
};

function chatTab(id: string): Tab {
  return { id, title: id, tab_type: "Terminal", cwd: null, pty_id: `pty-${id}`, backing: { kind: "pty" },
    agent_type: descriptor.id, agent_session_id: `thread-${id}`, session_binding_nonce: `binding-${id}`, boot_stage: "agent_ready",
    agent_runtime_state: { state: "loaded", epoch: 1 }, agent_runtime_questions: [],
    agent_state: { state: "working", phase: "streaming", status_line: "Fixture working" } };
}

function history(tabId: string): NormalizedChatMessage[] {
  return Array.from({ length: HISTORY }, (_, index) => ({
    id: `${tabId}-h${index}`, type: index % 2 ? "assistant" : "user", content: `opaque history ${index}`,
    timestamp: String(1_700_000_000_000 + index * 1000), seq: index + 1,
  }));
}

const app: ActiveAppInstance = {
  app_id: "fanout-app", slug: null, workspace_id: "ws", title: "Fixture app", description: "", icon: "sparkles", saved: false,
  source: { kind: "dir", path: "/opaque/app" }, serve_url: "http://127.0.0.1:45123/index.html", frame_url: "http://127.0.0.1:45123/index.html", controller_tab_id: null,
  controller_tab_title: null, revision: 1, state: null, created_at: 1000,
};

interface Row { phase: string; component: string; perEvent: number; origin: number; props: string }

it.runIf(OUT)("streams five chat tabs, types and cycles a Workspace App while counting renders per event and component", async () => {
  // Streams reach only shown chats (hidden tabs catch up when shown), so five streaming chats are five shown surfaces.
  const tabIds = Array.from({ length: TABS }, (_, index) => `fan-${index}`);
  const [visible] = tabIds;
  const hidden = "fan-hidden";
  let state: ExtendedState = { workspaces: [], tabs: Object.fromEntries([...tabIds, hidden].map(id => [id, chatTab(id)])), teams: [],
    active_workspace_id: null, focused_tab_id: visible, notifications: [], tabStatuses: {}, toasts: [], activeTabIds: {},
    generation: 1, pendingCloses: [] };
  const store = createMuxStateStore(() => state);
  const listeners = new Map<string, Set<(event: { payload: unknown }) => void>>();
  __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
    if (["list_agent_providers", "cron_list", "list_shell_profiles", "chat_send_status", "delayed_send_list"].includes(command)) return [] as T;
    if (command === "chat_start") {
      const tabId = String(args?.tabId ?? args?.tab_id ?? "");
      const messages = history(tabId);
      return { messages, pending: false, text: "", start_offset: 0, offset: messages.length,
        source_session_id: `thread-${tabId}`, session_binding_nonce: `binding-${tabId}`, subscription_id: args?.subscriptionId } as T;
    }
    if (command === "plugin_manager_snapshot") return { plugins: [], channels: [], diff: [], marketplace: [] } as T;
    if (command === "plugin_tab_menu") return { items: [], receiverTargets: {} } as T;
    return {} as T;
  });
  __setListenForTest(async (name, handler) => {
    const handlers = listeners.get(name) ?? new Set();
    handlers.add(handler as (event: { payload: unknown }) => void);
    listeners.set(name, handlers);
    return () => { handlers.delete(handler as (event: { payload: unknown }) => void); };
  });
  let nextFrame = 0;
  const frames = new Map<number, FrameRequestCallback>();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.set(++nextFrame, callback); return nextFrame; });
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => { frames.delete(handle); });
  const frame = () => act(async () => {
    for (let round = 0; round < 3 && frames.size; round++) {
      const current = [...frames.values()]; frames.clear();
      for (const callback of current) callback(nextFrame);
    }
  });
  const streamed = new Map<string, string>();
  const chunk = (tabId: string) => act(async () => {
    const content = `${streamed.get(tabId) ?? "opaque"} token`;
    streamed.set(tabId, content);
    const payload = { tab_id: tabId, source_session_id: `thread-${tabId}`, session_binding_nonce: `binding-${tabId}`,
      messages: [{ id: `${tabId}-live`, type: "assistant", content, timestamp: "1700000100000", seq: HISTORY + 1 }] };
    expect(listeners.get(`tab-chat-msg-${tabId}`)?.size, `${tabId} listens`).toBeGreaterThan(0);
    for (const handler of listeners.get(`tab-chat-msg-${tabId}`) ?? []) handler({ payload });
  });
  setAgentDescriptors([descriptor], false);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const noop = () => {};
  const actions = new Proxy({}, { get: () => noop }) as MultiplexerActionsContextType;
  const theme = { name: "fixture", background: "#000", foreground: "#fff" } as ThemeConfig;
  const agentTabs = [{ id: visible, title: visible }];
  let setAppOpen!: (open: boolean) => void;
  // Mirrors WorkspaceTabLayer's MountedTabContent: memoized, selecting its own tab.
  const MountedTab = memo(function MountedTab({ tabId, shown }: { tabId: string; shown: boolean }) {
    const tab = useMuxSelector(useCallback((current: ExtendedState) => current.tabs[tabId], [tabId]));
    return <TabContent tab={tab} isVisible={shown} isFocused={tabId === visible} onFocusTab={noop} onPtySpawned={noop} theme={theme} />;
  });
  function Shell() {
    const [appOpen, setOpen] = useState(false);
    setAppOpen = setOpen;
    return <MuxStateStoreContext.Provider value={store}>
      <MultiplexerActionsContext.Provider value={actions}>
        {tabIds.map(id => <MountedTab key={id} tabId={id} shown />)}
        <MountedTab tabId={hidden} shown={false} />
        {appOpen && <WorkspaceAppView app={app} agentTabs={agentTabs} />}
      </MultiplexerActionsContext.Provider>
    </MuxStateStoreContext.Provider>;
  }
  const ledger = installRegistrationLedger();
  const table: Row[] = [];
  const registrations: Record<string, unknown> = {};
  const phase = async (name: string, events: number, step: (index: number) => Promise<void>) => {
    counter.reset();
    const live = ledger.live(); const created = ledger.created(); const byName = ledger.createdByName();
    for (let index = 0; index < events; index++) await step(index);
    const origins = counter.origins(); const changed = counter.changedProps();
    for (const [component, renders] of counter.counts()) table.push({ phase: name, component,
      perEvent: Math.round(renders / events * 100) / 100, origin: Math.round((origins.get(component) ?? 0) / events * 100) / 100,
      props: [...(changed.get(component) ?? [])].map(([prop, count]) => `${prop}:${count}`).join(" ") });
    registrations[name] = {
      createdPerEvent: Object.fromEntries([...ledger.created()].map(([kind, count]) => [kind, (count - (created.get(kind) ?? 0)) / events])),
      churnPerEvent: Object.fromEntries([...ledgerGrowth(byName, ledger.createdByName())].map(([name, count]) => [name, count / events])),
      liveGrowth: Object.fromEntries(ledgerGrowth(live, ledger.live())),
    };
  };
  const type = async (index: number) => {
    const editor = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message composer"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, `typed ${"x".repeat(index)}`);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  try {
    await act(async () => root.render(<Shell />));
    await frame();
    for (const tabId of tabIds) { await chunk(tabId); await frame(); }
    expect(host.textContent).toContain("opaque token");
    host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message composer"]')!.focus();

    await phase("visible tab chunk", CHUNKS, async () => { await chunk(visible); await frame(); });
    await phase("five-tab chunk round", CHUNKS, async () => { for (const tabId of tabIds) await chunk(tabId); await frame(); });
    await phase("composer keystroke", KEYSTROKES, async (index) => { await type(index); await frame(); });
    await phase("keystroke during five-tab round", KEYSTROKES, async (index) => {
      for (const tabId of tabIds) await chunk(tabId);
      await type(index + KEYSTROKES); await frame();
    });
    await phase("app mount+unmount", APP_CYCLES, async () => {
      await act(async () => setAppOpen(true)); await frame();
      await act(async () => setAppOpen(false)); await frame();
    });
    await phase("hidden tab status tick", CHUNKS, async (index) => {
      await act(async () => { state = { ...state, generation: state.generation + 1,
        tabs: { ...state.tabs, [hidden]: { ...state.tabs[hidden], agent_state: { state: "working", phase: "streaming", status_line: `tick ${index}` } } } };
      store.notify(); });
      await frame();
    });
    writeFileSync(OUT!, JSON.stringify({ registrations, table: table.sort((a, b) => a.phase.localeCompare(b.phase) || b.perEvent - a.perEvent) }, null, 1));
  } finally {
    ledger.restore();
    await act(async () => root.unmount()); host.remove();
    clearTranscriptWindows(); setAgentDescriptors([], false);
    __setInvokeForTest(null); __setListenForTest(null);
    vi.unstubAllGlobals();
  }
});
