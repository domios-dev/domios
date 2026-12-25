import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { Notification, ThemeConfig } from "../../lib/types";
import { MultiplexerActionsContext, type MultiplexerActionsContextType } from "../../store/multiplexer/context";
import type { UpdateRow } from "../../lib/updatePanelModel";

const stores = vi.hoisted(() => ({
  mobile: false,
  window: { minimize: vi.fn(), toggleMaximize: vi.fn(), close: vi.fn() },
  account: {
    model: { kind: "error", message: "account-store-error" },
    signIn: vi.fn(),
    signOut: vi.fn(),
  },
  billing: {
    plan: { authority: "billing", fullAccess: false, plan: "pro", status: "unavailable", stale: false, periodEnd: null, cancelAtPeriodEnd: false },
    manage: vi.fn(async () => new Error("billing-store-error")),
  },
  update: { error: "update-store-error", busy: false, checking: false, items: [] as UpdateRow[], rows: [] as UpdateRow[], providerRows: [],
    diagnostics: [], history: [], information: [], checkDetails: [], blockingTabs: [], retry: vi.fn() },
  showPluginTray: false,
}));

vi.mock("../Settings/useAccount", () => ({ useAccount: () => stores.account }));
vi.mock("../../lib/nativeBridge", async (original) => {
  const module = await original<typeof import("../../lib/nativeBridge")>();
  return { ...module, nativeBridge: { ...module.nativeBridge, get window() { return stores.mobile ? undefined : stores.window; } } };
});
vi.mock("../../lib/webApi", async (original) => ({
  ...await original<typeof import("../../lib/webApi")>(), get IS_WEB() { return stores.mobile; },
}));
vi.mock("../../hooks/useSidebarViewport", () => ({ usePhoneViewport: () => stores.mobile }));
vi.mock("../../lib/keybindings", async (original) => ({
  ...await original<typeof import("../../lib/keybindings")>(), isMac: false,
}));
vi.mock("../Settings/useAccountPlan", () => ({ useAccountPlan: () => stores.billing }));
vi.mock("../billing/useDesktopBilling", () => ({ useDesktopBilling: () => ({ subscription: { paid_subscription: { tier: "pro" } } }) }));
vi.mock("../../hooks/useUpdatePanel", () => ({ useUpdatePanel: () => stores.update }));
vi.mock("../../hooks/useUpdate", () => ({ useUpdate: () => ({ phase: "idle", installing: false, downloadedBytes: 0, downloadTotalBytes: null }) }));
vi.mock("./PluginTray", () => ({
  PluginTray: () => stores.showPluginTray
    ? <button type="button" data-testid="plugin-tray-sample" aria-label="Sample Tray" />
    : null,
}));
vi.mock("./KeepAwakeTray", () => ({ KeepAwakeTray: () => <button type="button" data-testid="keepawake-tray" aria-label="Keep Awake" /> }));
vi.mock("./ExtensionsTray", () => ({ ExtensionsTray: () => <button type="button" data-testid="extensions-tray" aria-label="Apps" /> }));
vi.mock("../WebPeerPicker/WebPeerPicker", () => ({ WebPeerPicker: () => null }));

import { Titlebar } from "./Titlebar";

Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  __CODETERM_DEV__: false,
  __APP_VERSION__: "test",
});

