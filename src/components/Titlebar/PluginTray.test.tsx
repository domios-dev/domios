import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PluginTrayEntry, PluginTrayResponse } from "./usePluginTray";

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
});

it("starts collapsed behind the chevron toggle, opens the icon tray flyout, and drills into a plugin detail popover", async () => {
  const toggle = host.querySelector<HTMLButtonElement>('[data-testid="plugin-tray-toggle"]');
  expect(toggle).not.toBeNull();
  expect(toggle?.getAttribute("aria-label")).toBe("Plugin tray (1)");
  expect(host.querySelector('[data-testid="plugin-tray-toggle-dot"]')).not.toBeNull();
  expect(host.querySelector('[data-testid="plugin-tray-demo-runtime"]')).toBeNull();
  expect(host.querySelector('[data-testid="plugin-tray-flyout"]')).toBeNull();

  await act(async () => toggle!.click());
  const flyout = host.querySelector('[data-testid="plugin-tray-flyout"]');
  expect(flyout).not.toBeNull();
  const tile = flyout?.querySelector<HTMLButtonElement>('[data-testid="plugin-tray-tile-demo-runtime"]');
  expect(tile).not.toBeNull();
  expect(tile?.textContent).toContain("14G");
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
  expect(JSON.parse(localStorage.getItem("domios.pluginTray.pinned") ?? "[]")).toEqual(["demo-runtime"]);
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
  expect(JSON.parse(localStorage.getItem("domios.pluginTray.pinned") ?? "[]")).toEqual([]);
  expect(host.querySelector('[data-testid="plugin-tray-demo-runtime"]')).toBeNull();
  expect(host.querySelector('[data-testid="plugin-tray-toggle"]')).not.toBeNull();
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
  const callsAfterRefresh = backend.invoke.mock.calls.filter(([cmd]) => cmd === "plugin_tray").length;
  expect(callsAfterRefresh).toBeGreaterThan(callsBeforeRefresh);

  plugins = [
    makeEntry({
      pluginId: "demo-runtime",
      snapshot: { visible: true, badge: "2", tone: "warning", title: "Updated" },
    }),
  ];
  await act(async () => {
    backend.listener?.({ payload: { kind: "titlebar_tray" } });
  });
  expect(host.querySelector('[data-testid="plugin-tray-popover-demo-runtime"]')?.textContent).toContain("Updated");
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
