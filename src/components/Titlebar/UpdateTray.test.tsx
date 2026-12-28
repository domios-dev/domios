import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { UpdateAvailabilitySnapshot } from "../../lib/updateAvailability";
import type { FrontendReleaseSummary } from "../../lib/frontendUpdate/releaseNotes";
import { UPDATE_INTENT_KEY } from "../../lib/updatePanelModel";
import { MultiplexerActionsContext, type MultiplexerActionsContextType } from "../../store/multiplexer/context";

const fake = vi.hoisted(() => ({
  summary: null as FrontendReleaseSummary | null,
  offer: null as { releaseId: string; version: string } | null, check: vi.fn(), install: vi.fn(), plugin: vi.fn(), accept: vi.fn(), hold: vi.fn(),
  availabilityChanged: null as ((event: { payload: UpdateAvailabilitySnapshot }) => void) | null,
  native: {
    phase: "idle" as "idle" | "checking" | "downloading" | "applying" | "success" | "error",
    installing: false,
    error: null as string | null,
    downloadedBytes: 0,
    downloadTotalBytes: null as number | null,
  },
}));
vi.mock("../../lib/updateAvailability", () => ({ checkUpdateAvailability: fake.check }));
vi.mock("../../hooks/useProviderUpdateRows", () => ({ useProviderUpdateRows: () => ({ rows: [], failed: false, refresh: async () => [] }) }));
vi.mock("../../hooks/useUpdate", () => ({ useUpdate: () => ({
  ...fake.native, blocking: fake.native.phase === "applying" || fake.native.phase === "success",
  status: fake.native.phase === "success" ? "restarting" : fake.native.phase,
  applyUpdate: fake.install, captureFailureBoundary: () => ({ frontendRevision: 0, nativeRevision: null }),
}) }));
vi.mock("../../lib/pluginSnapshotStore", () => ({ runPluginSnapshotAction: fake.plugin, ensurePluginSnapshot: async () => ({}), usePluginSnapshotStore: () => ({ snapshot: { plugins: [], marketplace: [] } }) }));
vi.mock("../../lib/frontendUpdate/browser", () => ({
  acceptFrontendUpdate: fake.accept, setFrontendUpdateHeld: fake.hold,
  frontendUpdateOffer: () => fake.offer, subscribeFrontendUpdateOffer: () => () => {},
}));
vi.mock("../../lib/frontendUpdate/releaseNotes", () => ({
  appliedFrontendRelease: () => fake.summary, subscribeAppliedFrontendRelease: () => () => {},
}));
vi.mock("../../lib/bridge", () => ({ listen: async (_event: string, handler: typeof fake.availabilityChanged) => {
  fake.availabilityChanged = handler;
  return () => { fake.availabilityChanged = null; };
} }));
import { UpdatePanelProvider } from "../../hooks/useUpdatePanel";
import { publishProviderUpdateOffer, resetProviderUpdateNoticeStoreForTest } from "../../lib/providerUpdateNoticeStore";
import { UpdateTray } from "./UpdateTray";
import { UpdatePanel } from "../UpdatePanel";
import { UpdateProgressLayer } from "../UpdateProgressLayer";
import { classifyUpdateStatus } from "../../lib/updateStatusModel";

const testActions = { upsertToast: vi.fn() } as unknown as MultiplexerActionsContextType;
function UpdateTrayWithActions() {
  return createElement(MultiplexerActionsContext.Provider, { value: testActions }, createElement(UpdateTray));
}

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const snapshot: UpdateAvailabilitySnapshot = { errors: {}, items: [
  { id: "app", kind: "app", installed: "1.0.0", latest: "2.0.0", compatible: true, state: "update_available", reason: "newer", channel: null },
  { id: "plugin", kind: "plugin", installed: "1.0.0", latest: "2.0.0", compatible: true, state: "update_available", reason: "newer", channel: "official" },
  { id: "frontend", kind: "frontend", installed: "1.0.0", latest: "2.0.0", compatible: true, state: "update_available", reason: "newer", channel: null },
  { id: "core", kind: "plugin", installed: "1.0.0", latest: "2.0.0", compatible: true, state: "core_silent", reason: "silent", channel: "core" },
] };
afterEach(() => {
  resetProviderUpdateNoticeStoreForTest();
  localStorage.clear();
  fake.offer = null;
  fake.summary = null;
  fake.native.phase = "idle";
  fake.native.installing = false;
  fake.native.error = null;
  fake.native.downloadedBytes = 0;
  fake.native.downloadTotalBytes = null;
  vi.clearAllMocks();
});

