import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { connectNoticeToasts, type ToastInput } from "../../lib/notices";
import {
  __resetWorkspaceAppsStoreForTest,
  __seedAllAppsForTest,
  __setWorkspaceAppsClientForTest,
  reconcileSurfaceAppsWithTabs,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
  type AppScope,
  type SavedWorkspaceApp,
} from "../../lib/workspaceApps";
import { appSidebarDragOutStore } from "../Sidebar/appSidebarDragOut";
import { SidebarDnd, type ReorderHandlers } from "../Sidebar/sortable";
import { ScopedAppsSidebarSection, resetScopedAppsDisclosureForTest } from "./WorkspaceAppsSidebarList";
import { executeSidebarAppDrop } from "./sidebarAppDropModel";
import { workspaceAppWindowStore } from "./workspaceAppWindowStore";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const teamScope: AppScope = { kind: "team", team_id: "team-alpha" };
const generalScope: AppScope = { kind: "general" };

function makeActive(overrides: Partial<ActiveAppInstance> = {}): ActiveAppInstance {
  return {
    app_id: "app-office",
    slug: "agent-office-3d",
    workspace_id: "ws-1",
    title: "Agent Office 3D",
    icon: "sparkles",
    saved: true,
    source: { kind: "dir", path: "/apps/office" },
    serve_url: "http://127.0.0.1:45000/index.html",
    controller_tab_id: null,
    scope: teamScope,
    installed_scopes: [teamScope],
    revision: 1,
    created_at: 1000,
    ...overrides,
  };
}

function makeSaved(overrides: Partial<SavedWorkspaceApp> = {}): SavedWorkspaceApp {
  return {
    id: "saved-office",
    slug: "agent-office-3d",
    workspace_id: "ws-1",
    title: "Agent Office 3D",
    icon: "sparkles",
    source: { kind: "dir", path: "/apps/office" },
    protocol_version: 1,
    scope: teamScope,
    installed_scopes: [teamScope],
    created_at: 1000,
    updated_at: 2000,
    ...overrides,
  };
}

let mounted: { host: HTMLElement; root: Root } | null = null;
let originalMatchMedia: typeof window.matchMedia | undefined;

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

async function openRowMenu(row: Element | null, title: string) {
  const trigger = row?.querySelector<HTMLButtonElement>(`button[aria-label="App actions for ${title}"]`);
  expect(trigger).not.toBeNull();
  await act(async () => {
    trigger!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
}

function mockElementRect(el: HTMLElement, rect: { left: number; top: number; width: number; height: number }) {
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
    ...rect,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    x: rect.left,
    y: rect.top,
    toJSON: () => rect,
  } as DOMRect);
}

function dispatchMouse(target: EventTarget, type: "mousedown" | "mousemove" | "mouseup", clientX: number, clientY: number) {
  target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY, button: 0 }));
}

