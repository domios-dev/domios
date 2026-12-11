import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  MultiplexerActionsContext,
  MuxStateStoreContext,
  type MultiplexerActionsContextType,
} from "../../store/multiplexer/context";
import { createMuxStateStore } from "../../store/multiplexer/selectorStore";
import type { PluginTrayEntry, PluginTrayResponse } from "./usePluginTray";
import { KeepAwakeTray } from "./KeepAwakeTray";
import { KEEP_AWAKE_TRAY_ID, resetPinnedTrayCacheForTest } from "./pluginTrayPinStore";

const backend = vi.hoisted(() => ({
  invoke: vi.fn(),
  listener: undefined as undefined | ((event: { payload: { kind: string } }) => void),
}));

vi.mock("../../lib/bridge", () => ({
  invoke: backend.invoke,
  listen: async (_name: string, handler: typeof backend.listener) => {
    backend.listener = handler;
    return () => {
      backend.listener = undefined;
    };
  },
}));

vi.mock("../shared/AnchoredPopover", () => ({
  AnchoredPopover: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
    open ? children : null,
}));

import { PluginTray } from "./PluginTray";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function makeEntry(overrides: Partial<PluginTrayEntry> = {}): PluginTrayEntry {
  return {
    pluginId: "demo-runtime",
    displayName: "Demo Runtime",
    icon: "cpu",
    iconSvg: null,
    iconColor: null,
    label: "Runtime",
    refreshMs: 10_000,
    snapshot: {
      visible: true,
      badge: "14G",
      tone: "active",
      tooltip: "Demo Runtime: 14 GB",
      title: "Local Models",
      subtitle: "1 model loaded",
      metrics: [
        { label: "VRAM", value: "14.2 / 24 GB" },
        { label: "Loaded", value: "1" },
      ],
      items: [
        {
          id: "m1",
          title: "Qwen3 32B",
          detail: "Q4 · 14.2 GB",
          tone: "active",
          actions: [{ id: "unload", label: "Unload", tone: "warning" }],
        },
      ],
      actions: [{ id: "stop_all", label: "Stop all", tone: "error" }],
    },
    ...overrides,
  };
}

let plugins: PluginTrayEntry[] = [];
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

async function openPluginFromTray(pluginId: string) {
  const toggle = host.querySelector<HTMLButtonElement>('[data-testid="plugin-tray-toggle"]')!;
  await act(async () => toggle.click());
  const tile = host.querySelector<HTMLButtonElement>(`[data-testid="plugin-tray-tile-${pluginId}"]`)!;
  await act(async () => tile.click());
}

