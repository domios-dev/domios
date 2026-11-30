import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { __setInvokeForTest } from "../../lib/bridge";
import { configureDaemonTransport } from "../../lib/daemonBootstrap";
import { muxMockFetch, settleDaemon } from "../../lib/muxMockFetch.testdata";
import { __resetPluginSnapshotStoreForTest } from "../../lib/pluginSnapshotStore";
import { __resetStreamMuxesForTest } from "../../lib/streamMux";
import {
  __resetWorkspaceAppsStoreForTest,
  __seedAllAppsForTest,
  __setWorkspaceAppsClientForTest,
  type ActiveAppInstance,
  type SavedWorkspaceApp,
} from "../../lib/workspaceApps";
import { MuxStateStoreContext } from "../../store/multiplexer/context";
import { createMuxStateStore } from "../../store/multiplexer/selectorStore";
import type { ExtendedState } from "../../store/multiplexer/tree";
import { TeamAppsView } from "../Canvas/missionControl/TeamAppsView";
import { ExtensionsView } from "./ExtensionsView";
import type { PluginSnapshot } from "./types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PLUGIN_SNAPSHOT: PluginSnapshot = {
  plugins: [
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
      update: { available: false, reason: "same_version", remote_version: "0.1.9" },
    },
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
  ],
  channels: [
    {
      name: "codeterm-core",
      url: "https://github.com/domios-dev/domios.git",
      kind: "git",
      system: true,
      removable: false,
    },
  ],
  diff: [],
  marketplace: [],
};

const APPS_RESPONSE = {
  active: [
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
  ],
  saved: [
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
  ],
};

const TEMPLATES_RESPONSE = {
  templates: [
    {
      name: "feature-squad",
      version: "1.0.0",
      title: "Feature Delivery Squad",
      description: "Orchestrator + Frontend/Backend workers.",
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
      { id: "ws_atlas", name: "Codeterm", tabs: ["tab_orch"], active_tab_id: "tab_orch", cwd: "/repo" },
    ],
    teams: [
      { id: "team_atlas", name: "Atlas", lifecycle: "active", created_at: 1, workspace_id: "ws_atlas" },
    ],
    tabs: {
      tab_main: { id: "tab_main", pty_id: "pty_1", tab_type: "agent", title: "Main", cwd: "/home", agent_type: "codex", workspace_id: "general" },
      tab_orch: { id: "tab_orch", pty_id: "pty_2", tab_type: "agent", title: "Elgar", role: "Manager", role_profile: "orchestrator", agent_type: "claude", team_id: "team_atlas", workspace_id: "ws_atlas", cwd: "/repo", agent_state: { state: "working" } },
    },
    active_workspace_id: "ws_atlas",
    focused_tab_id: "tab_orch",
    activeTabIds: { general: "tab_main", ws_atlas: "tab_orch" },
    notifications: [],
    notificationsLoaded: true,
    toasts: [],
    storageUnavailable: false,
    generation: 1,
    recently_closed: [],
  } as unknown as ExtendedState;
  return createMuxStateStore(() => state);
}

const mounted: Array<{ root: Root; host: HTMLElement }> = [];
const restorers: Array<() => void> = [];

async function flush() {
  await act(async () => {
    await settleDaemon();
    await Promise.resolve();
  });
}

function installStoreMocks() {
  __resetPluginSnapshotStoreForTest();
  const originalFetch = globalThis.fetch;
  __setInvokeForTest(async <T,>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    if (cmd === "get_config") return { plugins: {} } as T;
    if (cmd === "plugin_manager_snapshot") return structuredClone(PLUGIN_SNAPSHOT) as T;
    if (cmd === "plugin_manager_action") {
      const action = args?.action as { kind?: string } | undefined;
      if (action?.kind === "read-settings" || action?.kind === "write-settings") {
        return { settings: { auto_fetch: true } } as T;
      }
      return structuredClone(PLUGIN_SNAPSHOT) as T;
    }
    throw new Error(`unexpected invoke: ${cmd}`);
  });
  const origin = /^https?:/.test(window.location.origin) ? window.location.origin : "http://127.0.0.1:7686";
  configureDaemonTransport({ origin, token: "test-token" });
  globalThis.fetch = muxMockFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const jsonRes = (payload: unknown, status = 200) =>
      ({
        ok: status >= 200 && status < 300,
        status,
        headers: new Headers({ "content-type": "application/json" }),
        text: async () => JSON.stringify(payload),
        json: async () => payload,
      }) as Response;
    if (method === "GET" && url.includes("/api/apps")) return jsonRes(APPS_RESPONSE);
    if (method === "GET" && url.endsWith("/api/team-templates")) return jsonRes(TEMPLATES_RESPONSE);
    return jsonRes({ error: "not_found" }, 404);
  }) as typeof fetch;

  restorers.push(() => {
    globalThis.fetch = originalFetch;
    __setInvokeForTest(null);
    __resetPluginSnapshotStoreForTest();
  });
}

