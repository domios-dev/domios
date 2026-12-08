import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { __setInvokeForTest } from "../../lib/bridge";
import { configureDaemonTransport } from "../../lib/daemonBootstrap";
import { muxMockFetch, settleDaemon } from "../../lib/muxMockFetch.testdata";
import { __resetPluginSnapshotStoreForTest } from "../../lib/pluginSnapshotStore";
import { __resetStreamMuxesForTest } from "../../lib/streamMux";
import { setWorkspaceBrowseTarget } from "../../lib/workspaceBrowseTarget";
import { ExtensionsView } from "./ExtensionsView";
import { PluginList } from "./PluginList";
import { buildCatalog, updateCount } from "./pluginCatalog";
import type { PluginSnapshot } from "./types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const state = vi.hoisted(() => ({
  panel: null as null | {
    snapshot: { errors: Record<string, string> };
    diagnostics: { channel: string; message: string }[];
    pluginHasUpdate: (id: string) => boolean;
    refresh?: (force?: boolean) => Promise<unknown>;
  },
}));
vi.mock("../../hooks/useUpdatePanel", () => ({ useOptionalUpdatePanel: () => state.panel }));
let root: Root | null = null;
let host: HTMLDivElement | null = null;
let originalFetch: typeof fetch | null = null;

function accessibleName(element: Element): string {
  const ariaLabel = element.getAttribute("aria-label")?.trim();
  if (ariaLabel) return ariaLabel;
  return (element.textContent ?? "").replace(/\s+/g, " ").trim();
}

function findButtonByName(container: ParentNode, name: string | RegExp): HTMLButtonElement | null {
  return (
    Array.from(container.querySelectorAll("button")).find((button) => {
      const label = accessibleName(button);
      return typeof name === "string" ? label === name : name.test(label);
    }) ?? null
  );
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function makeSnapshot(updates: { git?: boolean; linear?: boolean } = {}): PluginSnapshot {
  const gitHasUpdate = updates.git === true;
  const linearHasUpdate = updates.linear === true;
  return {
    plugins: [
      {
        id: "git",
        display_name: "Git",
        version: gitHasUpdate ? "0.1.4" : "0.1.5",
        removable: true,
        source: { kind: "channel", channel: "codeterm-plugins", path: "git" },
        update: {
          available: gitHasUpdate,
          reason: gitHasUpdate ? "newer_version" : "same_version",
          remote_version: "0.1.5",
        },
      },
      {
        id: "linear",
        display_name: "Linear Sync",
        version: linearHasUpdate ? "0.4.1" : "0.4.2",
        removable: true,
        source: { kind: "channel", channel: "codeterm-plugins", path: "linear" },
        update: {
          available: linearHasUpdate,
          reason: linearHasUpdate ? "newer_version" : "same_version",
          remote_version: "0.4.2",
        },
      },
    ],
    channels: [
      {
        name: "codeterm-plugins",
        url: "https://github.com/domios-dev/domios-plugins.git",
        kind: "git",
        system: true,
        removable: false,
      },
    ],
    diff: [],
    marketplace: [],
  };
}

afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  state.panel = null;
  root = null;
  host = null;
  setWorkspaceBrowseTarget(null);
  __resetPluginSnapshotStoreForTest();
  __setInvokeForTest(null);
  __resetStreamMuxesForTest();
  if (originalFetch) {
    globalThis.fetch = originalFetch;
    originalFetch = null;
  }
});

it("renders badge and Updates count from the installed decision across refreshes", async () => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const onFilter = vi.fn();
  const snapshot: PluginSnapshot = {
    plugins: [{ id: "demo", display_name: "Demo", version: "0.1.0", update: { available: false, reason: "same_version" } }],
    channels: [], diff: [],
    marketplace: [{ id: "demo", channel: "store", drift: "hash_drift", remote_version: "0.1.0", installed: true }],
  };
  const render = async () => {
    const entries = buildCatalog(snapshot);
    await act(async () => root!.render(<PluginList
      entries={entries} selectedId={null} onSelect={vi.fn()} query="" onQuery={vi.fn()}
      filter="all" onFilter={onFilter} updateCount={updateCount(entries)}
      onRemoveChannel={vi.fn()} activities={new Map()} activityDisplayMap={new Map()}
      channels={[]} selectedChannel={null} channelPluginCounts={new Map()} onSelectChannel={vi.fn()}
    />));
  };
  const updatesButton = () => [...host!.querySelectorAll("button")].find((button) => button.textContent?.startsWith("Updates"))!;
  await render();
  expect(host.querySelector('[role="status"][aria-label="Update available"]')).toBeNull();
  expect(updatesButton().textContent).toBe("Updates");
  snapshot.plugins[0].update = { available: true, reason: "newer_version", remote_version: "0.2.0" };
  await render();
  expect(host.querySelectorAll('[role="status"][aria-label="Update available"]')).toHaveLength(1);
  expect(updatesButton().textContent).toBe("Updates 1");
  await act(async () => updatesButton().click());
  expect(onFilter).toHaveBeenCalledExactlyOnceWith("updates");
  snapshot.plugins[0].version = "0.2.0";
  snapshot.plugins[0].update = { available: false, reason: "same_version" };
  await render();
  expect(host.querySelector('[role="status"][aria-label="Update available"]')).toBeNull();
  expect(updatesButton().textContent).toBe("Updates");
});

