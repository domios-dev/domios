import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JsonValue } from "../../../gen/serde_json/JsonValue";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { surfaceControlStore } from "../../lib/surfaceControlStore";
import type { Tab, Workspace } from "../../lib/types";
import {
  __resetWorkspaceAppsStoreForTest,
  __seedAllAppsForTest,
  __setWorkspaceAppsClientForTest,
  workspaceAppsSelectionStore,
  type ActiveAppInstance,
} from "../../lib/workspaceApps";
import { resetWorkspaceAppsDeepLinkForTest } from "../../lib/workspaceAppsDeepLink";
import { BROWSER_SURFACE_CHROME } from "../Surface/browserChrome";
import {
  createFakeStreamTransport,
  type FakeStreamTransport,
} from "../Surface/fakeStreamTransport.testdata";
import type { SurfaceDeclLookup } from "../Surface/surfaceRenderPlan";
import type { SurfaceTransportFactory } from "../Terminal/SurfaceTabView";

vi.mock("../../lib/webApi", async (original) => {
  const mod = await original<typeof import("../../lib/webApi")>();
  return {
    ...mod,
    daemonHttpBase: () => "http://127.0.0.1:7686",
    daemonAuthToken: () => "test-token",
  };
});

const nativeState = vi.hoisted(() => ({
  window: {
    minimize: vi.fn(async () => {}),
    toggleMaximize: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    show: vi.fn(async () => {}),
    focus: vi.fn(async () => {}),
    startDragging: vi.fn(async () => {}),
    isMaximized: vi.fn(async () => false),
    isFocused: vi.fn(async () => true),
    title: vi.fn(async () => "Browser"),
    onWindowStateChange: vi.fn(async () => () => {}),
  },
}));

vi.mock("../../lib/nativeBridge", async (original) => {
  const mod = await original<typeof import("../../lib/nativeBridge")>();
  return {
    ...mod,
    nativeBridge: {
      ...mod.nativeBridge,
      get window() {
        return nativeState.window;
      },
    },
  };
});

import { DetachedAppWindow } from "./DetachedAppWindow";
import { WorkspaceAppHostLayer } from "./WorkspaceAppHostLayer";
import { WorkspaceAppView } from "./WorkspaceAppView";
import type { SurfaceHostTestHooks } from "./WorkspaceAppNativeSurfaceBody";
import {
  __setNativeAppWindowsAdapterForTest,
  type DetachedAppWindowInfo,
  type NativeAppWindowsAdapter,
  type OpenWorkspaceAppWindowParams,
} from "./workspaceAppNativeWindows";
import { workspaceAppWindowStore } from "./workspaceAppWindowStore";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BROWSER_DECL: SurfaceDeclLookup = {
  status: "ready",
  declared: {
    pluginId: "browser",
    surfaceId: "browser",
    renderer: "stream",
    runtime: "browser",
    icon: "globe",
    chrome: BROWSER_SURFACE_CHROME as unknown as JsonValue,
  },
};

function makeBrowserApp(overrides: Partial<ActiveAppInstance> = {}): ActiveAppInstance {
  return {
    app_id: "surface:tab-browser-1",
    slug: "browser",
    workspace_id: "ws-1",
    title: "Browser",
    description: "Live Chromium browser",
    icon: "globe",
    saved: true,
    scope: { kind: "general" },
    bundled_by_plugin: "browser",
    source: {
      kind: "surface",
      plugin_id: "browser",
      surface_id: "browser",
      tab_id: "tab-browser-1",
    },
    serve_url: "",
    controller_tab_id: null,
    controller_tab_title: null,
    revision: 1,
    state: {
      kind: "surface",
      plugin_id: "browser",
      surface_id: "browser",
      tab_id: "tab-browser-1",
      url: "https://domios.dev",
      title: "Domios",
    },
    created_at: 1000,
    ...overrides,
  };
}

function makeWorkspace(): Workspace {
  return {
    id: "ws-1",
    name: "General",
    cwd: "/tmp",
    tabs: ["tab-general", "tab-agent-1"],
    active_tab_id: "tab-general",
    protected: true,
  };
}

function makeTabs(): Record<string, Tab> {
  return {
    "tab-general": {
      id: "tab-general",
      title: "General",
      workspace_id: "ws-1",
      protected: true,
      agent_type: "claude",
      role_profile: "general",
    } as Tab,
    "tab-agent-1": {
      id: "tab-agent-1",
      title: "Elgar",
      workspace_id: "ws-1",
      agent_type: "claude",
    } as Tab,
  };
}

