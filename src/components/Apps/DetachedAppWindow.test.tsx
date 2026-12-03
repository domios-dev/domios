import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import {
  __resetWorkspaceAppsStoreForTest,
  __seedAllAppsForTest,
  __setWorkspaceAppsClientForTest,
  type ActiveAppInstance,
} from "../../lib/workspaceApps";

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
    title: vi.fn(async () => "PC Monitor"),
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

vi.mock("../../lib/keybindings", async (original) => ({
  ...(await original<typeof import("../../lib/keybindings")>()),
  isMac: false,
}));

import { DetachedAppWindow } from "./DetachedAppWindow";
import { WorkspaceAppView } from "./WorkspaceAppView";
import {
  __setNativeAppWindowsAdapterForTest,
  type NativeAppWindowsAdapter,
} from "./workspaceAppNativeWindows";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeActiveApp(overrides: Partial<ActiveAppInstance> = {}): ActiveAppInstance {
  return {
    app_id: "app-detached-1",
    slug: "pc-monitor",
    workspace_id: "ws-1",
    title: "PC Monitor",
    description: "Hardware telemetry",
    icon: "layout",
    open_handles: ["alert"],
    saved: false,
    source: { kind: "dir", path: "/tmp/pc-monitor" },
    serve_url: "http://127.0.0.1:45123/index.html",
    controller_tab_id: "tab-dante",
    controller_tab_title: "Dante",
    revision: 1,
    state: null,
    created_at: 1000,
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

function makeAdapter(closeWindow = vi.fn(async () => true)): NativeAppWindowsAdapter {
  return {
    supported: true,
    openWindow: vi.fn(async () => null),
    focusWindow: vi.fn(async () => true),
    closeWindow,
    listWindows: vi.fn(async () => []),
    emitRedock: vi.fn(async () => {}),
    listenBounds: async () => () => {},
    listenClosed: async () => () => {},
    listenRedock: async () => () => {},
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  document.title = "";
  __resetWorkspaceAppsStoreForTest();
  __setNativeAppWindowsAdapterForTest(makeAdapter());
  __setListenForTest(async () => () => {});
  __setInvokeForTest(async () => ({ ok: true }) as never);
  nativeState.window.isMaximized.mockResolvedValue(false);
  nativeState.window.isFocused.mockResolvedValue(true);
  nativeState.window.title.mockResolvedValue("PC Monitor");
  nativeState.window.onWindowStateChange.mockResolvedValue(() => {});
});

afterEach(async () => {
  vi.useRealTimers();
  await unmountNode();
  document.title = "";
  __resetWorkspaceAppsStoreForTest();
  __setNativeAppWindowsAdapterForTest(null);
  __setInvokeForTest(null);
  __setListenForTest(null);
});

describe("DetachedAppWindow frameless chrome", () => {
  it("renders draggable 40px loading header with window controls, then switches to couldn't-load state after 8s timeout", async () => {
    vi.useFakeTimers();
    const closeWindow = vi.fn(async () => true);
    __setNativeAppWindowsAdapterForTest(makeAdapter(closeWindow));
    __setWorkspaceAppsClientForTest({
      list: vi.fn(() => new Promise<never>(() => {})),
    });

    const host = await renderNode(<DetachedAppWindow appId="app-pending" workspaceId="ws-1" />);
    await act(async () => {
      await Promise.resolve();
    });

    const header = host.querySelector<HTMLElement>('[data-testid="workspace-app-header"]')!;
    expect(header).not.toBeNull();
    expect(header.getAttribute("data-state")).toBe("loading");
    expect(header.hasAttribute("data-tauri-drag-region")).toBe(true);
    expect(header.querySelector(".workspace-app-icon-tile")?.textContent).toBe("");
    expect(header.querySelector(".workspace-app-header-title")?.textContent).toBe("PC Monitor");
    expect(header.querySelector(".workspace-app-drag-spacer")?.hasAttribute("data-tauri-drag-region")).toBe(true);
    expect(host.querySelector('[data-testid="window-control-minimize"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="window-control-maximize"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="window-control-close"]')).not.toBeNull();
    expect(host.textContent).toContain("Loading workspace app");

    // No button inside the loading header carries data-tauri-drag-region.
    for (const button of Array.from(header.querySelectorAll("button"))) {
      expect(button.hasAttribute("data-tauri-drag-region")).toBe(false);
    }

    // Advance 8 seconds -> couldn't-load state appears with Close window button and working controls.
    await act(async () => {
      vi.advanceTimersByTime(8_000);
    });

    expect(header.getAttribute("data-state")).toBe("error");
    expect(host.textContent).toContain("Couldn't reach Domios to load this app.");
    expect(host.querySelector('[data-testid="window-control-close"]')).not.toBeNull();

    const closeBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.trim() === "Close window",
    );
    expect(closeBtn).not.toBeNull();

    await act(async () => {
      closeBtn!.click();
      await Promise.resolve();
    });
    expect(closeWindow).toHaveBeenCalledWith("app-pending");
  });

  it("shows collapsed Details on fetch error without auto-closing the detached window", async () => {
    const closeWindow = vi.fn(async () => true);
    __setNativeAppWindowsAdapterForTest(makeAdapter(closeWindow));
    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => {
        throw new Error("Connection refused on 127.0.0.1:7686");
      }),
    });

    const host = await renderNode(<DetachedAppWindow appId="app-err" workspaceId="ws-1" />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(closeWindow).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Couldn't reach Domios to load this app.");
    const details = host.querySelector<HTMLDetailsElement>("details");
    expect(details).not.toBeNull();
    expect(details!.open).toBe(false);
    expect(details!.querySelector("summary")?.textContent?.trim()).toBe("Details");
    expect(details!.textContent).toContain("Connection refused on 127.0.0.1:7686");
  });

  it("sets data-window-frame according to platform and maximized state", async () => {
    const app = makeActiveApp();
    __seedAllAppsForTest({ active: [app], saved: [] });

    const host = await renderNode(
      <DetachedAppWindow
        appId={app.app_id}
        workspaceId="ws-1"
        frameStateOverride={{ native: true, platform: "linux", mac: false, maximized: false, focused: true }}
      />,
    );
    const root = host.querySelector<HTMLElement>('[data-testid="detached-app-window"]')!;
    expect(root.getAttribute("data-window-frame")).toBe("inset");
    expect(root.getAttribute("data-maximized")).toBe("false");
    expect(root.getAttribute("data-window-focused")).toBe("true");

    await renderNode(
      <DetachedAppWindow
        appId={app.app_id}
        workspaceId="ws-1"
        frameStateOverride={{ native: true, platform: "linux", mac: false, maximized: true, focused: false }}
      />,
    );
    expect(root.getAttribute("data-window-frame")).toBe("none");
    expect(root.getAttribute("data-maximized")).toBe("true");
    expect(root.getAttribute("data-window-focused")).toBe("false");

    await renderNode(
      <DetachedAppWindow
        appId={app.app_id}
        workspaceId="ws-1"
        frameStateOverride={{ native: true, platform: "windows", mac: false, maximized: false, focused: true }}
      />,
    );
    expect(root.getAttribute("data-window-frame")).toBe("none");

    await renderNode(
      <DetachedAppWindow
        appId={app.app_id}
        workspaceId="ws-1"
        frameStateOverride={{ native: true, platform: "macos", mac: true, maximized: false, focused: true }}
      />,
    );
    expect(root.getAttribute("data-window-frame")).toBe("none");
    const header = host.querySelector<HTMLElement>('[data-testid="workspace-app-header"]')!;
    expect(header.classList.contains("has-chrome-start")).toBe(true);
    expect(header.querySelector(".ct-mac-lights")).not.toBeNull();
  });

  it("applies drag regions only to non-interactive bar regions in detached WorkspaceAppView and renders chrome slots", async () => {
    const app = makeActiveApp();
    const onRedockRight = vi.fn();

    const host = await renderNode(
      <WorkspaceAppView
        app={app}
        workspaceName="Atlas"
        agentTabs={[{ id: "tab-dante", title: "Dante" }]}
        mode="detached"
        windowFocused={false}
        windowChromeStart={<div data-testid="slot-start">start</div>}
        windowChromeEnd={<div data-testid="slot-end">end</div>}
        onRedockRightInDomios={onRedockRight}
      />,
    );

    const header = host.querySelector<HTMLElement>('[data-testid="workspace-app-header"]')!;
    expect(header.classList.contains("is-detached")).toBe(true);
    expect(header.getAttribute("data-window-focused")).toBe("false");
    expect(header.hasAttribute("data-tauri-drag-region")).toBe(true);
    expect(header.querySelector(".workspace-app-header-left")?.hasAttribute("data-tauri-drag-region")).toBe(true);
    expect(header.querySelector(".workspace-app-icon-tile")?.hasAttribute("data-tauri-drag-region")).toBe(true);
    const titleEl = header.querySelector<HTMLElement>(".workspace-app-header-title")!;
    expect(titleEl.hasAttribute("data-tauri-drag-region")).toBe(true);
    expect(titleEl.getAttribute("title")).toBe("PC Monitor");
    expect(header.querySelector(".workspace-app-header-sep")?.hasAttribute("data-tauri-drag-region")).toBe(true);
    expect(header.querySelector(".workspace-app-drag-spacer")?.hasAttribute("data-tauri-drag-region")).toBe(true);

    expect(header.querySelector('[data-testid="slot-start"]')).not.toBeNull();
    expect(header.querySelector('[data-testid="slot-end"]')).not.toBeNull();
    expect(header.querySelector('[data-testid="workspace-app-close-btn"]')).toBeNull();

    expect(header.querySelector('[data-testid="workspace-app-redock-right-btn"]')).toBeNull();
    expect(header.querySelector('[data-testid="workspace-app-reload-btn"]')).toBeNull();

    const redockBtn = header.querySelector<HTMLButtonElement>('[data-testid="workspace-app-redock-btn"]')!;
    expect(redockBtn.getAttribute("aria-label")).toBe("Return to Domios");
    expect(redockBtn.getAttribute("title")).toBe("Return to Domios");

    const moreBtn = header.querySelector<HTMLButtonElement>('[data-testid="workspace-app-more-trigger"]')!;
    expect(moreBtn.getAttribute("title")).toBe("More actions");

    // Open More menu and verify Dock right in Domios, single separator between Window and App groups, and danger Stop app.
    const EventCtor = typeof PointerEvent !== "undefined" ? PointerEvent : MouseEvent;
    await act(async () => {
      moreBtn.dispatchEvent(new EventCtor("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
    });
    const moreMenu = document.querySelector<HTMLElement>('[data-testid="workspace-app-more-menu"]')!;
    expect(moreMenu).not.toBeNull();
    const dockRightItem = moreMenu.querySelector<HTMLButtonElement>('[data-testid="workspace-app-redock-right-item"]')!;
    expect(dockRightItem).not.toBeNull();
    expect(dockRightItem.textContent).toContain("Dock right in Domios");
    expect(moreMenu.querySelectorAll('[role="separator"]')).toHaveLength(1);
    const stopItem = moreMenu.querySelector<HTMLButtonElement>('[data-testid="workspace-app-stop-item"]')!;
    expect(stopItem.getAttribute("data-danger")).toBe("true");

    // No button anywhere in the detached header or open menu may carry data-tauri-drag-region.
    const buttons = [
      ...Array.from(header.querySelectorAll("button")),
      ...Array.from(moreMenu.querySelectorAll("button")),
    ];
    expect(buttons.length).toBeGreaterThan(0);
    for (const btn of buttons) {
      expect(btn.hasAttribute("data-tauri-drag-region")).toBe(false);
    }

    await act(async () => {
      dockRightItem.click();
    });
    expect(onRedockRight).toHaveBeenCalledOnce();
  });

  it("shows the injected detached app title synchronously on the loading header before native window.title() resolves", async () => {
    nativeState.window.title.mockReturnValue(new Promise<string>(() => {}));
    __setWorkspaceAppsClientForTest({
      list: vi.fn(() => new Promise<never>(() => {})),
    });
    const win = window as { __CODETERM_DETACHED_APP__?: { title?: string } };
    win.__CODETERM_DETACHED_APP__ = { title: "Instant Telemetry" };
    try {
      const host = await renderNode(<DetachedAppWindow appId="app-instant" workspaceId="ws-1" />);
      const header = host.querySelector<HTMLElement>('[data-testid="workspace-app-header"]')!;
      expect(header.getAttribute("data-state")).toBe("loading");
      expect(header.querySelector(".workspace-app-header-title")?.textContent).toBe(
        "Instant Telemetry",
      );
    } finally {
      delete win.__CODETERM_DETACHED_APP__;
    }
  });
});