it("renders no warning state and no offer for plugins whose channel failed its check", async () => {
  state.panel = { snapshot: { errors: { store: "opaque channel diagnostic" } }, diagnostics: [], pluginHasUpdate: () => false };
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  const entries = buildCatalog({ plugins: ["first", "second"].map(id => ({ id, version: "1.0.0", source: { kind: "channel" as const, channel: "store", path: id }, update: { available: true, remote_version: "2.0.0", reason: "newer_version" } })), channels: [], diff: [] });
  await act(async () => root!.render(<PluginList entries={entries} selectedId={null} onSelect={vi.fn()} query="" onQuery={vi.fn()} filter="all" onFilter={vi.fn()} updateCount={0} onRemoveChannel={vi.fn()} activities={new Map()} activityDisplayMap={new Map()} channels={[]} selectedChannel={null} channelPluginCounts={new Map()} onSelectChannel={vi.fn()} />));
  expect(host.querySelector('section[aria-label="store plugin channel unavailable"]')).toBeNull();
  expect(host.querySelector("pre")).toBeNull();
  expect(host.querySelector('[aria-label="Update available"]')).toBeNull();
  expect(host.querySelector('[data-plugin-id="first"]')?.textContent).toContain("1.0.0 → 2.0.0");
  for (const id of ["first", "second"]) expect(host.querySelector(`[aria-label="${id} update check failed"]`)).toBeNull();
});

it("shows Check for updates without hovering, displays busy state and N updates available, and runs Update all sequentially", async () => {
  __resetPluginSnapshotStoreForTest();
  let current = makeSnapshot({ git: false, linear: false });
  const actionLog: string[] = [];
  let resolveRefresh!: (snapshot: PluginSnapshot) => void;
  const updateResolvers = new Map<string, () => void>();

  __setInvokeForTest(async <T,>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    if (cmd === "get_config") return { plugins: {} } as T;
    if (cmd === "plugin_manager_snapshot") return structuredClone(current) as T;
    if (cmd === "plugin_manager_action") {
      const action = args?.action as { kind?: string; pluginId?: string } | undefined;
      if (action?.kind === "refresh-channel") {
        actionLog.push("refresh-channel");
        return new Promise<PluginSnapshot>((resolve) => {
          resolveRefresh = (next) => {
            current = next;
            resolve(structuredClone(next));
          };
        }) as Promise<T>;
      }
      if (action?.kind === "update" && action.pluginId) {
        const pluginId = action.pluginId;
        actionLog.push(`update:${pluginId}`);
        await new Promise<void>((resolve) => {
          updateResolvers.set(pluginId, resolve);
        });
        current = makeSnapshot({
          git: pluginId === "git" ? false : current.plugins[0].update?.available,
          linear: pluginId === "linear" ? false : current.plugins[1].update?.available,
        });
        return structuredClone(current) as T;
      }
    }
    throw new Error(`unexpected invoke: ${cmd}`);
  });

  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<ExtensionsView visible pluginActivities={new Map()} pluginActivityDisplayMap={new Map()} />);
  });
  await flush();

  const checkBtn = findButtonByName(host, "Check for updates");
  expect(checkBtn).not.toBeNull();
  expect(checkBtn!.textContent).toContain("Check for updates");
  expect(checkBtn!.disabled).toBe(false);

  await act(async () => {
    checkBtn!.click();
  });
  const busyBtn = findButtonByName(host, "Checking…");
  expect(busyBtn).not.toBeNull();
  expect(busyBtn!.disabled).toBe(true);
  expect(busyBtn!.getAttribute("aria-busy")).toBe("true");
  expect(host.querySelector('[role="status"]')?.textContent).toContain("Checking for plugin updates…");

  await act(async () => {
    resolveRefresh(makeSnapshot({ git: true, linear: true }));
  });
  await flush();

  expect(findButtonByName(host, "Check for updates")?.disabled).toBe(false);
  expect(host.querySelector('[role="status"]')?.textContent).toBe("2 updates available");
  const updateAllBtn = findButtonByName(host, "Update all");
  expect(updateAllBtn).not.toBeNull();

  await act(async () => {
    updateAllBtn!.click();
  });
  expect(actionLog).toEqual(["refresh-channel", "update:git"]);
  expect(host.querySelector('[role="status"]')?.textContent).toContain("Updating Git (1 of 2)…");
  expect(findButtonByName(host, "Check for updates")?.disabled).toBe(true);

  await act(async () => {
    updateResolvers.get("git")?.();
  });
  await flush();

  expect(actionLog).toEqual(["refresh-channel", "update:git", "update:linear"]);
  expect(host.querySelector('[role="status"]')?.textContent).toContain("Updating Linear Sync (2 of 2)…");

  await act(async () => {
    updateResolvers.get("linear")?.();
  });
  await flush();

  expect(host.querySelector('[role="status"]')?.textContent).toBe("Updated 2 plugins. All plugins are up to date.");
  expect(findButtonByName(host, "Update all")).toBeNull();
});

