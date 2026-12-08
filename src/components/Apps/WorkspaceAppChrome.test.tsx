import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import type { Tab, Workspace } from "../../lib/types";
import {
  __resetWorkspaceAppsStoreForTest,
  __seedAllAppsForTest,
  __seedWorkspaceAppsForTest,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
} from "../../lib/workspaceApps";
import { WorkspaceAppHostLayer } from "./WorkspaceAppHostLayer";
import { WorkspaceAppView } from "./WorkspaceAppView";
import {
  ScopedAppsSidebarSection,
  resetScopedAppsDisclosureForTest,
} from "./WorkspaceAppsSidebarList";
import {
  __setNativeAppWindowsAdapterForTest,
  type DetachedAppWindowInfo,
  type NativeAppWindowsAdapter,
} from "./workspaceAppNativeWindows";
import { workspaceAppWindowStore } from "./workspaceAppWindowStore";
import { appSurface } from "./surfaceWindowModel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeApp(overrides: Partial<ActiveAppInstance> = {}): ActiveAppInstance {
  return {
    app_id: "app-video",
    slug: "video-studio",
    workspace_id: "ws-1",
    title: "Video Studio",
    description: "Timeline editor",
    icon: "video",
    open_handles: ["open"],
    saved: true,
    source: { kind: "dir", path: "/tmp/video-studio" },
    serve_url: "http://127.0.0.1:45123/index.html", frame_url: "http://127.0.0.1:45123/index.html",
    controller_tab_id: "tab-lumiere",
    controller_tab_title: "Lumiere",
    revision: 1,
    state: { status: "Saved" },
    created_at: 1000,
    ...overrides,
  };
}

function makeWorkspace(): Workspace {
  return { id: "ws-1", name: "Atlas", tabs: ["tab-lumiere"] } as unknown as Workspace;
}

function makeTab(): Tab {
  return { id: "tab-lumiere", title: "Lumiere", agent_type: "claude" } as unknown as Tab;
}

function dispatchPointer(
  target: EventTarget,
  type: "pointerdown" | "pointermove" | "pointerup",
  init: { clientX: number; clientY: number; button?: number },
) {
  const EventCtor = typeof PointerEvent !== "undefined" ? PointerEvent : MouseEvent;
  target.dispatchEvent(
    new EventCtor(type, {
      bubbles: true,
      cancelable: true,
      clientX: init.clientX,
      clientY: init.clientY,
      button: init.button ?? 0,
    }),
  );
}

