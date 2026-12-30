// Opt-in census of live listeners in a realistic shell: DOMIOS_LISTENER_CENSUS=<out.json> pnpm vitest run <this file>.
import { writeFileSync } from "node:fs";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { __setInvokeForTest, __setListenForTest } from "../lib/bridge";
import { setAgentDescriptors } from "../lib/agentDescriptorCache";
import type { AppConfig, ProviderDescriptor, Tab, ThemeConfig, Workspace } from "../lib/types";
import { MuxStateStoreContext, MultiplexerActionsContext, type MultiplexerActionsContextType } from "../store/multiplexer/context";
import { createMuxStateStore } from "../store/multiplexer/selectorStore";
import type { ExtendedState } from "../store/multiplexer/tree";
import {
  __resetWorkspaceAppsStoreForTest, __seedAllAppsForTest, __seedWorkspaceAppsForTest, workspaceAppsSelectionStore,
  type ActiveAppInstance,
} from "../lib/workspaceApps";
import { WorkspaceAppHostLayer } from "../components/Apps/WorkspaceAppHostLayer";
import { workspaceAppWindowStore } from "../components/Apps/workspaceAppWindowStore";
import { Sidebar } from "../components/Sidebar/Sidebar";
import { Titlebar } from "../components/Titlebar/Titlebar";
import { TabContent } from "../components/Terminal/TabContent";
import { clearHostChatPictures } from "../components/Terminal/hostChatPictures";
import { setEventStreamId } from "../lib/eventStreamReady";
import { hostPage, hostStartPage } from "../components/Terminal/hostTranscript.testSupport";
import { installRegistrationLedger, type RegistrationLedger } from "./registrationLedger";

vi.mock("../hooks/useAgentProviders", () => { const value = { providers: [], loading: false, error: null }; return { useAgentProviders: () => value }; });
vi.mock("../hooks/terminal/useXterm", async () => {
  const { useRef } = await import("react");
  return { useXterm: () => ({ termRef: useRef(null), fitAddonRef: useRef(null), searchAddonRef: useRef(null), termReady: false, bellFlash: false }) };
});
vi.mock("../components/Extensions/usePluginDocument", () => ({ usePluginDocument: () => ({ html: "<html></html>", error: null }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const OUT = process.env.DOMIOS_LISTENER_CENSUS;
const descriptor: ProviderDescriptor = {
  schema_version: 1, id: "census-fixture", display_name: "Census fixture", transport: "pty", system_prompt_delivery: "external",
  available_models: [], settings_schema: [], notifications_schema: [], supports_lazy_skills: false, has_hooks: false,
  supports_chat_ui: true, supports_prompt_answers: true,
};
const noop = () => {};
const actions = new Proxy({}, { get: () => noop }) as MultiplexerActionsContextType;
const theme = { name: "fixture", background: "#000", foreground: "#fff" } as ThemeConfig;
const config = { general_agent: { first_run_complete: true }, agent: {}, mesh: { enabled: false } } as unknown as AppConfig;
let rows = 200;
let ledger: RegistrationLedger;
const frames = new Map<number, FrameRequestCallback>();
let nextFrame = 0;

function agentTab(id: string): Tab {
  return { id, title: `Agent ${id}`, tab_type: "Terminal", cwd: null, pty_id: `pty-${id}`, backing: { kind: "pty" },
    agent_type: descriptor.id, agent_session_id: `thread-${id}`, session_binding_nonce: `binding-${id}`, boot_stage: "agent_ready",
    agent_runtime_state: { state: "loaded", epoch: 1 }, agent_runtime_questions: [],
    agent_state: { state: "idle", phase: "idle", status_line: "" } };
}

function app(): ActiveAppInstance {
  return { app_id: "census-app", slug: null, workspace_id: "ws-1", title: "Census app", description: "", icon: "layout", open_handles: [],
    saved: false, source: { kind: "dir", path: "/opaque/app" }, serve_url: "http://127.0.0.1:45123/index.html", frame_url: "http://127.0.0.1:45123/index.html",
    controller_tab_id: "tab-0", controller_tab_title: "Agent", revision: 1, state: null, created_at: 1000 };
}

async function settle() {
  await act(async () => {
    for (let round = 0; round < 3 && frames.size; round++) {
      const current = [...frames.values()]; frames.clear();
      for (const callback of current) callback(nextFrame);
    }
  });
}

interface ShellShape { sidebarTabs: number; mountedChats: number; rows: number; app: boolean }

/** Mounts titlebar, sidebar, `mountedChats` chat tabs (the first one shown) and optionally one docked app; returns live listeners. */
async function census(shape: ShellShape): Promise<Map<string, number>> {
  rows = shape.rows;
  const tabs = Array.from({ length: shape.sidebarTabs }, (_, index) => agentTab(`tab-${index}`));
  const workspace = { id: "ws-1", name: "Census", tabs: tabs.map(tab => tab.id), active_tab_id: tabs[0].id, cwd: "/census" } as Workspace;
  const state: ExtendedState = { workspaces: [workspace], tabs: Object.fromEntries(tabs.map(tab => [tab.id, tab])), teams: [],
    active_workspace_id: workspace.id, focused_tab_id: tabs[0].id, notifications: [], tabStatuses: {}, toasts: [],
    activeTabIds: { [workspace.id]: tabs[0].id }, generation: 1, pendingCloses: [] };
  __resetWorkspaceAppsStoreForTest();
  workspaceAppWindowStore.reset();
  if (shape.app) {
    __seedAllAppsForTest({ active: [app()], saved: [] });
    __seedWorkspaceAppsForTest("ws-1", { active: [app()], saved: [] });
  }
  const before = ledger.liveListeners();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<MuxStateStoreContext.Provider value={createMuxStateStore(() => state)}>
    <MultiplexerActionsContext.Provider value={actions}>
      <Titlebar theme={theme} showSidebarToggle onToggleSidebar={noop} />
      <Sidebar onCollapse={noop} config={config} />
      <WorkspaceAppHostLayer mainView="workspace" navigationReady workspaces={[workspace]} activeWorkspaceId="ws-1"
        tabs={state.tabs} onActivateWorkspace={noop} onClearOverlays={noop}>
        {tabs.slice(0, shape.mountedChats).map((tab, index) => <TabContent key={tab.id} tab={tab} isVisible={index === 0}
          isFocused={index === 0} onFocusTab={noop} onPtySpawned={noop} theme={theme} />)}
      </WorkspaceAppHostLayer>
    </MultiplexerActionsContext.Provider>
  </MuxStateStoreContext.Provider>));
  if (shape.app) await act(async () => workspaceAppsSelectionStore.openApp("ws-1", "census-app"));
  await settle();
  await settle();
  if (shape.app) expect(host.querySelector("iframe"), "the app is mounted").not.toBeNull();
  expect(host.querySelectorAll('[aria-label="Message composer"]').length, "the shown chat has a composer").toBeGreaterThan(0);
  const after = ledger.liveListeners();
  await act(async () => root.unmount());
  host.remove();
  clearHostChatPictures();
  const net = new Map<string, number>();
  for (const [key, count] of after) {
    const delta = count - (before.get(key) ?? 0);
    if (delta) net.set(key, delta);
  }
  return net;
}

const total = (map: Map<string, number>) => [...map.values()].reduce((sum, count) => sum + count, 0);
function delta(base: Map<string, number>, next: Map<string, number>) {
  const out: Record<string, number> = {};
  for (const key of new Set([...base.keys(), ...next.keys()])) {
    const change = (next.get(key) ?? 0) - (base.get(key) ?? 0);
    if (change) out[key] = change;
  }
  return Object.fromEntries(Object.entries(out).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])));
}
function top(map: Map<string, number>, part: (key: string) => string) {
  const out = new Map<string, number>();
  for (const [key, count] of map) out.set(part(key), (out.get(part(key)) ?? 0) + count);
  return Object.fromEntries([...out].sort((a, b) => b[1] - a[1]).slice(0, 25));
}