const coreUnavailable = "Plugin channel unavailable: repository not found or not readable without access (github.com/rollacode/codeterm.git). Domios will retry.";
const communityUnavailable = "Plugin channel unavailable: network unavailable (example.com/community.git). Domios will retry.";

it("keeps an unreachable core channel silent with no panel disclosure", async () => {
  const core: UpdateAvailabilitySnapshot = { items: [
    { ...snapshot.items[0], latest: "1.0.0", state: "up_to_date" },
    { ...snapshot.items[3], id: "claude", installed: "1.14.14", latest: "1.14.4", reason: "local_ahead", channel: "codeterm-core" },
  ], errors: { "codeterm-core": coreUnavailable } };
  fake.check.mockResolvedValue(core);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<UpdatePanelProvider><UpdateTrayWithActions /><UpdatePanel waves={false} /></UpdatePanelProvider>));
    expect(host.querySelector('button[aria-label="Update"]')).toBeNull();
    expect(host.querySelector('button[aria-label^="Update "]:not([aria-label="Update all"])')).toBeNull();
    expect(host.querySelector('[aria-label="Installed plugin ahead of channel"]')).toBeNull();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector("details")).toBeNull();
    const updateAll = host.querySelector<HTMLButtonElement>('button[aria-label="Update all"]')!;
    expect(updateAll.disabled).toBe(true);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("keeps the trigger hidden and skips the toast when the app source fails", async () => {
  fake.check.mockResolvedValue({ errors: { app: "Failed to fetch release: domios-dev/domios: manifest fetch returned HTTP 504" }, items: [
    { id: "app", kind: "app", installed: "1.19.0", latest: "1.19.0", compatible: true, state: "up_to_date", reason: "cached_check", channel: "official" },
  ] });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<UpdatePanelProvider><UpdateTrayWithActions /></UpdatePanelProvider>));
    expect(host.querySelector('button[aria-label="Update"]')).toBeNull();
    expect(host.querySelector('[data-testid="notification-toast"]')).toBeNull();
    expect(testActions.upsertToast).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("keeps local-ahead plugins quiet without a failure badge or panel text", async () => {
  const ahead: UpdateAvailabilitySnapshot = { items: [{ ...snapshot.items[1], id: "lark", installed: "2.0.0", latest: "1.0.0", state: "up_to_date", reason: "local_ahead" }], errors: {} };
  fake.check.mockResolvedValue(ahead);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<UpdatePanelProvider><UpdateTrayWithActions /><UpdatePanel waves={false} /></UpdatePanelProvider>));
    expect(classifyUpdateStatus(ahead).information).toHaveLength(1);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector('button[aria-label="Update"]')).toBeNull();
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("opens grouped offers and the Update all handler persists intent before installation", async () => {
  fake.check.mockResolvedValue(snapshot);
  fake.install.mockImplementation(async () => {
    expect(JSON.parse(localStorage.getItem(UPDATE_INTENT_KEY)!)).toMatchObject({ appTarget: "2.0.0", stage: "app" });
    return { status: "updating" };
  });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(<UpdatePanelProvider><UpdateTrayWithActions /></UpdatePanelProvider>); });
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Update"]')!;
    expect(trigger).not.toBeNull();
    await act(async () => trigger.click());
    const panel = document.querySelector('[role="dialog"][aria-label="Updates"]')!;
    expect(panel).not.toBeNull();
    for (const group of ["App", "Interface", "Plugins"]) expect(panel.querySelector(`section[aria-label="${group} updates"]`)).not.toBeNull();
    const action = [...panel.querySelectorAll("button")].find(button => button.textContent === "Update all")!;
    await act(async () => action.click());
    expect(fake.install).toHaveBeenCalledTimes(1);
    expect(fake.plugin).not.toHaveBeenCalled();
    expect(fake.accept).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("offers a frontend-only update through the single accessible entry without installing the app", async () => {
  fake.check.mockResolvedValue({ items: [snapshot.items[2]], errors: {} });
  fake.offer = { releaseId: "frontend-v2.0.0", version: "2.0.0" };
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<UpdatePanelProvider><UpdateTrayWithActions /></UpdatePanelProvider>));
    const triggers = host.querySelectorAll<HTMLButtonElement>('button[aria-label="Update"]');
    expect(triggers).toHaveLength(1);
    expect(triggers[0].getAttribute("aria-description")).toContain("no restart");
    await act(async () => triggers[0].click());
    const dialog = document.querySelector('[role="dialog"][aria-label="Updates"]')!;
    const apply = dialog.querySelector<HTMLButtonElement>('button[aria-label="Update Interface"]')!;
    expect(apply).not.toBeNull();
    await act(async () => apply.click());
    expect(fake.accept).toHaveBeenCalledTimes(1);
    expect(fake.install).not.toHaveBeenCalled();
    expect(fake.plugin).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("announces native app phases and shows determinate progress only for known valid bytes", async () => {
  fake.check.mockResolvedValue(snapshot);
  fake.native.installing = true;
  fake.native.phase = "downloading";
  fake.native.downloadedBytes = 250;
  fake.native.downloadTotalBytes = 1000;
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const render = () => act(async () => root.render(<UpdatePanelProvider><UpdateTrayWithActions /></UpdatePanelProvider>));
  try {
    await render();
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Update"]')!;
    expect(trigger.getAttribute("aria-description")).toBe("Downloading app update. 25% downloaded.");
    expect(trigger.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("25");

    fake.native.phase = "checking";
    await render();
    expect(trigger.getAttribute("aria-description")).toBe("Checking for app updates.");
    expect(trigger.querySelector('[role="progressbar"]')).toBeNull();
    fake.native.phase = "downloading";

    for (const total of [null, 0]) {
      fake.native.downloadTotalBytes = total;
      await render();
      expect(trigger.getAttribute("aria-description")).toBe("Downloading app update.");
      expect(trigger.querySelector('[role="progressbar"]')).toBeNull();
      expect(trigger.getAttribute("data-activity-state")).toBe("active");
    }

    fake.native.downloadTotalBytes = 1000;
    fake.native.phase = "applying";
    await render();
    expect(trigger.getAttribute("aria-description")).toBe("Applying app update.");
    expect(trigger.querySelector('[role="progressbar"]')).toBeNull();

    fake.native.installing = false;
    fake.native.phase = "downloading";
    await render();
    expect(trigger.getAttribute("aria-description")).toContain("restart");
    expect(trigger.querySelector('[role="progressbar"]')).toBeNull();
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it.each([false, true])("shows the native refusal after applying when the Updates tray was dismissed (%s)", async dismissed => {
  fake.check.mockResolvedValue(snapshot);
  fake.install.mockResolvedValue({ status: "updating" });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const render = () => act(async () => root.render(<UpdatePanelProvider>
    <MultiplexerActionsContext.Provider value={testActions}>
      <UpdateTray />
      <UpdateProgressLayer />
    </MultiplexerActionsContext.Provider>
  </UpdatePanelProvider>));
  const dialog = () => document.querySelector('[role="dialog"][aria-label="Updates"]');
  try {
    await render();
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Update"]')!;
    await act(async () => trigger.click());
    await act(async () => dialog()!.querySelector<HTMLButtonElement>('button[aria-label="Update Domios"]')!.click());
    expect(fake.install).toHaveBeenCalledOnce();
    if (dismissed) await act(async () => trigger.click());

    Object.assign(fake.native, { phase: "applying", installing: true });
    await render();
    const overlay = host.querySelector('[data-testid="update-screen"]')!;
    await act(async () => overlay.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
    expect(Boolean(dialog())).toBe(!dismissed);

    Object.assign(fake.native, {
      phase: "error", installing: false,
      error: 'Update blocked by busy tabs: Build in Project\n[update-blocking-tabs][{"tab_id":"tab-1","title":"Build","workspace":"Project","command":"Waiting for the agent to become idle"}]',
    });
    await render();
    expect(host.querySelector('[data-testid="update-screen"]')).toBeNull();
    expect(dialog()?.querySelector('[role="alert"]')?.getAttribute("aria-label")).toContain("Update blocked by busy tabs");
    const blocker = dialog()?.querySelector('[aria-label="Tabs blocking the update"]');
    expect(blocker?.textContent).toContain("Build");
    expect(blocker?.textContent).toContain("Project");
    expect(blocker?.textContent).toContain("Waiting for the agent to become idle");

    await act(async () => trigger.click());
    await render();
    expect(dialog()).toBeNull();
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("keeps a failed channel on its own row while Update all applies the healthy channel", async () => {
  const mixed: UpdateAvailabilitySnapshot = { items: [
    { ...snapshot.items[0], latest: "1.0.0", state: "up_to_date" },
    { ...snapshot.items[1], id: "lark", channel: "community" },
    { ...snapshot.items[1], id: "teams-client", channel: "codeterm-plugins" },
  ], errors: { community: communityUnavailable } };
  fake.check.mockResolvedValue(mixed);
  fake.plugin.mockResolvedValue({ plugins: [], channels: [], diff: [] });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<UpdatePanelProvider><UpdateTrayWithActions /><UpdatePanel waves={false} /></UpdatePanelProvider>));
    expect(host.querySelector('[aria-label="community plugin channel unavailable"]')).toBeNull();
    expect(host.querySelector("details")).toBeNull();
    const failedApply = host.querySelector<HTMLButtonElement>('button[aria-label="Update lark"]')!;
    const healthyApply = host.querySelector<HTMLButtonElement>('button[aria-label="Update teams-client"]')!;
    expect(failedApply).toBeNull();
    expect(healthyApply.disabled).toBe(false);
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Update"]')!;
    await act(async () => trigger.click());
    const panel = document.querySelector('[role="dialog"][aria-label="Updates"]')!;
    const updateAll = panel.querySelector<HTMLButtonElement>('button[aria-label="Update all"]')!;
    await act(async () => updateAll.click());
    expect(fake.plugin).toHaveBeenCalledExactlyOnceWith({ kind: "update", pluginId: "teams-client" });
    expect(host.querySelector('[role="alert"]')).toBeNull();
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("allows Update from a healthy channel while another channel is unavailable", async () => {
  const mixed: UpdateAvailabilitySnapshot = { items: [
    { ...snapshot.items[0], latest: "1.0.0", state: "up_to_date" },
    { ...snapshot.items[1], id: "lark", channel: "community" },
    { ...snapshot.items[1], id: "teams-client", channel: "codeterm-plugins" },
  ], errors: { community: communityUnavailable } };
  fake.check.mockResolvedValue(mixed);
  fake.plugin.mockResolvedValue({ plugins: [], channels: [], diff: [] });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<UpdatePanelProvider><UpdateTrayWithActions /><UpdatePanel waves={false} /></UpdatePanelProvider>));
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Update"]')!;
    await act(async () => trigger.click());
    const panel = document.querySelector('[role="dialog"][aria-label="Updates"]')!;
    const healthyApply = panel.querySelector<HTMLButtonElement>('button[aria-label="Update teams-client"]')!;
    await act(async () => healthyApply.click());
    expect(fake.plugin).toHaveBeenCalledExactlyOnceWith({ kind: "update", pluginId: "teams-client" });
    expect(panel.querySelector('[role="alert"]')).toBeNull();
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("reconnects persisted intent to plugin actions after the new host is observed", async () => {
  localStorage.setItem(UPDATE_INTENT_KEY, JSON.stringify({ appTarget: "2.0.0", stage: "app", pluginIds: ["plugin"], interfaceRequested: false }));
  const restarted = { ...snapshot, items: snapshot.items.filter(item => item.kind !== "frontend").map(item => item.kind === "app" ? { ...item, installed: "2.0.0", state: "up_to_date" as const } : item) };
  fake.check.mockResolvedValue(restarted);
  fake.plugin.mockResolvedValue({ plugins: [], channels: [], diff: [] });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<UpdatePanelProvider><UpdateTrayWithActions /></UpdatePanelProvider>));
    expect(fake.plugin).toHaveBeenCalledExactlyOnceWith({ kind: "update", pluginId: "plugin" });
    expect(fake.install).not.toHaveBeenCalled();
    expect(localStorage.getItem(UPDATE_INTENT_KEY)).toBeNull();
  } finally { await act(async () => root.unmount()); host.remove(); }
});

for (const actionName of ["Update Interface", "Update all"]) {
  it(`offers a staged Interface and consents once through ${actionName}`, async () => {
    fake.offer = { releaseId: "frontend-v2.0.0", version: "2.0.0" };
    const staged: UpdateAvailabilitySnapshot = { errors: {}, items: [
      { ...snapshot.items[0], latest: "1.0.0", state: "up_to_date" },
      { ...snapshot.items[2], installed: null, state: "ready_to_apply" },
    ] };
    fake.check.mockResolvedValue(staged);
    const host = document.createElement("div"); document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<UpdatePanelProvider><UpdateTrayWithActions /></UpdatePanelProvider>));
      // Opening the tray is a passive check: the cached snapshot with a background refresh, never a forced one.
      expect(fake.check).toHaveBeenCalledWith(false);
      await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Update"]')!.click());
      const panel = document.querySelector('[role="dialog"][aria-label="Updates"]')!;
      expect(panel.querySelector('section[aria-label="Interface updates"]')).not.toBeNull();
      const action = [...panel.querySelectorAll("button")].find(button => (button.getAttribute("aria-label") ?? button.textContent) === actionName)!;
      expect(action).not.toBeNull();
      expect(action.disabled).toBe(false);
      await act(async () => action.click());
      expect(fake.accept).toHaveBeenCalledTimes(1);
      expect(fake.install).not.toHaveBeenCalled();
      expect(fake.plugin).not.toHaveBeenCalled();
      expect(localStorage.getItem(UPDATE_INTENT_KEY)).toBeNull();
    } finally { await act(async () => root.unmount()); host.remove(); }
  });
}

it("resumes the next plugin from availability values and ignores equivalent snapshots during an action", async () => {
  localStorage.setItem(UPDATE_INTENT_KEY, JSON.stringify({ appTarget: "2.0.0", stage: "app", pluginIds: ["plugin", "second"], interfaceRequested: false }));
  const available: UpdateAvailabilitySnapshot = { ...snapshot, items: [
    ...snapshot.items.filter(item => item.kind !== "frontend"),
    { ...snapshot.items[1], id: "second" },
  ] };
  fake.check.mockResolvedValue(available);
  let release: () => void = () => { throw new Error("plugin action was not started"); };
  fake.plugin.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }))
    .mockResolvedValueOnce({ plugins: [], channels: [], diff: [] });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const resumed: UpdateAvailabilitySnapshot = { ...available, items: available.items.map(item => item.kind === "app"
    ? { ...item, installed: "2.0.0", state: "up_to_date" } : item) };
  try {
    await act(async () => root.render(<UpdatePanelProvider><UpdateTrayWithActions /></UpdatePanelProvider>));
    expect(fake.plugin).not.toHaveBeenCalled();
    expect(fake.availabilityChanged).not.toBeNull();
    await act(async () => fake.availabilityChanged!({ payload: resumed }));
    expect(fake.plugin).toHaveBeenCalledExactlyOnceWith({ kind: "update", pluginId: "plugin" });
    await act(async () => fake.availabilityChanged!({ payload: structuredClone(resumed) }));
    expect(fake.plugin).toHaveBeenCalledTimes(1);
    fake.check.mockResolvedValue(resumed);
    await act(async () => release());
    expect(fake.plugin.mock.calls).toEqual([[{ kind: "update", pluginId: "plugin" }], [{ kind: "update", pluginId: "second" }]]);
    expect(localStorage.getItem(UPDATE_INTENT_KEY)).toBeNull();
    await act(async () => fake.availabilityChanged!({ payload: structuredClone(resumed) }));
    expect(fake.plugin).toHaveBeenCalledTimes(2);
    expect(fake.install).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); host.remove(); }
});

