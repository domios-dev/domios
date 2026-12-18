import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { UpdateAvailabilitySnapshot } from "../lib/updateAvailability";

const fake = vi.hoisted(() => ({
  providerRows: [] as import("../lib/providerUpdateRows").ProviderUpdateRow[],
  providersReady: true,
  launchProvider: vi.fn(),
  check: vi.fn(),
  plugin: vi.fn(),
  app: { installing: false, error: null as string | null, currentVersion: "1.0.0", phase: "idle", nativeStatusObserved: false, applyUpdate: vi.fn(), captureFailureBoundary: () => ({ frontendRevision: 0, nativeRevision: null }) },
  changed: null as ((event: { payload: UpdateAvailabilitySnapshot }) => void) | null,
  notifyProviderRows: null as (() => void) | null,
}));
vi.mock("../lib/updateAvailability", () => ({ checkUpdateAvailability: fake.check }));
vi.mock("../lib/providerUpdate", () => ({ launchProviderUpdate: fake.launchProvider }));
vi.mock("../hooks/useProviderUpdateRows", async () => {
  const React = await import("react");
  return {
    useProviderUpdateRows: () => {
      const [, bump] = React.useState(0);
      fake.notifyProviderRows = () => bump(n => n + 1);
      const markStarted = React.useCallback((row: { id: string }) => {
        fake.providerRows = fake.providerRows.map(item => item.id === row.id ? { ...item, state: "active", canApply: false, failureReason: undefined } : item);
        bump(n => n + 1);
      }, []);
      const markFailed = React.useCallback((row: { id: string }, reason: string) => {
        fake.providerRows = fake.providerRows.map(item => item.id === row.id ? { ...item, state: "failed", canApply: item.target.profile === null, failureReason: reason } : item);
        bump(n => n + 1);
      }, []);
      const clearOutcomes = React.useCallback(() => {
        fake.providerRows = fake.providerRows.filter(item => item.state !== "completed");
        bump(n => n + 1);
      }, []);
      return { rows: fake.providerRows, ready: fake.providersReady, failed: false, refresh: async () => fake.providerRows, markStarted, markFailed, clearOutcomes };
    },
  };
});
vi.mock("../hooks/useUpdate", () => ({ useUpdate: () => ({ ...fake.app }) }));
vi.mock("../lib/pluginSnapshotStore", () => ({ runPluginSnapshotAction: fake.plugin, ensurePluginSnapshot: async () => ({}), usePluginSnapshotStore: () => ({ snapshot: { plugins: [], marketplace: [] } }) }));
vi.mock("../lib/frontendUpdate/browser", () => ({ acceptFrontendUpdate: vi.fn(), setFrontendUpdateHeld: vi.fn(), frontendUpdateOffer: () => null, subscribeFrontendUpdateOffer: () => () => {} }));
vi.mock("../lib/bridge", () => ({ listen: async (_event: string, handler: typeof fake.changed) => { fake.changed = handler; return () => {}; } }));
import { UpdatePanelProvider, useUpdatePanel } from "../hooks/useUpdatePanel";
import { UpdatePanel } from "./UpdatePanel";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const available: UpdateAvailabilitySnapshot = { errors: {}, items: ["git", "grok"].map(id => ({ id, kind: "plugin", installed: "1.0.0", latest: "2.0.0", compatible: true, state: "update_available", reason: "newer", channel: "official" })) };
afterEach(() => { localStorage.clear(); fake.providerRows = []; fake.providersReady = true; vi.resetAllMocks(); Object.assign(fake.app, { installing: false, error: null, currentVersion: "1.0.0", phase: "idle", nativeStatusObserved: false }); });

