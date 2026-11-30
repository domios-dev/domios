import { ensurePluginSnapshot, __resetPluginSnapshotStoreForTest } from "../../lib/pluginSnapshotStore";
import { supportsPluginBubble } from "../../lib/pluginBubbleModel";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, describe, expect, it } from "vitest";
import {
  __setPluginTabMenuForTest,
  handlePluginTabMenuContribution,
  type PluginTabMenuHost,
  type PluginTabMenuState,
} from "../../lib/pluginTabMenu";
import { ReceiverTargetMarks } from "./ReceiverTargetMark";
import { usePluginTabMenu } from "../../lib/pluginTabMenu";

import { __setInvokeForTest } from "../../lib/bridge";
import {
  __resetPluginBubbleCacheForTest,
  __setPluginBubbleFetcherForTest,
} from "../../lib/pluginBubbleCache";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(async () => {
  __resetPluginSnapshotStoreForTest();
  __setInvokeForTest(async <T,>(command: string) => (command === "plugin_manager_snapshot" ? { plugins: [{ id: "real-receiver", capabilities: { status_bubble: true } }, { id: "future-receiver", capabilities: { status_bubble: true } }] } : { title: "Receiver", nodes: [] }) as T);
  await ensurePluginSnapshot();
  __setPluginBubbleFetcherForTest(async () => null);
});
afterEach(() => { __setInvokeForTest(null); __setPluginBubbleFetcherForTest(null); });

const SANITIZED_ICON = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M2 2h20v20H2z"/></svg>';

function menuState(targets: Record<string, string>): PluginTabMenuState {
  return {
    items: [
      {
        pluginId: "real-receiver",
        itemId: "receiver-target",
        label: "Receive events here",
        action: "receiverTarget",
        iconSvg: SANITIZED_ICON,
        iconColor: "#d97757",
      },
      {
        pluginId: "future-receiver",
        itemId: "receiver-target",
        label: "Receive events here",
        action: "receiverTarget",
        iconSvg: SANITIZED_ICON,
        iconColor: "#d97757",
      },
    ],
    receiverTargets: targets,
  };
}

function renderSurface(menu: PluginTabMenuState, tabId = "tab-a") {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
    root.render(<ReceiverTargetMarks menu={menu} tabId={tabId} surface="header" />);
  });
  return { host, root };
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function cleanup(root: Root, host: HTMLElement): void {
  act(() => root.unmount());
  host.remove();
}