beforeEach(async () => {
  localStorage.removeItem("domios.pluginTray.pinned");
  resetPinnedTrayCacheForTest();
  plugins = [
    makeEntry(),
    makeEntry({
      pluginId: "hidden-plugin",
      displayName: "Hidden",
      snapshot: { visible: false, tone: "idle" },
    }),
  ];
  backend.invoke.mockReset();
  backend.invoke.mockImplementation(
    async (command: string, args?: { pluginId?: string; actionId?: string; itemId?: string }) => {
      if (command === "plugin_tray") {
        return { plugins } satisfies PluginTrayResponse;
      }
      if (command === "plugin_tray_action" && args?.pluginId === "demo-runtime") {
        const updated = makeEntry({
          snapshot: {
            visible: true,
            badge: args.actionId === "unload" ? "0G" : "off",
            tone: "idle",
            title: "Local Models",
            subtitle: args.itemId ? `Unloaded ${args.itemId}` : "Stopped all",
            metrics: [{ label: "VRAM", value: "0 / 24 GB" }],
            items: [],
            actions: [],
          },
        });
        plugins = [updated, plugins[1]];
        return updated;
      }
      throw new Error(`unexpected command: ${command}`);
    },
  );

  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(<PluginTray />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  localStorage.removeItem("domios.pluginTray.pinned");
  resetPinnedTrayCacheForTest();
});

it("starts collapsed behind the chevron toggle, opens the icon tray flyout, and drills into a plugin detail popover", async () => {
  const toggle = host.querySelector<HTMLButtonElement>('[data-testid="plugin-tray-toggle"]');
  expect(toggle).not.toBeNull();
  expect(toggle?.getAttribute("aria-label")).toBe("Plugin tray (1)");
  // Normal healthy/active plugins do not draw noisy attention dots on the tray chevron or tiles.
  expect(host.querySelector('[data-testid="plugin-tray-toggle-dot"]')).toBeNull();
  expect(host.querySelector('[data-testid="plugin-tray-demo-runtime"]')).toBeNull();
  expect(host.querySelector('[data-testid="plugin-tray-flyout"]')).toBeNull();

  await act(async () => toggle!.click());
  const flyout = host.querySelector('[data-testid="plugin-tray-flyout"]');
  expect(flyout).not.toBeNull();
  const tile = flyout?.querySelector<HTMLButtonElement>('[data-testid="plugin-tray-tile-demo-runtime"]');
  expect(tile).not.toBeNull();
  expect(tile?.textContent).toContain("14G");
  expect(tile?.querySelector(".ct-plugin-tray__tile-dot")).toBeNull();
  expect(flyout?.querySelector('[data-testid="plugin-tray-tile-hidden-plugin"]')).toBeNull();

  await act(async () => tile!.click());
  expect(host.querySelector('[data-testid="plugin-tray-flyout"]')).toBeNull();
  const popover = host.querySelector('[data-testid="plugin-tray-popover-demo-runtime"]');
  expect(popover).not.toBeNull();
  expect(popover?.textContent).toContain("Local Models");
  expect(popover?.textContent).toContain("1 model loaded");
  expect(popover?.textContent).toContain("VRAM");
  expect(popover?.textContent).toContain("14.2 / 24 GB");
  expect(popover?.textContent).toContain("Qwen3 32B");
  expect(popover?.textContent).toContain("Unload");
  expect(popover?.textContent).toContain("Stop all");

  const backBtn = popover?.querySelector<HTMLButtonElement>('[data-testid="plugin-tray-back"]');
  expect(backBtn).not.toBeNull();
  await act(async () => backBtn!.click());
  expect(host.querySelector('[data-testid="plugin-tray-flyout"]')).not.toBeNull();
  expect(host.querySelector('[data-testid="plugin-tray-popover-demo-runtime"]')).toBeNull();
});

it("pins and unpins plugins to the titlebar, persists to localStorage, and hides chevron when all visible plugins are pinned", async () => {
  await openPluginFromTray("demo-runtime");
  const pinBtn = host.querySelector<HTMLButtonElement>('[data-testid="plugin-tray-pin-demo-runtime"]')!;
  expect(pinBtn.getAttribute("aria-pressed")).toBe("false");

  await act(async () => pinBtn.click());
  expect(JSON.parse(localStorage.getItem("domios.pluginTray.pinned") ?? "[]")).toEqual([
    KEEP_AWAKE_TRAY_ID,
    "demo-runtime",
  ]);
  const pinnedTrigger = host.querySelector<HTMLButtonElement>('[data-testid="plugin-tray-demo-runtime"]');
  expect(pinnedTrigger).not.toBeNull();
  expect(pinnedTrigger?.textContent).toContain("14G");
  expect(host.querySelector('[data-testid="plugin-tray-pin-demo-runtime"]')?.getAttribute("aria-pressed")).toBe("true");

  // Clicking the pinned trigger closes the open popover; with all visible plugins pinned, the chevron hides cleanly.
  await act(async () => pinnedTrigger!.click());
  expect(host.querySelector('[data-testid="plugin-tray-popover-demo-runtime"]')).toBeNull();
  expect(host.querySelector('[data-testid="plugin-tray-toggle"]')).toBeNull();

  // Clicking the pinned trigger opens its detail popover directly (no back button since it wasn't opened from tray).
  await act(async () => pinnedTrigger!.click());
  expect(host.querySelector('[data-testid="plugin-tray-popover-demo-runtime"]')).not.toBeNull();
  expect(host.querySelector('[data-testid="plugin-tray-back"]')).toBeNull();

  // Unpinning returns the plugin to the collapsed chevron tray.
  await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="plugin-tray-pin-demo-runtime"]')!.click());
  expect(JSON.parse(localStorage.getItem("domios.pluginTray.pinned") ?? "[]")).toEqual([KEEP_AWAKE_TRAY_ID]);
  expect(host.querySelector('[data-testid="plugin-tray-demo-runtime"]')).toBeNull();
  expect(host.querySelector('[data-testid="plugin-tray-toggle"]')).not.toBeNull();
});

