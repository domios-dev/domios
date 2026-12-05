// Run: node scripts/run-ts-unit-tests.mjs src/components/Extensions/StoreRedesign.test.tsx

import { act } from "react";
import type { Root } from "react-dom/client";
import { Window } from "happy-dom";
import type { PluginSnapshot } from "./types";
import { __setInvokeForTest } from "../../lib/bridge";
import { configureDaemonTransport } from "../../lib/daemonBootstrap";
import { muxMockFetch, settleDaemon } from "../../lib/muxMockFetch.testdata";
import { __resetPluginSnapshotStoreForTest } from "../../lib/pluginSnapshotStore";
import { __resetStreamMuxesForTest } from "../../lib/streamMux";
import { createMuxStateStore } from "../../store/multiplexer/selectorStore";
import { MuxStateStoreContext } from "../../store/multiplexer/context";
import type { ExtendedState } from "../../store/multiplexer/tree";

type TestFn = () => void | Promise<void>;

const tests: Array<[string, TestFn]> = [];
function test(name: string, fn: TestFn) {
  tests.push([name, fn]);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function setupDom() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const win = new Window({ url: "http://127.0.0.1:7686/" });
  Object.assign(win, {
    __CODETERM_DAEMON__: {
      origin: "http://127.0.0.1:7686",
      token: "test-token",
    },
  });
  for (const key of [
    "window",
    "document",
    "navigator",
    "HTMLElement",
    "HTMLButtonElement",
    "HTMLInputElement",
    "SVGElement",
    "Element",
    "Node",
    "Event",
    "KeyboardEvent",
    "CustomEvent",
    "FormData",
  ] as const) {
    Object.defineProperty(globalThis, key, {
      value: (win as unknown as Record<string, unknown>)[key],
      configurable: true,
    });
  }
  Object.defineProperty(globalThis, "setTimeout", {
    value: win.setTimeout.bind(win),
    configurable: true,
  });
}

setupDom();

async function flush() {
  await act(async () => {
    await settleDaemon();
    await Promise.resolve();
  });
}

function changeInput(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  input.dispatchEvent(new window.Event("change", { bubbles: true }));
}

const RICH_PLUGIN_SNAPSHOT: PluginSnapshot = {
  plugins: [
    {
      id: "browser",
      display_name: "Browser",
      version: "1.16.0",
      description: "Agent-owned Chromium tab inside CodeTerm.",
      verified: true,
      removable: false,
      system: true,
      capabilities: { view: true },
      source: { kind: "system_channel", channel: "codeterm-core", path: "browser" },
      update: { available: false, reason: "same_version", remote_version: "1.16.0" },
    },
    {
      id: "claude",
      display_name: "Claude Code",
      version: "1.2.0",
      verified: true,
      removable: false,
      system: true,
      capabilities: { agent_provider: true },
      source: { kind: "system_channel", channel: "codeterm-core", path: "claude" },
      update: { available: false, reason: "same_version", remote_version: "1.2.0" },
    },
    {
      id: "acp",
      display_name: "ACP",
      version: "0.1.11",
      verified: true,
      removable: false,
      system: true,
      capabilities: { agent_provider: true },
      source: { kind: "system_channel", channel: "codeterm-core", path: "acp" },
      update: { available: false, reason: "same_version", remote_version: "0.1.11" },
    },
    {
      id: "git",
      display_name: "Git",
      version: "0.1.9",
      description: "Live branch status and worktree checks.",
      config_help: "Configure Git branch behavior.",
      settings_schema: [{ kind: "toggle", key: "auto_fetch", label: "Auto fetch", default: true }],
      verified: true,
      removable: true,
      capabilities: { view: true },
      source: { kind: "channel", channel: "codeterm-plugins", path: "git" },
      update: { available: true, reason: "newer_version", remote_version: "0.1.10" },
    },
  ],
  channels: [
    {
      name: "codeterm-core",
      url: "https://github.com/domios-dev/domios.git",
      kind: "git",
      system: true,
      removable: false,
    },
    {
      name: "codeterm-plugins",
      url: "https://github.com/domios-dev/domios-plugins.git",
      kind: "git",
      system: true,
      removable: false,
    },
  ],
  diff: [],
  marketplace: [
    {
      channel: "codeterm-plugins",
      id: "linear",
      display_name: "Linear Sync",
      description: "Sync team issues and PR links directly into plans.",
      remote_version: "0.4.2",
      drift: "same",
      capabilities: { view: true },
    },
    {
      channel: "codeterm-plugins",
      id: "figma",
      display_name: "Figma Inspector",
      description: "Pull frames and spacing tokens into agent chats.",
      remote_version: "0.3.0",
      drift: "same",
      capabilities: { glance_view: true },
    },
    {
      channel: "codeterm-plugins",
      id: "git",
      installed: true,
      local_version: "0.1.9",
      remote_version: "0.1.10",
      drift: "update_available",
    },
  ],
};

const APPS_RESPONSE = {
  active: [
    {
      app_id: "app_pc_mon",
      slug: "pc-monitor",
      workspace_id: "general",
      title: "PC Monitor",
      description: "Live NVMe and GPU telemetry.",
      icon: "layout",
      saved: true,
      source: { kind: "dir", path: "/apps/pc-monitor" },
      serve_url: "http://127.0.0.1:9001",
      controller_tab_id: null,
      revision: 1,
      created_at: 1,
      owner_kind: "general",
    },
    {
      app_id: "app_office",
      slug: "agent-office",
      workspace_id: "ws_atlas",
      title: "Agent Office 3D",
      description: "Live 3D office of active agents.",
      icon: "box",
      saved: true,
      source: { kind: "dir", path: "/apps/office" },
      serve_url: "http://127.0.0.1:9002",
      controller_tab_id: null,
      revision: 1,
      created_at: 1700000100,
      owner_kind: "team",
      team_id: "team_atlas",
      bundled_by_team: "team_atlas",
      bundled_by_team_name: "Atlas",
    },
    {
      app_id: "app_office_2",
      slug: "agent-office",
      workspace_id: "ws_media",
      title: "Agent Office 3D",
      description: "Live 3D office of active agents.",
      icon: "box",
      saved: true,
      source: { kind: "dir", path: "/apps/office" },
      serve_url: "http://127.0.0.1:9004",
      controller_tab_id: null,
      revision: 1,
      created_at: 1700000200,
      owner_kind: "team",
      team_id: "team_media",
      bundled_by_team: "team_atlas",
      bundled_by_team_name: "Atlas",
    },
    {
      app_id: "app_studio",
      slug: "studio-3d",
      workspace_id: "general",
      title: "3D Studio",
      description: "Interactive Three.js primitive editor.",
      icon: "box",
      saved: false,
      source: { kind: "dir", path: "/apps/studio" },
      serve_url: "http://127.0.0.1:9003",
      controller_tab_id: "tab_main",
      controller_tab_title: "Main",
      revision: 1,
      created_at: 3,
      owner_kind: "agent",
      owner_tab_id: "tab_main",
    },
  ],
  saved: [
    {
      id: "saved_pc_mon",
      slug: "pc-monitor",
      workspace_id: "general",
      title: "PC Monitor",
      description: "Live NVMe and GPU telemetry.",
      icon: "layout",
      source: { kind: "dir", path: "/apps/pc-monitor" },
      protocol_version: 1,
      created_at: 1,
      updated_at: 1,
      owner_kind: "general",
    },
    {
      id: "saved_office",
      slug: "agent-office",
      workspace_id: "ws_atlas",
      title: "Agent Office 3D",
      description: "Live 3D office of active agents.",
      icon: "box",
      source: { kind: "dir", path: "/apps/office" },
      protocol_version: 1,
      created_at: 2,
      updated_at: 2,
      owner_kind: "team",
      team_id: "team_atlas",
      bundled_by_team: "team_atlas",
      bundled_by_team_name: "Atlas",
    },
    {
      id: "saved_synth",
      slug: "beat-synth",
      workspace_id: "ws_atlas",
      title: "Beat Synth Studio",
      description: "Step sequencer and audio visualizer.",
      icon: "sparkles",
      source: { kind: "dir", path: "/apps/synth" },
      protocol_version: 1,
      created_at: 3,
      updated_at: 3,
      owner_kind: "team",
      team_id: "team_atlas",
    },
  ],
};