for (const outcome of ["success", "failure", "external"] as const) {
  it(`locks actions and retains component outcomes after ${outcome}`, async () => {
    fake.check.mockResolvedValue(available);
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    fake.plugin.mockImplementationOnce(() => new Promise<void>((yes, no) => { resolve = yes; reject = no; })).mockResolvedValue(undefined);
    const host = document.createElement("div"); document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<UpdatePanelProvider><UpdatePanel /></UpdatePanelProvider>));
      const bulk = host.querySelector<HTMLButtonElement>('[aria-label="Update all"]')!;
      const check = host.querySelector<HTMLButtonElement>('button[aria-label="Check again"]')!;
      await act(async () => bulk.click());
      expect(fake.plugin).toHaveBeenCalledExactlyOnceWith({ kind: "update", pluginId: "git" });
      expect(host.querySelector('[aria-label="git update active"]')).not.toBeNull();
      expect(host.querySelector('[aria-label="git update active"] .ct-busy-spinner')).not.toBeNull();
      expect(host.querySelector('[aria-label="grok update queued"]')).not.toBeNull();
      expect(host.querySelector("progress")).toBeNull();
      expect(bulk.disabled).toBe(true);
      expect(check.disabled).toBe(true);
      expect(host.querySelector('button[aria-label^="Update "]:not([aria-label="Update all"]):not(:disabled)')).toBeNull();
      await act(async () => { bulk.click(); check.click(); });
      expect(fake.plugin).toHaveBeenCalledTimes(1);
      if (outcome === "external") {
        const installed: UpdateAvailabilitySnapshot = { errors: {}, items: available.items.map(item => ({ ...item, installed: "2.0.0", state: "up_to_date", reason: "same_version" })) };
        fake.check.mockResolvedValue(installed);
        await act(async () => fake.changed!({ payload: installed }));
        await act(async () => reject(new Error("already updated by another action")));
      } else if (outcome === "failure") await act(async () => reject(new Error("opaque refusal")));
      else await act(async () => resolve());
      if (outcome === "failure") {
        const alert = host.querySelector('[role="alert"]');
        expect(alert?.getAttribute("aria-label")).toContain("git update failed");
        expect(alert?.getAttribute("aria-label")).toContain("opaque refusal");
        expect(alert?.getAttribute("title")).toBeNull();
      } else {
        for (const id of ["git", "grok"]) expect(host.querySelector(`[aria-label="${id} update completed"]`)).not.toBeNull();
        expect(host.querySelector('[aria-label$="update active"]')).toBeNull();
        expect(host.querySelector("progress")).toBeNull();
        expect(fake.plugin).toHaveBeenCalledTimes(outcome === "external" ? 1 : 2);
      }
      expect(check.disabled).toBe(false);
      expect(localStorage.getItem("codeterm.update-all.intent")).toEqual(outcome === "failure" ? expect.any(String) : null);
      expect(fake.check).toHaveBeenLastCalledWith(true);
    } finally { await act(async () => root.unmount()); host.remove(); }
  });
}

it("reports failed diagnostics via tooltip icon and clears removed installs after checking", async () => {
  fake.check.mockResolvedValue(available);
  fake.plugin.mockRejectedValueOnce(new Error("opaque final rename refusal"));
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<UpdatePanelProvider><UpdatePanel /></UpdatePanelProvider>));
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Update git"]')!.click());
    const alert = host.querySelector('[role="alert"]');
    expect(alert?.getAttribute("aria-label")).toContain("git");
    expect(alert?.getAttribute("aria-label")).toContain("opaque final rename refusal");
    expect(alert?.getAttribute("title")).toBeNull();
    expect(host.querySelector("details")).toBeNull();
    fake.check.mockResolvedValue({ items: [], errors: {} });
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Check again"]')!.click());
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector('button[aria-label^="Update "]:not([aria-label="Update all"])')).toBeNull();
    expect(host.querySelector<HTMLButtonElement>('[aria-label="Update all"]')?.disabled).toBe(true);
    expect(fake.plugin).toHaveBeenCalledTimes(1);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

function expectNoWarningState(host: Element) {
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.querySelector('[aria-label="Update source unavailable"]')).toBeNull();
  expect(host.querySelector('[aria-label$="update source unavailable"]')).toBeNull();
  expect(host.querySelector('[aria-label$="channel unavailable"]')).toBeNull();
  expect(host.textContent).not.toContain("Can't check");
  expect(host.textContent).not.toContain("Cached update remains available");
  expect(host.querySelector("details")).toBeNull();
}

it("keeps a plugin channel failure quiet with no warning, no subtitles, and no details disclosure", async () => {
  const message = "opaque channel diagnostic";
  fake.check.mockResolvedValue({ ...available, errors: { official: message } });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<UpdatePanelProvider><UpdatePanel /></UpdatePanelProvider>));
    expectNoWarningState(host);
    expect(host.querySelector('button[aria-label^="Update "]:not([aria-label="Update all"])')).toBeNull();
    expect(host.querySelector<HTMLButtonElement>('[aria-label="Update all"]')?.disabled).toBe(true);
    expect(host.textContent).not.toContain("Found at last check");
    expect(host.querySelector('details[aria-label="Update check details"]')).toBeNull();
    expect(fake.plugin).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); host.remove(); }
});

const feedDown = "Failed to fetch release: domios-dev/domios: manifest fetch returned HTTP 504";
const runningApp: UpdateAvailabilitySnapshot["items"][number] = { id: "app", kind: "app", installed: "1.19.0", latest: "1.19.0", compatible: true, state: "up_to_date", reason: "cached_check", channel: "official" };

async function renderPanel(snapshot: UpdateAvailabilitySnapshot) {
  fake.check.mockResolvedValue(snapshot);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<UpdatePanelProvider><UpdatePanel /></UpdatePanelProvider>));
  return { host, dispose: async () => { await act(async () => root.unmount()); host.remove(); } };
}

