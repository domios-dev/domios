import { writeFileSync } from "node:fs";
import { act, useLayoutEffect, useState, type ReactNode } from "react";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { createRoot } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { __setInvokeForTest, __setListenForTest } from "../lib/bridge";
import { setAgentDescriptors } from "../lib/agentDescriptorCache";
import type { ProviderDescriptor, Tab, ThemeConfig, Workspace } from "../lib/types";
import { MuxStateStoreContext, MultiplexerActionsContext, type MultiplexerActionsContextType } from "../store/multiplexer/context";
import { createMuxStateStore } from "../store/multiplexer/selectorStore";
import type { ExtendedState } from "../store/multiplexer/tree";
import {
  __resetWorkspaceAppsStoreForTest, __seedAllAppsForTest, __seedWorkspaceAppsForTest, workspaceAppsSelectionStore,
  type ActiveAppInstance,
} from "../lib/workspaceApps";
import { WorkspaceAppHostLayer } from "../components/Apps/WorkspaceAppHostLayer";
import { WorkspaceAppView } from "../components/Apps/WorkspaceAppView";
import { workspaceAppWindowStore } from "../components/Apps/workspaceAppWindowStore";
import {
  __setNativeAppWindowsAdapterForTest, DETACHED_APPS_STORAGE_KEY, MAX_REMEMBERED_DETACHED_APPS, readRememberedDetachedApps,
  type DetachedAppRedockEvent, type DetachedAppWindowInfo,
} from "../components/Apps/workspaceAppNativeWindows";
import { PluginView } from "../components/Extensions/PluginView";
import type { SidebarSelectedRow } from "../components/Sidebar/sidebarSelectedRow";
import { useSidebarSelectionCue } from "../components/Sidebar/useSidebarSelectionCue";
import type { EnrichedChatEntry } from "../components/Terminal/chatEnrichment";
import type { ChatTranscriptRowContext } from "../components/Terminal/ChatTranscriptRow";
import { MountedChatRows } from "../components/Terminal/MountedChatRows";
import { ChatTurnTailViewProvider } from "../components/Terminal/useChatTurnTail";
import { ChatStatusScope } from "../components/Terminal/ChatStatusScope";
import { ChatStatusStrip } from "../components/Terminal/ChatStatusStrip";
import { ChatBlockActivityProvider } from "../../packages/chat-ui/src/blocks/liveBinding";
import { TabContent } from "../components/Terminal/TabContent";
import { clearHostChatPictures } from "../components/Terminal/hostChatPictures";
import { setEventStreamId } from "../lib/eventStreamReady";
import { hostChange, hostChatEvent, hostPage, hostStartPage } from "../components/Terminal/hostTranscript.testSupport";
import { installRegistrationLedger, ledgerGrowth, type RegistrationLedger } from "./registrationLedger";

vi.mock("../hooks/useAgentProviders", () => ({ useAgentProviders: () => ({ providers: [], loading: false, error: null }) }));
vi.mock("../hooks/terminal/useXterm", async () => {
  const { useRef } = await import("react");
  return { useXterm: () => ({ termRef: useRef(null), fitAddonRef: useRef(null), searchAddonRef: useRef(null), termReady: false, bellFlash: false }) };
});
vi.mock("../components/Extensions/usePluginDocument", () => ({ usePluginDocument: () => ({ html: "<html></html>", error: null }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CYCLES = 200;
const WARMUP = 5;
const report: Record<string, unknown> = {};

let ledger: RegistrationLedger;
beforeAll(() => { ledger = installRegistrationLedger(); });
afterAll(() => {
  ledger.restore();
  if (process.env.DOMIOS_LEAK_REPORT) writeFileSync(process.env.DOMIOS_LEAK_REPORT, JSON.stringify(report, null, 1));
});

const frames = new Map<number, FrameRequestCallback>();
let nextFrame = 0;
let onFrameRequested: (() => void) | null = null;
beforeEach(() => {
  frames.clear();
  onFrameRequested = null;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback);
    onFrameRequested?.();
    return nextFrame;
  });
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => { frames.delete(handle); });
  __setListenForTest(async () => () => {});
  __setInvokeForTest(async () => ({ ok: true }) as never);
});
afterEach(() => {
  onFrameRequested = null;
  vi.unstubAllGlobals();
  __setInvokeForTest(null);
  __setListenForTest(null);
});