const TEMPLATES_RESPONSE = {
  templates: [
    {
      name: "feature-squad",
      version: "1.0.0",
      title: "Feature Delivery Squad",
      description: "Orchestrator + Frontend/Backend workers wired for parallel lanes.",
      provenance: "builtin",
      workers: 3,
      worker_names: ["Frontend", "Backend", "QA"],
      skills: 2,
      verified: true,
    },
  ],
};

function makeMuxStore() {
  const state = {
    workspaces: [
      { id: "general", name: "General", tabs: ["tab_main"], active_tab_id: "tab_main", cwd: "/home", protected: true },
      { id: "ws_atlas", name: "Codeterm", tabs: ["tab_orch", "tab_plan", "tab_w1"], active_tab_id: "tab_orch", cwd: "/repo" },
      { id: "ws_media", name: "Media", tabs: ["tab_lead"], active_tab_id: "tab_lead", cwd: "/media" },
    ],
    teams: [
      { id: "team_atlas", name: "Atlas", lifecycle: "active", created_at: 1, workspace_id: "ws_atlas" },
      { id: "team_media", name: "Domios Media", lifecycle: "idle", created_at: 2, workspace_id: "ws_media" },
    ],
    tabs: {
      tab_main: { id: "tab_main", pty_id: "pty_1", tab_type: "agent", title: "Main", cwd: "/home", agent_type: "codex", workspace_id: "general" },
      tab_orch: { id: "tab_orch", pty_id: "pty_2", tab_type: "agent", title: "Elgar", role: "Manager", role_profile: "orchestrator", agent_type: "claude", team_id: "team_atlas", workspace_id: "ws_atlas", cwd: "/repo", agent_state: { state: "working" } },
      tab_plan: { id: "tab_plan", pty_id: "pty_3", tab_type: "agent", title: "Soren", role: "Manager", role_profile: "planner", agent_type: "codex", team_id: "team_atlas", workspace_id: "ws_atlas", cwd: "/repo" },
      tab_w1: { id: "tab_w1", pty_id: "pty_4", tab_type: "terminal", title: "Terminal", role: "Worker", team_id: "team_atlas", workspace_id: "ws_atlas", cwd: "/repo" },
      tab_lead: { id: "tab_lead", pty_id: "pty_5", tab_type: "terminal", title: "Terminal", role: "Manager", role_profile: "lead", team_id: "team_media", workspace_id: "ws_media", cwd: "/media" },
    },
    active_workspace_id: "ws_atlas",
    focused_tab_id: "tab_orch",
    activeTabIds: { general: "tab_main", ws_atlas: "tab_orch", ws_media: "tab_lead" },
    notifications: [],
    notificationsLoaded: true,
    toasts: [],
    storageUnavailable: false,
    generation: 1,
    recently_closed: [],
  } as unknown as ExtendedState;
  return createMuxStateStore(() => state);
}

interface FetchCall {
  method: string;
  url: string;
  body?: unknown;
}

function installMocks(
  snapshot: PluginSnapshot = RICH_PLUGIN_SNAPSHOT,
  appsResponse: typeof APPS_RESPONSE = APPS_RESPONSE,
) {
  const fetchCalls: FetchCall[] = [];
  const invokeCalls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
  const originalFetch = globalThis.fetch;

  __setInvokeForTest(async <T,>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    invokeCalls.push({ cmd, args });
    if (cmd === "get_config") return { plugins: {} } as T;
    if (cmd === "plugin_manager_snapshot") return structuredClone(snapshot) as T;
    if (cmd === "plugin_manager_action") {
      const action = args?.action as { kind?: string } | undefined;
      if (action?.kind === "read-settings" || action?.kind === "write-settings") {
        return { settings: { auto_fetch: true } } as T;
      }
      return structuredClone(snapshot) as T;
    }
    throw new Error(`unexpected invoke: ${cmd}`);
  });

  configureDaemonTransport({ origin: "http://127.0.0.1:7686", token: "test-token" });

  globalThis.fetch = muxMockFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    fetchCalls.push({ method, url, body });

    const jsonRes = (payload: unknown, status = 200) =>
      ({
        ok: status >= 200 && status < 300,
        status,
        headers: new Headers({ "content-type": "application/json" }),
        text: async () => JSON.stringify(payload),
        json: async () => payload,
      }) as Response;

    if (method === "GET" && url.endsWith("/api/apps")) return jsonRes(appsResponse);
    if (method === "POST" && url.endsWith("/api/apps/install")) return jsonRes({ ok: true });
    if (method === "POST" && url.endsWith("/api/apps/launch")) {
      return jsonRes({
        ...APPS_RESPONSE.active[0],
        app_id: "app_launched",
        slug: (body as { slug?: string })?.slug ?? "beat-synth",
        workspace_id: (body as { workspace_id?: string })?.workspace_id ?? "ws_atlas",
      });
    }
    if (method === "DELETE" && url.includes("/api/apps/")) return jsonRes({ ok: true });
    if (method === "GET" && url.endsWith("/api/team-templates")) return jsonRes(TEMPLATES_RESPONSE);
    return jsonRes({ error: "not_found" }, 404);
  }) as typeof fetch;

  return {
    fetchCalls,
    invokeCalls,
    restore: () => {
      globalThis.fetch = originalFetch;
      __setInvokeForTest(null);
      __resetPluginSnapshotStoreForTest();
    },
  };
}