it("keeps Keep Awake pinned by default and moves it into the chevron tray when unpinned", async () => {
  backend.invoke.mockImplementation(async (command: string) => {
    if (command === "plugin_tray") return { plugins } satisfies PluginTrayResponse;
    if (command === "keepawake_status") {
      return { active: false, display: false, expires_at: null, gnome_policy: false, system_block: false };
    }
    throw new Error(`unexpected command: ${command}`);
  });
  await act(async () => {
    root.render(
      <>
        <PluginTray />
        <KeepAwakeTray />
      </>,
    );
  });

  // Pinned in titlebar by default; not duplicated inside the chevron flyout.
  const keepAwakeTrigger = host.querySelector<HTMLButtonElement>('[data-testid="keepawake-tray"]');
  expect(keepAwakeTrigger).not.toBeNull();
  expect(host.querySelector('[data-testid="plugin-tray-toggle"]')?.getAttribute("aria-label")).toBe("Plugin tray (1)");

  // Open Keep Awake and unpin it -> disappears from Titlebar and joins the chevron flyout.
  await act(async () => keepAwakeTrigger!.click());
  const unpinBtn = host.querySelector<HTMLButtonElement>(`[data-testid="plugin-tray-pin-${KEEP_AWAKE_TRAY_ID}"]`);
  expect(unpinBtn?.getAttribute("aria-pressed")).toBe("true");
  await act(async () => unpinBtn!.click());
  expect(host.querySelector('[data-testid="keepawake-tray"]')).toBeNull();
  expect(host.querySelector('[data-testid="plugin-tray-toggle"]')?.getAttribute("aria-label")).toBe("Plugin tray (2)");

  // Open chevron flyout -> Keep Awake tile is present, opens popover with Back, and pins back to Titlebar.
  await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="plugin-tray-toggle"]')!.click());
  const tile = host.querySelector<HTMLButtonElement>(`[data-testid="plugin-tray-tile-${KEEP_AWAKE_TRAY_ID}"]`);
  expect(tile).not.toBeNull();
  await act(async () => tile!.click());
  expect(host.querySelector('[data-testid="keepawake-popover"]')).not.toBeNull();
  expect(host.querySelector('[data-testid="plugin-tray-back"]')).not.toBeNull();

  await act(async () => host.querySelector<HTMLButtonElement>(`[data-testid="plugin-tray-pin-${KEEP_AWAKE_TRAY_ID}"]`)!.click());
  expect(host.querySelector('[data-testid="keepawake-tray"]')).not.toBeNull();
  expect(host.querySelector('[data-testid="plugin-tray-toggle"]')?.getAttribute("aria-label")).toBe("Plugin tray (1)");
});

it("renders clickable tab links for Tab HEX and domios tab tags in metrics and item details", async () => {
  const selectTabByTab = vi.fn(async () => undefined);
  plugins = [
    makeEntry({
      pluginId: "receiver-plugin",
      displayName: "Receiver",
      snapshot: {
        visible: true,
        badge: "Ready",
        tone: "active",
        title: "Receiver",
        metrics: [
          { label: "Target", value: "Tab 46137477" },
          { label: "Fallback", value: '<domios type="tab" id="deadbeef" />' },
        ],
        items: [
          {
            id: "r1",
            title: "Routing",
            detail: 'Sending audio to <domios type="tab" id="46137477" />',
            tone: "active",
          },
        ],
      },
    }),
  ];
  const muxState = {
    workspaces: [{ id: "ws-1", name: "Main", tabs: ["46137477"], active_tab_id: null, cwd: null }],
    teams: [],
    tabs: {
      "46137477": { id: "46137477", title: "Elgar", workspace_id: "ws-1" },
    },
    active_workspace_id: "ws-1",
  };
  const store = createMuxStateStore(() => muxState as never);
  const actions = { selectTabByTab } as unknown as MultiplexerActionsContextType;

  await act(async () => {
    root.render(
      <MuxStateStoreContext.Provider value={store}>
        <MultiplexerActionsContext.Provider value={actions}>
          <PluginTray />
        </MultiplexerActionsContext.Provider>
      </MuxStateStoreContext.Provider>,
    );
  });

  await openPluginFromTray("receiver-plugin");
  const links = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-testid="plugin-tray-tab-link"]'));
  expect(links).toHaveLength(3);
  expect(links[0].textContent).toBe("Elgar");
  expect(links[1].textContent).toBe("Tab deadbeef");
  expect(links[2].textContent).toBe("Elgar");

  await act(async () => links[0].click());
  expect(selectTabByTab).toHaveBeenCalledWith("ws-1", "46137477");
  expect(host.querySelector('[data-testid="plugin-tray-popover-receiver-plugin"]')).toBeNull();
});