it.each(["Update Domios", "Update all"])("keeps a blocked tab open and shows the current transport failure after %s", async label => {
  const tabs = [{ tab_id: "shell-1", title: "Build", workspace: "Project", command: "The running shell command could not be saved for rerun" }];
  fake.app.error = `Update blocked by busy tabs: Build in Project\n[update-blocking-tabs]${JSON.stringify(tabs)}`;
  fake.app.applyUpdate.mockImplementationOnce(async () => {
    fake.app.error = "GET installer download/verify failed: HTTP 429";
    return null;
  });
  const offer = { ...runningApp, latest: "1.19.1", state: "update_available", reason: "newer_version" } as const;
  const { host, dispose } = await renderPanel({ errors: {}, items: [offer] });
  try {
    const blockers = host.querySelector('[aria-label="Tabs blocking the update"]')!;
    expect(blockers.textContent).toContain("Build");
    expect(blockers.textContent).toContain("Project");
    expect(blockers.textContent).toContain(tabs[0].command);
    expect(host.querySelector('button[aria-label^="Stop Build"]')).toBeNull();
    expect(blockers.querySelector("button")).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click());
    expect(fake.app.applyUpdate).toHaveBeenCalledExactlyOnceWith({ failureSurface: "inline" });
    expect(host.querySelector('[role="alert"]')?.getAttribute("aria-label")).toContain("HTTP 429");
    expect(host.querySelector('[role="alert"]')?.getAttribute("title")).toBeNull();
    expect(host.querySelector('[aria-label="Tabs blocking the update"]')).toBeNull();
    expect(host.textContent).not.toContain("Build in Project");
  } finally { await dispose(); }
});

it.each([
  ["a cached same-version check", runningApp],
  ["no check at all", { ...runningApp, latest: null, reason: "not_checked" }],
])("shows only the running version with no warning or subtitles when the app channel fails after %s", async (_case, item) => {
  const { host, dispose } = await renderPanel({ errors: { app: feedDown }, items: [item] });
  try {
    const row = host.querySelector('section[aria-label="App updates"]')!;
    expect(row.textContent).toContain("1.19.0");
    expect(row.textContent).not.toContain("Up to date at last check");
    expect(row.textContent).not.toContain("Not checked yet");
    expect(row.textContent).not.toContain("→");
    expect(host.querySelector('[aria-label="Restart required"]')).toBeNull();
    expectNoWarningState(host);
    expect(row.querySelector("[role=status]")).toBeNull();
    expect(host.querySelector('button[aria-label="Update Domios"]')).toBeNull();
    expect(host.querySelector<HTMLButtonElement>('[aria-label="Update all"]')?.disabled).toBe(true);
  } finally { await dispose(); }
});

it("keeps a cached newer app update actionable without a notice or details disclosure", async () => {
  const { host, dispose } = await renderPanel({ errors: { app: feedDown }, items: [{ ...runningApp, latest: "1.19.1", state: "update_available", reason: "cached_manifest" }] });
  try {
    const row = host.querySelector('section[aria-label="App updates"]')!;
    expect(row.textContent).toContain("1.19.1");
    expect(host.querySelector('[aria-label="Restart required"]')).toBeNull();
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="Update Domios"]')?.disabled).toBe(false);
    expectNoWarningState(host);
  } finally { await dispose(); }
});

it("keeps check diagnostics out of the panel UI on a healthy check", async () => {
  const { host, dispose } = await renderPanel({ errors: {}, served_by: { app: "github_api" }, items: [{ ...runningApp, reason: "same_version" }] });
  try {
    expect(host.querySelector('details[aria-label="Update check details"]')).toBeNull();
    expect(host.textContent).not.toContain("GitHub API fallback");
  } finally { await dispose(); }
});

it.each([
  ["a rejected check", () => fake.check.mockRejectedValue(new Error("daemon unavailable"))],
  ["a check with a failed source", () => fake.check.mockResolvedValue({ errors: { app: feedDown }, items: [runningApp] })],
])("spins the refresh icon while checking and shows no status text after %s", async (_case, arrange) => {
  const { host, dispose } = await renderPanel({ errors: {}, items: [] });
  try {
    arrange();
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Check again"]')!.click());
    expect(fake.check).toHaveBeenLastCalledWith(true);
    expect(host.querySelector('[aria-label="Update check result"]')).toBeNull();
    expect(host.textContent).not.toContain("Checking for updates");
    expect(host.textContent).not.toContain("Check complete");
    expect(host.textContent).not.toContain("Couldn't check right now");
    expectNoWarningState(host);
    expect(fake.app.applyUpdate).not.toHaveBeenCalled();
  } finally { await dispose(); }
});