async function mountUi(ui: ReactElement) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted.push({ root, host });
  await act(async () => root.render(ui));
  await flush();
  return { host };
}

const PANEL_ANIMATIONS: Record<string, string> = {
  entering: "ct-plan-side-panel-in",
  closing: "ct-plan-side-panel-out",
};

type RunningAnimation = Pick<CSSAnimation, "animationName" | "playState">;

function stubSidePanelAnimations() {
  const prototype = HTMLElement.prototype as { getAnimations?: unknown };
  const original = Object.getOwnPropertyDescriptor(prototype, "getAnimations");
  Object.defineProperty(prototype, "getAnimations", {
    configurable: true,
    value: function (this: HTMLElement): RunningAnimation[] {
      if (!this.classList.contains("plan-side-panel")) return [];
      const name = PANEL_ANIMATIONS[this.getAttribute("data-state") ?? ""];
      return name ? [{ animationName: name, playState: "running" }] : [];
    },
  });
  restorers.push(() => {
    if (original) Object.defineProperty(prototype, "getAnimations", original);
    else delete prototype.getAnimations;
  });
}

function stubReducedMotion() {
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query: string) =>
      ({
        matches: query.includes("prefers-reduced-motion: reduce"),
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }) as MediaQueryList,
  );
}

async function fireAnimation(element: Element, animationName: string) {
  const event = new Event("animationend", { bubbles: true });
  Object.defineProperty(event, "animationName", { value: animationName });
  await act(async () => {
    element.dispatchEvent(event);
  });
}

function layoutSignature(el: Element | null): string {
  if (!el) return "null";
  const attrs = Array.from(el.attributes)
    .map((attr) => `${attr.name}=${attr.value}`)
    .sort()
    .join(";");
  return `${el.tagName}:${attrs}`;
}

afterEach(async () => {
  for (const { root, host } of mounted.splice(0)) {
    await act(async () => root.unmount());
    host.remove();
  }
  for (const restore of restorers.splice(0)) restore();
  __resetStreamMuxesForTest();
  vi.restoreAllMocks();
});