function Harness({ locked = false, onAnalytics, onExtensions, withBell = false }: {
  locked?: boolean; onAnalytics?: () => void; onExtensions?: () => void; withBell?: boolean;
}) {
  const [toasts, setToasts] = useState<Notification[]>([]);
  const actions = {
    upsertToast: (toast: Omit<Notification, "timestamp" | "read">) => setToasts((current) => [
      ...current.filter((item) => item.id !== toast.id), { ...toast, timestamp: 1, read: false },
    ]),
  } as unknown as MultiplexerActionsContextType;
  return <MultiplexerActionsContext.Provider value={actions}>
    <Titlebar
      locked={locked}
      theme={{} as ThemeConfig}
      onOpenSettings={() => {}}
      onToggleAnalytics={onAnalytics}
      onOpenExtensions={onExtensions}
      toasts={toasts}
      onDismissToast={(id) => setToasts((current) => current.filter((toast) => toast.id !== id))}
      {...(withBell ? {
        onMarkNotificationRead: () => {},
        onMarkAllNotificationsRead: () => {},
        onDeleteNotification: () => {},
        onClearNotifications: () => {},
        onNavigateToast: () => {},
      } : {})}
    />
  </MultiplexerActionsContext.Provider>;
}

it("keeps an available Update operable beside the keyboard-accessible phone overflow", async () => {
  stores.mobile = true;
  stores.update.error = "";
  stores.update.rows = [{ id: "interface", group: "Interface", name: "Interface", currentVersion: "1", targetVersion: "2",
    alreadyCurrent: false, state: "available" }];
  stores.update.items = stores.update.rows;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const onAnalytics = vi.fn();
  const onExtensions = vi.fn();
  try {
    await act(async () => root.render(<Harness onAnalytics={onAnalytics} onExtensions={onExtensions} />));
    const update = host.querySelector<HTMLButtonElement>('button[aria-label="Update"]')!;
    const overflow = host.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!;
    expect(update.getAttribute("aria-description")).toContain("Updates available");
    await act(async () => update.click());
    expect(update.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector('button[aria-label="Update Interface"]')).not.toBeNull();
    await act(async () => update.click());
    overflow.focus();
    await act(async () => overflow.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })));
    const menu = document.querySelector('[role="menu"][aria-label="More actions"]')!;
    const firstItem = menu.querySelector<HTMLButtonElement>('[role="menuitem"]')!;
    expect(firstItem.textContent).toContain("Apps");
    expect(document.activeElement).toBe(firstItem);
    expect(menu.textContent).toContain("Apps");
    expect(menu.textContent).toContain("Plugins");
    expect(menu.textContent).toContain("Analytics");
    expect(menu.textContent).toContain("Settings");
    const analytics = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitemcheckbox"]')]
      .find(item => item.textContent?.includes("Analytics"))!;
    await act(async () => analytics.click());
    expect(onAnalytics).toHaveBeenCalledOnce();
    expect(update.getAttribute("aria-expanded")).toBe("false");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    stores.mobile = false;
    stores.update.error = "update-store-error";
    stores.update.rows = [];
    stores.update.items = [];
  }
});

it("omits Analytics from both titlebar entries when the shell cannot open it", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Harness />));
    expect(host.querySelector('button[aria-label="Analytics"]')).toBeNull();

    stores.mobile = true;
    await act(async () => root.render(<Harness />));
    const overflow = host.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!;
    overflow.focus();
    await act(async () => overflow.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })));
    const menu = document.querySelector('[role="menu"][aria-label="More actions"]');
    expect(menu?.textContent).toContain("Settings");
    expect(menu?.textContent).not.toContain("Analytics");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    stores.mobile = false;
  }
});