function mockReducedMotion(enabled: boolean) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn((query: string) => ({
      matches: enabled && query.includes("prefers-reduced-motion: reduce"),
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
}

beforeEach(() => {
  originalMatchMedia = window.matchMedia;
  mockReducedMotion(false);
  __resetWorkspaceAppsStoreForTest();
  resetScopedAppsDisclosureForTest();
  workspaceAppWindowStore.reset();
  appSidebarDragOutStore.clear();
  __setListenForTest(async () => () => {});
  __setInvokeForTest(async () => ({ ok: true }) as never);
});

afterEach(async () => {
  await unmountNode();
  if (originalMatchMedia) {
    Object.defineProperty(window, "matchMedia", { configurable: true, value: originalMatchMedia });
  }
  __resetWorkspaceAppsStoreForTest();
  workspaceAppWindowStore.reset();
  appSidebarDragOutStore.clear();
  __setInvokeForTest(null);
  __setListenForTest(null);
});

describe("Sidebar APPS rows spec behavior", () => {
  it("runs the Owner scenario: running -> stopping -> stopped in place, one-click relaunch, and Remove from Team hides the group", async () => {
    const officeSaved = makeSaved();
    const officeRunning = makeActive();
    let resolveClose!: () => void;
    let resolveLaunch!: (inst: ActiveAppInstance) => void;
    let activeList: ActiveAppInstance[] = [officeRunning];
    let savedList: SavedWorkspaceApp[] = [officeSaved];

    const closeSpy = vi.fn(
      () => new Promise<void>((resolve) => { resolveClose = () => { activeList = []; resolve(); }; }),
    );
    const launchSpy = vi.fn(
      () => new Promise<ActiveAppInstance>((resolve) => {
        resolveLaunch = (inst) => { activeList = [inst]; resolve(inst); };
      }),
    );
    const uninstallSpy = vi.fn(async (slug: string, scope: AppScope) => {
      savedList = savedList.map((s) =>
        s.slug === slug
          ? { ...s, installed_scopes: (s.installed_scopes ?? []).filter((sc) => JSON.stringify(sc) !== JSON.stringify(scope)), scope: undefined }
          : s,
      );
    });
    const deleteSavedSpy = vi.fn(async () => undefined);

    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({ active: activeList, saved: savedList })),
      close: closeSpy,
      launch: launchSpy,
      uninstall: uninstallSpy,
      deleteSaved: deleteSavedSpy,
    });
    __seedAllAppsForTest({ active: activeList, saved: savedList });

    const host = await renderNode(
      <ScopedAppsSidebarSection
        scope={teamScope}
        workspaceId="ws-1"
        sectionLabel="Alpha apps"
        testId="team-apps-section"
      />,
    );

    const toggle = () => host.querySelector<HTMLButtonElement>('[data-testid="apps-collapse-toggle"]');
    const row = () => host.querySelector<HTMLElement>('[data-testid="scoped-app-row"]');
    const mainBtn = () => row()?.querySelector<HTMLButtonElement>(".scoped-app-row-main");

    expect(toggle()?.getAttribute("aria-label")).toBe("APPS 1");
    expect(row()?.getAttribute("data-state")).toBe("running");
    expect(mainBtn()?.getAttribute("aria-label")).toBe("Agent Office 3D, running");
    expect(row()?.querySelector('[data-testid="scoped-app-running"]')?.textContent).toBe("running");

    await openRowMenu(row(), "Agent Office 3D");
    const runningMenuLabels = Array.from(document.querySelectorAll('[role="menuitem"]')).map((el) => el.textContent?.trim());
    expect(runningMenuLabels).toContain("Stop app");
    expect(runningMenuLabels).toContain("Remove from Team");
    expect(runningMenuLabels).not.toContain("Stop and remove from Team");
    expect(runningMenuLabels).not.toContain("Delete saved app");
    expect(document.querySelector('[data-testid="app-menu-remove"]')?.getAttribute("data-danger")).toBeNull();

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="app-menu-stop"]')?.click();
    });

    expect(row()?.getAttribute("data-state")).toBe("stopping");
    expect(mainBtn()?.getAttribute("aria-label")).toBe("Agent Office 3D, stopping");
    expect(row()?.querySelector('[data-testid="scoped-app-running"]')?.textContent).toBe("stopping");
    expect(row()?.querySelector('[data-testid="scoped-app-running-dot"]')?.getAttribute("data-breathing")).toBe("true");
    expect(toggle()?.getAttribute("aria-label")).toBe("APPS 1");

    await act(async () => {
      resolveClose();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(row()?.getAttribute("data-state")).toBe("stopped");
    expect(mainBtn()?.getAttribute("aria-label")).toBe("Agent Office 3D, stopped");
    expect(row()?.querySelector('[data-testid="scoped-app-running"]')).toBeNull();
    expect(toggle()?.getAttribute("aria-label")).toBe("APPS 1");

    await act(async () => {
      mainBtn()?.click();
    });
    expect(row()?.getAttribute("data-state")).toBe("starting");
    expect(mainBtn()?.getAttribute("aria-label")).toBe("Agent Office 3D, starting");
    expect(row()?.querySelector('[data-testid="scoped-app-running"]')?.textContent).toBe("starting");
    expect(row()?.querySelector('[data-testid="scoped-app-running-dot"]')?.getAttribute("data-breathing")).toBe("true");

    const relaunched = makeActive({ app_id: "app-office-2" });
    await act(async () => {
      resolveLaunch(relaunched);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(row()?.getAttribute("data-state")).toBe("running");
    expect(workspaceAppsSelectionStore.get().activeAppId).toBe("app-office-2");

    await act(async () => {
      const stopBtn = host.querySelector<HTMLButtonElement>('button[aria-label="App actions for Agent Office 3D"]');
      stopBtn?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="app-menu-stop"]')?.click();
    });
    await act(async () => {
      resolveClose();
      await Promise.resolve();
      await Promise.resolve();
    });

    await openRowMenu(row(), "Agent Office 3D");
    const stoppedMenuLabels = Array.from(document.querySelectorAll('[role="menuitem"]')).map((el) => el.textContent?.trim());
    expect(stoppedMenuLabels).toEqual(["Launch app", "Remove from Team"]);
    expect(stoppedMenuLabels).not.toContain("Delete saved app");

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="app-menu-remove"]')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(uninstallSpy).toHaveBeenCalledWith("agent-office-3d", teamScope);
    expect(deleteSavedSpy).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="team-apps-section"]')).toBeNull();
  });

  it("keeps row index stable on Stop and reverts to running with an error toast when Stop fails", async () => {
    const savedA = makeSaved({ id: "s-a", slug: "alpha", title: "Alpha" });
    const savedB = makeSaved({ id: "s-b", slug: "beta", title: "Beta" });
    const savedC = makeSaved({ id: "s-c", slug: "gamma", title: "Gamma" });
    const runningB = makeActive({ app_id: "app-b", slug: "beta", title: "Beta" });

    const toasts: ToastInput[] = [];
    const disconnect = connectNoticeToasts((toast) => toasts.push(toast));
    let shouldFail = true;
    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({ active: shouldFail ? [runningB] : [], saved: [savedA, savedB, savedC] })),
      close: vi.fn(async () => {
        if (shouldFail) throw new Error("HTTP 500: daemon busy");
      }),
    });
    __seedAllAppsForTest({ active: [runningB], saved: [savedA, savedB, savedC] });

    try {
      const host = await renderNode(
        <ScopedAppsSidebarSection
          scope={teamScope}
          workspaceId="ws-1"
          sectionLabel="Alpha apps"
          testId="team-apps-section"
        />,
      );

      const slugs = () =>
        Array.from(host.querySelectorAll<HTMLElement>('[data-testid="scoped-app-row"]')).map((el) =>
          el.getAttribute("data-app-slug"),
        );

      expect(slugs()).toEqual(["alpha", "beta", "gamma"]);
      const betaRow = () => host.querySelector<HTMLElement>('[data-testid="scoped-app-row"][data-app-slug="beta"]');
      expect(betaRow()?.getAttribute("data-state")).toBe("running");

      await openRowMenu(betaRow(), "Beta");
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="app-menu-stop"]')?.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(betaRow()?.getAttribute("data-state")).toBe("running");
      expect(slugs()).toEqual(["alpha", "beta", "gamma"]);
      expect(toasts[toasts.length - 1]).toEqual(
        expect.objectContaining({
          severity: "Error",
          title: "Couldn't stop Beta.",
          body: "HTTP 500: daemon busy",
        }),
      );

      shouldFail = false;
      await openRowMenu(betaRow(), "Beta");
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="app-menu-stop"]')?.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(betaRow()?.getAttribute("data-state")).toBe("stopped");
      expect(slugs()).toEqual(["alpha", "beta", "gamma"]);
    } finally {
      disconnect();
    }
  });

  it("omits Remove on bundled_by_team apps (both running and stopped) and uses static dots under reduced motion", async () => {
    mockReducedMotion(true);
    const bundledRunning = makeActive({
      app_id: "app-bundled-1",
      slug: "bundled-run",
      title: "Bundled Run",
      bundled_by_team: "team-alpha",
    });
    const bundledStopped = makeSaved({
      id: "s-bundled-2",
      slug: "bundled-stop",
      title: "Bundled Stop",
      bundled_by_team: "team-alpha",
    });

    let resolveLaunch!: (inst: ActiveAppInstance) => void;
    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({ active: [bundledRunning], saved: [bundledStopped] })),
      launch: vi.fn(() => new Promise<ActiveAppInstance>((resolve) => { resolveLaunch = resolve; })),
    });
    __seedAllAppsForTest({ active: [bundledRunning], saved: [bundledStopped] });

    const host = await renderNode(
      <ScopedAppsSidebarSection
        scope={teamScope}
        workspaceId="ws-1"
        sectionLabel="Alpha apps"
        testId="team-apps-section"
      />,
    );

    const runRow = host.querySelector<HTMLElement>('[data-app-slug="bundled-run"]');
    await openRowMenu(runRow, "Bundled Run");
    const runLabels = Array.from(document.querySelectorAll('[role="menuitem"]')).map((el) => el.textContent?.trim());
    expect(runLabels).toContain("Stop app");
    expect(runLabels).not.toContain("Remove from Team");
    expect(runLabels).not.toContain("Stop and remove from Team");
    expect(runLabels).not.toContain("Delete saved app");

    const stopRow = host.querySelector<HTMLElement>('[data-app-slug="bundled-stop"]');
    await openRowMenu(stopRow, "Bundled Stop");
    const stopLabels = Array.from(document.querySelectorAll('[role="menuitem"]')).map((el) => el.textContent?.trim());
    expect(stopLabels).toEqual(["Launch app"]);

    await act(async () => {
      stopRow?.querySelector<HTMLButtonElement>(".scoped-app-row-main")?.click();
    });
    expect(stopRow?.getAttribute("data-state")).toBe("starting");
    const dot = stopRow?.querySelector('[data-testid="scoped-app-running-dot"]');
    expect(dot).not.toBeNull();
    expect(dot?.getAttribute("data-breathing")).toBeNull();

    await act(async () => {
      resolveLaunch(makeActive({ app_id: "app-bundled-2", slug: "bundled-stop", title: "Bundled Stop", bundled_by_team: "team-alpha" }));
      await Promise.resolve();
    });
  });

  it("hides home row while borrowed by a scope agent, updates APPS count, and restores home row as stopped on stop", async () => {
    const savedApp = makeSaved({ slug: "office", title: "Agent Office 3D" });
    const borrowedInstance = makeActive({
      app_id: "app-borrowed",
      slug: "office",
      title: "Agent Office 3D",
      controller_tab_id: "tab-agent-1",
      scope: { kind: "tab", tab_id: "tab-agent-1" },
    });

    __seedAllAppsForTest({ active: [borrowedInstance], saved: [savedApp] });
    const host = await renderNode(
      <ScopedAppsSidebarSection
        scope={teamScope}
        workspaceId="ws-1"
        sectionLabel="Alpha apps"
        scopeTabIds={["tab-agent-1"]}
        testId="team-apps-section"
      />,
    );
    expect(host.querySelector('[data-testid="team-apps-section"]')).toBeNull();

    await act(async () => {
      __seedAllAppsForTest({ active: [], saved: [savedApp] });
    });
    expect(host.querySelector('[data-testid="apps-collapse-toggle"]')?.getAttribute("aria-label")).toBe("APPS 1");
    const restoredRow = host.querySelector<HTMLElement>('[data-testid="scoped-app-row"][data-app-slug="office"]');
    expect(restoredRow?.getAttribute("data-state")).toBe("stopped");
  });

  it("drops a running surface Browser row on tab close so clicking Browser launches a new tab", async () => {
    const savedBrowser = makeSaved({
      id: "surface:browser:browser",
      slug: "browser",
      title: "Browser",
      icon: "globe",
      scope: generalScope,
      installed_scopes: [generalScope],
      bundled_by_plugin: "browser",
      source: { kind: "surface", plugin_id: "browser", surface_id: "browser" },
    });
    const runningBrowser = makeActive({
      app_id: "surface:37f54881",
      slug: "browser",
      workspace_id: "ws-gen",
      title: "Browser",
      icon: "globe",
      scope: generalScope,
      installed_scopes: [generalScope],
      bundled_by_plugin: "browser",
      source: { kind: "surface", plugin_id: "browser", surface_id: "browser", tab_id: "37f54881" },
      serve_url: "",
    });
    const relaunchedBrowser = makeActive({
      app_id: "surface:99aabbcc",
      slug: "browser",
      workspace_id: "ws-gen",
      title: "Browser",
      icon: "globe",
      scope: generalScope,
      installed_scopes: [generalScope],
      bundled_by_plugin: "browser",
      source: { kind: "surface", plugin_id: "browser", surface_id: "browser", tab_id: "99aabbcc" },
      serve_url: "",
    });

    let serverActive: ActiveAppInstance[] = [runningBrowser];
    const listSpy = vi.fn(async () => ({ active: serverActive, saved: [savedBrowser] }));
    const launchSpy = vi.fn(async () => {
      serverActive = [relaunchedBrowser];
      return relaunchedBrowser;
    });
    __setWorkspaceAppsClientForTest({ list: listSpy, launch: launchSpy });
    __seedAllAppsForTest({ active: [runningBrowser], saved: [savedBrowser] });
    workspaceAppsSelectionStore.openApp("ws-gen", "surface:37f54881");

    const host = await renderNode(
      <ScopedAppsSidebarSection
        scope={generalScope}
        workspaceId="ws-gen"
        sectionLabel="Apps"
        testId="general-apps-section"
      />,
    );

    let row = host.querySelector<HTMLElement>('[data-testid="scoped-app-row"]');
    expect(row?.getAttribute("data-app-id")).toBe("surface:37f54881");
    expect(row?.getAttribute("data-state")).toBe("running");

    // Closing the browser tab removes 37f54881 from live mux tabs without a workspace-apps-changed event.
    serverActive = [];
    await act(async () => {
      reconcileSurfaceAppsWithTabs(new Set(["tab-main"]), new Set());
      await Promise.resolve();
    });

    row = host.querySelector<HTMLElement>('[data-testid="scoped-app-row"]');
    expect(row?.getAttribute("data-app-id")).toBeNull();
    expect(row?.getAttribute("data-app-slug")).toBe("browser");
    expect(row?.getAttribute("data-running")).toBe("false");
    expect(row?.getAttribute("data-state")).toBe("stopped");
    expect(workspaceAppsSelectionStore.get().activeAppId).toBeNull();
    expect(listSpy).toHaveBeenCalled();

    // Clicking the saved Browser row launches a fresh browser tab instead of no-oping on the dead ID.
    const button = row!.querySelector<HTMLButtonElement>("button.scoped-app-row-main")!;
    await act(async () => {
      button.click();
      await Promise.resolve();
    });

    expect(launchSpy).toHaveBeenCalledWith("browser", generalScope, "ws-gen");
    row = host.querySelector<HTMLElement>('[data-testid="scoped-app-row"]');
    expect(row?.getAttribute("data-app-id")).toBe("surface:99aabbcc");
    expect(row?.getAttribute("data-state")).toBe("running");
  });

  it("removes a running core app from General without killing it, keeps it visible until stopped, then hides it", async () => {
    const canvasSaved = makeSaved({
      id: "core:canvas",
      slug: "canvas",
      title: "Canvas",
      core: true,
      source: { kind: "core", slug: "canvas", entry: "index.html" },
      scope: generalScope,
      installed_scopes: [generalScope],
    });
    const canvasRunning = makeActive({
      app_id: "app-canvas-live",
      slug: "canvas",
      title: "Canvas",
      core: true,
      source: { kind: "core", slug: "canvas", entry: "index.html" },
      scope: generalScope,
      installed_scopes: undefined,
    });

    let activeList: ActiveAppInstance[] = [canvasRunning];
    let savedList: SavedWorkspaceApp[] = [canvasSaved];
    const closeSpy = vi.fn(async () => {
      activeList = [];
    });
    const uninstallSpy = vi.fn(async (slug: string) => {
      const updated = { ...canvasSaved, installed_scopes: [] };
      savedList = savedList.map((entry) => (entry.slug === slug ? updated : entry));
      return updated;
    });

    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({ active: activeList, saved: savedList })),
      close: closeSpy,
      uninstall: uninstallSpy,
    });
    __seedAllAppsForTest({ active: activeList, saved: savedList });

    const host = await renderNode(
      <ScopedAppsSidebarSection
        scope={generalScope}
        workspaceId="ws-gen"
        sectionLabel="Apps"
        testId="general-apps-section"
      />,
    );

    const row = () => host.querySelector<HTMLElement>('[data-testid="scoped-app-row"][data-app-slug="canvas"]');
    await openRowMenu(row(), "Canvas");
    const removeBtn = document.querySelector<HTMLButtonElement>('[data-testid="app-menu-remove"]');
    expect(removeBtn?.textContent?.trim()).toBe("Remove from General");
    expect(removeBtn?.getAttribute("data-danger")).toBeNull();
    expect(document.querySelector('[data-testid="app-menu-stop-remove"]')).toBeNull();

    await act(async () => {
      removeBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(uninstallSpy).toHaveBeenCalledExactlyOnceWith("canvas", generalScope);
    expect(closeSpy).not.toHaveBeenCalled();
    expect(row()?.getAttribute("data-state")).toBe("running");

    // Reopening the menu on the still-running app omits Remove from General since it is already removed.
    await openRowMenu(row(), "Canvas");
    expect(document.querySelector('[data-testid="app-menu-remove"]')).toBeNull();

    // Once stopped, the row disappears completely from General.
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="app-menu-stop"]')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(closeSpy).toHaveBeenCalledExactlyOnceWith("app-canvas-live");
    expect(host.querySelector('[data-testid="general-apps-section"]')).toBeNull();
  });

  it("renders a dimmed app-card-drag-preview for a dragged stopped row and cancels without tear-off past the sidebar edge", async () => {
    const stoppedGeneral = makeSaved({
      id: "s-gen",
      slug: "palette",
      title: "Palette",
      scope: generalScope,
      installed_scopes: [generalScope],
    });
    const installSpy = vi.fn(async () => undefined);
    const uninstallSpy = vi.fn(async () => undefined);
    const launchSpy = vi.fn(async () => makeActive({ app_id: "app-p", slug: "palette", title: "Palette" }));
    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({ active: [], saved: [stoppedGeneral] })),
      install: installSpy,
      uninstall: uninstallSpy,
      launch: launchSpy,
    });
    __seedAllAppsForTest({ active: [], saved: [stoppedGeneral] });

    const handlers: ReorderHandlers = {
      reorderWorkspaces: vi.fn(),
      reorderTabs: vi.fn(),
      reorderDisplay: vi.fn(),
      reorderApps: vi.fn(),
      onSidebarAppDrop: (args) => { void executeSidebarAppDrop(args); },
    };

    const host = await renderNode(
      <SidebarDnd handlers={handlers}>
        <div data-testid="sidebar">
          <ScopedAppsSidebarSection
            scope={generalScope}
            workspaceId="ws-gen"
            sectionLabel="Apps"
            testId="general-apps-section"
          />
        </div>
      </SidebarDnd>,
    );

    const sidebar = host.querySelector<HTMLElement>('[data-testid="sidebar"]')!;
    mockElementRect(sidebar, { left: 0, top: 0, width: 260, height: 800 });
    const stoppedWrapper = host.querySelector<HTMLElement>('[data-dnd-id="app-stopped:general:palette"]')!;
    expect(stoppedWrapper).not.toBeNull();
    mockElementRect(stoppedWrapper, { left: 12, top: 80, width: 236, height: 28 });

    await act(async () => {
      dispatchMouse(stoppedWrapper, "mousedown", 80, 94);
      dispatchMouse(document, "mousemove", 110, 94);
    });

    const preview = document.querySelector<HTMLElement>('[data-testid="stopped-app-drag-preview"]');
    expect(preview).not.toBeNull();
    expect(preview?.classList.contains("app-card-drag-preview")).toBe(true);
    expect(preview?.getAttribute("data-stopped")).toBe("true");
    expect(appSidebarDragOutStore.get().active).toBe(false);

    await act(async () => {
      dispatchMouse(document, "mousemove", 360, 140);
      dispatchMouse(document, "mouseup", 360, 140);
      await Promise.resolve();
    });

    expect(appSidebarDragOutStore.get().active).toBe(false);
    expect(uninstallSpy).not.toHaveBeenCalled();
    expect(installSpy).not.toHaveBeenCalled();
    expect(launchSpy).not.toHaveBeenCalled();
  });
});