it("shows the restart tooltip icon only while a newer version is staged", async () => {
  const offer: UpdateAvailabilitySnapshot = { errors: {}, items: [{ ...runningApp, latest: "1.19.1", state: "update_available", reason: "newer_version" }] };
  const current: UpdateAvailabilitySnapshot = { errors: {}, items: [{ ...runningApp, reason: "same_version" }] };
  Object.assign(fake.app, { phase: "success" });
  const staged = await renderPanel(offer);
  try { expect(staged.host.querySelector('[aria-label="Restart required"]')).not.toBeNull(); } finally { await staged.dispose(); }
  const installed = await renderPanel(current);
  try { expect(installed.host.querySelector('[aria-label="Restart required"]')).toBeNull(); } finally { await installed.dispose(); }
  Object.assign(fake.app, { phase: "idle" });
  const offered = await renderPanel(offer);
  try { expect(offered.host.querySelector('[aria-label="Restart required"]')).toBeNull(); } finally { await offered.dispose(); }
});

it("clears a restored marker for the installed version at startup even when discovery never answers", async () => {
  localStorage.setItem("codeterm.update-all.intent", JSON.stringify({ stage: "app", appTarget: "1.19.0", pluginIds: [], interfaceRequested: false }));
  Object.assign(fake.app, { currentVersion: "1.19.0", nativeStatusObserved: true });
  fake.check.mockRejectedValue(new Error("daemon unavailable"));
  let panel!: ReturnType<typeof useUpdatePanel>;
  function Probe() { panel = useUpdatePanel(); return null; }
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<UpdatePanelProvider><Probe /></UpdatePanelProvider>));
    expect(localStorage.getItem("codeterm.update-all.intent")).toBeNull();
    expect(panel.busy).toBe(false);
    expect(panel.activeId).toBeNull();
    expect(panel.error).toBeFalsy();
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("keeps a restored marker with plugin work queued after the installed app", async () => {
  const saved = JSON.stringify({ stage: "app", appTarget: "1.19.0", pluginIds: ["git"], interfaceRequested: false });
  localStorage.setItem("codeterm.update-all.intent", saved);
  Object.assign(fake.app, { currentVersion: "1.19.0", nativeStatusObserved: true });
  fake.check.mockRejectedValue(new Error("daemon unavailable"));
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<UpdatePanelProvider><UpdatePanel /></UpdatePanelProvider>));
    expect(localStorage.getItem("codeterm.update-all.intent")).toBe(saved);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it.each(["1.18.2", "1.18.3"])("silently clears a restored app target satisfied by host %s", async (installed) => {
  localStorage.setItem("codeterm.update-all.intent", JSON.stringify({ stage: "app", appTarget: "1.18.2", pluginIds: [], interfaceRequested: false }));
  Object.assign(fake.app, { currentVersion: installed, nativeStatusObserved: true });
  fake.check.mockResolvedValue({ errors: {}, items: [{ id: "app", kind: "app", installed, latest: installed, compatible: true, state: "up_to_date", reason: "same_version", channel: null }] });
  let panel!: ReturnType<typeof useUpdatePanel>;
  function Probe() { panel = useUpdatePanel(); return <UpdatePanel />; }
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<UpdatePanelProvider><Probe /></UpdatePanelProvider>));
    expect(localStorage.getItem("codeterm.update-all.intent")).toBeNull();
    expect(panel.error).toBeFalsy();
    expect(panel.busy).toBe(false);
    expect(panel.awaitingRetry).toBe(false);
    expect(panel.activeId).toBeNull();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(fake.app.applyUpdate).not.toHaveBeenCalled();
    expect(fake.plugin).not.toHaveBeenCalled();
    expect(fake.check).toHaveBeenCalledTimes(1);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("reconciles only a restored app intent after native idle is observed without replay", async () => {
  const saved = JSON.stringify({ stage: "app", appTarget: "2.0.0", pluginIds: [], interfaceRequested: false });
  localStorage.setItem("codeterm.update-all.intent", saved);
  fake.check.mockResolvedValue({ errors: {}, items: [{ ...available.items[0], id: "app", kind: "app" }] });
  let panel!: ReturnType<typeof useUpdatePanel>;
  function Probe() { panel = useUpdatePanel(); return null; }
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const render = () => root.render(<UpdatePanelProvider><Probe /></UpdatePanelProvider>);
  try {
    await act(async () => render());
    expect(panel.error).toBeFalsy();
    Object.assign(fake.app, { nativeStatusObserved: true, phase: "downloading", installing: true });
    await act(async () => render());
    expect(panel.busy).toBe(true);
    expect(panel.error).toBeFalsy();
    Object.assign(fake.app, { phase: "idle", installing: false });
    await act(async () => render());
    expect(panel.busy).toBe(false);
    expect(panel.activeId).toBeNull();
    expect(panel.awaitingRetry).toBe(true);
    expect(panel.rows.find(row => row.id === "app")?.state).toBe("failed");
    expect(panel.error).toBeTruthy();
    expect(localStorage.getItem("codeterm.update-all.intent")).toBe(saved);
    expect(fake.app.applyUpdate).not.toHaveBeenCalled();
    await act(async () => panel.retry());
    expect(localStorage.getItem("codeterm.update-all.intent")).toBeNull();
    expect(fake.app.applyUpdate).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it.each([
  ["check", "all"], ["check", "item"], ["apply", "all"], ["apply", "item"],
])("retires a previous failure on %s before a new %s update applies and succeeds", async (retirement, action) => {
  localStorage.setItem("codeterm.update-all.intent", JSON.stringify({ stage: "app", appTarget: "2.0.0", pluginIds: [], interfaceRequested: false }));
  Object.assign(fake.app, { nativeStatusObserved: true });
  const offer: UpdateAvailabilitySnapshot = { errors: {}, items: [{ id: "app", kind: "app", installed: "1.0.0", latest: "2.0.0", compatible: true, state: "update_available", reason: "newer", channel: null }] };
  fake.check.mockResolvedValue(offer);
  fake.app.applyUpdate.mockImplementation(async () => {
    Object.assign(fake.app, { installing: true, phase: "applying" });
    return { status: "updating" };
  });
  let panel!: ReturnType<typeof useUpdatePanel>;
  function Probe() { panel = useUpdatePanel(); return null; }
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<UpdatePanelProvider><Probe /></UpdatePanelProvider>));
    expect(panel.error).toContain("previous app update is no longer active");
    expect(panel.awaitingRetry).toBe(true);
    fake.check.mockResolvedValue({ items: [], errors: {} });
    await act(async () => panel.retry());
    expect(panel.error).toBeFalsy();
    fake.check.mockResolvedValue(offer);
    if (retirement === "check") {
      await act(async () => panel.retry());
    } else {
      await act(async () => fake.changed!({ payload: offer }));
    }
    await act(async () => action === "all" ? panel.updateAll() : panel.applyItem("app"));
    expect(fake.app.applyUpdate).toHaveBeenCalledExactlyOnceWith({ failureSurface: "inline" });
    expect(panel.busy).toBe(true);
    expect(panel.activeId).toBe("app");
    expect(panel.error).toBeFalsy();
    Object.assign(fake.app, { installing: false, phase: "success", currentVersion: "2.0.0" });
    const installed: UpdateAvailabilitySnapshot = { errors: {}, items: offer.items.map(item => ({ ...item, installed: "2.0.0", state: "up_to_date" })) };
    fake.check.mockResolvedValue(installed);
    await act(async () => fake.changed!({ payload: installed }));
    expect(panel.busy).toBe(false);
    expect(panel.error).toBeFalsy();
    expect(panel.awaitingRetry).toBe(false);
    expect(panel.rows.find(row => row.id === "app")?.state).toBe("completed");
  } finally { await act(async () => root.unmount()); }
});