for (const origin of ["startup", "event"] as const) {
  it(`keeps ${origin} check failures out of the titlebar error state and recovers`, async () => {
    if (origin === "startup") fake.check.mockRejectedValue(new Error("invalid daemon JSON"));
    else fake.check.mockResolvedValue({ items: [], errors: {} });
    const host = document.createElement("div"); document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<UpdatePanelProvider><UpdateTrayWithActions /><UpdatePanel waves={false} /></UpdatePanelProvider>));
      if (origin === "event") await act(async () => fake.availabilityChanged!({ payload: { items: [], errors: { app: "offline" } } }));
      expect(host.querySelector('button[aria-label="Update"]')).toBeNull();
      expect(host.querySelector('[role="alert"]')).toBeNull();
      expect(host.querySelector("details")?.open ?? false).toBe(false);
      await act(async () => fake.availabilityChanged!({ payload: snapshot }));
      expect(host.querySelector('button[aria-label="Update"]')).not.toBeNull();
      expect(host.querySelector('[role="alert"]')).toBeNull();
    } finally { await act(async () => root.unmount()); host.remove(); }
  });
}

it("keeps a failed explicit check quiet and shows a failed update through the error tooltip icon", async () => {
  fake.check.mockResolvedValue(snapshot);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<UpdatePanelProvider><UpdateTrayWithActions /></UpdatePanelProvider>));
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Update"]')!.click());
    const dialog = document.querySelector('[role="dialog"][aria-label="Updates"]')!;
    const button = (name: string) => dialog.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;
    const failure = new Error("InvalidJsonResponseError: /api/update/availability");
    fake.check.mockRejectedValue(failure);
    await act(async () => button("Check again").click());
    expect(dialog.querySelector('[role="alert"]')).toBeNull();
    expect(dialog.querySelector('[aria-label="Update check result"]')).toBeNull();
    expect(host.querySelector('button[aria-label="Update"]')?.getAttribute("data-activity-state")).not.toBe("failed");
    expect(testActions.upsertToast).not.toHaveBeenCalled();
    fake.check.mockResolvedValue(snapshot);
    await act(async () => button("Check again").click());
    expect(dialog.querySelector('[role="alert"]')).toBeNull();
    expect(fake.install).not.toHaveBeenCalled();
    fake.check.mockRejectedValue(failure);
    await act(async () => button("Update all").click());
    const alert = dialog.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(dialog.querySelector("details")).toBeNull();
    expect(alert?.getAttribute("aria-label")).toContain(String(failure));
    expect(alert?.getAttribute("title")).toBeNull();
  } finally { await act(async () => root.unmount()); host.remove(); }
});