beforeAll(() => {
  ledger = installRegistrationLedger();
  vi.stubGlobal("__CODETERM_DEV__", false);
  vi.stubGlobal("__APP_VERSION__", "test");
  vi.stubGlobal("matchMedia", (media: string) => Object.assign(new EventTarget(), { media, matches: false, onchange: null }));
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.set(++nextFrame, callback); return nextFrame; });
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => { frames.delete(handle); });
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1440 });
  Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 900 });
  setAgentDescriptors([descriptor], false);
  setEventStreamId("fixture-stream");
  __setListenForTest(async () => () => {});
  __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
    if (command === "chat_start") {
      const tabId = String(args?.tabId ?? "");
      const messages = Array.from({ length: rows }, (_, row) => ({ id: `${tabId}-h${row}`, type: row % 2 ? "assistant" as const : "user" as const,
        content: row % 10 === 9 ? "opaque\n\n```sh\nopaque\n```" : `opaque ${row}`, timestamp: String(1_700_000_000_000 + row * 1000), seq: row + 1 }));
      return hostStartPage(args?.subscriptionId, hostPage(messages, { epoch: `epoch-${tabId}` })) as T;
    }
    if (command === "plugin_manager_snapshot") return { plugins: [], channels: [], diff: [], marketplace: [] } as T;
    if (command === "plugin_tab_menu") return { items: [], receiverTargets: {} } as T;
    if (command !== "get_config" && /^list_|_list$|_status$|_profiles$/.test(command)) return [] as T;
    return {} as T;
  });
});
afterAll(() => { ledger.restore(); vi.unstubAllGlobals(); clearHostChatPictures(); setEventStreamId(null); setAgentDescriptors([], false); __setInvokeForTest(null); __setListenForTest(null); });

it.runIf(OUT)("listener census: titlebar, 20-tab sidebar, one 200-row chat with composer, one docked app", async () => {
  // Warm-up: React registers its listeners on document.body once per page, on the first portal into it.
  await census({ sidebarTabs: 20, mountedChats: 1, rows: 200, app: true });
  const base = await census({ sidebarTabs: 20, mountedChats: 1, rows: 200, app: true });
  const plusSidebarTab = await census({ sidebarTabs: 21, mountedChats: 1, rows: 200, app: true });
  const plusMountedChat = await census({ sidebarTabs: 20, mountedChats: 2, rows: 200, app: true });
  const plusRows = await census({ sidebarTabs: 20, mountedChats: 1, rows: 300, app: true });
  const noApp = await census({ sidebarTabs: 20, mountedChats: 1, rows: 200, app: false });
  writeFileSync(OUT!, JSON.stringify({
    totals: { atRest: total(base), perSidebarTab: total(plusSidebarTab) - total(base), perMountedChat: total(plusMountedChat) - total(base),
      per100Rows: total(plusRows) - total(base), perAppMount: total(base) - total(noApp) },
    byCreator: top(base, key => key.split(" | ").slice(2).join(" | ")),
    byType: top(base, key => key.split(" | ")[0]),
    byTypeAndTarget: top(base, key => key.split(" | ").slice(0, 2).join(" on ")),
    perSidebarTab: delta(base, plusSidebarTab),
    perMountedChat: delta(base, plusMountedChat),
    per100Rows: delta(base, plusRows),
    perAppMount: delta(noApp, base),
    all: Object.fromEntries([...base].sort((a, b) => b[1] - a[1])),
  }, null, 1));
}, 120_000);