it("says why the update did not install and retries it from the same notice", async () => {
  Object.assign(fake.app, { phase: "error", error: "Domios installer preflight failed: Close the install-file holders and choose Retry: C:\\Tool\\scan.exe (PID 41)." });
  const { host, dispose } = await renderPanel({ errors: {}, items: [runningApp] });
  try {
    const alerts = host.querySelectorAll('[role="alert"]');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.textContent).toContain("scan.exe (PID 41)");
    const again = Array.from(alerts[0]!.querySelectorAll("button")).find(button => button.textContent === "Try again")!;
    await act(async () => again.click());
    expect(fake.app.applyUpdate).toHaveBeenCalledExactlyOnceWith({ failureSurface: "inline", retry: true });
  } finally { await dispose(); }
});

it("exposes the typed install handoff failure reason and relaunch recovery on the error icon tooltip", async () => {
  fake.app.error = JSON.stringify({
    ok: false,
    kind: "install_handoff_failed",
    code: "server_attachment_unavailable",
    message: "The native host attachment to the Domios server is unavailable; the installer handoff was refused.",
    recovery: "Relaunch the Domios desktop app and retry the update.",
  });
  const offer = { ...runningApp, latest: "1.23.3", state: "update_available", reason: "newer_version" } as const;
  const { host, dispose } = await renderPanel({ errors: {}, items: [offer] });
  try {
    const alert = host.querySelector('[role="alert"]');
    expect(alert?.getAttribute("aria-label")).toContain("native host attachment");
    expect(alert?.getAttribute("aria-label")).toContain("Relaunch the Domios desktop app");
    expect(alert?.getAttribute("title")).toBeNull();
  } finally { await dispose(); }
});