describe("WorkspaceApp host chrome interactions & cross-app open-link focus", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    __resetWorkspaceAppsStoreForTest();
    workspaceAppWindowStore.reset();
    resetScopedAppsDisclosureForTest();
    __setNativeAppWindowsAdapterForTest(null);
    __setListenForTest(async () => () => {});
    __setInvokeForTest(async () => ({ ok: true }) as never);
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1280 });
    Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 800 });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    __resetWorkspaceAppsStoreForTest();
    workspaceAppWindowStore.reset();
    resetScopedAppsDisclosureForTest();
    __setNativeAppWindowsAdapterForTest(null);
    __setInvokeForTest(null);
    __setListenForTest(null);
  });

  it("renders quiet host chrome with connected agent and exposes mode actions", async () => {
    const app = makeApp({ saved: true });
    await act(async () => {
      root.render(
        <WorkspaceAppView
          app={app}
          workspaceName="Atlas"
          agentTabs={[{ id: "tab-lumiere", title: "Lumiere" }]}
          mode="full"
        />,
      );
    });

    const ownerBtn = host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-bind-trigger"]');
    expect(ownerBtn).not.toBeNull();
    expect(ownerBtn?.getAttribute("aria-label")).toBe("Change agent");
    expect(ownerBtn?.textContent).toContain("Lumiere");

    const askBtn = host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-ask-btn"]');
    const dockBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Dock right"]');
    const floatBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Float window"]');
    const reloadBtn = host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-reload-btn"]');
    const moreBtn = host.querySelector<HTMLButtonElement>('button[aria-label="More actions"]');
    const closeBtn = host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-close-btn"]');

    expect(askBtn?.textContent?.trim()).toBe("Ask");
    expect(dockBtn?.getAttribute("title")).toBe("Dock right");
    expect(floatBtn).not.toBeNull();
    expect(reloadBtn).toBeNull();
    expect(moreBtn).not.toBeNull();
    expect(closeBtn).toBeNull();

    await act(async () => {
      dispatchPointer(moreBtn!, "pointerdown", { clientX: 1000, clientY: 20 });
    });
    const menuItems = Array.from(document.querySelectorAll('[role="menuitem"]')).map((el) => el.textContent?.trim());
    expect(document.querySelectorAll('[role="menu"] [role="group"]')).toHaveLength(0);
    expect(menuItems.some((text) => text?.includes("Change agent"))).toBe(true);
    expect(menuItems.some((text) => text?.includes("Reload app"))).toBe(true);
    expect(menuItems.some((text) => text?.includes("Copy link"))).toBe(true);
    expect(menuItems.some((text) => text?.includes("Developer"))).toBe(true);
    expect(menuItems.some((text) => text?.includes("Open handles"))).toBe(false);
    expect(menuItems.some((text) => text?.includes("Stop app"))).toBe(true);

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="workspace-app-developer-item"]')?.click();
    });
    expect(document.querySelector('[data-testid="workspace-app-open-handles-item"]')?.textContent).toContain(
      "Open handles",
    );
    await act(async () => {
      dispatchPointer(moreBtn!, "pointerdown", { clientX: 1000, clientY: 20 });
    });

    await act(async () => {
      root.render(
        <WorkspaceAppView
          app={makeApp({ saved: true, controller_tab_id: null, controller_tab_title: null })}
          workspaceName="Atlas"
          agentTabs={[{ id: "tab-lumiere", title: "Lumiere" }]}
          mode="full"
        />,
      );
    });
    expect(host.querySelector('[data-testid="workspace-app-bind-trigger"]')).toBeNull();
    expect(host.querySelector('[data-testid="workspace-app-header"]')?.textContent).not.toContain("Atlas");
    expect(host.querySelector('[data-testid="workspace-app-header"]')?.textContent).not.toContain("General");

    await act(async () => {
      dispatchPointer(
        host.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!,
        "pointerdown",
        { clientX: 1000, clientY: 20 },
      );
    });
    const unboundAgentItem = document.querySelector<HTMLButtonElement>('[data-testid="workspace-app-agent-menu-item"]');
    expect(unboundAgentItem?.textContent?.trim()).toBe("Connect to an agent");
    expect(unboundAgentItem?.textContent).not.toContain("…");
    await act(async () => {
      dispatchPointer(
        host.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!,
        "pointerdown",
        { clientX: 1000, clientY: 20 },
      );
    });

    for (const mode of ["docked", "floating", "detached"] as const) {
      await act(async () => {
        root.render(
          <WorkspaceAppView
            app={app}
            workspaceName="Atlas"
            agentTabs={[{ id: "tab-lumiere", title: "Lumiere" }]}
            mode={mode}
          />,
        );
      });
      expect(host.querySelector('[data-testid="workspace-app-close-btn"]')).toBeNull();
      const header = host.querySelector<HTMLElement>('[data-testid="workspace-app-header"]')!;
      const rightButtons = Array.from(header.querySelectorAll<HTMLButtonElement>("button[data-testid]"))
        .map((btn) => btn.getAttribute("data-testid"))
        .filter((id) => id !== "workspace-app-bind-trigger");
      expect(host.querySelector('[data-testid="workspace-app-refresh-btn"]')?.getAttribute("aria-label")).toBe(`Refresh ${app.title}`);
      if (mode === "docked") {
        expect(rightButtons.sort()).toEqual([
          "workspace-app-refresh-btn",
          "workspace-app-ask-btn",
          "workspace-app-float-btn",
          "workspace-app-hide-btn",
          "workspace-app-more-trigger",
        ].sort());
        await act(async () => {
          dispatchPointer(
            host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-more-trigger"]')!,
            "pointerdown",
            { clientX: 1000, clientY: 20 },
          );
        });
        const closeMenuItem = document.querySelector<HTMLButtonElement>(`[data-testid="dock-menu-close-${app.app_id}"]`);
        expect(closeMenuItem?.getAttribute("title")).toBe("Close panel");
        await act(async () => {
          dispatchPointer(
            host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-more-trigger"]')!,
            "pointerdown",
            { clientX: 1000, clientY: 20 },
          );
        });
      } else if (mode === "floating") {
        expect(rightButtons.sort()).toEqual([
          "workspace-app-refresh-btn",
          "workspace-app-ask-btn",
          "workspace-app-dock-btn",
          "workspace-app-full-btn",
          "workspace-app-more-trigger",
        ].sort());
        const floatingDockBtn = host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-dock-btn"]');
        const floatingExpandBtn = host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-full-btn"]');
        expect(floatingDockBtn?.getAttribute("aria-label")).toBe("Dock right");
        expect(floatingDockBtn?.getAttribute("title")).toBe("Dock right");
        expect(floatingExpandBtn?.getAttribute("aria-label")).toBe("Open as tab");
        expect(floatingExpandBtn?.getAttribute("title")).toBe("Open as tab");
        expect(header.querySelector('[data-testid="workspace-app-bind-trigger"]')).not.toBeNull();
      } else {
        expect(rightButtons.sort()).toEqual([
          "workspace-app-refresh-btn",
          "workspace-app-ask-btn",
          "workspace-app-redock-btn",
          "workspace-app-more-trigger",
        ].sort());
      }
    }

    await act(async () => {
      root.render(
        <WorkspaceAppView
          app={makeApp({ app_id: "app-canvas", slug: "canvas", title: "Canvas", icon: "canvas" })}
          agentTabs={[{ id: "tab-lumiere", title: "Lumiere" }]}
          mode="full"
        />,
      );
    });
    expect(host.querySelector<HTMLElement>('[data-testid="workspace-app-header"] [title="Canvas"]')?.textContent).toBe("Canvas");
  });

  it("shows frame health via line/action/Details and never renders app domain state", async () => {
    const healthy = makeApp({ state: { status: "Saved", clip: "intro.mp4" } });
    await act(async () => {
      root.render(<WorkspaceAppView app={healthy} agentTabs={[{ id: "tab-lumiere", title: "Lumiere" }]} mode="full" />);
    });
    const header = host.querySelector<HTMLElement>('[data-testid="workspace-app-header"]')!;
    expect(header.textContent).not.toContain("Saved");
    expect(host.querySelector('[data-testid="workspace-app-backend-status"]')).toBeNull();

    const failedBackend = makeApp({
      backend_runtime: { status: "exited", exit_code: 137, error: "Out of memory" },
    });
    await act(async () => {
      root.render(
        <WorkspaceAppView app={failedBackend} agentTabs={[{ id: "tab-lumiere", title: "Lumiere" }]} mode="full" />,
      );
    });
    const statusBtn = host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-backend-status"]')!;
    expect(statusBtn).not.toBeNull();
    expect(statusBtn.textContent).toContain("Backend stopped");

    await act(async () => {
      statusBtn.click();
    });
    const popover = document.querySelector<HTMLElement>('[data-testid="workspace-app-backend-popover"]')!;
    expect(popover).not.toBeNull();
    expect(popover.textContent).toContain("The backend for Video Studio stopped.");
    expect(popover.querySelector("details")?.open).toBe(false);
    expect(popover.querySelector("pre")?.textContent).toContain("Out of memory");
  });

  it("ignores button pointer down and starts dragging from the header action region", async () => {
    const app = makeApp();
    __seedAllAppsForTest({ active: [app], saved: [] });
    __seedWorkspaceAppsForTest("ws-1", { active: [app], saved: [] });
    workspaceAppWindowStore.setMode(app.app_id, "ws-1", "floating", { width: 1280, height: 800 });

    await act(async () => {
      root.render(
        <WorkspaceAppHostLayer
          mainView="workspace"
          navigationReady
          workspaces={[makeWorkspace()]}
          activeWorkspaceId="ws-1"
          tabs={{ "tab-lumiere": makeTab() }}
          onActivateWorkspace={vi.fn()}
          onClearOverlays={vi.fn()}
        >
          <div>Chat</div>
        </WorkspaceAppHostLayer>,
      );
    });

    const rightRegion = host.querySelector<HTMLElement>(".workspace-app-header-right")!;
    const dockBtn = host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-dock-btn"]')!;
    const surface = host.querySelector<HTMLElement>(`[data-testid="workspace-app-surface-${app.app_id}"]`)!;

    // Pointerdown on a button does not enter drag state.
    await act(async () => {
      dispatchPointer(dockBtn, "pointerdown", { clientX: 500, clientY: 20 });
    });
    expect(surface.getAttribute("data-dragging")).toBeNull();

    // Pointerdown on non-button space inside header-right enters drag state.
    await act(async () => {
      dispatchPointer(rightRegion, "pointerdown", { clientX: 500, clientY: 20 });
    });
    expect(surface.getAttribute("data-dragging")).toBe("true");
    await act(async () => {
      dispatchPointer(window, "pointerup", { clientX: 500, clientY: 20 });
    });
    expect(surface.getAttribute("data-dragging")).toBeNull();
  });

  it("shows a newly registered app when an owner open event arrives", async () => {
    let deliver: ((event: { payload: unknown }) => void) | undefined;
    __setListenForTest(async (name, handler) => {
      if (name === "workspace-app-open-link") deliver = (event) => handler(event as never);
      return () => {};
    });
    __seedAllAppsForTest({ active: [], saved: [] });
    __seedWorkspaceAppsForTest("ws-1", { active: [], saved: [] });
    await act(async () => {
      root.render(<WorkspaceAppHostLayer mainView="workspace" navigationReady workspaces={[makeWorkspace()]}
        activeWorkspaceId="ws-1" tabs={{ "tab-lumiere": makeTab() }}
        onActivateWorkspace={vi.fn()} onClearOverlays={vi.fn()}><div>Chat</div></WorkspaceAppHostLayer>);
    });
    const app = makeApp({ app_id: "new-canvas", slug: "canvas", title: "Canvas" });
    expect(deliver).toBeDefined();
    await act(async () => { deliver!({ payload: { delivery_id: "", app_id: app.app_id, focus: true, instance: app } }); });
    expect(workspaceAppsSelectionStore.get().activeAppId).toBe(app.app_id);
    const surface = host.querySelector<HTMLElement>(`[data-testid="workspace-app-surface-${app.app_id}"]`);
    expect(surface).not.toBeNull();
    expect(surface?.closest<HTMLElement>('[style*="display: none"]')).toBeNull();
  });

  it("restores and displays a remembered pane on an owner CLI open event", async () => {
    let deliver: ((event: { payload: unknown }) => void) | undefined;
    __setListenForTest(async (name, handler) => {
      if (name === "workspace-app-open-link") deliver = (event) => handler(event as never);
      return () => {};
    });
    const old = makeApp({ app_id: "old-canvas", slug: "canvas", title: "Canvas" });
    workspaceAppWindowStore.setActiveWorkspace("ws-1");
    workspaceAppWindowStore.dockApp(old.app_id, "ws-1", "right", { viewport: { width: 1280, height: 800 } });
    workspaceAppWindowStore.rememberIdentity(appSurface(old.app_id), "slug:canvas");
    workspaceAppWindowStore.removeSurface(appSurface(old.app_id));
    __seedAllAppsForTest({ active: [], saved: [] });
    __seedWorkspaceAppsForTest("ws-1", { active: [], saved: [] });
    await act(async () => {
      root.render(<WorkspaceAppHostLayer mainView="workspace" navigationReady workspaces={[makeWorkspace()]}
        activeWorkspaceId="ws-1" tabs={{ "tab-lumiere": makeTab() }}
        onActivateWorkspace={vi.fn()} onClearOverlays={vi.fn()}><div>Chat</div></WorkspaceAppHostLayer>);
    });
    const app = makeApp({ app_id: "reopened-canvas", slug: "canvas", title: "Canvas" });
    expect(deliver).toBeDefined();
    await act(async () => { deliver!({ payload: { delivery_id: "", app_id: app.app_id, focus: true, instance: app } }); });
    expect(workspaceAppWindowStore.get().entries[app.app_id]?.mode).toBe("docked");
    const surface = host.querySelector<HTMLElement>(`[data-testid="workspace-app-surface-${app.app_id}"]`);
    expect(surface).not.toBeNull();
    expect(surface?.closest<HTMLElement>('[style*="display: none"]')).toBeNull();
  });

  it("reveals a running main app on an owner focus:true open event", async () => {
    let deliver: ((event: { payload: unknown }) => void) | undefined;
    __setListenForTest(async (name, handler) => {
      if (name === "workspace-app-open-link") deliver = (event) => handler(event as never);
      return () => {};
    });
    const app = makeApp({ app_id: "app-canvas", slug: "canvas", title: "Canvas" });
    __seedAllAppsForTest({ active: [app], saved: [] });
    __seedWorkspaceAppsForTest("ws-1", { active: [app], saved: [] });
    const activateWorkspace = vi.fn();
    await act(async () => {
      root.render(
        <WorkspaceAppHostLayer mainView="workspace" navigationReady workspaces={[makeWorkspace()]}
          activeWorkspaceId="ws-1" tabs={{ "tab-lumiere": makeTab() }}
          onActivateWorkspace={activateWorkspace} onClearOverlays={vi.fn()}>
          <div>Chat</div>
        </WorkspaceAppHostLayer>,
      );
    });
    expect(workspaceAppsSelectionStore.get().activeAppId).toBeNull();
    expect(deliver).toBeDefined();
    await act(async () => {
      deliver!({ payload: { delivery_id: "", app_id: app.app_id, focus: true, instance: app } });
    });
    expect(workspaceAppsSelectionStore.get().activeAppId).toBe(app.app_id);
    expect(host.querySelectorAll(`[data-testid="workspace-app-surface-${app.app_id}"]`)).toHaveLength(1);
    expect(activateWorkspace).toHaveBeenCalledWith("ws-1");
  });

  it("mounts an agent-opened app (focus:false) in sidebar and remembered dock zone without changing active tab, selection, or keyboard focus", async () => {
    let deliver: ((event: { payload: unknown }) => void) | undefined;
    __setListenForTest(async (name, handler) => {
      if (name === "workspace-app-open-link") deliver = (event) => handler(event as never);
      return () => {};
    });
    const openWindows = new Map<string, DetachedAppWindowInfo>();
    const focusWindow = vi.fn(async (appId: string) => openWindows.has(appId));
    __setNativeAppWindowsAdapterForTest({
      supported: true,
      openWindow: vi.fn(async () => null),
      focusWindow,
      closeWindow: vi.fn(async () => true),
      listWindows: vi.fn(async () => Array.from(openWindows.values())),
      emitRedock: vi.fn(async () => {}),
      listenBounds: async () => () => {},
      listenClosed: async () => () => {},
      listenRedock: async () => () => {},
    });

    const priorDocked = makeApp({
      app_id: "old-canvas",
      slug: "canvas",
      title: "Canvas",
      scope: { kind: "general" },
    });
    const hiddenDocked = makeApp({
      app_id: "app-docked-hidden",
      slug: "audio-studio",
      title: "Audio Studio",
      scope: { kind: "general" },
    });
    const detachedNotes = makeApp({
      app_id: "app-detached-notes",
      slug: "notes",
      title: "Notes",
      scope: { kind: "general" },
    });
    workspaceAppWindowStore.setActiveWorkspace("ws-1");
    workspaceAppWindowStore.dockApp(priorDocked.app_id, "ws-1", "right", { viewport: { width: 1280, height: 800 } });
    workspaceAppWindowStore.rememberIdentity(appSurface(priorDocked.app_id), "slug:canvas");
    workspaceAppWindowStore.removeSurface(appSurface(priorDocked.app_id));
    workspaceAppWindowStore.dockApp(hiddenDocked.app_id, "ws-1", "bottom", { viewport: { width: 1280, height: 800 } });
    workspaceAppWindowStore.toggleAppHidden(hiddenDocked.app_id);
    workspaceAppWindowStore.detachToOsWindow(detachedNotes.app_id, "ws-1", { width: 1280, height: 800 });
    openWindows.set(detachedNotes.app_id, {
      app_id: detachedNotes.app_id,
      x: 80,
      y: 80,
      width: 900,
      height: 600,
    });

    __seedAllAppsForTest({ active: [hiddenDocked, detachedNotes], saved: [] });
    __seedWorkspaceAppsForTest("ws-1", { active: [hiddenDocked, detachedNotes], saved: [] });
    const activateWorkspace = vi.fn();
    const clearOverlays = vi.fn();

    await act(async () => {
      root.render(
        <WorkspaceAppHostLayer
          mainView="workspace"
          navigationReady
          workspaces={[makeWorkspace()]}
          activeWorkspaceId="ws-1"
          tabs={{ "tab-lumiere": makeTab() }}
          onActivateWorkspace={activateWorkspace}
          onClearOverlays={clearOverlays}
          sidebar={
            <ScopedAppsSidebarSection
              scope={{ kind: "general" }}
              workspaceId="ws-1"
              sectionLabel="General apps"
            />
          }
        >
          <div role="tabpanel" aria-label="Active chat">
            <textarea aria-label="Chat composer" />
          </div>
        </WorkspaceAppHostLayer>,
      );
    });

    const composer = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Chat composer"]')!;
    composer.focus();
    expect(document.activeElement).toBe(composer);
    expect(workspaceAppsSelectionStore.get().activeAppId).toBeNull();
    expect(deliver).toBeDefined();

    // 1. Agent opens a brand-new main-mode app (e.g. Browser): appears in sidebar chip, never replaces active tab or steals focus.
    const browserApp = makeApp({
      app_id: "surface:tab-browser-1",
      slug: "browser",
      title: "Browser",
      scope: { kind: "general" },
      source: { kind: "surface", plugin_id: "browser", surface_id: "browser", tab_id: "tab-browser-1" },
      serve_url: "", frame_url: "",
    });
    await act(async () => {
      deliver!({
        payload: {
          delivery_id: "",
          app_id: browserApp.app_id,
          workspace_id: "ws-1",
          slug: "browser",
          reused: false,
          focus: false,
          instance: browserApp,
        },
      });
    });

    const sidebarButtons = Array.from(host.querySelectorAll<HTMLButtonElement>('ul[aria-label="General apps"] button'));
    const browserRowButton = sidebarButtons.find((btn) => (btn.getAttribute("aria-label") ?? "").includes("Browser"));
    expect(browserRowButton).toBeDefined();
    expect(browserRowButton?.getAttribute("aria-current")).toBeNull();
    expect(workspaceAppsSelectionStore.get().activeAppId).toBeNull();
    expect(document.activeElement).toBe(composer);
    expect(activateWorkspace).not.toHaveBeenCalled();
    expect(clearOverlays).not.toHaveBeenCalled();

    // 2. Agent reopens an app with remembered dock placement: mounts in its dock zone without taking selection or focus.
    const reopenedCanvas = makeApp({
      app_id: "reopened-canvas",
      slug: "canvas",
      title: "Canvas",
      scope: { kind: "general" },
    });
    await act(async () => {
      deliver!({
        payload: {
          delivery_id: "",
          app_id: reopenedCanvas.app_id,
          workspace_id: "ws-1",
          slug: "canvas",
          reused: false,
          focus: false,
          instance: reopenedCanvas,
        },
      });
    });

    expect(workspaceAppWindowStore.get().entries[reopenedCanvas.app_id]?.mode).toBe("docked");
    const canvasSurface = host.querySelector<HTMLElement>(`[data-testid="workspace-app-surface-${reopenedCanvas.app_id}"]`);
    expect(canvasSurface).not.toBeNull();
    expect(canvasSurface?.getAttribute("aria-hidden")).toBeNull();
    expect(canvasSurface?.getAttribute("data-app-focus-highlight")).toBeNull();
    expect(workspaceAppsSelectionStore.get().activeAppId).toBeNull();
    expect(document.activeElement).toBe(composer);
    expect(activateWorkspace).not.toHaveBeenCalled();
    expect(clearOverlays).not.toHaveBeenCalled();

    // 3. Agent opens an already-docked hidden app: reveals it in its zone without stealing keyboard focus.
    await act(async () => {
      deliver!({
        payload: {
          delivery_id: "lnk-agent-hidden",
          app_id: hiddenDocked.app_id,
          workspace_id: "ws-1",
          slug: "audio-studio",
          reused: true,
          focus: false,
          handle: "open",
          object: "clip-1",
          payload: { object: "clip-1" },
          instance: hiddenDocked,
        },
      });
    });

    expect(workspaceAppWindowStore.get().zones.bottom.hidden).not.toContain(hiddenDocked.app_id);
    const audioSurface = host.querySelector<HTMLElement>(`[data-testid="workspace-app-surface-${hiddenDocked.app_id}"]`);
    expect(audioSurface?.getAttribute("aria-hidden")).toBeNull();
    expect(audioSurface?.getAttribute("data-app-focus-highlight")).toBeNull();
    expect(workspaceAppsSelectionStore.get().activeAppId).toBeNull();
    expect(document.activeElement).toBe(composer);

    // 4. Agent opens a detached app: does not steal OS window focus.
    await act(async () => {
      deliver!({
        payload: {
          delivery_id: "lnk-agent-detach",
          app_id: detachedNotes.app_id,
          workspace_id: "ws-1",
          slug: "notes",
          reused: true,
          focus: false,
          instance: detachedNotes,
        },
      });
      await Promise.resolve();
    });
    expect(focusWindow).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(composer);
  });

  it("focuses existing docked (including hidden), floating, and detached instances on workspace-app-open-link without replacing full caller or spawning duplicates", async () => {
    const openLinkHandlers = new Set<(event: { payload: unknown }) => void>();
    __setListenForTest(async (eventName, handler) => {
      if (eventName === "workspace-app-open-link") {
        const wrapped = (event: { payload: unknown }) => handler(event as never);
        openLinkHandlers.add(wrapped);
        return () => {
          openLinkHandlers.delete(wrapped);
        };
      }
      return () => {};
    });

    const openWindows = new Map<string, DetachedAppWindowInfo>();
    const focusWindow = vi.fn(async (appId: string) => openWindows.has(appId));
    const adapter: NativeAppWindowsAdapter = {
      supported: true,
      openWindow: vi.fn(async () => null),
      focusWindow,
      closeWindow: vi.fn(async () => true),
      listWindows: vi.fn(async () => Array.from(openWindows.values())),
      emitRedock: vi.fn(async () => {}),
      listenBounds: async () => () => {},
      listenClosed: async () => () => {},
      listenRedock: async () => () => {},
    };
    __setNativeAppWindowsAdapterForTest(adapter);

    const callerFull = makeApp({ app_id: "app-video", slug: "video-studio", title: "Video Studio" });
    const dockedAudio = makeApp({ app_id: "app-audio", slug: "audio-studio", title: "Audio Studio" });
    const floatingCanvas = makeApp({ app_id: "app-canvas", slug: "canvas", title: "Canvas" });
    const detachedNotes = makeApp({ app_id: "app-notes", slug: "notes", title: "Notes" });

    __seedAllAppsForTest({ active: [callerFull, dockedAudio, floatingCanvas, detachedNotes], saved: [] });
    __seedWorkspaceAppsForTest("ws-1", { active: [callerFull, dockedAudio, floatingCanvas, detachedNotes], saved: [] });

    workspaceAppsSelectionStore.openApp("ws-1", callerFull.app_id);
    workspaceAppWindowStore.dockApp(dockedAudio.app_id, "ws-1", "right", { viewport: { width: 1280, height: 800 } });
    workspaceAppWindowStore.toggleAppHidden(dockedAudio.app_id);
    workspaceAppWindowStore.setMode(floatingCanvas.app_id, "ws-1", "floating", { width: 1280, height: 800 });
    workspaceAppWindowStore.detachToOsWindow(detachedNotes.app_id, "ws-1", { width: 1280, height: 800 });
    openWindows.set(detachedNotes.app_id, {
      app_id: detachedNotes.app_id,
      x: 100,
      y: 100,
      width: 900,
      height: 600,
    });

    await act(async () => {
      root.render(
        <WorkspaceAppHostLayer
          mainView="workspace"
          navigationReady
          workspaces={[makeWorkspace()]}
          activeWorkspaceId="ws-1"
          tabs={{ "tab-lumiere": makeTab() }}
          onActivateWorkspace={vi.fn()}
          onClearOverlays={vi.fn()}
        >
          <div>Chat</div>
        </WorkspaceAppHostLayer>,
      );
    });

    const emitOpenLink = (instance: ActiveAppInstance, deliveryId: string) => {
      const payload = {
        delivery_id: deliveryId,
        app_id: instance.app_id,
        workspace_id: instance.workspace_id,
        slug: instance.slug ?? "",
        reused: true,
        focus: true,
        handle: "open",
        object: "obj-1",
        payload: { object: "obj-1" },
        instance,
      };
      for (const handler of openLinkHandlers) handler({ payload });
    };

    await act(async () => {
      emitOpenLink(dockedAudio, "lnk-docked-1");
    });
    expect(workspaceAppWindowStore.get().entries[dockedAudio.app_id]?.mode).toBe("docked");
    expect(workspaceAppWindowStore.get().zones.right.hidden).not.toContain(dockedAudio.app_id);
    expect(workspaceAppsSelectionStore.get().activeAppId).toBe(callerFull.app_id);
    expect(host.querySelectorAll(`[data-testid="workspace-app-surface-${dockedAudio.app_id}"]`)).toHaveLength(1);
    expect(
      host.querySelector(`[data-testid="workspace-app-surface-${dockedAudio.app_id}"]`)?.getAttribute(
        "data-app-focus-highlight",
      ),
    ).toBe("true");

    await act(async () => {
      emitOpenLink(floatingCanvas, "lnk-float-1");
    });
    expect(workspaceAppWindowStore.get().entries[floatingCanvas.app_id]?.mode).toBe("floating");
    expect(workspaceAppsSelectionStore.get().activeAppId).toBe(callerFull.app_id);
    expect(host.querySelectorAll(`[data-testid="workspace-app-surface-${floatingCanvas.app_id}"]`)).toHaveLength(1);
    expect(
      host.querySelector(`[data-testid="workspace-app-surface-${floatingCanvas.app_id}"]`)?.getAttribute(
        "data-app-focus-highlight",
      ),
    ).toBe("true");

    await act(async () => {
      emitOpenLink(detachedNotes, "lnk-detach-1");
      await Promise.resolve();
    });
    expect(focusWindow).toHaveBeenCalledWith(detachedNotes.app_id);
    expect(workspaceAppWindowStore.get().entries[detachedNotes.app_id]?.mode).toBe("detached");
    expect(workspaceAppsSelectionStore.get().activeAppId).toBe(callerFull.app_id);
    expect(host.querySelector(`[data-testid="workspace-app-surface-${detachedNotes.app_id}"]`)).toBeNull();
  });
});