it("handles ask-general actions directly via General Agent and closes the popover without calling plugin_tray_action", async () => {
  const focusEvents: Array<{ tabId?: string; workspaceId?: string }> = [];
  const onFocus = (event: Event) => {
    focusEvents.push((event as CustomEvent<{ tabId?: string; workspaceId?: string }>).detail);
  };
  window.addEventListener("codeterm:focus-tab", onFocus);

  plugins = [
    makeEntry({
      pluginId: "local-models",
      displayName: "Local Models",
      snapshot: {
        visible: true,
        badge: "2.0G",
        tone: "idle",
        title: "Local Models",
        subtitle: "NVIDIA GeForce RTX 4090 · 2.0 / 24.0 GB (8%)",
        actions: [
          {
            id: "ask-general",
            label: "Ask General",
            tone: "active",
          },
        ],
      },
    }),
  ];
  backend.invoke.mockImplementation(async (command: string) => {
    if (command === "plugin_tray") return { plugins } satisfies PluginTrayResponse;
    if (command === "chat_send_text") return undefined;
    throw new Error(`unexpected command: ${command}`);
  });
  const muxState = {
    workspaces: [{ id: "ws-general", name: "General", protected: true, tabs: ["gen-tab"], active_tab_id: "gen-tab", cwd: null }],
    teams: [],
    tabs: {
      "gen-tab": { id: "gen-tab", title: "Domios", workspace_id: "ws-general", protected: true },
    },
    active_workspace_id: "ws-general",
  };
  const store = createMuxStateStore(() => muxState as never);

  try {
    await act(async () => {
      root.render(
        <MuxStateStoreContext.Provider value={store}>
          <PluginTray />
        </MuxStateStoreContext.Provider>,
      );
    });

    await openPluginFromTray("local-models");
    const askBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent === "Ask General",
    )!;
    expect(askBtn).not.toBeNull();

    await act(async () => askBtn.click());
    expect(backend.invoke).toHaveBeenCalledWith("chat_send_text", {
      tabId: "gen-tab",
      text: "Help me choose, install, or configure local options for Local Models. Current status: NVIDIA GeForce RTX 4090 · 2.0 / 24.0 GB (8%).",
    });
    expect(backend.invoke).not.toHaveBeenCalledWith("plugin_tray_action", expect.anything());
    expect(focusEvents).toEqual([{ tabId: "gen-tab", workspaceId: "ws-general" }]);
    expect(host.querySelector('[data-testid="plugin-tray-popover-local-models"]')).toBeNull();
  } finally {
    window.removeEventListener("codeterm:focus-tab", onFocus);
  }
});

it("dispatches item and footer actions and renders the refreshed snapshot", async () => {
  await openPluginFromTray("demo-runtime");

  const unloadBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
    (btn) => btn.textContent === "Unload",
  )!;
  await act(async () => unloadBtn.click());

  expect(backend.invoke).toHaveBeenCalledWith("plugin_tray_action", {
    pluginId: "demo-runtime",
    actionId: "unload",
    itemId: "m1",
  });
  expect(host.textContent).toContain("Unloaded m1");
});

it("supports footer actions, manual refresh, and live contribution updates", async () => {
  await openPluginFromTray("demo-runtime");

  const stopAll = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
    (btn) => btn.textContent === "Stop all",
  )!;
  await act(async () => stopAll.click());

  expect(backend.invoke).toHaveBeenCalledWith("plugin_tray_action", {
    pluginId: "demo-runtime",
    actionId: "stop_all",
  });
  expect(host.textContent).toContain("Stopped all");

  const callsBeforeRefresh = backend.invoke.mock.calls.filter(([cmd]) => cmd === "plugin_tray").length;
  const refreshBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!;
  await act(async () => refreshBtn.click());
  expect(backend.invoke).toHaveBeenCalledWith("plugin_tray_action", {
    pluginId: "demo-runtime",
    actionId: "refresh",
  });
  const callsAfterRefresh = backend.invoke.mock.calls.filter(([cmd]) => cmd === "plugin_tray").length;
  expect(callsAfterRefresh).toBeGreaterThan(callsBeforeRefresh);

  plugins = [
    makeEntry({
      pluginId: "demo-runtime",
      snapshot: {
        visible: true,
        badge: "2",
        tone: "warning",
        title: "Updated",
        actions: [
          { id: "refresh", label: "Refresh", tone: "idle" },
          { id: "stop_all", label: "Stop all", tone: "error" },
        ],
      },
    }),
  ];
  await act(async () => {
    backend.listener?.({ payload: { kind: "titlebar_tray" } });
  });
  const updatedPopover = host.querySelector('[data-testid="plugin-tray-popover-demo-runtime"]')!;
  expect(updatedPopover.textContent).toContain("Updated");
  expect(
    Array.from(updatedPopover.querySelectorAll("button")).filter((btn) => btn.textContent === "Refresh"),
  ).toHaveLength(0);
  // Warning/error tones still surface an attention dot on the chevron toggle.
  expect(host.querySelector('[data-testid="plugin-tray-toggle-dot"]')).not.toBeNull();
});

it("shows an accessible inline alert when a tray action fails", async () => {
  await openPluginFromTray("demo-runtime");

  backend.invoke.mockImplementation(async (command: string) => {
    if (command === "plugin_tray_action") {
      throw new Error("grant denied");
    }
    return { plugins } satisfies PluginTrayResponse;
  });

  const unloadBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
    (btn) => btn.textContent === "Unload",
  )!;
  await act(async () => unloadBtn.click());

  const alert = host.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain("grant denied");
});
