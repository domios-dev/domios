import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import {
  __resetWorkspaceAppsStoreForTest,
  __seedAllAppsForTest,
  __setWorkspaceAppsClientForTest,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
  type SavedWorkspaceApp,
} from "../../lib/workspaceApps";
import { WorkspaceAppAttachmentRow } from "./WorkspaceAppAttachmentRow";
import {
  ScopedAppsSidebarSection,
  resetScopedAppsDisclosureForTest,
} from "./WorkspaceAppsSidebarList";
import { MultiplexerActionsContext, type MultiplexerActionsContextType } from "../../store/multiplexer/context";
import {
  __setNativeAppWindowsAdapterForTest,
  DETACHED_APPS_STORAGE_KEY,
  type NativeAppWindowsAdapter,
} from "./workspaceAppNativeWindows";
import { workspaceAppWindowStore } from "./workspaceAppWindowStore";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeActiveApp(overrides: Partial<ActiveAppInstance> = {}): ActiveAppInstance {
  return {
    app_id: "app-live-1",
    slug: "live-tool",
    workspace_id: "ws-1",
    title: "Live Tool",
    description: "Running tool",
    icon: "sparkles",
    saved: true,
    source: { kind: "dir", path: "/tmp/live-tool" },
    serve_url: "http://127.0.0.1:45123/index.html", frame_url: "http://127.0.0.1:45123/index.html",
    controller_tab_id: null,
    controller_tab_title: null,
    scope: { kind: "team", team_id: "team-alpha" },
    revision: 2,
    state: null,
    created_at: 1000,
    ...overrides,
  };
}

function makeSavedApp(overrides: Partial<SavedWorkspaceApp> = {}): SavedWorkspaceApp {
  return {
    id: "saved-1",
    slug: "saved-tool",
    workspace_id: "ws-1",
    title: "Saved Tool",
    description: "Saved tool",
    icon: "gamepad",
    source: { kind: "dir", path: "/tmp/saved-tool" },
    scope: { kind: "team", team_id: "team-alpha" },
    installed_scopes: [{ kind: "team", team_id: "team-alpha" }],
    protocol_version: 1,
    created_at: 1000,
    updated_at: 2000,
    ...overrides,
  };
}

let mounted: { host: HTMLElement; root: Root } | null = null;

async function renderNode(node: React.ReactNode) {
  if (!mounted) {
    const host = document.createElement("div");
    document.body.append(host);
    mounted = { host, root: createRoot(host) };
  }
  await act(async () => {
    mounted!.root.render(node);
  });
  return mounted.host;
}

async function unmountNode() {
  if (!mounted) return;
  await act(async () => {
    mounted!.root.unmount();
  });
  mounted.host.remove();
  mounted = null;
}