async function mountStore(opts?: {
  snapshot?: PluginSnapshot;
  appsResponse?: typeof APPS_RESPONSE;
  initialSection?: "apps" | "teams" | "plugins";
}) {
  __resetPluginSnapshotStoreForTest();
  const mocks = installMocks(opts?.snapshot ?? RICH_PLUGIN_SNAPSHOT, opts?.appsResponse ?? APPS_RESPONSE);
  const { createRoot } = await import("react-dom/client");
  const { ExtensionsView } = await import("./ExtensionsView");
  const muxStore = makeMuxStore();
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root: Root = createRoot(host);
  await act(async () => {
    root.render(
      <MuxStateStoreContext.Provider value={muxStore}>
        <ExtensionsView
          visible
          initialSection={opts?.initialSection}
          pluginActivities={new Map()}
          pluginActivityDisplayMap={new Map()}
        />
      </MuxStateStoreContext.Provider>,
    );
  });
  await flush();
  return {
    host,
    root,
    ...mocks,
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
      mocks.restore();
    },
  };
}

test("switching Apps | Teams | Plugins drops separate heading, updates search placeholder, and uses plain filter tabs", async () => {
  const view = await mountStore();
  try {
    const search = () => view.host.querySelector<HTMLInputElement>('[data-testid="extensions-search"]');
    const switcher = () => view.host.querySelector<HTMLElement>('[data-testid="store-section-switcher"]');
    const switchTo = async (value: "apps" | "teams" | "plugins") => {
      const tab = view.host.querySelector<HTMLButtonElement>(`[data-testid="store-section-switcher"] button[data-value="${value}"]`);
      assert(tab, `switcher tab ${value} should render`);
      await act(async () => tab.click());
      await flush();
    };

    assert(view.host.querySelector('[data-testid="store-title"]') === null, "separate page title heading must be dropped");
    assert(switcher()?.getAttribute("aria-label") === "Store section", "Segmented switcher acts as section heading");
    assert(switcher()?.style.height === "32px", `Segmented switcher height should be 32px, got ${switcher()?.style.height}`);
    assert(search()?.placeholder === "Search plugins…", "plugins search placeholder should match");
    assert(!/\bhub\b/i.test(view.host.textContent ?? ""), "visible copy must never contain the word Hub");
    assert(!/\bCodeTerm\b/.test(view.host.textContent ?? ""), "visible copy must never display CodeTerm");
    const pluginFilterLabels = Array.from(view.host.querySelectorAll('[data-testid="extensions-filter"]')).map((el) => el.textContent);
    assert(
      JSON.stringify(pluginFilterLabels) === JSON.stringify(["All", "Installed", "Marketplace", "Updates 1", "Channels"]),
      `unexpected plugin filters: ${JSON.stringify(pluginFilterLabels)}`,
    );

    await switchTo("apps");
    assert(search()?.placeholder === "Search apps…", "apps search placeholder should match");
    assert(!/\bhub\b/i.test(view.host.textContent ?? ""), "Apps view must never contain the word Hub");
    const appFilterLabels = Array.from(view.host.querySelectorAll('[data-testid="store-apps-filter"]')).map((el) => el.textContent);
    assert(
      JSON.stringify(appFilterLabels) === JSON.stringify(["All", "Running", "General", "Teams", "Agents"]),
      `unexpected app filters: ${JSON.stringify(appFilterLabels)}`,
    );

    await switchTo("teams");
    assert(search()?.placeholder === "Search teams…", "teams search placeholder should match");
    assert(!/\bhub\b/i.test(view.host.textContent ?? ""), "Teams view must never contain the word Hub");
    const teamFilterLabels = Array.from(view.host.querySelectorAll('[data-testid="store-teams-filter"]')).map((el) => el.textContent);
    assert(
      JSON.stringify(teamFilterLabels) === JSON.stringify(["All", "Your teams", "Templates"]),
      `unexpected team filters: ${JSON.stringify(teamFilterLabels)}`,
    );
  } finally {
    await view.unmount();
  }
});

test("Plugins All IA: Needs attention, Featured, Agents strip, capability groups, collapsed System, and zero installed pills", async () => {
  const view = await mountStore();
  try {
    assert(view.host.querySelector('[data-testid="store-attention-section"]'), "Needs attention renders when updates exist");
    assert(view.host.querySelector('[data-testid="store-featured-section"]'), "Featured renders for uninstalled plugins");
    const agentsSection = view.host.querySelector('[data-testid="store-agents-section"]');
    assert(agentsSection?.querySelector('[data-agent-tile="true"][data-plugin-id="claude"]'), "Claude renders in horizontal Agents tile strip");
    assert(!view.host.textContent?.includes("Domios system."), "must never show Domios system filler");
    assert(!view.host.textContent?.includes("installed"), "plugin cards must never display installed status");

    const systemSection = view.host.querySelector('[data-testid="store-system-section"]');
    assert(systemSection, "System section should render for ACP");
    assert(view.host.querySelector('[data-testid="store-system-list"]') === null, "System section starts collapsed");
    await act(async () => {
      view.host.querySelector<HTMLButtonElement>('[data-testid="store-system-toggle"]')?.click();
    });
    assert(view.host.querySelector('[data-system-row="true"][data-plugin-id="acp"]'), "expanding System reveals compact ACP row");
  } finally {
    await view.unmount();
  }
});

test("zero empty right pane when unselected; clicking a card opens detail sheet; Esc and close button dismiss it", async () => {
  const view = await mountStore();
  try {
    assert(view.host.querySelector('[role="dialog"]') === null, "no detail sheet should render initially");
    assert(view.host.querySelector('[data-testid="extensions-empty-state"]') === null, "no empty state placeholder pane");

    const browserCard = view.host.querySelector<HTMLElement>('[data-testid="extensions-plugin-row"][data-plugin-id="browser"]');
    assert(browserCard, "Browser plugin card should render");
    assert(!browserCard.textContent?.includes("CodeTerm"), "Browser description sanitizes CodeTerm -> Domios");
    await act(async () => browserCard.click());

    const sheet = view.host.querySelector<HTMLElement>('aside.store-sheet[role="dialog"]');
    assert(sheet, "clicking card should open opaque right detail sheet");
    assert(sheet.querySelector('[data-testid="store-sheet-used-by"]') === null, "Used by section must be omitted when empty");
    assert(sheet.querySelector('[data-testid="store-sheet-tabs"]') === null, "sheet with no settings omits Overview|Settings tabs");
    assert(!sheet.textContent?.includes("Configure"), "redundant Configure button must be removed");

    await act(async () => {
      window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
    });
    assert(view.host.querySelector('aside.store-sheet[role="dialog"]') === null, "Escape should close detail sheet");

    await act(async () => browserCard.click());
    assert(view.host.querySelector('aside.store-sheet[role="dialog"]'), "clicking card again should reopen sheet");
    const closeBtn = view.host.querySelector<HTMLButtonElement>('[data-testid="store-sheet-close"]');
    assert(closeBtn, "close button should exist");
    await act(async () => closeBtn.click());
    assert(view.host.querySelector('aside.store-sheet[role="dialog"]') === null, "close button should dismiss sheet");
  } finally {
    await view.unmount();
  }
});