it("shows All plugins are up to date when no updates exist and a plain error when refresh fails", async () => {
  __resetPluginSnapshotStoreForTest();
  let shouldFail = false;
  __setInvokeForTest(async <T,>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    if (cmd === "get_config") return { plugins: {} } as T;
    if (cmd === "plugin_manager_snapshot") return makeSnapshot() as T;
    if (cmd === "plugin_manager_action") {
      const action = args?.action as { kind?: string } | undefined;
      if (action?.kind === "refresh-channel") {
        if (shouldFail) throw new Error("ENOTFOUND github.com\n  at fetch (/app/x.js:1:1)");
        return makeSnapshot() as T;
      }
    }
    throw new Error(`unexpected invoke: ${cmd}`);
  });

  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<ExtensionsView visible pluginActivities={new Map()} pluginActivityDisplayMap={new Map()} />);
  });
  await flush();

  await act(async () => {
    findButtonByName(host!, "Check for updates")!.click();
  });
  await flush();

  expect(host.querySelector('[role="status"]')?.textContent).toBe("All plugins are up to date");
  expect(findButtonByName(host, "Update all")).toBeNull();

  shouldFail = true;
  await act(async () => {
    findButtonByName(host!, "Check for updates")!.click();
  });
  await flush();

  const alert = host.querySelector('[role="alert"]');
  expect(alert).not.toBeNull();
  expect(alert!.textContent).toContain("Could not check for plugin updates");
  expect(alert!.textContent).toContain("Could not reach the plugin channel. Check your connection and try again.");
  expect(findButtonByName(alert!, "Try again")).not.toBeNull();
});

it("reports per-plugin failures from Update all without skipping other plugins and allows retrying failed updates", async () => {
  __resetPluginSnapshotStoreForTest();
  let current = makeSnapshot({ git: true, linear: true });
  let failGit = true;
  const updatedIds: string[] = [];

  __setInvokeForTest(async <T,>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    if (cmd === "get_config") return { plugins: {} } as T;
    if (cmd === "plugin_manager_snapshot") return structuredClone(current) as T;
    if (cmd === "plugin_manager_action") {
      const action = args?.action as { kind?: string; pluginId?: string } | undefined;
      if (action?.kind === "refresh-channel") return structuredClone(current) as T;
      if (action?.kind === "update" && action.pluginId) {
        updatedIds.push(action.pluginId);
        if (action.pluginId === "git" && failGit) {
          throw new Error("Archive checksum mismatch");
        }
        current = makeSnapshot({
          git: action.pluginId === "git" ? false : current.plugins[0].update?.available,
          linear: action.pluginId === "linear" ? false : current.plugins[1].update?.available,
        });
        return structuredClone(current) as T;
      }
    }
    throw new Error(`unexpected invoke: ${cmd}`);
  });

  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<ExtensionsView visible pluginActivities={new Map()} pluginActivityDisplayMap={new Map()} />);
  });
  await flush();

  await act(async () => {
    findButtonByName(host!, "Check for updates")!.click();
  });
  await flush();

  await act(async () => {
    findButtonByName(host!, "Update all")!.click();
  });
  await flush();

  expect(updatedIds).toEqual(["git", "linear"]);
  const alert = host.querySelector('[role="alert"]');
  expect(alert).not.toBeNull();
  expect(alert!.textContent).toContain("Updated 1 of 2 plugins; 1 failed");
  const list = alert!.querySelector('ul[aria-label="Failed plugin updates"]');
  expect(list).not.toBeNull();
  const items = Array.from(list!.querySelectorAll("li")).map((li) => li.textContent?.trim());
  expect(items).toEqual(["Git: Archive checksum mismatch"]);

  failGit = false;
  const retryBtn = findButtonByName(alert!, "Retry failed");
  expect(retryBtn).not.toBeNull();
  await act(async () => {
    retryBtn!.click();
  });
  await flush();

  expect(updatedIds).toEqual(["git", "linear", "git"]);
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.querySelector('[role="status"]')?.textContent).toBe("Updated 1 plugin. All plugins are up to date.");
});