for (const kind of ["app", "plugin"] as const) {
  it(`keeps a clicked ${kind} update failure visible via the error tooltip icon`, async () => {
    const item = snapshot.items.find(item => item.kind === kind)!;
    fake.check.mockResolvedValue({ items: kind === "app" ? [item] : [item, { ...snapshot.items[0], latest: "1.0.0", state: "up_to_date" }], errors: {} });
    const failure = new Error("opaque action refusal");
    if (kind === "app") fake.install.mockRejectedValueOnce(failure);
    else fake.plugin.mockRejectedValueOnce(failure);
    const host = document.createElement("div"); document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<UpdatePanelProvider><UpdateTrayWithActions /></UpdatePanelProvider>));
      await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Update"]')!.click());
      const dialog = document.querySelector('[role="dialog"][aria-label="Updates"]')!;
      const apply = dialog.querySelector<HTMLButtonElement>(`button[aria-label="Update ${kind === "app" ? "Domios" : "plugin"}"]`)!;
      expect(apply).not.toBeNull();
      await act(async () => apply.click());
      expect(kind === "app" ? fake.install : fake.plugin).toHaveBeenCalledTimes(1);
      const alert = dialog.querySelector('[role="alert"]');
      expect(alert).not.toBeNull();
      expect(dialog.querySelector("details")).toBeNull();
      expect(alert?.getAttribute("aria-label")).toContain(String(failure));
      expect(alert?.getAttribute("title")).toBeNull();
    } finally { await act(async () => root.unmount()); host.remove(); }
  });
}