async function openMenuTrigger(trigger: HTMLButtonElement | null) {
  expect(trigger).not.toBeNull();
  await act(async () => {
    trigger!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
}

beforeEach(() => {
  __resetWorkspaceAppsStoreForTest();
  resetScopedAppsDisclosureForTest();
  workspaceAppWindowStore.reset();
  localStorage.removeItem(DETACHED_APPS_STORAGE_KEY);
  __setNativeAppWindowsAdapterForTest(null);
  __setListenForTest(async () => () => {});
  __setInvokeForTest(async () => ({ ok: true }) as never);
});

afterEach(async () => {
  await unmountNode();
  __resetWorkspaceAppsStoreForTest();
  workspaceAppWindowStore.reset();
  localStorage.removeItem(DETACHED_APPS_STORAGE_KEY);
  __setNativeAppWindowsAdapterForTest(null);
  __setInvokeForTest(null);
  __setListenForTest(null);
});

describe("Emergent 3-dot DropdownMenu on sidebar App rows", () => {
  it("exposes running and saved app menus on ScopedAppsSidebarSection without opening rows on trigger/action", async () => {
    const runningApp = makeActiveApp({ scope: { kind: "general" } });
    const savedApp = makeSavedApp({ scope: { kind: "general" }, installed_scopes: [{ kind: "general" }] });
    const savedDeleteApp = makeSavedApp({
      id: "saved-2",
      scope: { kind: "general" },
      installed_scopes: [{ kind: "general" }],
      slug: "saved-delete",
      title: "Delete Me Tool",
    });
    const launchedApp = makeActiveApp({
      app_id: "app-launched-2",
      slug: "saved-tool",
      title: "Saved Tool",
    });

    const reloadSpy = vi.fn(async () => runningApp);
    const closeSpy = vi.fn(async () => undefined);
    const launchSpy = vi.fn(async () => launchedApp);
    const uninstallSpy = vi.fn(async () => undefined);
    const deleteSavedSpy = vi.fn(async () => undefined);
    const onOpenApp = vi.fn();
    const writeTextSpy = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextSpy },
    });

    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({ active: [runningApp], saved: [savedApp, savedDeleteApp] })),
      reload: reloadSpy,
      close: closeSpy,
      launch: launchSpy,
      uninstall: uninstallSpy,
      deleteSaved: deleteSavedSpy,
    });
    __seedAllAppsForTest({ active: [runningApp], saved: [savedApp, savedDeleteApp] });

    const parentMouseDown = vi.fn();
    const host = await renderNode(
      <div onMouseDown={parentMouseDown}>
        <ScopedAppsSidebarSection
          scope={{ kind: "general" }}
          workspaceId="ws-1"
          sectionLabel="Alpha apps"
          testId="team-apps-section"
          onOpenApp={onOpenApp}
        />
      </div>,
    );

    const rows = Array.from(host.querySelectorAll<HTMLElement>('[data-testid="scoped-app-row"]'));
    expect(rows).toHaveLength(3);

    const runningTrigger = rows[0].querySelector<HTMLButtonElement>('button[aria-label="App actions for Live Tool"]');
    expect(runningTrigger).not.toBeNull();
    await act(async () => {
      runningTrigger!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(parentMouseDown).not.toHaveBeenCalled();

    await openMenuTrigger(runningTrigger);
    expect(rows[0].getAttribute("data-menu-open")).toBe("true");
    expect(onOpenApp).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="app-menu-popout"]')).toBeNull();

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="app-menu-split"]')?.click();
    });
    expect(workspaceAppWindowStore.get().zones.right.order).toEqual(["app-live-1"]);
    expect(onOpenApp).not.toHaveBeenCalled();

    await openMenuTrigger(runningTrigger);
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="app-menu-reload"]')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(reloadSpy).toHaveBeenCalledWith("app-live-1");

    await openMenuTrigger(runningTrigger);
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="app-menu-copy-url"]')?.click();
      await Promise.resolve();
    });
    expect(writeTextSpy).toHaveBeenCalledWith("http://127.0.0.1:45123/index.html?rev=2");

    workspaceAppsSelectionStore.openApp("ws-1", "app-live-1");
    await openMenuTrigger(runningTrigger);
    const stopItem = document.querySelector<HTMLButtonElement>('[data-testid="app-menu-stop"]');
    expect(stopItem?.getAttribute("data-danger")).toBe("true");
    await act(async () => {
      stopItem?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(closeSpy).toHaveBeenCalledWith("app-live-1");
    expect(workspaceAppsSelectionStore.get().activeAppId).toBeNull();
    expect(onOpenApp).not.toHaveBeenCalled();

    const savedRow = host.querySelector<HTMLElement>('[data-testid="scoped-app-row"][data-app-slug="saved-tool"]');
    const savedTrigger = savedRow?.querySelector<HTMLButtonElement>('button[aria-label="App actions for Saved Tool"]') ?? null;
    await openMenuTrigger(savedTrigger);
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="app-menu-launch"]')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(launchSpy).toHaveBeenCalledWith("saved-tool", { kind: "general" }, "ws-1");
    expect(onOpenApp).toHaveBeenCalledWith("ws-1", "app-launched-2");

    const removeRow = host.querySelector<HTMLElement>('[data-testid="scoped-app-row"][data-app-slug="saved-delete"]');
    const removeTrigger = removeRow?.querySelector<HTMLButtonElement>('button[aria-label="App actions for Delete Me Tool"]') ?? null;
    await openMenuTrigger(removeTrigger);
    expect(document.querySelector('[data-testid="app-menu-delete"]')).toBeNull();
    const removeItem = document.querySelector<HTMLButtonElement>('[data-testid="app-menu-remove"]');
    expect(removeItem?.textContent?.trim()).toBe("Remove from General");
    expect(removeItem?.getAttribute("data-danger")).toBeNull();
    await act(async () => {
      removeItem?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(uninstallSpy).toHaveBeenCalledWith("saved-delete", { kind: "general" });
    expect(deleteSavedSpy).not.toHaveBeenCalled();
    expect(onOpenApp).toHaveBeenCalledTimes(1);
  });

  it("shows Pop out to window on General APPS and agent-bound rows when native app windows are supported", async () => {
    const openWindowSpy = vi.fn(async (params) => ({
      app_id: params.appId,
      x: 120,
      y: 80,
      width: 960,
      height: 700,
    }));
    const adapter: NativeAppWindowsAdapter = {
      supported: true,
      openWindow: openWindowSpy,
      focusWindow: vi.fn(async () => true),
      closeWindow: vi.fn(async () => true),
      listWindows: vi.fn(async () => []),
      emitRedock: vi.fn(async () => undefined),
      listenBounds: async () => () => {},
      listenClosed: async () => () => {},
      listenRedock: async () => () => {},
    };
    __setNativeAppWindowsAdapterForTest(adapter);

    const generalApp = makeActiveApp({
      app_id: "app-general-1",
      slug: "gen-tool",
      title: "General Tool",
      scope: { kind: "general" },
      controller_tab_id: null,
    });
    const boundApp = makeActiveApp({
      app_id: "app-bound-1",
      slug: null,
      title: "Bound Tool",
      scope: { kind: "tab", tab_id: "tab-1" },
      controller_tab_id: "tab-1",
    });

    const onOpen = vi.fn();
    const onClose = vi.fn();
    const host = await renderNode(
      <div>
        <ScopedAppsSidebarSection
          scope={{ kind: "general" }}
          workspaceId="ws-general"
          sectionLabel="Apps"
          active={[generalApp]}
          saved={[]}
          testId="general-apps-section"
        />
        <WorkspaceAppAttachmentRow
          app={boundApp}
          workspaceId="ws-1"
          isActive={false}
          insetPx={24}
          touchMode
          sortable={false}
          onOpen={onOpen}
          onClose={onClose}
        />
      </div>,
    );

    const generalTrigger = host.querySelector<HTMLButtonElement>(
      '[data-testid="general-apps-section"] button[aria-label="App actions for General Tool"]',
    );
    await openMenuTrigger(generalTrigger);
    const popOutItem = document.querySelector<HTMLButtonElement>('[data-testid="app-menu-popout"]');
    expect(popOutItem).not.toBeNull();
    await act(async () => {
      popOutItem?.click();
      await Promise.resolve();
    });
    expect(openWindowSpy).toHaveBeenCalledWith(
      expect.objectContaining({ appId: "app-general-1", workspaceId: "ws-1", title: "General Tool" }),
    );
    expect(workspaceAppWindowStore.isDetached("app-general-1")).toBe(true);

    const boundTrigger = host.querySelector<HTMLButtonElement>(
      '[data-testid="workspace-app-attachment-row"] button[aria-label="App actions for Bound Tool"]',
    );
    await openMenuTrigger(boundTrigger);
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="app-menu-stop"]')?.click();
    });
    expect(onClose).toHaveBeenCalledWith("app-bound-1");
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("opens native surface apps in the Workspace App host frame and exposes dock/popout/copy/stop menu actions", async () => {
    const selectTabByTab = vi.fn().mockResolvedValue(undefined);
    const launchedBrowser = makeActiveApp({
      app_id: "surface:tab-browser-1",
      slug: "browser",
      workspace_id: "ws-general",
      title: "Browser",
      icon: "globe",
      scope: { kind: "general" },
      bundled_by_plugin: "browser",
      source: { kind: "surface", plugin_id: "browser", surface_id: "browser", tab_id: "tab-browser-1" },
      serve_url: "", frame_url: "",
      controller_tab_id: null,
    });
    const savedBrowser: SavedWorkspaceApp = {
      id: "surface:browser:browser",
      slug: "browser",
      workspace_id: "ws-general",
      title: "Browser",
      description: "Live Chromium browser",
      icon: "globe",
      source: { kind: "surface", plugin_id: "browser", surface_id: "browser" },
      protocol_version: 1,
      scope: { kind: "general" },
      installed_scopes: [{ kind: "general" }],
      bundled_by_plugin: "browser",
      created_at: 0,
      updated_at: 0,
    };
    const launch = vi.fn().mockResolvedValue(launchedBrowser);
    __setWorkspaceAppsClientForTest({ launch });
    __setNativeAppWindowsAdapterForTest({
      supported: true,
      openWindow: vi.fn().mockResolvedValue(null),
      focusWindow: vi.fn().mockResolvedValue(true),
      closeWindow: vi.fn().mockResolvedValue(true),
      listWindows: vi.fn().mockResolvedValue([]),
      emitRedock: vi.fn().mockResolvedValue(undefined),
      listenBounds: vi.fn().mockResolvedValue(() => {}),
      listenClosed: vi.fn().mockResolvedValue(() => {}),
      listenRedock: vi.fn().mockResolvedValue(() => {}),
    });

    const muxActions = { selectTabByTab } as unknown as MultiplexerActionsContextType;
    const host = await renderNode(
      <MultiplexerActionsContext.Provider value={muxActions}>
        <ScopedAppsSidebarSection
          scope={{ kind: "general" }}
          workspaceId="ws-general"
          sectionLabel="Apps"
          active={[]}
          saved={[savedBrowser]}
          testId="general-apps-section"
        />
      </MultiplexerActionsContext.Provider>,
    );

    const savedTrigger = host.querySelector<HTMLButtonElement>(
      'button[aria-label="App actions for Browser"]',
    );
    await openMenuTrigger(savedTrigger);
    expect(document.querySelector('[data-testid="app-menu-launch"]')?.textContent).toContain("Open");
    const savedBrowserRemove = document.querySelector<HTMLButtonElement>('[data-testid="app-menu-remove"]');
    expect(savedBrowserRemove?.textContent?.trim()).toBe("Remove from General");
    expect(savedBrowserRemove?.getAttribute("data-danger")).toBeNull();
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="app-menu-launch"]')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(launch).toHaveBeenCalledWith("browser", { kind: "general" }, "ws-general");
    expect(selectTabByTab).not.toHaveBeenCalled();
    expect(workspaceAppsSelectionStore.get().activeAppId).toBe("surface:tab-browser-1");

    // Re-render as running surface app: menu exposes full app window actions (split, pop out, copy URL, stop) plus plain Remove from General, without iframe-only reload.
    workspaceAppsSelectionStore.close();
    await renderNode(
      <MultiplexerActionsContext.Provider value={muxActions}>
        <ScopedAppsSidebarSection
          scope={{ kind: "general" }}
          workspaceId="ws-general"
          sectionLabel="Apps"
          active={[launchedBrowser]}
          saved={[savedBrowser]}
          testId="general-apps-section"
        />
      </MultiplexerActionsContext.Provider>,
    );
    const runningRowMain = host.querySelector<HTMLButtonElement>(
      '[data-app-slug="browser"] .scoped-app-row-main',
    );
    await act(async () => {
      runningRowMain?.click();
      await Promise.resolve();
    });
    expect(selectTabByTab).not.toHaveBeenCalled();
    expect(workspaceAppsSelectionStore.get().activeAppId).toBe("surface:tab-browser-1");
    expect(launch).toHaveBeenCalledTimes(1);

    const runningTrigger = host.querySelector<HTMLButtonElement>(
      'button[aria-label="App actions for Browser"]',
    );
    await openMenuTrigger(runningTrigger);
    expect(document.querySelector('[data-testid="app-menu-split"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="app-menu-popout"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="app-menu-copy-url"]')).not.toBeNull();
    const runningBrowserRemove = document.querySelector<HTMLButtonElement>('[data-testid="app-menu-remove"]');
    expect(runningBrowserRemove?.textContent?.trim()).toBe("Remove from General");
    expect(runningBrowserRemove?.getAttribute("data-danger")).toBeNull();
    expect(document.querySelector('[data-testid="app-menu-stop"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="app-menu-reload"]')).toBeNull();
    expect(document.querySelector('[data-testid="app-menu-stop-remove"]')).toBeNull();
  });

  it("focuses the most recently active running browser instance in the app host frame (including agent-owned) instead of launching a new one", async () => {
    const selectTabByTab = vi.fn().mockResolvedValue(undefined);
    const launch = vi.fn();
    __setWorkspaceAppsClientForTest({ launch });

    const savedBrowser: SavedWorkspaceApp = {
      id: "surface:browser:browser",
      slug: "browser",
      workspace_id: "ws-general",
      title: "Browser",
      description: "Live Chromium browser",
      icon: "globe",
      source: { kind: "surface", plugin_id: "browser", surface_id: "browser" },
      protocol_version: 1,
      scope: { kind: "general" },
      installed_scopes: [{ kind: "general" }],
      bundled_by_plugin: "browser",
      created_at: 0,
      updated_at: 0,
    };
    const unownedOlder = makeActiveApp({
      app_id: "surface:tab-browser-unowned",
      slug: "browser",
      workspace_id: "ws-general",
      title: "Browser",
      icon: "globe",
      scope: { kind: "general" },
      bundled_by_plugin: "browser",
      source: { kind: "surface", plugin_id: "browser", surface_id: "browser", tab_id: "tab-browser-unowned" },
      serve_url: "", frame_url: "",
      controller_tab_id: null,
      created_at: 1000,
    });
    const agentNewer = makeActiveApp({
      app_id: "surface:tab-browser-agent",
      slug: "browser",
      workspace_id: "ws-general",
      title: "Browser",
      icon: "globe",
      scope: { kind: "tab", tab_id: "agent-1" },
      bundled_by_plugin: "browser",
      source: { kind: "surface", plugin_id: "browser", surface_id: "browser", tab_id: "tab-browser-agent" },
      serve_url: "", frame_url: "",
      controller_tab_id: "agent-1",
      created_at: 5000,
    });

    const muxActions = { selectTabByTab } as unknown as MultiplexerActionsContextType;
    const host = await renderNode(
      <MultiplexerActionsContext.Provider value={muxActions}>
        <ScopedAppsSidebarSection
          scope={{ kind: "general" }}
          workspaceId="ws-general"
          sectionLabel="Apps"
          active={[]}
          saved={[savedBrowser]}
          allActive={[agentNewer]}
          testId="general-apps-section"
        />
      </MultiplexerActionsContext.Provider>,
    );

    const rowBtn = host.querySelector<HTMLButtonElement>('[data-app-slug="browser"] .scoped-app-row-main');
    await act(async () => {
      rowBtn?.click();
      await Promise.resolve();
    });
    expect(selectTabByTab).not.toHaveBeenCalled();
    expect(workspaceAppsSelectionStore.get()).toMatchObject({
      activeAppId: "surface:tab-browser-agent",
      activeAppWorkspaceId: "ws-general",
    });
    expect(launch).not.toHaveBeenCalled();

    // When both unowned and agent-owned exist, click focuses the most recently active one in the app host.
    workspaceAppsSelectionStore.close();
    await renderNode(
      <MultiplexerActionsContext.Provider value={muxActions}>
        <ScopedAppsSidebarSection
          scope={{ kind: "general" }}
          workspaceId="ws-general"
          sectionLabel="Apps"
          active={[unownedOlder]}
          saved={[savedBrowser]}
          allActive={[unownedOlder, agentNewer]}
          testId="general-apps-section"
        />
      </MultiplexerActionsContext.Provider>,
    );
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-app-slug="browser"] .scoped-app-row-main')?.click();
      await Promise.resolve();
    });
    expect(selectTabByTab).not.toHaveBeenCalled();
    expect(workspaceAppsSelectionStore.get()).toMatchObject({
      activeAppId: "surface:tab-browser-agent",
      activeAppWorkspaceId: "ws-general",
    });
    expect(launch).not.toHaveBeenCalled();
  });
});