describe("Store detail side panel hosting and layout stability", () => {
  it("opens Store Apps detail in SidePanelFrame with shared presence motion, keeps Store grid layout unchanged, and returns focus on close", async () => {
    installStoreMocks();
    stubSidePanelAnimations();
    const muxStore = makeMuxStore();
    const { host } = await mountUi(
      <MuxStateStoreContext.Provider value={muxStore}>
        <ExtensionsView
          visible
          initialSection="apps"
          pluginActivities={new Map()}
          pluginActivityDisplayMap={new Map()}
        />
      </MuxStateStoreContext.Provider>,
    );

    const pane = host.querySelector<HTMLElement>('[data-testid="extensions-view"]');
    const scroll = host.querySelector<HTMLElement>(".store-scroll");
    const grid = host.querySelector<HTMLElement>('[data-testid="store-apps-grid"]');
    const beforePane = layoutSignature(pane);
    const beforeScroll = layoutSignature(scroll);
    const beforeGrid = layoutSignature(grid);

    const officeCard = host.querySelector<HTMLElement>('[data-testid="store-app-card"][data-app-id="saved_office"]')!;
    const pcCard = host.querySelector<HTMLElement>('[data-testid="store-app-card"][data-app-id="saved_pc_mon"]')!;
    officeCard.focus();
    await act(async () => officeCard.click());

    const layer = host.querySelector<HTMLElement>(".plan-side-panel-layer");
    const panel = host.querySelector<HTMLElement>('aside[data-plan-side-panel].plan-side-panel.store-sheet[role="dialog"]');
    expect(layer).not.toBeNull();
    expect(panel).not.toBeNull();
    expect(layer?.contains(panel!)).toBe(true);
    expect(panel?.getAttribute("data-state")).toBe("entering");
    expect(document.activeElement).toBe(panel);

    // No layout attribute/class/style change on Store container or grid while opening or open.
    expect(layoutSignature(pane)).toBe(beforePane);
    expect(layoutSignature(scroll)).toBe(beforeScroll);
    expect(layoutSignature(grid)).toBe(beforeGrid);
    expect(scroll?.hasAttribute("data-sheet-open")).toBe(false);

    await fireAnimation(panel!, "ct-plan-side-panel-in");
    expect(panel?.getAttribute("data-state")).toBe("open");

    // Switching cards keeps the same open SidePanelFrame and marks the body replaced.
    pcCard.focus();
    await act(async () => pcCard.click());
    expect(host.querySelector<HTMLElement>("aside[data-plan-side-panel]")).toBe(panel);
    expect(panel?.getAttribute("data-state")).toBe("open");
    expect(panel?.getAttribute("data-app-id")).toBe("saved_pc_mon");
    expect(panel?.querySelector('[data-testid="plan-side-panel-body"]')?.hasAttribute("data-replaced")).toBe(true);
    expect(document.activeElement).toBe(panel);

    // Closing via X runs exit animation with inert and populated content, then returns focus to the card.
    const closeBtn = panel?.querySelector<HTMLButtonElement>('[data-testid="store-sheet-close"]')!;
    await act(async () => closeBtn.click());
    expect(panel?.getAttribute("data-state")).toBe("closing");
    expect(panel?.hasAttribute("inert")).toBe(true);
    expect(panel?.textContent).toContain("PC Monitor");

    await fireAnimation(panel!, "ct-plan-side-panel-out");
    expect(host.querySelector("aside[data-plan-side-panel]")).toBeNull();
    expect(document.activeElement).toBe(pcCard);
    expect(layoutSignature(pane)).toBe(beforePane);
    expect(layoutSignature(scroll)).toBe(beforeScroll);
    expect(layoutSignature(grid)).toBe(beforeGrid);

    // Reopen and close via re-clicking the selected card.
    await act(async () => pcCard.click());
    const reopened = host.querySelector<HTMLElement>("aside[data-plan-side-panel]")!;
    await fireAnimation(reopened, "ct-plan-side-panel-in");
    await act(async () => pcCard.click());
    expect(reopened.getAttribute("data-state")).toBe("closing");
    await fireAnimation(reopened, "ct-plan-side-panel-out");
    expect(host.querySelector("aside[data-plan-side-panel]")).toBeNull();
    expect(document.activeElement).toBe(pcCard);
  });

  it("opens Store Teams and Plugins details in SidePanelFrame with exit motion, settings tab, and stable layout", async () => {
    installStoreMocks();
    stubSidePanelAnimations();
    const muxStore = makeMuxStore();
    const { host } = await mountUi(
      <MuxStateStoreContext.Provider value={muxStore}>
        <ExtensionsView
          visible
          initialSection="teams"
          pluginActivities={new Map()}
          pluginActivityDisplayMap={new Map()}
        />
      </MuxStateStoreContext.Provider>,
    );

    const scroll = host.querySelector<HTMLElement>(".store-scroll");
    const teamGrid = host.querySelector<HTMLElement>('[data-testid="store-teams-live-section"] .store-card-grid');
    const beforeScroll = layoutSignature(scroll);
    const beforeTeamGrid = layoutSignature(teamGrid);

    const teamCard = host.querySelector<HTMLElement>('[data-testid="store-team-card"][data-team-id="team_atlas"]')!;
    teamCard.focus();
    await act(async () => teamCard.click());

    const teamPanel = host.querySelector<HTMLElement>("aside[data-plan-side-panel].plan-side-panel.store-sheet")!;
    expect(teamPanel.getAttribute("data-state")).toBe("entering");
    expect(document.activeElement).toBe(teamPanel);
    expect(layoutSignature(scroll)).toBe(beforeScroll);
    expect(layoutSignature(teamGrid)).toBe(beforeTeamGrid);

    await fireAnimation(teamPanel, "ct-plan-side-panel-in");
    await act(async () => {
      teamPanel.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
    });
    expect(teamPanel.getAttribute("data-state")).toBe("closing");
    await fireAnimation(teamPanel, "ct-plan-side-panel-out");
    expect(host.querySelector("aside[data-plan-side-panel]")).toBeNull();
    expect(document.activeElement).toBe(teamCard);

    // Switch to Plugins section and verify plugin detail also uses SidePanelFrame with presence exit & Settings tab.
    const pluginsTab = host.querySelector<HTMLButtonElement>('[data-testid="store-section-switcher"] button[data-value="plugins"]')!;
    await act(async () => pluginsTab.click());
    await flush();

    const pluginList = host.querySelector<HTMLElement>('[data-testid="extensions-list"]');
    const beforePluginList = layoutSignature(pluginList);
    const gitCard = host.querySelector<HTMLElement>('[data-testid="extensions-plugin-row"][data-plugin-id="git"]')!;
    gitCard.focus();
    await act(async () => gitCard.click());
    await flush();

    const pluginPanel = host.querySelector<HTMLElement>('aside[data-plan-side-panel][data-testid="extensions-plugin-detail"]')!;
    expect(pluginPanel.classList.contains("plan-side-panel")).toBe(true);
    expect(pluginPanel.getAttribute("data-state")).toBe("entering");
    expect(document.activeElement).toBe(pluginPanel);
    expect(layoutSignature(scroll)).toBe(beforeScroll);
    expect(layoutSignature(pluginList)).toBe(beforePluginList);
    expect(pluginPanel.querySelector('[data-testid="store-sheet-tabs"]')).not.toBeNull();

    await fireAnimation(pluginPanel, "ct-plan-side-panel-in");
    await act(async () => {
      pluginPanel.querySelector<HTMLButtonElement>('[data-testid="store-sheet-close"]')?.click();
    });
    expect(pluginPanel.getAttribute("data-state")).toBe("closing");
    expect(pluginPanel.textContent).toContain("Git");
    await fireAnimation(pluginPanel, "ct-plan-side-panel-out");
    expect(host.querySelector("aside[data-plan-side-panel]")).toBeNull();
    expect(document.activeElement).toBe(gitCard);
  });

  it("opens TeamAppsView detail in SidePanelFrame without reflow and returns focus under reduced motion", async () => {
    installStoreMocks();
    stubSidePanelAnimations();
    stubReducedMotion();
    const runningTeamApp: ActiveAppInstance = {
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
      scope: { kind: "team", team_id: "team_atlas" },
      bundled_by_team: "team_atlas",
      created_at: 1700000100,
    };
    const savedTeamApp: SavedWorkspaceApp = {
      id: "saved_office",
      slug: "agent-office",
      workspace_id: "ws_atlas",
      title: "Agent Office 3D",
      description: "Live 3D office of active agents.",
      icon: "box",
      source: { kind: "dir", path: "/apps/office" },
      protocol_version: 1,
      scope: { kind: "team", team_id: "team_atlas" },
      installed_scopes: [{ kind: "team", team_id: "team_atlas" }],
      bundled_by_team: "team_atlas",
      created_at: 2,
      updated_at: 2,
    };
    __setWorkspaceAppsClientForTest({
      list: vi.fn(async () => ({ active: [runningTeamApp], saved: [savedTeamApp] })),
    });
    __seedAllAppsForTest({ active: [runningTeamApp], saved: [savedTeamApp] });
    restorers.push(() => {
      __setWorkspaceAppsClientForTest(null);
      __resetWorkspaceAppsStoreForTest();
    });

    const { host } = await mountUi(<TeamAppsView teamId="team_atlas" workspaceId="ws_atlas" />);

    const rootSection = host.querySelector<HTMLElement>('[data-testid="team-apps-view"]');
    const scroll = host.querySelector<HTMLElement>(".team-apps-scroll");
    const grid = host.querySelector<HTMLElement>('[data-testid="team-apps-grid"]');
    const beforeRoot = layoutSignature(rootSection);
    const beforeScroll = layoutSignature(scroll);
    const beforeGrid = layoutSignature(grid);

    const card = host.querySelector<HTMLElement>('[data-testid="team-app-card"]')!;
    card.focus();
    await act(async () => card.click());

    const panel = host.querySelector<HTMLElement>("aside[data-plan-side-panel].plan-side-panel.store-sheet")!;
    expect(panel).not.toBeNull();
    expect(panel.getAttribute("data-state")).toBe("open");
    expect(document.activeElement).toBe(panel);
    expect(layoutSignature(rootSection)).toBe(beforeRoot);
    expect(layoutSignature(scroll)).toBe(beforeScroll);
    expect(layoutSignature(grid)).toBe(beforeGrid);
    expect(scroll?.hasAttribute("data-sheet-open")).toBe(false);

    await act(async () => {
      panel.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
    });
    expect(host.querySelector("aside[data-plan-side-panel]")).toBeNull();
    expect(document.activeElement).toBe(card);
  });
});