it("keeps icon-only refresh on other Store sections and uses an honest Refresh plugins label on a peer Store", async () => {
  __resetPluginSnapshotStoreForTest();
  const actions: Array<Record<string, unknown>> = [];
  let peerFetches = 0;

  __setInvokeForTest(async <T,>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    if (cmd === "get_config") return { plugins: {} } as T;
    if (cmd === "plugin_manager_snapshot") return makeSnapshot({ git: true }) as T;
    if (cmd === "plugin_manager_action") {
      actions.push((args?.action as Record<string, unknown>) ?? {});
      return makeSnapshot({ git: true }) as T;
    }
    throw new Error(`unexpected invoke: ${cmd}`);
  });

  const origin = /^https?:/.test(window.location.origin) ? window.location.origin : "http://127.0.0.1:7686";
  configureDaemonTransport({ origin, token: "test-token" });
  originalFetch = globalThis.fetch;
  globalThis.fetch = muxMockFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const rawBody = typeof init?.body === "string" ? init.body : "";
    const isPeerPluginRelay =
      url.includes("/api/mesh/relay") && rawBody.includes("peer-rog") && rawBody.includes("/api/plugins/snapshot");
    if (isPeerPluginRelay) peerFetches += 1;
    const payload = url.includes("/api/apps")
      ? { active: [], saved: [] }
      : url.includes("/api/team-templates")
        ? { templates: [] }
        : { plugins: [{ id: "git", display_name: "Git", version: "0.1.4", state: "active" }], channels: [], diff: [] };
    return {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      text: async () => JSON.stringify(payload),
      json: async () => payload,
    } as Response;
  }) as typeof fetch;

  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<ExtensionsView visible pluginActivities={new Map()} pluginActivityDisplayMap={new Map()} />);
  });
  await flush();

  const appsTab = findButtonByName(host, "Apps");
  expect(appsTab).not.toBeNull();
  await act(async () => {
    appsTab!.click();
  });
  await flush();
  expect(findButtonByName(host, "Check for updates")).toBeNull();
  const appsRefresh = findButtonByName(host, "Refresh apps");
  expect(appsRefresh).not.toBeNull();
  expect(appsRefresh!.textContent?.trim()).toBe("");

  const teamsTab = findButtonByName(host, "Teams");
  await act(async () => {
    teamsTab!.click();
  });
  await flush();
  const teamsRefresh = findButtonByName(host, "Refresh teams");
  expect(teamsRefresh).not.toBeNull();
  expect(teamsRefresh!.textContent?.trim()).toBe("");

  await act(async () => {
    findButtonByName(host!, "Plugins")!.click();
    setWorkspaceBrowseTarget({ id: "peer-rog", name: "ROG #2" });
  });
  await act(async () => {
    await settleDaemon();
  });
  await flush();

  expect(findButtonByName(host, "Check for updates")).toBeNull();
  const peerRefresh = findButtonByName(host, "Refresh plugins");
  expect(peerRefresh).not.toBeNull();
  expect(peerRefresh!.textContent).toContain("Refresh plugins");
  const fetchesBefore = peerFetches;

  await act(async () => {
    peerRefresh!.click();
  });
  await act(async () => {
    await settleDaemon();
  });
  await flush();

  expect(peerFetches).toBeGreaterThan(fetchesBefore);
  expect(actions).toEqual([]);
  expect(findButtonByName(host, "Update all")).toBeNull();
});

it("syncs UpdatePanel on Check for updates and respects channel errors from UpdatePanel", async () => {
  __resetPluginSnapshotStoreForTest();
  const panelRefresh = vi.fn(async () => ({ items: [], errors: { store: "channel failed" } }));
  state.panel = {
    snapshot: { errors: { store: "channel failed" } },
    diagnostics: [],
    pluginHasUpdate: () => false,
    refresh: panelRefresh,
  };

  __setInvokeForTest(async <T,>(cmd: string): Promise<T> => {
    if (cmd === "get_config") return { plugins: {} } as T;
    if (cmd === "plugin_manager_snapshot") return makeSnapshot({ git: true }) as T;
    if (cmd === "plugin_manager_action") return makeSnapshot({ git: true }) as T;
    throw new Error(`unexpected invoke: ${cmd}`);
  });

  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<ExtensionsView visible pluginActivities={new Map()} pluginActivityDisplayMap={new Map()} />);
  });
  await flush();

  await act(async () => {
    findButtonByName(host!, "Check for updates")!.click();
  });
  await flush();

  expect(panelRefresh).toHaveBeenCalledExactlyOnceWith(true);
  expect(host.querySelector('[role="status"]')?.textContent).toBe("All plugins are up to date");
  expect(findButtonByName(host, "Update all")).toBeNull();
});