class ImmediateResizeObserver {
  private readonly callback: ResizeObserverCallback;
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
  }
  observe(target: Element) {
    const rect = target.getBoundingClientRect();
    this.callback(
      [{ target, contentRect: rect } as ResizeObserverEntry],
      this as unknown as ResizeObserver,
    );
  }
  unobserve() {}
  disconnect() {}
}

let mounted: { host: HTMLElement; root: Root } | null = null;
let origResizeObserver: typeof ResizeObserver | undefined;
let origRect: typeof HTMLElement.prototype.getBoundingClientRect;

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

function createTrackingTransportFactory() {
  const instances: Array<{ tabId: string; peerId?: string; fake: FakeStreamTransport }> = [];
  const createTransport: SurfaceTransportFactory = (options) => {
    const fake = createFakeStreamTransport();
    instances.push({ tabId: options.tabId, peerId: options.peerId, fake });
    return fake.transport;
  };
  return { instances, createTransport };
}

function makeNativeAdapter() {
  const openWindow = vi.fn(async (params: OpenWorkspaceAppWindowParams): Promise<DetachedAppWindowInfo> => ({
    app_id: params.appId,
    x: params.x ?? 100,
    y: params.y ?? 100,
    width: params.width ?? 900,
    height: params.height ?? 640,
  }));
  const closeWindow = vi.fn(async () => true);
  const focusWindow = vi.fn(async () => true);
  const emitRedock = vi.fn(async () => {});
  const adapter: NativeAppWindowsAdapter = {
    supported: true,
    openWindow,
    focusWindow,
    closeWindow,
    listWindows: vi.fn(async () => []),
    emitRedock,
    listenBounds: async () => () => {},
    listenClosed: async () => () => {},
    listenRedock: async () => () => {},
  };
  return { adapter, openWindow, closeWindow, focusWindow, emitRedock };
}

beforeEach(() => {
  vi.clearAllMocks();
  origResizeObserver = globalThis.ResizeObserver;
  globalThis.ResizeObserver = ImmediateResizeObserver as unknown as typeof ResizeObserver;
  origRect = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = function mockRect(): DOMRect {
    return new DOMRect(0, 0, 960, 640);
  };
  workspaceAppWindowStore.reset();
  __resetWorkspaceAppsStoreForTest();
  resetWorkspaceAppsDeepLinkForTest();
  surfaceControlStore.set("tab-browser-1", false);
  __setListenForTest(async () => () => {});
  __setInvokeForTest(async () => ({ ok: true }) as never);
  nativeState.window.isMaximized.mockResolvedValue(false);
  nativeState.window.isFocused.mockResolvedValue(true);
  nativeState.window.title.mockResolvedValue("Browser");
  nativeState.window.onWindowStateChange.mockResolvedValue(() => {});
});

afterEach(async () => {
  await unmountNode();
  HTMLElement.prototype.getBoundingClientRect = origRect;
  if (origResizeObserver) globalThis.ResizeObserver = origResizeObserver;
  workspaceAppWindowStore.reset();
  __resetWorkspaceAppsStoreForTest();
  resetWorkspaceAppsDeepLinkForTest();
  surfaceControlStore.set("tab-browser-1", false);
  __setNativeAppWindowsAdapterForTest(null);
  __setWorkspaceAppsClientForTest(null);
  __setListenForTest(null);
  __setInvokeForTest(null);
});