async function settle() {
  await act(async () => {
    for (let round = 0; round < 3 && frames.size; round++) {
      const current = [...frames.values()]; frames.clear();
      for (const callback of current) callback(nextFrame);
    }
  });
}

/** Waits for any duty-cycle cooldown timer in frameNotifications to fire its follow-up rAF, then flushes it. */
async function settlePacedFrames() {
  while (true) {
    await settle();
    const hasCooldown = [...ledger.live().keys()].some((key) =>
      key.startsWith("timeout @ src/components/Terminal/frameNotifications.ts:"));
    if (!hasCooldown) return;
    await new Promise<void>((resolve) => {
      onFrameRequested = () => {
        onFrameRequested = null;
        resolve();
      };
    });
  }
}

/** Runs `cycle` WARMUP times, then CYCLES times, and returns what stayed live per cycle. */
async function measure(name: string, cycle: (index: number) => Promise<void>, extra?: () => Record<string, number>, warmup = WARMUP) {
  for (let index = 0; index < warmup; index++) await cycle(index);
  const before = ledger.live();
  const createdBefore = ledger.created();
  const extraBefore = extra?.();
  for (let index = warmup; index < warmup + CYCLES; index++) await cycle(index);
  const growth = ledgerGrowth(before, ledger.live());
  const extraAfter = extra?.();
  report[name] = {
    cycles: CYCLES,
    createdPerCycle: Object.fromEntries([...ledger.created()].map(([kind, count]) => [kind, (count - (createdBefore.get(kind) ?? 0)) / CYCLES])),
    leakedPerCycle: Object.fromEntries([...growth].map(([key, count]) => [key, count / CYCLES])),
    ...(extraBefore ? { storeBefore: extraBefore, storeAfter: extraAfter } : {}),
  };
  return { growth, extraBefore, extraAfter };
}

function app(id: string): ActiveAppInstance {
  return {
    app_id: id, slug: null, workspace_id: "ws-1", title: `Fixture ${id}`, description: "", icon: "layout", open_handles: [],
    saved: false, source: { kind: "dir", path: "/opaque/app" }, serve_url: "http://127.0.0.1:45123/index.html", frame_url: "http://127.0.0.1:45123/index.html",
    controller_tab_id: "tab-1", controller_tab_title: "Fixture", revision: 1, state: null, created_at: 1000,
  };
}

/** A same-origin-free frame window so the bridge's postMessage traffic stays inside the test. */
function attachFrameWindow(iframe: HTMLIFrameElement) {
  const frameWindow = { postMessage: () => {} } as unknown as Window;
  Object.defineProperty(iframe, "contentWindow", { configurable: true, value: frameWindow });
  iframe.dispatchEvent(new Event("load"));
  window.dispatchEvent(new MessageEvent("message", {
    source: frameWindow as never, origin: "http://127.0.0.1:45123",
    data: { protocol: "domios.app/1", type: "domios:state", state: { opaque: true } },
  }));
}

function windowStoreSize(): Record<string, number> {
  const state = workspaceAppWindowStore.get();
  const zoneOrders = (zones: Record<string, unknown>) => Object.values(zones)
    .reduce<number>((sum, zone) => sum + ((zone as { order?: unknown[] }).order?.length ?? 0), 0);
  return {
    entries: Object.keys(state.entries).length,
    dockedSurfaces: zoneOrders(state.zones as never),
    zonesByWorkspace: Object.values(state.zonesByWorkspace).reduce((sum, zones) => sum + zoneOrders(zones as never), 0),
    detachedBounds: Object.keys(state.detachedBounds).length,
    memoryIdentities: Object.keys(state.memory?.identities ?? {}).length,
    memoryRecords: Object.values(state.memory?.records ?? {}).reduce((sum, records) => sum + Object.keys(records).length, 0),
  };
}