test("no Configure button on cards or sheet; Overview|Settings tabs place Configure with AI in Settings and Uninstall at Overview bottom", async () => {
  const view = await mountStore();
  try {
    const browserCard = view.host.querySelector<HTMLElement>('[data-testid="extensions-plugin-row"][data-plugin-id="browser"]');
    const gitCard = view.host.querySelector<HTMLElement>('[data-testid="extensions-plugin-row"][data-plugin-id="git"]');
    const linearCard = view.host.querySelector<HTMLElement>('[data-testid="extensions-plugin-row"][data-plugin-id="linear"]');

    assert(browserCard && browserCard.querySelectorAll("button").length === 0, "installed up-to-date plugin card must show NO button");
    assert(!browserCard.textContent?.includes("Configure"), "installed up-to-date card must not say Configure");

    const gitButtons = Array.from(gitCard?.querySelectorAll("button") ?? []).map((b) => b.textContent);
    assert(JSON.stringify(gitButtons) === JSON.stringify(["Update"]), `updatable card should show Update, got ${JSON.stringify(gitButtons)}`);
    assert(gitCard?.textContent?.includes("0.1.9 → 0.1.10"), "updatable card should show version arrow");

    const linearButtons = Array.from(linearCard?.querySelectorAll("button") ?? []).map((b) => b.textContent);
    assert(JSON.stringify(linearButtons) === JSON.stringify(["Install"]), `uninstalled card should show Install, got ${JSON.stringify(linearButtons)}`);

    await act(async () => gitCard!.click());
    await flush();
    const sheet = view.host.querySelector('aside.store-sheet[role="dialog"]');
    assert(sheet?.querySelector('[data-testid="store-sheet-tabs"]'), "plugin with settings shows Overview|Settings tabs");
    assert(sheet?.querySelector('.store-sheet-actions [data-testid="extensions-configure-ai"]') === null, "Configure with AI must NOT be in header actions");
    assert(sheet?.querySelector('.store-sheet-actions [data-testid="extensions-plugin-uninstall"]') === null, "Uninstall must NOT be in header actions");
    assert(sheet?.querySelector('.store-sheet-footer-danger [data-testid="extensions-plugin-uninstall"]'), "Uninstall lives at bottom of Overview");

    await act(async () => {
      sheet?.querySelector<HTMLButtonElement>('[data-testid="store-sheet-tabs"] button[data-value="settings"]')?.click();
    });
    await flush();
    assert(sheet?.querySelector('[data-testid="store-sheet-settings"] [data-testid="extensions-configure-ai"]'), "Configure with AI renders as ghost button in Settings tab");
  } finally {
    await view.unmount();
  }
});

test("Featured row appears only on Plugins All with no search and contains only uninstalled plugins", async () => {
  const view = await mountStore();
  try {
    const featured = view.host.querySelector('[data-testid="store-featured-section"]');
    assert(featured, "Featured row should appear on Plugins All with no search");
    const featuredIds = Array.from(featured.querySelectorAll('[data-testid="extensions-plugin-row"]')).map((el) =>
      el.getAttribute("data-plugin-id"),
    );
    assert(featuredIds.includes("linear") && featuredIds.includes("figma"), "Featured should contain uninstalled plugins");
    assert(!featuredIds.includes("browser") && !featuredIds.includes("git"), "Featured must never include installed plugins");

    const search = view.host.querySelector<HTMLInputElement>('[data-testid="extensions-search"]')!;
    await act(async () => changeInput(search, "linear"));
    assert(view.host.querySelector('[data-testid="store-featured-section"]') === null, "Featured hides while searching");

    await act(async () => changeInput(search, "nonexistent-xyz"));
    const empty = view.host.querySelector('[data-testid="store-empty-search"]');
    assert(empty?.textContent?.includes('No plugins match "nonexistent-xyz".'), "empty search copy should match active section");
    const clearBtn = empty?.querySelector("button");
    assert(clearBtn?.textContent === "Clear search", "Clear search button should render");
    await act(async () => clearBtn.click());
    assert(view.host.querySelector('[data-testid="store-featured-section"]'), "clearing search restores Featured");

    const installedFilter = view.host.querySelector<HTMLButtonElement>('[data-extension-filter="installed"]')!;
    await act(async () => installedFilter.click());
    assert(view.host.querySelector('[data-testid="store-featured-section"]') === null, "Featured hides on Installed filter");
  } finally {
    await view.unmount();
  }

  const installedOnlySnapshot: PluginSnapshot = {
    ...RICH_PLUGIN_SNAPSHOT,
    marketplace: [],
  };
  const viewAllInstalled = await mountStore({ snapshot: installedOnlySnapshot });
  try {
    assert(
      viewAllInstalled.host.querySelector('[data-testid="store-featured-section"]') === null,
      "Featured omits cleanly when zero uninstalled plugins exist",
    );
  } finally {
    await viewAllInstalled.unmount();
  }
});