it("hides the trigger when the last offer clears and keeps the completed outcome in Settings", async () => {
  const initial = { errors: {}, items: [snapshot.items[1]] };
  const installed: UpdateAvailabilitySnapshot = { errors: {}, items: [{ ...snapshot.items[1], installed: "2.0.0", state: "up_to_date", reason: "same_version" }] };
  fake.check.mockResolvedValueOnce(initial).mockResolvedValue(installed);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<UpdatePanelProvider><UpdateTrayWithActions /><UpdatePanel waves={false} /></UpdatePanelProvider>));
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Update"]')!;
    await act(async () => trigger.click());
    const dialog = () => document.querySelector('[role="dialog"][aria-label="Updates"]');
    await act(async () => dialog()!.querySelector<HTMLButtonElement>('[aria-label="Update all"]')!.click());
    expect(fake.plugin).not.toHaveBeenCalled();
    expect(host.querySelector('button[aria-label="Update"]')).toBeNull();
    expect(dialog()).toBeNull();
    expect(host.querySelector('[aria-label="plugin update completed"]')).not.toBeNull();
    expect(host.querySelector('progress')).toBeNull();

    await act(async () => fake.availabilityChanged!({ payload: { errors: {}, items: [...installed.items, snapshot.items[2]] } }));
    expect(host.querySelector('button[aria-label="Update"]')?.getAttribute("aria-expanded")).toBe("false");
    expect(dialog()).toBeNull();
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("sends the frontend completion toast with the trigger hidden and no panel clutter", async () => {
  fake.check.mockResolvedValue({ items: [], errors: {} });
  fake.summary = { releaseId: "frontend-v2.0.0", version: "2.0.0", notes: "Preserves drafts" };
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<UpdatePanelProvider><UpdateTrayWithActions /><UpdatePanel waves={false} /></UpdatePanelProvider>));
    expect(host.querySelector('button[aria-label="Update"]')).toBeNull();
    expect(host.querySelector('[role="status"][aria-label="Interface updated"]')).toBeNull();
    expect(testActions.upsertToast).toHaveBeenCalledWith(expect.objectContaining({ id: "frontend-update-completed", body: "What’s new: Preserves drafts" }));
    expect(fake.install).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it.each(["1.0", null])("opens a contextual provider row with current version %s and preserves its update and dismiss actions", async currentVersion => {
  fake.check.mockResolvedValue({ items: [], errors: {} });
  const update = vi.fn(), dismiss = vi.fn();
  publishProviderUpdateOffer({ key: "peer:fixture:2", ownerId: "chat", providerId: "fixture", peerId: "peer",
    name: "Fixture CLI", currentVersion, targetVersion: "2.0",
    model: { key: "2", state: "available", message: "A remote update is available", canUpdate: true }, update, dismiss });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<UpdatePanelProvider><UpdateTrayWithActions /></UpdatePanelProvider>));
  const trigger = host.querySelector<HTMLButtonElement>('[data-testid="settings-update-action"]')!;
  expect(trigger.getAttribute("aria-description")).toContain("A remote update is available");
  expect(document.querySelector('[role="dialog"][aria-label="Updates"]')).toBeNull();
  await act(async () => trigger.click());
  const dialog = document.querySelector('[role="dialog"][aria-label="Updates"]')!;
  expect(dialog.textContent).toContain("peer");
  expect(dialog.textContent).toContain("Fixture CLI");
  expect(dialog.textContent).toContain(currentVersion ? "1.0 → 2.0" : "2.0");
  if (!currentVersion) expect(dialog.textContent).not.toContain("→");
  expect(dialog.textContent).not.toContain("A remote update is available");
  await act(async () => dialog.querySelector<HTMLButtonElement>('[aria-label="Update Fixture CLI"]')!.click());
  expect(update).toHaveBeenCalledTimes(1);
  await act(async () => dialog.querySelector<HTMLButtonElement>('[aria-label="Dismiss provider update"]')!.click());
  expect(dismiss).toHaveBeenCalledTimes(1);
  await act(async () => root.unmount()); host.remove();
});
