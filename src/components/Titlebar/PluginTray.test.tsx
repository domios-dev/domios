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

beforeEach(async () => {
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
});

it("renders only visible tray plugins and opens a popover with metrics, items, and actions", async () => {
  const trigger = host.querySelector<HTMLButtonElement>('[data-testid="plugin-tray-demo-runtime"]');
  expect(trigger).not.toBeNull();
  expect(trigger?.textContent).toContain("14G");
  expect(host.querySelector('[data-testid="plugin-tray-hidden-plugin"]')).toBeNull();

  await act(async () => trigger!.click());
  const popover = host.querySelector('[data-testid="plugin-tray-popover-demo-runtime"]');
  expect(popover).not.toBeNull();
  expect(popover?.textContent).toContain("Local Models");
  expect(popover?.textContent).toContain("1 model loaded");
  expect(popover?.textContent).toContain("VRAM");
  expect(popover?.textContent).toContain("14.2 / 24 GB");
  expect(popover?.textContent).toContain("Qwen3 32B");
  expect(popover?.textContent).toContain("Unload");
  expect(popover?.textContent).toContain("Stop all");
});

it("dispatches item and footer actions and renders the refreshed snapshot", async () => {
  const trigger = host.querySelector<HTMLButtonElement>('[data-testid="plugin-tray-demo-runtime"]')!;
  await act(async () => trigger.click());

  const unloadBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
    (btn) => btn.textContent === "Unload",
  )!;
  await act(async () => unloadBtn.click());

  expect(backend.invoke).toHaveBeenCalledWith("plugin_tray_action", {
    pluginId: "demo-runtime",
    actionId: "unload",
    itemId: "m1",
  });
  expect(trigger.textContent).toContain("0G");
  expect(host.textContent).toContain("Unloaded m1");
});

it("supports footer actions, manual refresh, and live contribution updates", async () => {
  const trigger = host.querySelector<HTMLButtonElement>('[data-testid="plugin-tray-demo-runtime"]')!;
  await act(async () => trigger.click());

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
  expect(trigger.textContent).toContain("2");
});

it("shows an accessible inline alert when a tray action fails", async () => {
  const trigger = host.querySelector<HTMLButtonElement>('[data-testid="plugin-tray-demo-runtime"]')!;
  await act(async () => trigger.click());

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
  expect(alert).not.toBeNull();
  expect(alert?.textContent).toContain("grant denied");
});