test("Apps tab renders flat grid, aggregates multi-instance apps, protects bundled apps, and confirms before Remove", async () => {
  const view = await mountStore({ initialSection: "apps" });
  try {
    // 1. Flat grid — ZERO owner group headings.
    assert(view.host.querySelectorAll('[data-testid="store-app-group"]').length === 0, "Apps tab must render a flat grid with no owner sections");
    const allCards = Array.from(view.host.querySelectorAll<HTMLElement>('[data-testid="store-app-card"]'));
    assert(allCards.length === 4, `expected 4 deduplicated app cards, got ${allCards.length}`);

    // 2. Multi-instance app (Agent Office 3D running in Atlas + Domios Media) -> ONE card with "2 running", instant tooltip, NO card Stop button.
    const officeCards = allCards.filter((el) => el.getAttribute("data-app-id") === "saved_office");
    assert(officeCards.length === 1, "multi-instance app must aggregate into ONE card");
    const bundledCard = officeCards[0];
    assert(bundledCard.textContent?.includes("2 running"), "2-instance card should show '2 running'");
    const statusBadge = bundledCard.querySelector<HTMLElement>('[role="status"]');
    assert(statusBadge, "2-instance card should render a status badge");
    await act(async () => {
      statusBadge.dispatchEvent(new window.MouseEvent("mouseover", { bubbles: true }));
    });
    const tooltipLines = Array.from(
      document.querySelectorAll('[data-testid="store-status-tooltip"] .store-status-tooltip-line'),
    ).map((el) => el.textContent);
    assert(
      JSON.stringify(tooltipLines) === JSON.stringify(["Domios Media", "Atlas"]),
      `instant tooltip should list owners one per line, got ${JSON.stringify(tooltipLines)}`,
    );
    await act(async () => {
      statusBadge.dispatchEvent(new window.MouseEvent("mouseout", { bubbles: true }));
    });
    assert(bundledCard.textContent?.includes("Bundled with Atlas"), "footer left shows bundle provenance");
    assert(bundledCard.querySelector('[data-testid="store-app-stop-btn"]') === null, "2+ running instances must NOT render Stop button on card");

    // Single-instance running app (PC Monitor): Detail Sheet hides redundant Running instances and shows Open + Stop actions.
    const pcMonCard = view.host.querySelector<HTMLElement>('[data-testid="store-app-card"][data-app-id="saved_pc_mon"]');
    assert(pcMonCard, "PC Monitor card should render");
    await act(async () => pcMonCard.click());
    assert(
      view.host.querySelector('[data-testid="store-sheet-running-instances"]') === null,
      "single-instance App Detail Sheet must hide redundant Running instances",
    );
    const desktopBtns = Array.from(
      view.host.querySelectorAll<HTMLButtonElement>(".store-sheet-actions-desktop .store-sheet-actions button"),
    ).map((btn) => btn.textContent);
    assert(
      JSON.stringify(desktopBtns) === JSON.stringify(["Open", "Stop"]),
      `desktop single-instance actions should stay [Open, Stop], got ${JSON.stringify(desktopBtns)}`,
    );
    const mobileActions = view.host.querySelector<HTMLElement>(".store-sheet-actions-mobile .store-sheet-actions");
    assert(mobileActions?.classList.contains("is-split"), "two-action phone dock must use horizontal split layout");
    const mobileBtns = Array.from(mobileActions?.querySelectorAll<HTMLButtonElement>("button") ?? []).map(
      (btn) => btn.textContent,
    );
    assert(
      JSON.stringify(mobileBtns) === JSON.stringify(["Stop", "Open"]),
      `phone two-action dock should place Stop left (1fr) and Open right (2fr), got ${JSON.stringify(mobileBtns)}`,
    );

    // Clicking Open on a 2+ instance card opens the Detail Sheet to Running instances.
    const officeOpenBtn = bundledCard.querySelector<HTMLButtonElement>('[data-testid="store-app-open-btn"]')!;
    await act(async () => officeOpenBtn.click());
    const runningList = view.host.querySelector('[data-testid="store-sheet-running-instances"]');
    assert(runningList, "clicking Open on multi-instance card opens Detail Sheet with Running instances");
    const instanceRows = Array.from(runningList.querySelectorAll<HTMLElement>('[data-testid="store-sheet-instance-row"]'));
    assert(instanceRows.length === 2, `expected 2 running instance rows, got ${instanceRows.length}`);
    assert(instanceRows[0].textContent?.includes("Domios Media") && instanceRows[0].textContent?.includes("started "), "instance row shows owner and start time");

    // With 2 running instances, header omits ambiguous primary Open; Instances rows carry Open.
    assert(
      view.host.querySelector('[data-testid="store-sheet-app-open"]') === null,
      "multi-instance sheet header must omit primary Open when 2+ instances are running",
    );

    // Stop one instance from the Detail Sheet -> drops to 1 instance, hides Running instances, and surfaces header Open + Stop.
    const rowStopBtn = instanceRows[0].querySelector<HTMLButtonElement>('[data-testid="store-sheet-instance-stop"]')!;
    await act(async () => rowStopBtn.click());
    await flush();
    assert(
      view.fetchCalls.some((call) => call.method === "DELETE" && call.url.endsWith("/api/apps/app_office_2")),
      "per-row Stop should call DELETE /api/apps/{app_id}",
    );
    assert(
      view.host.querySelector('[data-testid="store-sheet-running-instances"]') === null,
      "dropping to 1 running instance hides redundant Running instances list",
    );
    assert(
      view.host.querySelector('[data-testid="store-sheet-app-open"]') !== null &&
        view.host.querySelector('[data-testid="store-sheet-app-stop"]') !== null,
      "dropping to 1 running instance surfaces header Open + Stop controls",
    );

    // Bundled app hides Remove and shows clear muted protection note.
    assert(view.host.querySelector('[data-testid="store-app-delete"]') === null, "Remove must be hidden on bundled_by_team app");
    const note = view.host.querySelector('[data-testid="store-sheet-note"]')?.textContent ?? "";
    assert(
      note.includes("Bundled with Atlas — cannot be removed separately."),
      `bundled note mismatch: ${note}`,
    );

    const addToTeamRow = view.host.querySelector<HTMLElement>(".store-sheet-inline-action-row");
    assert(
      addToTeamRow?.querySelector(".store-inspector-label")?.textContent === "Add to team",
      "inline install row label should read Add to team",
    );
    assert(
      addToTeamRow?.querySelector('.store-inspector-select-wrap [data-testid="store-app-install-other"]') !== null,
      "Add to team DropdownSelect must be wrapped in .store-inspector-select-wrap",
    );
    const installOtherBtn = view.host.querySelector<HTMLButtonElement>('[data-testid="store-app-install-other"]');
    assert(installOtherBtn, "Add to team DropdownSelect trigger should render");
    assert(
      installOtherBtn.textContent?.includes("Choose team…"),
      `Add to team placeholder should be Choose team…, got ${installOtherBtn.textContent}`,
    );
    await act(async () => {
      installOtherBtn.dispatchEvent(new window.Event("pointerdown", { bubbles: true }));
    });
    await flush();

    const mediaTarget = document.querySelector<HTMLButtonElement>('[data-testid="store-app-install-other-option-team:team_media"]');
    assert(mediaTarget, "other live team should appear in install DropdownSelect menu");
    await act(async () => mediaTarget.click());
    await flush();

    const installCall = view.fetchCalls.find((call) => call.method === "POST" && call.url.endsWith("/api/apps/install"));
    assert(installCall, "selecting a target should POST /api/apps/install");
    assert(
      (installCall.body as { scope?: { kind?: string; team_id?: string }; slug?: string })?.scope?.kind === "team" &&
        (installCall.body as { scope?: { kind?: string; team_id?: string }; slug?: string })?.scope?.team_id === "team_media" &&
        (installCall.body as { slug?: string })?.slug === "agent-office",
      `unexpected install payload: ${JSON.stringify(installCall.body)}`,
    );

    // Non-bundled saved app: no origin caption, Remove requires ConfirmDialog, confirming calls DELETE /api/apps/saved/{slug}.
    const unbundledCard = view.host.querySelector<HTMLElement>('[data-testid="store-app-card"][data-app-id="saved_synth"]');
    assert(unbundledCard?.querySelector('[data-testid="store-app-origin"]') === null, "a plain saved app has no origin caption");
    await act(async () => unbundledCard!.click());
    const removeBtn = view.host.querySelector<HTMLButtonElement>('[data-testid="store-app-delete"]');
    assert(removeBtn, "Remove should appear at bottom of Overview on non-bundled app");
    await act(async () => removeBtn.click());
    assert(
      !view.fetchCalls.some((call) => call.method === "DELETE" && call.url.includes("beat-synth")),
      "clicking Remove alone must NOT delete before confirmation",
    );
    const confirmDialog = document.querySelector('[data-testid="store-app-delete-confirm"]');
    assert(confirmDialog && confirmDialog.textContent?.includes("Delete Beat Synth Studio?"), "ConfirmDialog asks before deleting app");
    await act(async () => {
      confirmDialog.querySelector<HTMLButtonElement>('[data-testid="store-app-delete-confirm-confirm"]')?.click();
    });
    await flush();
    assert(
      view.fetchCalls.some((call) => call.method === "DELETE" && call.url.endsWith("/api/apps/saved/beat-synth")),
      "confirming Remove calls global DELETE /api/apps/saved/{slug}",
    );

    // Single-instance running app (3D Studio): footer shows "Ephemeral" (never owner name), Stop transitions card in-place to "stopped".
    const runningTab = view.host.querySelector<HTMLButtonElement>('[data-app-filter="running"]')!;
    await act(async () => runningTab.click());
    const studioCard = view.host.querySelector<HTMLElement>('[data-testid="store-app-card"][data-app-id="app_studio"]');
    assert(studioCard, "ephemeral running app renders in Running filter");
    assert(studioCard.textContent?.includes("Ephemeral"), "ephemeral app footer shows Ephemeral origin");
    assert(!studioCard.querySelector(".store-card-r3")?.textContent?.includes("Main"), "footer never repeats owner name");
    const firstStop = studioCard.querySelector<HTMLButtonElement>('[data-testid="store-app-stop-btn"]')!;
    await act(async () => firstStop.click());
    await flush();
    const deleteCall = view.fetchCalls.find((call) => call.method === "DELETE" && call.url.endsWith("/api/apps/app_studio"));
    assert(deleteCall, "clicking Stop should call DELETE /api/apps/{app_id}");
    assert(studioCard.textContent?.includes("stopped"), "stopping transitions card in-place to stopped without jumping");
  } finally {
    await view.unmount();
  }
});