it("shows quiet rows with no text clutter and runs a real provider CLI update with spinner, in-place new version, and tooltip error", async () => {
  const grokRow: import("../lib/providerUpdateRows").ProviderUpdateRow = {
    id: JSON.stringify(["provider", "grok", null]),
    kind: "provider",
    target: { provider: "grok", profile: null },
    group: "Providers",
    name: "Grok CLI",
    currentVersion: "1.0.70",
    targetVersion: "1.0.105",
    state: "available",
    alreadyCurrent: false,
    canApply: true,
  };
  fake.providerRows = [
    { id: JSON.stringify(["provider", "aider", null]), kind: "provider", target: { provider: "aider", profile: null }, group: "Providers", name: "Aider CLI", currentVersion: "0.86.2", targetVersion: null, state: "last_known", alreadyCurrent: false, canApply: false },
    grokRow,
    { id: JSON.stringify(["provider", "opencode", null]), kind: "provider", target: { provider: "opencode", profile: null }, group: "Providers", name: "OpenCode CLI", currentVersion: "2.3.0", targetVersion: null, state: "last_known", alreadyCurrent: false, canApply: false },
    { id: JSON.stringify(["provider", "acp", "antigravity"]), kind: "provider", target: { provider: "acp", profile: "antigravity" }, group: "Providers", name: "ACP / antigravity CLI", currentVersion: "Unknown", targetVersion: null, state: "last_known", alreadyCurrent: false, canApply: false },
    { id: JSON.stringify(["provider", "acp", "grok-build"]), kind: "provider", target: { provider: "acp", profile: "grok-build" }, group: "Providers", name: "ACP / grok-build pinned package", currentVersion: "1.0.93", targetVersion: "1.0.94", state: "last_known", alreadyCurrent: false, canApply: false },
  ];
  fake.launchProvider.mockResolvedValue({ tab_id: "cli-1", launch_state: "command_dispatched" });
  const { host, dispose } = await renderPanel({ errors: {}, items: [] });
  try {
    expect(host.textContent).not.toContain("Available");
    expect(host.textContent).not.toContain("Update availability unknown");
    expect(host.textContent).not.toContain("supported installation method");
    expect(host.textContent).not.toContain("Provider CLI updates are handled individually");
    expect(host.textContent).not.toContain("Check details");
    expect(host.textContent).not.toContain("Check complete");
    expect(host.textContent).not.toContain("Checking for updates");
    expect(host.textContent).toContain("1.0.70 → 1.0.105");
    expect(host.textContent).toContain("ACP / grok-build pinned package");
    expect(host.textContent).toContain("1.0.93 → 1.0.94");
    expect(host.textContent).not.toContain("Aider CLI");
    expect(host.textContent).not.toContain("OpenCode CLI");
    expect(host.textContent).not.toContain("ACP / antigravity CLI");
    expect(host.querySelector('button[aria-label="Update ACP / grok-build pinned package"]')).toBeNull();
    expect(host.querySelector('button[aria-label="Update Aider CLI"]')).toBeNull();
    const rowButton = host.querySelector<HTMLButtonElement>('button[aria-label="Update Grok CLI"]')!;
    const bulkButton = host.querySelector<HTMLButtonElement>('button[aria-label="Update all"]')!;
    expect(rowButton.disabled).toBe(false);
    expect(bulkButton.disabled).toBe(false);

    await act(async () => rowButton.click());
    expect(fake.launchProvider).toHaveBeenCalledExactlyOnceWith("grok");
    expect(host.querySelector('[aria-label="Grok CLI update active"] .ct-busy-spinner')).not.toBeNull();
    expect(host.querySelector("progress")).toBeNull();
    expect(bulkButton.disabled).toBe(true);

    fake.providerRows = fake.providerRows.map(row => row.id === grokRow.id
      ? { ...row, state: "completed", currentVersion: "1.0.70", targetVersion: "1.0.105", alreadyCurrent: true, canApply: false }
      : row);
    await act(async () => fake.notifyProviderRows?.());
    expect(host.querySelector('[aria-label="Grok CLI update completed"]')).not.toBeNull();
    const grokSection = host.querySelector('section[aria-label="Providers updates"]')!;
    expect(grokSection.textContent).toContain("1.0.105");
    expect(grokSection.textContent).not.toContain("1.0.70 → 1.0.105");
    expect(bulkButton.disabled).toBe(true);
  } finally { await dispose(); }
});