function mountPoint() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  return {
    host,
    render: (node: ReactNode) => act(async () => root.render(node)),
    unmount: async () => { await act(async () => root.unmount()); host.remove(); },
  };
}

describe("Workspace App surfaces release everything they register per open/close cycle", () => {
  beforeEach(() => {
    __resetWorkspaceAppsStoreForTest();
    workspaceAppWindowStore.reset();
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1280 });
    Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 800 });
  });
  afterEach(() => { __resetWorkspaceAppsStoreForTest(); workspaceAppWindowStore.reset(); });

  it("host layer: open, load, float, dock and close a distinct app per cycle", async () => {
    const mount = mountPoint();
    const workspace = { id: "ws-1", name: "Fixture", tabs: ["tab-1"] } as unknown as Workspace;
    const tabs = { "tab-1": { id: "tab-1", title: "Fixture", agent_type: "claude" } as unknown as Tab };
    const noop = () => {};
    await mount.render(<WorkspaceAppHostLayer mainView="workspace" navigationReady workspaces={[workspace]} activeWorkspaceId="ws-1"
      tabs={tabs} onActivateWorkspace={noop} onClearOverlays={noop}><div /></WorkspaceAppHostLayer>);
    const cycle = async (index: number) => {
      const current = app(`app-${index}`);
      await act(async () => {
        __seedAllAppsForTest({ active: [current], saved: [] });
        __seedWorkspaceAppsForTest("ws-1", { active: [current], saved: [] });
        workspaceAppsSelectionStore.openApp("ws-1", current.app_id);
      });
      await settle();
      const iframe = mount.host.querySelector<HTMLIFrameElement>("iframe");
      expect(iframe, `cycle ${index} mounted its frame`).not.toBeNull();
      await act(async () => attachFrameWindow(iframe!));
      await act(async () => mount.host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-float-btn"]')?.click());
      await settle();
      await act(async () => mount.host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-dock-btn"]')?.click());
      await settle();
      await act(async () => {
        workspaceAppsSelectionStore.closeApp(current.app_id);
        __seedAllAppsForTest({ active: [], saved: [] });
        __seedWorkspaceAppsForTest("ws-1", { active: [], saved: [] });
      });
      await settle();
      expect(mount.host.querySelector("iframe"), `cycle ${index} released its frame`).toBeNull();
    };
    try {
      const { growth, extraBefore, extraAfter } = await measure("WorkspaceAppHostLayer", cycle, windowStoreSize);
      expect(Object.fromEntries(growth)).toEqual({});
      expect(extraAfter?.entries).toBe(extraBefore?.entries);
      expect(extraAfter?.dockedSurfaces).toBe(extraBefore?.dockedSurfaces);
    } finally { await mount.unmount(); }
  });

  it("host layer: tear a distinct app off into a native window, redock it, tear off again and close the window", async () => {
    const handlers = { bounds: new Set<(info: DetachedAppWindowInfo) => void>(), closed: new Set<(event: { app_id: string }) => void>(),
      redock: new Set<(event: DetachedAppRedockEvent) => void>() };
    const windows = new Map<string, DetachedAppWindowInfo>();
    const subscribe = <T,>(set: Set<T>) => async (handler: T) => { set.add(handler); return () => { set.delete(handler); }; };
    __setNativeAppWindowsAdapterForTest({
      supported: true,
      openWindow: async (params) => {
        const info = { app_id: params.appId, x: 120, y: 80, width: 960, height: 700 };
        windows.set(params.appId, info);
        return info;
      },
      focusWindow: async (appId) => windows.has(appId),
      closeWindow: async (appId) => windows.delete(appId),
      listWindows: async () => [...windows.values()],
      emitRedock: async (payload) => { for (const handler of handlers.redock) handler(payload); },
      listenBounds: subscribe(handlers.bounds),
      listenClosed: subscribe(handlers.closed),
      listenRedock: subscribe(handlers.redock),
    });
    const mount = mountPoint();
    const workspace = { id: "ws-1", name: "Fixture", tabs: ["tab-1"] } as unknown as Workspace;
    const tabs = { "tab-1": { id: "tab-1", title: "Fixture", agent_type: "claude" } as unknown as Tab };
    const noop = () => {};
    await mount.render(<WorkspaceAppHostLayer mainView="workspace" navigationReady workspaces={[workspace]} activeWorkspaceId="ws-1"
      tabs={tabs} onActivateWorkspace={noop} onClearOverlays={noop}><div /></WorkspaceAppHostLayer>);
    const popOut = async () => {
      await act(async () => {
        mount.host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-popout-btn"]')?.click();
        await Promise.resolve();
      });
      await settle();
    };
    const cycle = async (index: number) => {
      const current = app(`torn-${index}`);
      await act(async () => {
        __seedAllAppsForTest({ active: [current], saved: [] });
        __seedWorkspaceAppsForTest("ws-1", { active: [current], saved: [] });
        workspaceAppsSelectionStore.openApp("ws-1", current.app_id);
      });
      await settle();
      await popOut();
      expect(workspaceAppWindowStore.isDetached(current.app_id), `cycle ${index} tore off`).toBe(true);
      expect(mount.host.querySelector("iframe"), `cycle ${index} hid the in-window frame`).toBeNull();
      await act(async () => { for (const handler of handlers.bounds) handler({ ...windows.get(current.app_id)!, x: 400 + index }); });
      await act(async () => { for (const handler of handlers.redock) handler({ app_id: current.app_id, workspace_id: "ws-1", target_mode: "docked" }); });
      await settle();
      expect(workspaceAppWindowStore.isDetached(current.app_id), `cycle ${index} redocked`).toBe(false);
      await act(async () => mount.host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-float-btn"]')?.click());
      await settle();
      expect(workspaceAppWindowStore.get().entries[current.app_id]?.mode, `cycle ${index} floated`).toBe("floating");
      const close = async () => {
        await act(async () => {
          workspaceAppsSelectionStore.closeApp(current.app_id);
          __seedAllAppsForTest({ active: [], saved: [] });
          __seedWorkspaceAppsForTest("ws-1", { active: [], saved: [] });
        });
        await settle();
        expect(mount.host.querySelector("iframe"), `cycle ${index} released its frame`).toBeNull();
      };
      await close();
      // Reopen the same app, tear it off once more and let its OS window close.
      await act(async () => {
        __seedAllAppsForTest({ active: [current], saved: [] });
        __seedWorkspaceAppsForTest("ws-1", { active: [current], saved: [] });
        workspaceAppsSelectionStore.openApp("ws-1", current.app_id);
      });
      await settle();
      await popOut();
      await act(async () => { windows.delete(current.app_id); for (const handler of handlers.closed) handler({ app_id: current.app_id }); });
      await close();
    };
    const sizes = () => ({ ...windowStoreSize(), nativeWindows: windows.size, rememberedDetached: readRememberedDetachedApps().length,
      boundsHandlers: handlers.bounds.size, closedHandlers: handlers.closed.size, redockHandlers: handlers.redock.size });
    try {
      const { growth, extraBefore, extraAfter } = await measure("WorkspaceAppHostLayer tear-off/redock", cycle, sizes);
      expect(Object.fromEntries(growth)).toEqual({});
      expect(extraAfter).toMatchObject({ entries: extraBefore?.entries, nativeWindows: 0, boundsHandlers: 1, closedHandlers: 1, redockHandlers: 1 });
      expect(extraAfter?.rememberedDetached).toBeLessThanOrEqual(MAX_REMEMBERED_DETACHED_APPS);
      expect(extraAfter?.detachedBounds, "cached native-window bounds stay bounded").toBeLessThanOrEqual(MAX_REMEMBERED_DETACHED_APPS);
    } finally {
      await mount.unmount();
      __setNativeAppWindowsAdapterForTest(null);
      localStorage.removeItem(DETACHED_APPS_STORAGE_KEY);
    }
  });

  it("WorkspaceAppView: mount, load and unmount", async () => {
    const agentTabs = [{ id: "tab-1", title: "Fixture" }];
    const { growth } = await measure("WorkspaceAppView", async (index) => {
      const mount = mountPoint();
      await mount.render(<WorkspaceAppView app={app(`view-${index}`)} agentTabs={agentTabs} />);
      await act(async () => attachFrameWindow(mount.host.querySelector("iframe")!));
      await settle();
      await mount.unmount();
    });
    expect(Object.fromEntries(growth)).toEqual({});
  });

  it("PluginView: mount and unmount", async () => {
    const { growth } = await measure("PluginView", async (index) => {
      const mount = mountPoint();
      await mount.render(<PluginView pluginId={`plugin-${index}`} api={undefined} kpiNotices />);
      await settle();
      await mount.unmount();
    });
    expect(Object.fromEntries(growth)).toEqual({});
  });
});

const chatDescriptor: ProviderDescriptor = {
  schema_version: 1, id: "cycle-fixture", display_name: "Cycle fixture", transport: "pty", system_prompt_delivery: "external",
  available_models: [], settings_schema: [], notifications_schema: [], supports_lazy_skills: false, has_hooks: false,
  supports_chat_ui: true, supports_prompt_answers: true,
};

function chatTab(id: string): Tab {
  return { id, title: id, tab_type: "Terminal", cwd: null, pty_id: `pty-${id}`, backing: { kind: "pty" },
    agent_type: chatDescriptor.id, agent_session_id: `thread-${id}`, session_binding_nonce: `binding-${id}`, boot_stage: "agent_ready",
    agent_runtime_state: { state: "loaded", epoch: 1 }, agent_runtime_questions: [],
    agent_state: { state: "working", phase: "streaming", status_line: "Fixture working" } };
}

const HISTORY_ROWS = 500;
const chatListeners = new Map<string, Set<(event: { payload: unknown }) => void>>();
const noop = () => {};
const actions = new Proxy({}, { get: () => noop }) as MultiplexerActionsContextType;
const theme = { name: "fixture", background: "#000", foreground: "#fff" } as ThemeConfig;

function chatState(tabs: readonly Tab[], focused: string): ExtendedState {
  return { workspaces: [], tabs: Object.fromEntries(tabs.map(tab => [tab.id, tab])), teams: [], active_workspace_id: null,
    focused_tab_id: focused, notifications: [], tabStatuses: {}, toasts: [], activeTabIds: {}, generation: 1, pendingCloses: [] };
}

const chatRevisions = new Map<string, number>();

async function streamInto(tabId: string, content: string) {
  const revision = (chatRevisions.get(tabId) ?? 1) + 1;
  chatRevisions.set(tabId, revision);
  await act(async () => {
    const payload = hostChatEvent(tabId, hostChange(revision, {
      epoch: `epoch-${tabId}`,
      upserts: [{ id: `${tabId}-live`, seq: HISTORY_ROWS + 1, type: "assistant", content, timestamp: "1700001000000" }],
    }));
    for (const handler of chatListeners.get(`tab-chat-msg-${tabId}`) ?? []) handler({ payload });
  });
  await settlePacedFrames();
}

describe("chat surfaces release everything they register per mount cycle", () => {
  beforeEach(() => {
    chatListeners.clear();
    chatRevisions.clear();
    setEventStreamId("fixture-stream");
    __setListenForTest(async (name, handler) => {
      const handlers = chatListeners.get(name) ?? new Set();
      handlers.add(handler as (event: { payload: unknown }) => void);
      chatListeners.set(name, handlers);
      return () => { handlers.delete(handler as (event: { payload: unknown }) => void); };
    });
    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
      if (["list_agent_providers", "cron_list", "list_shell_profiles", "chat_send_status", "delayed_send_list"].includes(command)) return [] as T;
      if (command === "chat_start") {
        const tabId = String(args?.tabId ?? "");
        const messages = Array.from({ length: HISTORY_ROWS }, (_, row) => ({ id: `${tabId}-h${row}`, type: row % 2 ? "assistant" as const : "user" as const,
          content: `opaque ${row}`, timestamp: String(1_700_000_000_000 + row * 1000), seq: row + 1 }));
        chatRevisions.set(tabId, 1);
        return hostStartPage(args?.subscriptionId, hostPage(messages, { epoch: `epoch-${tabId}`, revision: 1 })) as T;
      }
      if (command === "plugin_manager_snapshot") return { plugins: [], channels: [], diff: [], marketplace: [] } as T;
      if (command === "plugin_tab_menu") return { items: [], receiverTargets: {} } as T;
      return {} as T;
    });
    // happy-dom keeps a MediaQueryList's resize bridge on the listener function, so one listener shared by two
    // queries leaks a bridge per mount there but not in browsers; a plain EventTarget list keeps the count honest.
    vi.stubGlobal("matchMedia", (media: string) => Object.assign(new EventTarget(), { media, matches: false, onchange: null }));
    setAgentDescriptors([chatDescriptor], false);
  });
  afterEach(() => { clearHostChatPictures(); setEventStreamId(null); chatRevisions.clear(); setAgentDescriptors([], false); });

  it("tab churn: open a distinct chat tab with a 500-row history, stream into it, type and close it", async () => {
    const { growth } = await measure("chat tab open/close", async (index) => {
      const tab = chatTab(`chat-${index}`);
      const state = chatState([tab], tab.id);
      const mount = mountPoint();
      await mount.render(<MuxStateStoreContext.Provider value={createMuxStateStore(() => state)}>
        <MultiplexerActionsContext.Provider value={actions}>
          <TabContent tab={tab} isVisible isFocused onFocusTab={noop} onPtySpawned={noop} theme={theme} />
        </MultiplexerActionsContext.Provider>
      </MuxStateStoreContext.Provider>);
      await settle();
      await streamInto(tab.id, "opaque token");
      expect(mount.host.textContent, `cycle ${index} streamed`).toContain("opaque token");
      const editor = mount.host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message composer"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, "opaque draft");
        editor.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await mount.unmount();
      expect(chatListeners.get(`tab-chat-msg-${tab.id}`)?.size ?? 0, `cycle ${index} released its stream`).toBe(0);
    });
    expect(Object.fromEntries(growth)).toEqual({});
  });

  it("tab churn: switch between six mounted chats with 500-row histories while the shown one streams", async () => {
    const tabs = Array.from({ length: 6 }, (_, index) => chatTab(`switch-${index}`));
    const store = createMuxStateStore(() => chatState(tabs, tabs[0].id));
    const mount = mountPoint();
    const shell = (shown: string) => <MuxStateStoreContext.Provider value={store}>
      <MultiplexerActionsContext.Provider value={actions}>
        {tabs.map(tab => <TabContent key={tab.id} tab={tab} isVisible={tab.id === shown} isFocused={tab.id === shown}
          onFocusTab={noop} onPtySpawned={noop} theme={theme} />)}
      </MultiplexerActionsContext.Provider>
    </MuxStateStoreContext.Provider>;
    try {
      const { growth } = await measure("chat tab switch", async (index) => {
        const shown = tabs[index % tabs.length].id;
        await mount.render(shell(shown));
        await settle();
        await streamInto(shown, `opaque ${index}`);
      }, undefined, tabs.length);
      expect(Object.fromEntries(growth)).toEqual({});
    } finally { await mount.unmount(); }
  });

  it("mounted rows with the composer strip: one ticker while shown, none while hidden or unmounted", async () => {
    const rows: EnrichedChatEntry[] = Array.from({ length: 6 }, (_, index) => {
      const msg: NormalizedChatMessage = { id: `row-${index}`, type: "assistant", content: `opaque ${index}` };
      return { msg, item: { kind: "message", message: msg }, origin: undefined };
    });
    const liveTailView = {
      kind: "tool" as const,
      text: "Running: opaque",
      fullText: "Running: opaque",
      shimmer: true,
      tone: "muted" as const,
      startedAtMs: Date.now() - 5_000,
      revealMessageId: "tool",
      srText: "Running: opaque",
    };
    const empty = new Map();
    const none = new Set<string>();
    const handlers = { clipFor: () => null, partsFor: () => [], selectedFor: () => false, cursorFor: () => false, joinNextFor: () => false,
      select: () => {}, rowMouseDown: () => {}, toggle: () => {}, range: () => {}, endRange: () => {}, quote: () => {}, ask: () => {} };
    const rowContext = { tabId: "tab", promptAnswers: true, answeredInteractiveIds: new Set<string>(), handlers, onContentLayout: () => {},
      resolveTabName: () => undefined, resolvePeerName: () => undefined, onOpenPlan: () => {}, resolvePlanRef: () => null,
      onRerunShellCommand: () => {}, onStopReminder: () => {}, onOpenJobs: () => {}, onFocusTab: () => {}, onJumpToMessage: () => {},
      onAnswerAsk: () => {}, deleteSend: () => {}, retrySend: () => {}, forkFrom: () => {}, revertTo: () => {} } as unknown as ChatTranscriptRowContext;
    const view = (visible: boolean) => (
      <ChatBlockActivityProvider active={visible}><ChatStatusScope><ChatTurnTailViewProvider view={liveTailView}>
        <MountedChatRows visible={visible} rows={rows} start={0} end={rows.length}
          identities={rows.map(({ msg }) => ({ id: msg.id, key: msg.id, ordinal: 0 }))} liveToolId={null}
          daySeparators={empty} originPropsById={empty} reportRowsByRow={empty} reportAfterIndex={empty} outboundReports={[]}
          askAfterIndex={empty} asks={[]} deliverySends={[]} claimedSendIds={[]} agentActivityKind="working" agentActive selected={none}
          selecting={false} cursor={null} streamingId={null} latestFailedToolCallId={null} latestStopNoticeId={null} readOnly={false}
          forkableMessages={none} canRevertTurns={false} rowContext={rowContext} />
        <ChatStatusStrip />
      </ChatTurnTailViewProvider></ChatStatusScope></ChatBlockActivityProvider>
    );
    const tickers = () => [...ledger.live()].filter(([key]) =>
      key.startsWith("interval @ packages/chat-ui/src/visibleClock")
      || key.startsWith("interval @ src/components/Terminal/ChatLiveTail"))
      .reduce((sum, [, count]) => sum + count, 0);
    const { growth } = await measure("MountedChatRows + ChatLiveTail", async (index) => {
      const mount = mountPoint();
      await mount.render(view(true));
      expect(mount.host.querySelector('[data-testid="chat-live-tail"]'), `cycle ${index} shows the live tail`).not.toBeNull();
      expect(tickers(), "one ticker while shown").toBe(1);
      await mount.render(view(false));
      expect(tickers(), "no ticker while hidden").toBe(0);
      await mount.render(view(true));
      await mount.unmount();
      expect(tickers(), "no ticker after unmount").toBe(0);
    });
    expect(Object.fromEntries(growth)).toEqual({});
  });

  it("sidebar selection cue: observe a selected row, hide and show its group, scroll and unmount", async () => {
    function Cue({ tabId }: { tabId: string }) {
      const [root, setRoot] = useState<HTMLElement | null>(null);
      const [rows, setRows] = useState<SidebarSelectedRow[]>([]);
      useLayoutEffect(() => {
        if (!root) return;
        const element = root.querySelector<HTMLElement>("[data-row]")!;
        setRows([{ tabId, title: "Fixture", element }]);
      }, [root, tabId]);
      useSidebarSelectionCue(root, tabId, rows);
      return <div ref={setRoot}><section className="sidebar-workspace-detail">
        <header className="sidebar-workspace-detail-header">Fixture</header><div data-group><div data-row>row</div></div>
      </section></div>;
    }
    const { growth } = await measure("useSidebarSelectionCue", async (index) => {
      const mount = mountPoint();
      await mount.render(<Cue tabId={`cue-${index}`} />);
      const group = mount.host.querySelector<HTMLElement>("[data-group]")!;
      await act(async () => { group.hidden = true; await Promise.resolve(); });
      await act(async () => { group.hidden = false; await Promise.resolve(); });
      await act(async () => { mount.host.firstElementChild!.dispatchEvent(new Event("scroll")); });
      await mount.unmount();
    });
    expect(Object.fromEntries(growth)).toEqual({});
  });
});