test("Teams tab renders Your teams with member stack, Templates, and flat detail sheet", async () => {
  const view = await mountStore({ initialSection: "teams" });
  try {
    const liveSection = view.host.querySelector('[data-testid="store-teams-live-section"]');
    const tplSection = view.host.querySelector('[data-testid="store-teams-templates-section"]');
    assert(liveSection?.textContent?.includes("Your teams"), "Your teams section should render");
    assert(tplSection?.textContent?.includes("Templates"), "Templates section should render");

    const atlasCard = view.host.querySelector<HTMLElement>('[data-testid="store-team-card"][data-team-id="team_atlas"]');
    assert(atlasCard?.textContent?.includes("running"), "active team should show running status");
    assert(atlasCard?.textContent?.includes("Orchestrator, Planner, 1 worker · 2 apps"), `team roles must be capitalized cleanly, got: ${atlasCard?.textContent}`);
    const atlasStack = atlasCard?.querySelector('[data-testid="store-team-member-stack"]');
    assert(atlasStack, "team card renders member stack for harness agents");
    assert(
      atlasStack.querySelectorAll(".store-member-avatar").length === 2,
      "TeamMemberStack must render harness icons only and skip tabs without agentType",
    );
    assert(
      atlasStack.querySelector(".store-member-monogram") === null,
      "TeamMemberStack must never render unexplained monogram circles",
    );

    await act(async () => atlasCard!.click());
    const liveSheet = view.host.querySelector('aside.store-sheet[role="dialog"]');
    assert(liveSheet?.querySelector('[data-testid="store-sheet-team-members"]'), "Teams detail sheet renders Members section");
    assert(liveSheet?.querySelector('[data-testid="store-sheet-team-apps"]'), "Teams detail sheet renders Apps section");
    assert(liveSheet?.querySelector('[data-testid="store-sheet-team-jobs"]'), "Teams detail sheet renders Jobs section");
    assert(liveSheet?.querySelector('[data-testid="store-sheet-team-open"]')?.textContent === "Open team", "live team sheet primary action is Open team");

    const mediaCard = view.host.querySelector<HTMLElement>('[data-testid="store-team-card"][data-team-id="team_media"]');
    assert(mediaCard?.textContent?.includes("not running"), "a team with no active work reads as not running");
    assert(mediaCard?.textContent?.includes("Lead"), "lowercase lead role_profile must capitalize to Lead");
    assert(
      mediaCard?.querySelector('[data-testid="store-team-member-stack"]') === null,
      "team with zero harness agentType tabs must omit TeamMemberStack instead of rendering a monogram",
    );

    const tplCard = view.host.querySelector<HTMLElement>('[data-testid="store-template-card"][data-template-name="feature-squad"]');
    assert(tplCard?.querySelector('[data-testid="store-template-use-btn"]')?.textContent === "Use template", "template card should show Use template button");

    await act(async () => tplCard!.click());
    const sheet = view.host.querySelector('aside.store-sheet[role="dialog"]');
    assert(sheet?.textContent?.includes("Feature Delivery Squad"), "clicking template opens its detail sheet");
  } finally {
    await view.unmount();
  }
});

