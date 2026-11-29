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
      description: "Agent-owned Chromium tab inside Domios.",
      verified: true,
      removable: false,
      system: true,
      capabilities: { view: true },
      source: { kind: "system_channel", channel: "codeterm-core", path: "browser" },
      update: { available: false, reason: "same_version", remote_version: "1.16.0" },
    },
    {
      id: "git",
      display_name: "Git",
      version: "0.1.9",
      description: "Live branch status and worktree checks.",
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
      created_at: 2,
      owner_kind: "team",
      team_id: "team_atlas",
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
      tab_orch: { id: "tab_orch", pty_id: "pty_2", tab_type: "agent", title: "Elgar", role: "Manager", role_profile: "Orchestrator", team_id: "team_atlas", workspace_id: "ws_atlas", cwd: "/repo", agent_state: { state: "working" } },
      tab_plan: { id: "tab_plan", pty_id: "pty_3", tab_type: "agent", title: "Soren", role: "Manager", role_profile: "Planner", team_id: "team_atlas", workspace_id: "ws_atlas", cwd: "/repo" },
      tab_w1: { id: "tab_w1", pty_id: "pty_4", tab_type: "agent", title: "Diana", role: "Worker", team_id: "team_atlas", workspace_id: "ws_atlas", cwd: "/repo" },
      tab_lead: { id: "tab_lead", pty_id: "pty_5", tab_type: "agent", title: "Lead", role: "Manager", role_profile: "Lead", team_id: "team_media", workspace_id: "ws_media", cwd: "/media" },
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

function installMocks(snapshot: PluginSnapshot = RICH_PLUGIN_SNAPSHOT) {
  const fetchCalls: FetchCall[] = [];
  const invokeCalls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
  const originalFetch = globalThis.fetch;

  __setInvokeForTest(async <T,>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    invokeCalls.push({ cmd, args });
    if (cmd === "get_config") return { plugins: {} } as T;
    if (cmd === "plugin_manager_snapshot") return structuredClone(snapshot) as T;
    if (cmd === "plugin_manager_action") return structuredClone(snapshot) as T;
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

    if (method === "GET" && url.endsWith("/api/apps")) return jsonRes(APPS_RESPONSE);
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

async function mountStore(opts?: { snapshot?: PluginSnapshot; initialSection?: "apps" | "teams" | "plugins" }) {
  __resetPluginSnapshotStoreForTest();
  const mocks = installMocks(opts?.snapshot ?? RICH_PLUGIN_SNAPSHOT);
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

test("switching Apps | Teams | Plugins updates title, search placeholder, and filter strips without ever showing Hub", async () => {
  const view = await mountStore();
  try {
    const title = () => view.host.querySelector('[data-testid="store-title"]')?.textContent;
    const search = () => view.host.querySelector<HTMLInputElement>('[data-testid="extensions-search"]');
    const switchTo = async (value: "apps" | "teams" | "plugins") => {
      const tab = view.host.querySelector<HTMLButtonElement>(`[data-testid="store-section-switcher"] button[data-value="${value}"]`);
      assert(tab, `switcher tab ${value} should render`);
      await act(async () => tab.click());
      await flush();
    };

    assert(title() === "Plugins", `default title should be Plugins, got ${title()}`);
    assert(search()?.placeholder === "Search plugins…", "plugins search placeholder should match");
    assert(!/\bhub\b/i.test(view.host.textContent ?? ""), "visible copy must never contain the word Hub");
    const pluginFilterLabels = Array.from(view.host.querySelectorAll('[data-testid="extensions-filter"]')).map((el) => el.textContent);
    assert(
      JSON.stringify(pluginFilterLabels) === JSON.stringify(["All", "Installed", "Marketplace", "Updates 1", "Channels"]),
      `unexpected plugin filters: ${JSON.stringify(pluginFilterLabels)}`,
    );

    await switchTo("apps");
    assert(title() === "Apps", `Apps title expected, got ${title()}`);
    assert(search()?.placeholder === "Search apps…", "apps search placeholder should match");
    assert(!/\bhub\b/i.test(view.host.textContent ?? ""), "Apps view must never contain the word Hub");
    const appFilterLabels = Array.from(view.host.querySelectorAll('[data-testid="store-apps-filter"]')).map((el) => el.textContent);
    assert(
      JSON.stringify(appFilterLabels) === JSON.stringify(["All", "Running", "General", "Teams", "Agents"]),
      `unexpected app filters: ${JSON.stringify(appFilterLabels)}`,
    );

    await switchTo("teams");
    assert(title() === "Teams", `Teams title expected, got ${title()}`);
    assert(search()?.placeholder === "Search teams…", "teams search placeholder should match");
    assert(!/\bhub\b/i.test(view.host.textContent ?? ""), "Teams view must never contain the word Hub");
    const teamFilterLabels = Array.from(view.host.querySelectorAll('[data-testid="store-teams-filter"]')).map((el) => el.textContent);
    assert(
      JSON.stringify(teamFilterLabels) === JSON.stringify(["All", "Running", "Templates"]),
      `unexpected team filters: ${JSON.stringify(teamFilterLabels)}`,
    );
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
    await act(async () => browserCard.click());

    const sheet = view.host.querySelector<HTMLElement>('aside.store-sheet[role="dialog"]');
    assert(sheet, "clicking card should open opaque right detail sheet");
    assert(sheet.querySelector('[data-testid="store-sheet-used-by"]') === null, "Used by section must be omitted when empty");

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

test("no Configure button on installed up-to-date cards; Install and Update appear only where applicable", async () => {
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

    await act(async () => browserCard.click());
    const sheet = view.host.querySelector('aside.store-sheet[role="dialog"]');
    assert(sheet?.textContent?.includes("Configure"), "Configure action lives inside the right detail sheet");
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

test("Apps tab groups by owner, hides Remove on bundled_by_team apps, and supports Install in another team", async () => {
  const view = await mountStore({ initialSection: "apps" });
  try {
    const groups = Array.from(view.host.querySelectorAll('[data-testid="store-app-group"]')).map((el) => ({
      kind: el.getAttribute("data-app-group-kind"),
      text: el.querySelector(".store-sec-title")?.textContent ?? "",
    }));
    assert(groups.length === 3, `expected 3 owner groups (General, Team, Agent), got ${groups.length}`);
    assert(groups[0].kind === "general" && groups[0].text.includes("General") && groups[0].text.includes("1 app"), "General group should render first");
    assert(groups[1].kind === "team" && groups[1].text.includes("Atlas") && groups[1].text.includes("2 apps"), "Team group should render second");
    assert(groups[2].kind === "agent" && groups[2].text.includes("Main") && groups[2].text.includes("1 app"), "Agent group should render third");
    assert(view.host.querySelector('[data-testid="store-open-team-link"]')?.textContent === "Open team ›", "Team group exposes Open team link");

    const bundledCard = view.host.querySelector<HTMLElement>('[data-testid="store-app-card"][data-app-id="saved_office"]');
    assert(bundledCard?.textContent?.includes("Atlas · bundled"), "bundled app card shows plain muted bundled meta");
    await act(async () => bundledCard!.click());

    assert(view.host.querySelector('[data-testid="store-app-remove"]') === null, "Remove must be hidden on bundled_by_team app");
    const note = view.host.querySelector('[data-testid="store-sheet-note"]')?.textContent ?? "";
    assert(
      note.includes("Included with Atlas. Protected from deletion while that team is installed; other teams can still instantiate it."),
      `bundled note mismatch: ${note}`,
    );

    const installOtherBtn = view.host.querySelector<HTMLButtonElement>('[data-testid="store-app-install-other"]');
    assert(installOtherBtn, "Install in another team button should render");
    await act(async () => installOtherBtn.click());

    const picker = view.host.querySelector('[data-testid="store-install-team-picker"]');
    assert(picker, "inline target picker should open");
    const mediaTarget = picker.querySelector<HTMLButtonElement>('[data-target-id="team_media"]');
    assert(mediaTarget, "other live team should appear in install picker");
    await act(async () => mediaTarget.click());
    await flush();

    const installCall = view.fetchCalls.find((call) => call.method === "POST" && call.url.endsWith("/api/apps/install"));
    assert(installCall, "selecting a target should POST /api/apps/install");
    assert(
      (installCall.body as { target_team_id?: string; slug?: string })?.target_team_id === "team_media" &&
        (installCall.body as { slug?: string })?.slug === "agent-office",
      `unexpected install payload: ${JSON.stringify(installCall.body)}`,
    );

    const unbundledCard = view.host.querySelector<HTMLElement>('[data-testid="store-app-card"][data-app-id="saved_synth"]');
    assert(unbundledCard, "non-bundled team app card should render");
    await act(async () => unbundledCard.click());
    assert(view.host.querySelector('[data-testid="store-app-remove"]'), "Remove should appear on non-bundled app");
  } finally {
    await view.unmount();
  }
});

test("Teams tab renders Your teams and Templates sections with live status and detail sheet", async () => {
  const view = await mountStore({ initialSection: "teams" });
  try {
    const liveSection = view.host.querySelector('[data-testid="store-teams-live-section"]');
    const tplSection = view.host.querySelector('[data-testid="store-teams-templates-section"]');
    assert(liveSection?.textContent?.includes("Your teams"), "Your teams section should render");
    assert(tplSection?.textContent?.includes("Templates"), "Templates section should render");

    const atlasCard = view.host.querySelector<HTMLElement>('[data-testid="store-team-card"][data-team-id="team_atlas"]');
    assert(atlasCard?.textContent?.includes("running"), "active team should show running status");
    assert(atlasCard?.textContent?.includes("2 apps"), "team meta should include app count");

    const mediaCard = view.host.querySelector<HTMLElement>('[data-testid="store-team-card"][data-team-id="team_media"]');
    assert(mediaCard?.textContent?.includes("idle"), "idle team should show idle status");

    const tplCard = view.host.querySelector<HTMLElement>('[data-testid="store-template-card"][data-template-name="feature-squad"]');
    assert(tplCard?.querySelector('[data-testid="store-template-use-btn"]')?.textContent === "Use template", "template card should show Use template button");

    await act(async () => tplCard!.click());
    const sheet = view.host.querySelector('aside.store-sheet[role="dialog"]');
    assert(sheet?.textContent?.includes("Feature Delivery Squad"), "clicking template opens its detail sheet");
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