describe("receiver_target_mark", () => {
  it("does not duplicate the receiver in the composer", () => {
    const host = document.createElement("div");
    const root = createRoot(host);
    act(() => root.render(<ReceiverTargetMarks menu={menuState({ "real-receiver": "tab-a" })} tabId="tab-a" surface="composer" />));
    expect(host.querySelector("button")).toBeNull();
    cleanup(root, host);
  });
  it("receiver_target_mark renders real and future receiver capabilities with the same accessible surface", () => {
    const menu = menuState({ "real-receiver": "tab-a", "future-receiver": "tab-a" });
    menu.items.push({ ...menu.items[0], itemId: "receiver-target-secondary" });
    const { host, root } = renderSurface(menu);
    const marks = host.querySelectorAll("button[data-receiver-plugin-id]");
    expect(marks).toHaveLength(2);
    expect([...marks].map((mark) => mark.getAttribute("aria-label"))).toEqual([
      "Show real-receiver receiver status",
      "Show future-receiver receiver status",
    ]);
    expect(marks[0]?.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(marks[1]?.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    cleanup(root, host);
  });

  it("receiver_target_mark uses the plugin monogram or known-mark fallback when sanitized icon data is unavailable", () => {
    const menu = menuState({ "real-receiver": "tab-a", lark: "tab-a" });
    menu.items[0] = { ...menu.items[0], iconSvg: null, iconColor: null };
    menu.items.push({
      pluginId: "lark",
      itemId: "receiver-target",
      label: "Receive events here",
      action: "receiverTarget",
      iconSvg: null,
      iconColor: null,
    });
    const { host, root } = renderSurface(menu);
    const customMark = host.querySelector('button[data-receiver-plugin-id="real-receiver"]');
    const monogram = customMark?.querySelector<HTMLElement>('[aria-hidden="true"]');
    expect(monogram?.textContent).toBe("R");
    expect(customMark?.getAttribute("aria-label")).toBe("Show real-receiver receiver status");

    const knownMark = host.querySelector('button[data-receiver-plugin-id="lark"]');
    expect(knownMark?.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(knownMark?.getAttribute("aria-label")).toBe("Show lark receiver status");
    cleanup(root, host);
  });

  it("receiver_target_mark moves bound marks on contributions-changed without retaining a stale tab mark", async () => {
    let warning = true;
    __setPluginBubbleFetcherForTest(async () => warning ? {label:"Receiver",tone:"warn",tooltip:"Receiver unavailable"} : {label:"Receiver",tone:"ok"});
    let current = menuState({ "real-receiver": "tab-a" });
    let notify: (() => void) | null = null;
    const host: PluginTabMenuHost = {
      available: () => true,
      load: async () => current,
      run: async () => current,
      watch: async (onChange) => {
        notify = onChange;
        return () => {
          notify = null;
        };
      },
    };
    __setPluginTabMenuForTest(current, host);
    const rootHost = document.createElement("div");
    document.body.appendChild(rootHost);
    const root = createRoot(rootHost);
    function LiveSurfaces() {
      const menu = usePluginTabMenu();
      return (
        <>
          <section data-tab="a"><ReceiverTargetMarks menu={menu} tabId="tab-a" surface="header" /></section>
          <section data-tab="b"><ReceiverTargetMarks menu={menu} tabId="tab-b" surface="header" /></section>
        </>
      );
    }
    await act(async () => root.render(<LiveSurfaces />));
    await flush();
    expect(rootHost.querySelector('[data-tab="a"] [data-testid="receiver-target-marks-header"]')).not.toBeNull();
    expect(rootHost.querySelector('[data-tab="b"] [data-testid="receiver-target-marks-header"]')).toBeNull();

    expect(rootHost.querySelector('[role="status"]')?.getAttribute("aria-label")).toBe("Receiver unavailable");
    warning = false;
    await act(async () => { notify?.(); });
    expect(rootHost.querySelector('[role="status"]')).toBeNull();

    current = menuState({ "real-receiver": "tab-b" });
    await act(async () => {
      notify?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(rootHost.querySelector('[data-tab="a"] [data-testid="receiver-target-marks-header"]')).toBeNull();
    expect(rootHost.querySelector('[data-tab="b"] [data-testid="receiver-target-marks-header"]')).not.toBeNull();

    current = menuState({});
    await act(async () => {
      notify?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(rootHost.querySelector('[data-tab="a"] [data-testid="receiver-target-marks-header"]')).toBeNull();
    expect(rootHost.querySelector('[data-tab="b"] [data-testid="receiver-target-marks-header"]')).toBeNull();
    cleanup(root, rootHost);
    __setPluginTabMenuForTest({ items: [], receiverTargets: {} }, host);
  });

  it("receiver_target_mark detaches through the host binding operation and remains keyboard reachable", async () => {
    const calls: Array<{ pluginId: string; itemId: string; tabId: string }> = [];
    const host: PluginTabMenuHost = {
      available: () => true,
      load: async () => menuState({ "real-receiver": "tab-a" }),
      run: async (item, tabId) => {
        calls.push({ pluginId: item.pluginId, itemId: item.itemId, tabId });
        return menuState({});
      },
      watch: async () => () => {},
    };
    __setPluginTabMenuForTest(menuState({ "real-receiver": "tab-a" }), host);
    const rootHost = document.createElement("div");
    document.body.appendChild(rootHost);
    const root = createRoot(rootHost);
    function LiveSurface() {
      const menu = usePluginTabMenu();
      return <ReceiverTargetMarks menu={menu} tabId="tab-a" surface="header" />;
    }
    await act(async () => root.render(<LiveSurface />));
    await flush();
    const mark = rootHost.querySelector<HTMLButtonElement>("button[data-receiver-plugin-id]");
    expect(mark?.disabled).toBe(false);
    await act(async () => {
      mark?.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(calls).toEqual([]);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    await act(async () => {
      const detach = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(button => button.textContent?.startsWith("Detach"));
      detach?.click();
      await Promise.resolve();
    });
    expect(calls).toEqual([{ pluginId: "real-receiver", itemId: "receiver-target", tabId: "tab-a" }]);
    expect(rootHost.querySelector("button[data-receiver-plugin-id]")).toBeNull();
    cleanup(root, rootHost);
    __setPluginTabMenuForTest({ items: [], receiverTargets: {} }, host);
  });
});


describe("bubble capability decisions", () => {
  it("requires an explicit capability", () => {
    for (const plugin of [undefined, {}, { capabilities: null }, { capabilities: {} }, { capabilities: { status_bubble: false } }]) {
      expect(supportsPluginBubble(plugin)).toBe(false);
    }
    expect(supportsPluginBubble({ capabilities: { status_bubble: true } })).toBe(true);
  });

  it("keeps providerless receiver controls without requesting a bubble", async () => {
    __resetPluginSnapshotStoreForTest();
    __setInvokeForTest(async <T,>() => ({ plugins: [{ id: "pebble", capabilities: { status_bubble: false } }] }) as T);
    await ensurePluginSnapshot();
    const calls: string[] = [];
    __setPluginBubbleFetcherForTest(async (id) => { calls.push(id); return null; });
    const menu = menuState({ pebble: "tab-a", "real-receiver": "tab-a" });
    menu.items.push({ ...menu.items[0], pluginId: "pebble" });
    const { host, root } = renderSurface(menu);
    await flush();
    expect(host.querySelector('[aria-label="Show pebble receiver status"]')).not.toBeNull();
    expect(calls).toEqual([]);
    cleanup(root, host);
  });

  it("refreshes the displayed metric on status_bubble:invalidate and popover open without reloading the tab menu", async () => {
    __resetPluginBubbleCacheForTest();
    let metric = "88%";
    const calls: Array<{ pluginId: string; refresh: boolean }> = [];
    __setPluginBubbleFetcherForTest(async (pluginId, _cwd, _tabId, refresh) => {
      calls.push({ pluginId, refresh });
      return { label: `real-receiver ${metric}`, tone: "accent" };
    });

    const { host, root } = renderSurface(menuState({ "real-receiver": "tab-a" }));
    await flush();
    const mark = host.querySelector<HTMLButtonElement>("button[data-receiver-plugin-id='real-receiver']");
    expect(mark?.getAttribute("aria-label")).toBe("Show real-receiver receiver status (88%)");
    expect(calls).toEqual([{ pluginId: "real-receiver", refresh: true }]);

    // Daemon-driven invalidation forces a fresh statusBubble computation (refresh=true) without reloading tab menu.
    let menuReloads = 0;
    metric = "64%";
    await act(async () => {
      handlePluginTabMenuContribution("status_bubble:invalidate:real-receiver", () => { menuReloads += 1; });
    });
    await flush();
    expect(menuReloads).toBe(0);
    expect(mark?.getAttribute("aria-label")).toBe("Show real-receiver receiver status (64%)");
    expect(calls[calls.length - 1]).toEqual({ pluginId: "real-receiver", refresh: true });

    // Background completion event reads the updated cache (refresh=false) without reloading tab menu.
    await act(async () => {
      handlePluginTabMenuContribution("status_bubble:real-receiver", () => { menuReloads += 1; });
    });
    await flush();
    expect(menuReloads).toBe(0);
    expect(calls[calls.length - 1]).toEqual({ pluginId: "real-receiver", refresh: false });

    // Opening the popover invalidates once for a fresh reading; clicking while already open does not duplicate.
    const callsBeforeOpen = calls.length;
    metric = "52%";
    await act(async () => {
      mark?.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    });
    await flush();
    expect(calls.length).toBe(callsBeforeOpen + 1);
    expect(calls[calls.length - 1]).toEqual({ pluginId: "real-receiver", refresh: true });
    expect(mark?.getAttribute("aria-label")).toBe("Show real-receiver receiver status (52%)");

    await act(async () => {
      mark?.click();
    });
    await flush();
    expect(calls.length).toBe(callsBeforeOpen + 1);

    cleanup(root, host);
    __resetPluginBubbleCacheForTest();
  });
});