test("copy normalizer preserves dotted tokens, abbreviations, versions, and monochrome brand marks", async () => {
  const [{ sanitizeStoreCopy, splitSentences, summarizeStoreText, pluginBrandAccent }, { PluginIcon, sizeSvg }] = await Promise.all([
    import("./storeModel"),
    import("./PluginIcon"),
  ]);
  const { createRoot } = await import("react-dom/client");

  assert(
    sanitizeStoreCopy("Live 3D Three.js office showing agents.") === "Live 3D Three.js office showing agents.",
    "Three.js must never be split into Three. js",
  );
  assert(
    sanitizeStoreCopy("BCP-47 code (e.g. en, ru). Auto detects.") === "BCP-47 code (e.g. en, ru). Auto detects.",
    "e.g. must never be split into e. g.",
  );
  const urlParts = splitSentences("Optional GPU offload URL (e.g. http://host:8080/transcribe). Second sentence.");
  assert(
    urlParts.length === 2 && urlParts[0] === "Optional GPU offload URL (e.g. http://host:8080/transcribe).",
    `splitSentences broke URL/abbreviation: ${JSON.stringify(urlParts)}`,
  );
  assert(
    summarizeStoreText("Ships v1.2.3 runtime with Three.js support.", 90) === "Ships v1.2.3 runtime with Three.js support.",
    "v1.2.3 and Three.js must survive summarizeStoreText intact",
  );

  // Light-theme monochrome brand mark check: Grok, Cursor, OpenCode, Codex use --ct-fg and rewrite white fills.
  for (const id of ["grok", "cursor", "opencode", "codex"]) {
    assert(
      pluginBrandAccent({ id, iconColor: "#ffffff" }) === null,
      `${id} monochrome brand mark must not use a fixed accent`,
    );
    const rewritten = sizeSvg('<svg viewBox="0 0 24 24"><path fill="#ffffff" d="M0 0h24v24H0z"/></svg>', 28, true);
    assert(
      rewritten.includes('fill="currentColor"') && !rewritten.includes("#ffffff"),
      `${id} monochrome SVG must rewrite white fills to currentColor`,
    );
  }

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        <PluginIcon
          plugin={{
            id: "grok",
            displayName: "Grok",
            icon_color: "#ffffff",
            icon_svg: '<svg viewBox="0 0 24 24"><path fill="white" d="M0 0h24v24H0z"/></svg>',
          }}
          size={28}
        />,
      );
    });
    const span = host.querySelector<HTMLElement>('[data-monochrome-mark="true"]');
    assert(span && span.style.color === "var(--ct-fg)", "Grok icon must render with var(--ct-fg) for light/dark contrast");
    assert(span.innerHTML.includes('fill="currentColor"'), "Grok SVG path must use currentColor");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("Transcriber card/sheet copy parity, duplicate owner disambiguation, single-action mobile dock, and General settings desc", async () => {
  const [
    { disambiguateInstanceOwnerNames, formatTeamRoleLabel, pluginDescription, pluginOverviewDescription },
    { SETTINGS_SECTIONS },
  ] = await Promise.all([import("./storeModel"), import("../Settings/sections")]);

  // 1. Transcriber card and sheet Overview copy share the exact unified summary override.
  const transcriberSnapshot: PluginSnapshot = {
    ...RICH_PLUGIN_SNAPSHOT,
    plugins: [
      ...RICH_PLUGIN_SNAPSHOT.plugins,
      {
        id: "transcriber",
        display_name: "Transcriber",
        version: "0.2.0",
        description: "Local live composer dictation with Parakeet, plus voice-note transcription.",
        verified: true,
        removable: false,
        system: true,
        capabilities: { transcriber: true, view: true },
        source: { kind: "system_channel", channel: "codeterm-core", path: "transcriber" },
        update: { available: false, reason: "same_version", remote_version: "0.2.0" },
      },
    ],
  };
  const expectedCopy = "Dictate into the composer and transcribe voice notes on this machine.";
  const mockEntry = {
    id: "transcriber",
    displayName: "Transcriber",
    description: "Local live composer dictation with Parakeet, plus voice-note transcription.",
    installed: true,
    inMarketplace: false,
    updateAvailable: false,
    verified: true,
    removable: false,
    system: true,
    dev: false,
    capabilities: { transcriber: true, view: true },
  } as Parameters<typeof pluginDescription>[0];
  assert(pluginDescription(mockEntry) === expectedCopy, "pluginDescription uses Transcriber override");
  assert(pluginOverviewDescription(mockEntry) === expectedCopy, "pluginOverviewDescription matches Transcriber override");

  const view = await mountStore({ snapshot: transcriberSnapshot });
  try {
    const card = view.host.querySelector<HTMLElement>('[data-testid="extensions-plugin-row"][data-plugin-id="transcriber"]');
    assert(card?.textContent?.includes(expectedCopy), "Transcriber card renders unified summary");
    await act(async () => card!.click());
    const overviewDesc = view.host.querySelector<HTMLElement>('[data-testid="extensions-description"]');
    assert(
      overviewDesc?.textContent === expectedCopy,
      `Transcriber sheet What it does must match card copy, got: ${overviewDesc?.textContent}`,
    );
    const mobileActions = view.host.querySelector<HTMLElement>(".store-sheet-actions-mobile .store-sheet-actions");
    assert(mobileActions && !mobileActions.classList.contains("is-split"), "single-action phone dock stays full-width");
  } finally {
    await view.unmount();
  }

  // 2. Duplicate owner disambiguation appends · 2, · 3 in both pure helper and rendered Running instances rows.
  assert(
    JSON.stringify(disambiguateInstanceOwnerNames([{ ownerName: "Studio3D" }, { ownerName: "Studio3D" }, { ownerName: "Studio3D" }])) ===
      JSON.stringify(["Studio3D", "Studio3D · 2", "Studio3D · 3"]),
    "duplicate owners must be disambiguated with · 2, · 3",
  );
  assert(
    JSON.stringify(disambiguateInstanceOwnerNames([{ ownerName: "Domios Media" }, { ownerName: "Atlas" }])) ===
      JSON.stringify(["Domios Media", "Atlas"]),
    "unique owners must remain unchanged",
  );

  const dupAppsResponse = {
    active: [
      {
        ...APPS_RESPONSE.active[3],
        app_id: "app_studio_1",
        owner_name: "Studio3D",
        created_at: 1700000300,
      },
      {
        ...APPS_RESPONSE.active[3],
        app_id: "app_studio_2",
        owner_name: "Studio3D",
        created_at: 1700000200,
      },
    ],
    saved: [],
  } as unknown as typeof APPS_RESPONSE;
  const dupView = await mountStore({ initialSection: "apps", appsResponse: dupAppsResponse });
  try {
    const dupCard = dupView.host.querySelector<HTMLElement>('[data-testid="store-app-card"]');
    assert(dupCard, "duplicate-owner multi-instance card should render");
    await act(async () => dupCard.click());
    const ownerLabels = Array.from(
      dupView.host.querySelectorAll<HTMLElement>('[data-testid="store-sheet-instance-row"] .store-instance-owner'),
    ).map((el) => el.textContent);
    assert(
      JSON.stringify(ownerLabels) === JSON.stringify(["Studio3D", "Studio3D · 2"]),
      `duplicate owner rows must be disambiguated in DOM, got ${JSON.stringify(ownerLabels)}`,
    );
  } finally {
    await dupView.unmount();
  }

  // 3. Role capitalization helper handles lowercase and snake/kebab role slugs.
  assert(formatTeamRoleLabel("orchestrator") === "Orchestrator", "orchestrator capitalizes to Orchestrator");
  assert(formatTeamRoleLabel("planner") === "Planner", "planner capitalizes to Planner");
  assert(formatTeamRoleLabel("team_lead") === "Team Lead", "team_lead capitalizes to Team Lead");

  // 4. Gear menu General description is crisp and under 40 chars.
  const general = SETTINGS_SECTIONS.find((sec) => sec.id === "general");
  assert(
    general?.desc === "Theme, fonts and shortcuts" && general.desc.length < 40,
    `General settings description mismatch: ${general?.desc}`,
  );
});