it("keeps account, billing and update errors out of the titlebar status region", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Harness />));
    const titlebar = host.querySelector<HTMLElement>('[data-testid="titlebar"]')!;
    const toast = titlebar.querySelector<HTMLElement>('[data-testid="notification-toast"]');
    const statusRegions = Array.from(titlebar.querySelectorAll<HTMLElement>('[role="status"]'));

    expect(toast?.getAttribute("role")).toBe("status");
    expect(statusRegions).toHaveLength(1);
    expect(statusRegions.every((region) => region.closest('[data-testid="notification-toast"]'))).toBe(true);
    expect(titlebar.querySelector('[role="alert"]')).toBeNull();
    expect(titlebar.querySelector('button[aria-label="Account"]')).not.toBeNull();
    expect(titlebar.querySelector('button[aria-label="Update"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("keeps sign-in and native window controls usable while app settings stay locked before onboarding", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Harness locked />));
    const settings = host.querySelector<HTMLButtonElement>('[data-testid="titlebar-settings"]')!;
    const update = host.querySelector<HTMLButtonElement>('button[aria-label="Update"]')!;
    const account = host.querySelector<HTMLButtonElement>('button[aria-label="Account"]')!;
    expect(settings.disabled).toBe(true);
    expect(update.disabled).toBe(true);
    expect(account.disabled).toBe(false);
    for (const [title, action] of [
      ["Minimize", stores.window.minimize],
      ["Maximize", stores.window.toggleMaximize],
      ["Close", stores.window.close],
    ] as const) {
      const control = host.querySelector<HTMLButtonElement>(`button[title="${title}"]`)!;
      expect(control.disabled).toBe(false);
      await act(async () => control.click());
      expect(action).toHaveBeenCalledOnce();
    }
    await act(async () => account.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 })));
    expect(document.querySelector('[role="menu"]:not([hidden])')).not.toBeNull();
    expect(Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).some((item) => !item.disabled)).toBe(true);
    await act(async () => document.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')!.click());
    expect(stores.account.signIn).toHaveBeenCalledOnce();
    await act(async () => root.render(<Harness />));
    expect(host.querySelector('[data-testid="titlebar-settings"]')).toBe(settings);
    expect(settings.disabled).toBe(false);
    expect(update.disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("orders right-side utility icons as Keep Awake | Apps Analytics | Bell Settings Account Updates", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Harness onExtensions={() => {}} onAnalytics={() => {}} withBell />));
    const titlebar = host.querySelector<HTMLElement>('[data-testid="titlebar"]')!;
    const tray = titlebar.querySelector<HTMLElement>(".ml-auto")!;
    const orderedLabels = Array.from(tray.querySelectorAll<HTMLButtonElement>("button"))
      .filter((btn) => !btn.closest('[data-testid="toast-host"]'))
      .map((btn) => btn.getAttribute("aria-label"));
    expect(orderedLabels).toEqual([
      "Keep Awake",
      "Connect a phone",
      "Apps",
      "Analytics",
      "Notifications",
      "Settings",
      "Account",
      "Update",
    ]);
    const dividers = tray.querySelectorAll(':scope > span[aria-hidden="true"]');
    expect(dividers).toHaveLength(2);
    const keepAwake = tray.querySelector('[data-testid="keepawake-tray"]')!;
    const phoneDoor = tray.querySelector('[data-testid="phone-door-tray"]')!;
    const apps = tray.querySelector('[data-testid="extensions-tray"]')!;
    const analytics = tray.querySelector('button[aria-label="Analytics"]')!;
    const bell = tray.querySelector('button[aria-label="Notifications"]')!;
    expect(keepAwake.compareDocumentPosition(phoneDoor) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(phoneDoor.compareDocumentPosition(dividers[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(dividers[0].compareDocumentPosition(apps) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(analytics.compareDocumentPosition(dividers[1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(dividers[1].compareDocumentPosition(bell) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("renders PluginTray immediately to the left of KeepAwakeTray before the first divider", async () => {
  stores.showPluginTray = true;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Harness onExtensions={() => {}} onAnalytics={() => {}} withBell />));
    const tray = host.querySelector<HTMLElement>('[data-testid="titlebar"] .ml-auto')!;
    const pluginBtn = tray.querySelector('[data-testid="plugin-tray-sample"]')!;
    const keepAwake = tray.querySelector('[data-testid="keepawake-tray"]')!;
    const dividers = tray.querySelectorAll(':scope > span[aria-hidden="true"]');
    expect(pluginBtn.compareDocumentPosition(keepAwake) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(keepAwake.compareDocumentPosition(dividers[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    stores.showPluginTray = false;
  }
});