it("shows the failure reason in the error icon tooltip and lets the owner retry when a provider CLI update fails", async () => {
  fake.providerRows = [{
    id: JSON.stringify(["provider", "grok", null]),
    kind: "provider",
    target: { provider: "grok", profile: null },
    group: "Providers",
    name: "Grok CLI",
    currentVersion: "1.0.70",
    targetVersion: "1.0.105",
    state: "available",
    alreadyCurrent: false,
    canApply: true,
  }];
  fake.launchProvider.mockRejectedValueOnce(new Error("npm is required to update grok"));
  const { host, dispose } = await renderPanel({ errors: {}, items: [] });
  try {
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Update Grok CLI"]')!.click());
    const alert = host.querySelector('[role="alert"]');
    expect(alert?.getAttribute("aria-label")).toContain("Grok CLI update failed");
    expect(alert?.getAttribute("aria-label")).toContain("npm is required to update grok");
    expect(alert?.getAttribute("title")).toBeNull();
    expect(host.textContent).not.toContain("npm is required to update grok");
    const retryRow = host.querySelector<HTMLButtonElement>('button[aria-label="Update Grok CLI"]')!;
    expect(retryRow.disabled).toBe(false);
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="Update all"]')?.disabled).toBe(false);
  } finally { await dispose(); }
});

it("updates plugins and provider CLIs together through Update all and keeps Update all disabled when nothing is updatable", async () => {
  const grokId = JSON.stringify(["provider", "grok", null]);
  fake.providerRows = [{
    id: grokId,
    kind: "provider",
    target: { provider: "grok", profile: null },
    group: "Providers",
    name: "Grok CLI",
    currentVersion: "1.0.70",
    targetVersion: "1.0.105",
    state: "available",
    alreadyCurrent: false,
    canApply: true,
  }];
  fake.plugin.mockResolvedValue(undefined);
  fake.launchProvider.mockResolvedValue({ tab_id: "cli-2", launch_state: "command_dispatched" });
  const { host, dispose } = await renderPanel({ errors: {}, items: [available.items[0]] });
  try {
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Update all"]')!.click());
    expect(fake.plugin).toHaveBeenCalledExactlyOnceWith({ kind: "update", pluginId: "git" });
    expect(fake.launchProvider).toHaveBeenCalledExactlyOnceWith("grok");
    expect(host.querySelector('[aria-label="Grok CLI update active"]')).not.toBeNull();
    fake.providerRows = fake.providerRows.map(row => row.id === grokId ? { ...row, state: "completed", alreadyCurrent: true, canApply: false } : row);
    await act(async () => fake.notifyProviderRows?.());
    expect(host.querySelector('[aria-label="Grok CLI update completed"]')).not.toBeNull();
  } finally { await dispose(); }

  fake.providerRows = [{
    id: JSON.stringify(["provider", "acp", "grok-build"]),
    kind: "provider",
    target: { provider: "acp", profile: "grok-build" },
    group: "Providers",
    name: "ACP / grok-build pinned package",
    currentVersion: "1.0.93",
    targetVersion: "1.0.94",
    state: "last_known",
    alreadyCurrent: false,
    canApply: false,
  }];
  const quiet = await renderPanel({ errors: {}, items: [] });
  try {
    expect(quiet.host.querySelector<HTMLButtonElement>('button[aria-label="Update all"]')?.disabled).toBe(true);
    expect(quiet.host.querySelector('button[aria-label^="Update "]:not([aria-label="Update all"])')).toBeNull();
  } finally { await quiet.dispose(); }
});

it("retains restored providerIds until provider discovery is ready, then runs them", async () => {
  const grokId = JSON.stringify(["provider", "grok", null]);
  const saved = JSON.stringify({ stage: "app", appTarget: "2.0.0", pluginIds: [], providerIds: [grokId], interfaceRequested: false });
  localStorage.setItem("codeterm.update-all.intent", saved);
  Object.assign(fake.app, { currentVersion: "2.0.0", nativeStatusObserved: true });
  fake.providersReady = false;
  fake.providerRows = [];
  fake.launchProvider.mockResolvedValue({ tab_id: "cli-3", launch_state: "command_dispatched" });
  const { host, dispose } = await renderPanel({ errors: {}, items: [{ id: "app", kind: "app", installed: "2.0.0", latest: "2.0.0", compatible: true, state: "up_to_date", reason: "same_version", channel: null }] });
  try {
    expect(localStorage.getItem("codeterm.update-all.intent")).toBe(saved);
    expect(fake.launchProvider).not.toHaveBeenCalled();

    fake.providersReady = true;
    fake.providerRows = [{
      id: grokId, kind: "provider", target: { provider: "grok", profile: null }, group: "Providers",
      name: "Grok CLI", currentVersion: "1.0.70", targetVersion: "1.0.105", state: "available", alreadyCurrent: false, canApply: true,
    }];
    await act(async () => fake.notifyProviderRows?.());
    expect(fake.launchProvider).toHaveBeenCalledExactlyOnceWith("grok");
    expect(host.querySelector('[aria-label="Grok CLI update active"]')).not.toBeNull();
  } finally { await dispose(); }
});

