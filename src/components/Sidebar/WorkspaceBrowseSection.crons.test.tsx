import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CronJob, Tab, Team, Workspace } from "../../lib/types";
import { PairedWorkspaceInventoryContext } from "../../store/multiplexer/context";
import type { BrowsedWorkspace, PairedGeneral } from "../../store/multiplexer/pairedWorkspaceProjection";
import { __resetWorkspaceAppsStoreForTest, __seedAllAppsForTest } from "../../lib/workspaceApps";
import { __resetPeerCronsStoreForTest, __seedPeerCronsForTest, __setPeerCronsClientForTest } from "../../lib/peerCrons";
import { peerEventRail } from "../../lib/peerEventRail";
import { cronSelectionStore } from "../Cron/cronSelectionStore";
import type { Service } from "../MeshPanel/types";
import { WorkspaceBrowseSection } from "./WorkspaceBrowseSection";
import { SidebarDnd } from "./sortable";
import type { TransportClient } from "../../lib/transportClient";

vi.mock("../../components/Canvas/PlansProvider", () => ({
  usePeerPlanSummaries: () => ({ plans: [], available: true, loading: false, reconnecting: false, error: null }),
}));
vi.mock("../../store/multiplexer/hooks", async (actual) => ({
  ...(await actual<object>()),
  useMultiplexer: () => ({ spawnAgentTab: vi.fn(), selectTabByTab: vi.fn(), upsertToast: vi.fn() }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mounted: { host: HTMLElement; root: Root } | null = null;

async function renderNode(node: React.ReactNode) {
  if (!mounted) {
    const host = document.createElement("div");
    document.body.append(host);
    mounted = { host, root: createRoot(host) };
  }
  await act(async () => {
    mounted!.root.render(node);
    await Promise.resolve();
  });
  return mounted.host;
}

beforeEach(() => {
  localStorage.clear();
  __resetWorkspaceAppsStoreForTest();
  __resetPeerCronsStoreForTest();
  cronSelectionStore.close();
  vi.spyOn(peerEventRail, "observe").mockImplementation(() => () => {});
});

afterEach(async () => {
  if (mounted) {
    await act(async () => mounted!.root.unmount());
    mounted.host.remove();
    mounted = null;
  }
  __resetWorkspaceAppsStoreForTest();
  __resetPeerCronsStoreForTest();
  cronSelectionStore.close();
  vi.restoreAllMocks();
});

const WORKSPACE: Workspace = {
  id: "ws-sauron",
  name: "Sauron MVP",
  cwd: "/work/sauron",
  tabs: ["c15b0aa7", "tab-cron-run"],
  active_tab_id: "c15b0aa7",
};

const TEAM: Team = {
  id: "team-mvp",
  name: "Sauron MVP",
  lifecycle: "active",
  created_at: 100,
  workspace_id: "ws-sauron",
  remote_peer_id: "eight",
};

const GUIDE_TAB: Tab = {
  id: "c15b0aa7",
  pty_id: null,
  tab_type: "Terminal",
  title: "Guide",
  cwd: "/work/sauron",
  workspace_id: "ws-sauron",
  team_id: "team-mvp",
  role: "Manager",
  role_profile: "orchestrator",
  agent_type: "claude",
};

const HIDDEN_CRON_TAB: Tab = {
  id: "tab-cron-run",
  pty_id: null,
  tab_type: "Terminal",
  title: "Cron",
  description: "sauron-chat-watch",
  cwd: "/work/sauron",
  workspace_id: "ws-sauron",
  team_id: "team-mvp",
  agent_type: "claude",
  hidden: true,
  show_in_tabbar: false,
};

const BROWSED: BrowsedWorkspace = {
  peerId: "eight",
  workspace: WORKSPACE,
  teams: [TEAM],
  tabs: [{ viewerId: "mesh:eight/c15b0aa7", tab: GUIDE_TAB, status: "Working" }],
  hiddenTabs: [{ viewerId: "mesh:eight/tab-cron-run", tab: HIDDEN_CRON_TAB, status: "Working" }],
};

const GENERALS: PairedGeneral[] = [
  { peerId: "eight", name: "eight", availability: "online", sessions: [] },
];

const TEAM_CRON: CronJob = {
  id: "cron-watch",
  name: "sauron-chat-watch",
  description: null,
  workspace_id: "ws-sauron",
  team_id: "team-mvp",
  schedule: "*/5 * * * *",
  enabled: true,
  agent: "claude",
  model: null,
  reasoning_effort: null,
  task: "check chat",
  cwd: "/work/sauron",
  role: null,
  creator_tab_id: "c15b0aa7",
  report_target_tab_id: "c15b0aa7",
  oneshot: false,
  max_history: 10,
  created_at: 1000,
  last_run: { run_id: "run-1", started_at: 2000, finished_at: null, status: "Running", tab_id: "tab-cron-run" },
  next_run: Date.now() + 300_000,
  jitter_max_ms: null,
  protected: false,
};

const LOOSE_CRON: CronJob = {
  ...TEAM_CRON,
  id: "cron-loose",
  name: "nightly-index",
  team_id: null,
  last_run: { run_id: "run-2", started_at: 1000, finished_at: 1500, status: "Success", tab_id: null },
};

function cronService(id: string, fullAccess: boolean): Service {
  const mutate = fullAccess ? { allowed: true } : { allowed: false, unavailable_reason: "not_authorized" as const };
  return {
    id: `cron_${id}`,
    resource_id: `cron_${id}`,
    name: id,
    kind: "cron",
    protected: false,
    health_mode: "http",
    health_interval: 0,
    health_ttl: 0,
    health: { status: "healthy" },
    push_enabled: false,
    schedule: "*/5 * * * *",
    registered_at: 1000,
    updated_at: 1000,
    enabled: true,
    machine_id: "eight",
    machine_name: "eight",
    capabilities: {
      get: { allowed: true },
      history: { allowed: true },
      trigger: mutate,
      enable: mutate,
      disable: mutate,
      cancel: mutate,
      update_schedule: mutate,
      delete: mutate,
    },
  };
}

describe("WorkspaceBrowseSection remote crons", () => {
  it("shows remote team crons, running cron spawned tab, loose workspace crons, and opens peer cron details", async () => {
    __seedAllAppsForTest({ active: [], saved: [] }, "eight");
    __seedPeerCronsForTest("eight", {
      crons: [TEAM_CRON, LOOSE_CRON],
      resources: [cronService("cron-watch", true), cronService("cron-loose", true)],
    });

    const selectedViewers: string[] = [];
    const host = await renderNode(
      <PairedWorkspaceInventoryContext.Provider value={{ generals: GENERALS, browse: null, peerWorkspaces: [BROWSED], refreshPeerInventory: () => {}, ready: true }}>
        <SidebarDnd handlers={{ reorderTabs: () => {}, reorderDisplay: () => {}, reorderWorkspaces: () => {} }}>
          <WorkspaceBrowseSection
            workspace={BROWSED}
            selectedViewerId={null}
            attachedTabs={{}}
            touchMode={false}
            onSelectViewer={(viewerId) => selectedViewers.push(viewerId)}
            onRenameViewer={() => {}}
            onCloseViewer={() => {}}
          />
        </SidebarDnd>
      </PairedWorkspaceInventoryContext.Provider>,
    );

    const cronsSection = host.querySelector('[data-testid="crons-section"]');
    expect(cronsSection).not.toBeNull();
    // Expand the Team Jobs disclosure to inspect its cron row and spawned running tab.
    const toggle = host.querySelector<HTMLButtonElement>('[data-testid="crons-collapse-toggle"]');
    expect(toggle).not.toBeNull();
    if (toggle?.getAttribute("aria-expanded") !== "true") {
      await act(async () => toggle!.click());
    }

    const openCronBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Open job sauron-chat-watch"]');
    expect(openCronBtn).not.toBeNull();
    expect(openCronBtn?.textContent).toContain("running");
    expect(openCronBtn?.textContent).toContain("last run: Running");

    const runningTabRow = host.querySelector<HTMLButtonElement>('[data-testid="sidebar-cron-running-tab"] button');
    expect(runningTabRow).not.toBeNull();
    await act(async () => runningTabRow!.click());
    expect(selectedViewers).toEqual(["mesh:eight/tab-cron-run"]);

    await act(async () => openCronBtn!.click());
    expect(cronSelectionStore.get()).toEqual({
      cronId: "cron-watch",
      workspaceId: "ws-sauron",
      peerId: "eight",
      peerName: "eight",
    });

    // Full-access peer exposes the cron actions menu button.
    expect(host.querySelector('button[aria-label="Cron actions for sauron-chat-watch"]')).not.toBeNull();

    // Loose workspace-level cron appears in its workspace jobs section.
    const looseSection = host.querySelector('[data-testid="remote-workspace-crons-section"]');
    expect(looseSection?.textContent).toContain("nightly-index");
  });

  it("hides mutating cron menus for a ReadOnly peer and renders cleanly for a restricted peer", async () => {
    __seedAllAppsForTest({ active: [], saved: [] }, "eight");
    __seedPeerCronsForTest("eight", {
      crons: [TEAM_CRON],
      resources: [cronService("cron-watch", false)],
    });
    __setPeerCronsClientForTest(() => ({ json: async () => [] }) as unknown as TransportClient);

    const host = await renderNode(
      <PairedWorkspaceInventoryContext.Provider value={{ generals: GENERALS, browse: null, peerWorkspaces: [BROWSED], refreshPeerInventory: () => {}, ready: true }}>
        <SidebarDnd handlers={{ reorderTabs: () => {}, reorderDisplay: () => {}, reorderWorkspaces: () => {} }}>
          <WorkspaceBrowseSection
            workspace={BROWSED}
            selectedViewerId={null}
            attachedTabs={{}}
            touchMode={false}
            onSelectViewer={() => {}}
            onRenameViewer={() => {}}
            onCloseViewer={() => {}}
          />
        </SidebarDnd>
      </PairedWorkspaceInventoryContext.Provider>,
    );

    const toggle = host.querySelector<HTMLButtonElement>('[data-testid="crons-collapse-toggle"]');
    if (toggle?.getAttribute("aria-expanded") !== "true") {
      await act(async () => toggle!.click());
    }
    expect(host.querySelector('button[aria-label="Open job sauron-chat-watch"]')).not.toBeNull();
    expect(host.querySelector('button[aria-label="Cron actions for sauron-chat-watch"]')).toBeNull();

    // Restricted peer (empty/403) renders no crons section.
    await act(async () => {
      __seedPeerCronsForTest("eight", { crons: [], resources: [], restricted: true });
    });
    expect(host.querySelector('[data-testid="crons-section"]')).toBeNull();
    expect(host.querySelector('[data-testid="remote-workspace-crons-section"]')).toBeNull();
  });
});