describe("Browser hosted in Workspace App frame", () => {
  it("renders StreamSurfaceView (not an iframe) across full, docked, hidden-docked, and floating modes with one Ask route", async () => {
    const browserApp = makeBrowserApp();
    const native = makeNativeAdapter();
    __setNativeAppWindowsAdapterForTest(native.adapter);
    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({ active: [browserApp], saved: [] })),
    });
    __seedAllAppsForTest({ active: [browserApp], saved: [] });

    const { instances, createTransport } = createTrackingTransportFactory();
    const surfaceTestHooks: SurfaceHostTestHooks = {
      declOverride: BROWSER_DECL,
      createTransport,
    };

    workspaceAppsSelectionStore.openApp("ws-1", browserApp.app_id);

    const host = await renderNode(
      <WorkspaceAppHostLayer
        mainView="workspace"
        navigationReady
        workspaces={[makeWorkspace()]}
        activeWorkspaceId="ws-1"
        tabs={makeTabs()}
        onActivateWorkspace={() => {}}
        onClearOverlays={() => {}}
        surfaceTestHooks={surfaceTestHooks}
      >
        <div data-testid="chat-pane">Chat</div>
      </WorkspaceAppHostLayer>,
    );

    // 1. Full mode: StreamSurfaceView mounted inside app host frame, zero iframes.
    const surfaceEl = host.querySelector<HTMLElement>(`[data-testid="workspace-app-surface-${browserApp.app_id}"]`)!;
    expect(surfaceEl).not.toBeNull();
    expect(surfaceEl.getAttribute("data-window-mode")).toBe("full");
    expect(host.querySelector("iframe")).toBeNull();
    expect(host.querySelector('[data-testid="stream-surface"]')).not.toBeNull();

    // Host header has Ask, Dock right, Pop out, More actions.
    expect(host.querySelector('[data-testid="workspace-app-ask-btn"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="workspace-app-dock-btn"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="workspace-app-popout-btn"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="workspace-app-more-trigger"]')).not.toBeNull();

    // Browser's own toolbar stays inside the frame (Back, Forward, Reload, Address, Profile, Take control),
    // while duplicate inner Ask controls (Pick element / Snip and ask) are stripped.
    expect(host.querySelector('button[aria-label="Back"]')).not.toBeNull();
    expect(host.querySelector('button[aria-label="Forward"]')).not.toBeNull();
    expect(host.querySelector('button[aria-label="Reload"]')).not.toBeNull();
    expect(host.querySelector('input[aria-label="Address"]')).not.toBeNull();
    expect(host.querySelector('select[aria-label="Browser profile"]')).not.toBeNull();
    expect(host.querySelector('button[aria-label="Take control"]')).not.toBeNull();
    expect(host.querySelector('button[aria-label="Snip and ask"]')).toBeNull();
    expect(host.querySelector('button[aria-label="Pick element"]')).toBeNull();

    // Fake stream transport connected for tab-browser-1.
    expect(instances).toHaveLength(1);
    expect(instances[0].tabId).toBe("tab-browser-1");
    expect(instances[0].fake.connected()).toBe(true);

    // 2. Switch to Docked (right) mode: same mounted stream surface, no iframe, no remount.
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-dock-btn"]')!.click();
    });
    expect(surfaceEl.getAttribute("data-window-mode")).toBe("docked");
    expect(surfaceEl.getAttribute("data-dock-zone")).toBe("right");
    expect(instances).toHaveLength(1);
    expect(instances[0].fake.connected()).toBe(true);

    // 3. Hide docked panel: stream disconnects cleanly; unhide reconnects.
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-hide-btn"]')!.click();
    });
    expect(surfaceEl.getAttribute("data-dock-hidden")).toBe("true");
    expect(instances[0].fake.connected()).toBe(false);
    expect(instances[0].fake.disconnects()).toBeGreaterThanOrEqual(1);

    await act(async () => {
      workspaceAppWindowStore.toggleAppHidden(browserApp.app_id);
    });
    expect(surfaceEl.getAttribute("data-dock-hidden")).toBeNull();
    expect(instances[0].fake.connected()).toBe(true);

    // 4. Switch to Floating mode: stays hosted in the same frame with resize handle.
    await act(async () => {
      workspaceAppWindowStore.setMode(browserApp.app_id, "ws-1", "floating");
    });
    expect(surfaceEl.getAttribute("data-window-mode")).toBe("floating");
    expect(host.querySelector('[data-testid="workspace-app-float-resize"]')).not.toBeNull();
    expect(host.querySelector("iframe")).toBeNull();
    expect(instances[0].fake.connected()).toBe(true);

    // 5. Pop out to detached window: main window unmounts surface & disconnects stream,
    //    and native window opens for surface:tab-browser-1.
    await act(async () => {
      workspaceAppWindowStore.setMode(browserApp.app_id, "ws-1", "full");
      workspaceAppsSelectionStore.openApp("ws-1", browserApp.app_id);
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-popout-btn"]')!.click();
    });
    expect(native.openWindow).toHaveBeenCalledWith(
      expect.objectContaining({ appId: "surface:tab-browser-1", workspaceId: "ws-1" }),
    );
    expect(host.querySelector(`[data-testid="workspace-app-surface-${browserApp.app_id}"]`)).toBeNull();
    expect(instances[0].fake.connected()).toBe(false);
  });

  it("reconnects the Browser stream transport inside DetachedAppWindow and redocks cleanly", async () => {
    const browserApp = makeBrowserApp({
      controller_tab_id: "tab-agent-1",
      controller_tab_title: "Elgar",
      scope: { kind: "tab", tab_id: "tab-agent-1" },
    });
    const native = makeNativeAdapter();
    __setNativeAppWindowsAdapterForTest(native.adapter);
    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({ active: [browserApp], saved: [] })),
    });
    __seedAllAppsForTest({ active: [browserApp], saved: [] });

    const { instances, createTransport } = createTrackingTransportFactory();
    const host = await renderNode(
      <DetachedAppWindow
        appId={browserApp.app_id}
        workspaceId="ws-1"
        surfaceTestHooks={{ declOverride: BROWSER_DECL, createTransport }}
      />,
    );

    expect(host.querySelector('[data-testid="detached-app-window"]')).not.toBeNull();
    expect(host.querySelector("iframe")).toBeNull();
    expect(host.querySelector('[data-testid="stream-surface"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="workspace-app-connected-agent"]')?.textContent).toContain("Elgar");
    expect(host.querySelector('[data-testid="workspace-app-ask-btn"]')).not.toBeNull();
    expect(host.querySelector('button[aria-label="Snip and ask"]')).toBeNull();

    // Fresh transport connected in the detached window for tab-browser-1.
    expect(instances).toHaveLength(1);
    expect(instances[0].tabId).toBe("tab-browser-1");
    expect(instances[0].fake.connected()).toBe(true);
    expect(instances[0].fake.viewer()).toBeTruthy();

    // Live browser state updates reflect in the detached toolbar address bar.
    await act(async () => {
      instances[0].fake.emitState({
        owner: "Elgar",
        url: "https://example.org/docs",
        title: "Docs",
      });
    });
    const address = host.querySelector<HTMLInputElement>('input[aria-label="Address"]')!;
    expect(address.value).toBe("https://example.org/docs");

    // Return to Domios triggers redock handoff and closes the detached window.
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-redock-btn"]')!.click();
    });
    expect(native.emitRedock).toHaveBeenCalledWith({
      app_id: "surface:tab-browser-1",
      workspace_id: "ws-1",
      target_mode: "full",
    });
    expect(native.closeWindow).toHaveBeenCalledWith("surface:tab-browser-1");
  });

  it("routes Host Ask on an agent-owned Browser to the owning agent with live page state", async () => {
    const askSpy = vi.fn(async () => ({
      ok: true,
      app_id: "surface:tab-browser-1",
      target_tab_id: "tab-agent-1",
      delivery: "written",
    }));
    __setWorkspaceAppsClientForTest({ ask: askSpy });

    const browserApp = makeBrowserApp({
      controller_tab_id: "tab-agent-1",
      controller_tab_title: "Elgar",
      scope: { kind: "tab", tab_id: "tab-agent-1" },
    });
    const { instances, createTransport } = createTrackingTransportFactory();

    const captureSpy = vi.fn(async () => [137, 80, 78, 71, 13, 10, 26, 10]);
    const host = await renderNode(
      <WorkspaceAppView
        app={browserApp}
        agentTabs={[{ id: "tab-agent-1", title: "Elgar" }]}
        generalTab={{ id: "tab-general", title: "General", role_profile: "general" }}
        mode="full"
        askCaptureDeps={{
          captureWindowRegion: captureSpy,
          createThumbnail: async () => "data:image/jpeg;base64,AA==",
        }}
        surfaceTestHooks={{ declOverride: BROWSER_DECL, createTransport }}
      />,
    );

    // Emit live navigation update before asking.
    await act(async () => {
      instances[0].fake.emitState({
        owner: "Elgar",
        url: "https://live-page.example/checkout",
        title: "Checkout",
      });
    });

    // Click Host Ask button, drag a region over the browser body, and submit question.
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="workspace-app-ask-btn"]')!.click();
    });
    const overlay = host.querySelector<HTMLElement>('[data-testid="surface-snip"]')!;
    expect(overlay).not.toBeNull();
    // Surface body is pointer-shielded while Ask snip overlay is active.
    expect(
      host.querySelector('[data-testid="workspace-app-native-surface"]')?.getAttribute("data-pointer-shielded"),
    ).toBe("true");

    await act(async () => {
      overlay.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, clientX: 40, clientY: 60, pointerId: 1, button: 0 }),
      );
    });
    await act(async () => {
      overlay.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, clientX: 240, clientY: 180, pointerId: 1, buttons: 1 }),
      );
    });
    await act(async () => {
      overlay.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, clientX: 240, clientY: 180, pointerId: 1, button: 0 }),
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    expect(captureSpy).toHaveBeenCalledWith(
      expect.objectContaining({ x: 40, y: 60, width: 200, height: 120 }),
    );
    const textarea = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Your question"]')!;
    expect(textarea).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, "Why is the checkout button disabled?");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(askSpy).toHaveBeenCalledWith(
      "surface:tab-browser-1",
      expect.objectContaining({
        question: "Why is the checkout button disabled?",
        target_tab_id: "tab-agent-1",
        state: expect.objectContaining({
          url: "https://live-page.example/checkout",
          title: "Checkout",
        }),
      }),
    );
  });
});