it("advances Update all to the next provider even if completion arrives before launchProviderUpdate resolves", async () => {
  const grokId = JSON.stringify(["provider", "grok", null]);
  const opencodeId = JSON.stringify(["provider", "opencode", null]);
  fake.providerRows = [
    { id: grokId, kind: "provider", target: { provider: "grok", profile: null }, group: "Providers", name: "Grok CLI", currentVersion: "1.0.70", targetVersion: "1.0.105", state: "available", alreadyCurrent: false, canApply: true },
    { id: opencodeId, kind: "provider", target: { provider: "opencode", profile: null }, group: "Providers", name: "OpenCode CLI", currentVersion: "2.3.0", targetVersion: "2.4.0", state: "available", alreadyCurrent: false, canApply: true },
  ];
  let resolveFirst!: (value: { tab_id: string; launch_state: string }) => void;
  fake.launchProvider
    .mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve; }))
    .mockResolvedValueOnce({ tab_id: "cli-5", launch_state: "command_dispatched" });
  const { host, dispose } = await renderPanel({ errors: {}, items: [] });
  try {
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Update all"]')!.click());
    expect(fake.launchProvider).toHaveBeenCalledExactlyOnceWith("grok");

    fake.providerRows = fake.providerRows.map(row => row.id === grokId ? { ...row, state: "completed", alreadyCurrent: true, canApply: false } : row);
    await act(async () => fake.notifyProviderRows?.());
    expect(fake.launchProvider).toHaveBeenCalledTimes(2);
    expect(fake.launchProvider).toHaveBeenLastCalledWith("opencode");

    await act(async () => { resolveFirst({ tab_id: "cli-4", launch_state: "command_dispatched" }); });
    fake.providerRows = fake.providerRows.map(row => row.id === opencodeId ? { ...row, state: "completed", alreadyCurrent: true, canApply: false } : row);
    await act(async () => fake.notifyProviderRows?.());
    expect(host.querySelector('[aria-label="OpenCode CLI update completed"]')).not.toBeNull();
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="Check again"]')?.disabled).toBe(false);
  } finally { await dispose(); }
});

it("offers a quiet per-row update button for unknown-latest rows with a supported updater without enabling Update all or fabricating a target", async () => {
  const opencodeId = JSON.stringify(["provider", "opencode", null]);
  fake.providerRows = [
    { id: opencodeId, kind: "provider", target: { provider: "opencode", profile: null }, group: "Providers", name: "OpenCode CLI", currentVersion: "2.3.0", targetVersion: null, state: "last_known", alreadyCurrent: false, canApply: true },
    { id: JSON.stringify(["provider", "acp", "antigravity"]), kind: "provider", target: { provider: "acp", profile: "antigravity" }, group: "Providers", name: "ACP / antigravity CLI", currentVersion: "Unknown", targetVersion: null, state: "last_known", alreadyCurrent: false, canApply: false },
  ];
  fake.launchProvider.mockResolvedValue({ tab_id: "cli-manual", launch_state: "command_dispatched" });
  const { host, dispose } = await renderPanel({ errors: {}, items: [] });
  try {
    const rowButton = host.querySelector<HTMLButtonElement>('button[aria-label="Update OpenCode CLI"]')!;
    const bulkButton = host.querySelector<HTMLButtonElement>('button[aria-label="Update all"]')!;
    expect(rowButton).not.toBeNull();
    expect(rowButton.disabled).toBe(false);
    expect(bulkButton.disabled).toBe(true);
    expect(host.textContent).not.toContain("ACP / antigravity CLI");
    expect(host.querySelector('button[aria-label="Update ACP / antigravity CLI"]')).toBeNull();
    expect(host.textContent).not.toContain("→");

    await act(async () => rowButton.click());
    expect(fake.launchProvider).toHaveBeenCalledExactlyOnceWith("opencode");
    expect(host.querySelector('[aria-label="OpenCode CLI update active"] .ct-busy-spinner')).not.toBeNull();

    fake.providerRows = fake.providerRows.map(row => row.id === opencodeId
      ? { ...row, state: "completed", currentVersion: "2.3.0", targetVersion: "2.4.0", alreadyCurrent: true, canApply: false }
      : row);
    await act(async () => fake.notifyProviderRows?.());
    expect(host.querySelector('[aria-label="OpenCode CLI update completed"]')).not.toBeNull();
    expect(host.textContent).toContain("2.4.0");
  } finally { await dispose(); }
});