test("plugin-bundled app named like its plugin has no caption, hides Remove with uninstall note, and launches into general scope", async () => {
  const pluginAppsResponse = {
    active: [],
    saved: [
      {
        id: "plugin:bitwarden:bitwarden",
        slug: "bitwarden",
        workspace_id: "general",
        scope: { kind: "general" },
        installed_scopes: [{ kind: "general" }],
        bundled_by_plugin: "bitwarden",
        bundled_by_plugin_name: "Bitwarden",
        title: "Bitwarden",
        description: "Browse, reveal, copy, and manage your Bitwarden vault inside Domios.",
        icon: "shield",
        source: { kind: "dir", path: "/plugins/bitwarden/app", entry: "index.html" },
        protocol_version: 1,
        created_at: 0,
        updated_at: 0,
      },
    ],
  } as unknown as typeof APPS_RESPONSE;

  const view = await mountStore({ initialSection: "apps", appsResponse: pluginAppsResponse });
  try {
    const card = view.host.querySelector<HTMLElement>('[data-testid="store-app-card"]');
    assert(card, "plugin-bundled app card should render");
    assert(card.getAttribute("data-app-bundled") === "true", "card should mark data-app-bundled=true");
    assert(card.getAttribute("data-app-bundled-plugin") === "bitwarden", "card should carry plugin id");
    assert(card.querySelector('[data-testid="store-app-origin"]') === null, "a source named like the app adds no caption");

    await act(async () => card.click());
    const removeBtn = view.host.querySelector<HTMLButtonElement>('[data-testid="store-app-delete"]');
    assert(removeBtn === null, "Remove button must be hidden for plugin-bundled apps");
    const sheetText = view.host.textContent ?? "";
    assert(
      sheetText.includes("Bundled with Bitwarden — uninstall the plugin to remove."),
      `Detail sheet footer note missing expected protection text: ${sheetText}`,
    );

    const openBtn = view.host.querySelector<HTMLButtonElement>('[data-testid="store-sheet-app-open"]');
    assert(openBtn, "Open button should render on plugin-bundled app detail sheet");
    await act(async () => openBtn.click());
    await flush();

    const launchCall = view.fetchCalls.find((call) => call.method === "POST" && call.url.endsWith("/api/apps/launch"));
    assert(launchCall, "clicking Open should POST /api/apps/launch");
    const launchBody = (typeof launchCall.body === "string"
      ? JSON.parse(launchCall.body)
      : launchCall.body ?? {}) as { slug?: string; scope?: { kind?: string } };
    assert(launchBody.slug === "bitwarden", `expected slug bitwarden, got ${launchBody.slug}`);
    assert(
      launchBody.scope?.kind === "general",
      `expected general scope for plugin-bundled launch, got ${JSON.stringify(launchBody.scope)}`,
    );
  } finally {
    await view.unmount();
  }
});

test("core app shows built-in badge, hides Remove with fork note, and launches into general scope", async () => {
  const coreAppsResponse = {
    active: [],
    saved: [
      {
        id: "core:canvas",
        slug: "canvas",
        workspace_id: "general",
        scope: { kind: "general" },
        installed_scopes: [{ kind: "general" }],
        core: true,
        audience: "managers",
        title: "Canvas",
        description: "Collaborative multi-agent visual board.",
        icon: "layout",
        source: { kind: "core", slug: "canvas", entry: "index.html" },
        protocol_version: 1,
        created_at: 0,
        updated_at: 0,
      },
    ],
  } as unknown as typeof APPS_RESPONSE;

  const view = await mountStore({ initialSection: "apps", appsResponse: coreAppsResponse });
  try {
    const card = view.host.querySelector<HTMLElement>('[data-testid="store-app-card"]');
    assert(card, "core app card should render");
    assert(card.getAttribute("data-app-core") === "true", "card should mark data-app-core=true");
    assert(card.querySelector('[data-testid="store-app-core-badge"]')?.textContent === "Built-in", "Built-in badge missing");

    await act(async () => card.click());
    assert(view.host.querySelector('[data-testid="store-app-delete"]') === null, "Remove button must be hidden for core apps");
    assert(
      (view.host.textContent ?? "").includes("domios app fork"),
      "Detail sheet footer note should point to domios app fork",
    );

    const openBtn = view.host.querySelector<HTMLButtonElement>('[data-testid="store-sheet-app-open"]');
    assert(openBtn, "Open button should render on core app detail sheet");
    await act(async () => openBtn.click());
    await flush();

    const launchCall = view.fetchCalls.find((call) => call.method === "POST" && call.url.endsWith("/api/apps/launch"));
    assert(launchCall, "clicking Open should POST /api/apps/launch");
    const launchBody = (typeof launchCall.body === "string"
      ? JSON.parse(launchCall.body)
      : launchCall.body ?? {}) as { slug?: string; scope?: { kind?: string } };
    assert(launchBody.slug === "canvas", `expected slug canvas, got ${launchBody.slug}`);
    assert(launchBody.scope?.kind === "general", `expected general scope, got ${JSON.stringify(launchBody.scope)}`);
  } finally {
    await view.unmount();
  }
});

test("core app card shows the channel version", async () => {
  const response = {
    active: [],
    saved: [{
      id: "core:canvas", slug: "canvas", workspace_id: "general", scope: { kind: "general" },
      installed_scopes: [{ kind: "general" }], core: true, bundled_by_plugin: "canvas-update",
      channel_version: "2.1.0", title: "Canvas", description: "A board.", icon: "layout",
      source: { kind: "dir", path: "/app", entry: "index.html" }, protocol_version: 1,
      created_at: 0, updated_at: 0,
    }],
  } as unknown as typeof APPS_RESPONSE;
  const view = await mountStore({ initialSection: "apps", appsResponse: response });
  try {
    const badge = view.host.querySelector('[data-testid="store-app-core-badge"]');
    assert(badge?.textContent?.trim() === "Updated from channel 2.1.0", "channel version should appear on the card");
  } finally {
    await view.unmount();
  }
});

async function main() {
  const started = performance.now();
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`✓ ${name}`);
    } catch (error) {
      failed += 1;
      console.error(`✗ ${name}`);
      console.error(error);
    }
  }
  const elapsedMs = performance.now() - started;
  __resetStreamMuxesForTest();
  console.log(`StoreRedesign tests: ${tests.length - failed}/${tests.length} passed in ${elapsedMs.toFixed(1)}ms`);
  if (failed > 0) throw new Error(`${failed} test(s) failed`);
}

void main();
