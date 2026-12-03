import { describe, expect, it } from "vitest";
import type { CronJob, Tab } from "./types";
import type { ObservedPeerTab } from "../store/multiplexer/pairedWorkspaceProjection";
import type { InventoryOperation, Service } from "../components/MeshPanel/types";
import {
  projectRemoteTabCrons,
  projectRemoteWorkspaceCrons,
  resolveRemoteCronForOpenJob,
  synthesizeReadOnlyCronService,
} from "./remoteCronModel";

function makeCron(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: "cron-1",
    name: "sauron-chat-watch",
    description: null,
    workspace_id: "ws-sauron",
    team_id: "team-mvp",
    schedule: "*/5 * * * *",
    enabled: true,
    agent: "claude",
    model: null,
    reasoning_effort: null,
    task: "watch chat",
    cwd: "/work/sauron",
    role: null,
    creator_tab_id: "tab-guide",
    report_target_tab_id: "tab-guide",
    oneshot: false,
    max_history: 10,
    created_at: 1000,
    last_run: null,
    next_run: Date.now() + 300_000,
    jitter_max_ms: null,
    protected: false,
    ...overrides,
  };
}

function makeTab(id: string, overrides: Partial<Tab> = {}): ObservedPeerTab {
  return {
    viewerId: `mesh:eight/${id}`,
    tab: {
      id,
      pty_id: null,
      tab_type: "Terminal",
      title: id,
      cwd: "/work/sauron",
      workspace_id: "ws-sauron",
      ...overrides,
    },
    status: "Working",
  };
}

function makeInventoryService(
  cronId: string,
  access: "full" | "read_only" | "denied",
  protectedJob = false,
): Service {
  const ops: InventoryOperation[] = [
    "get",
    "history",
    "update_schedule",
    "delete",
    "enable",
    "disable",
    "trigger",
    "cancel",
  ];
  const capabilities = Object.fromEntries(
    ops.map((op) => {
      if (access === "denied") return [op, { allowed: false, unavailable_reason: "not_authorized" }];
      if (access === "read_only") {
        return op === "get" || op === "history"
          ? [op, { allowed: true }]
          : [op, { allowed: false, unavailable_reason: "not_authorized" }];
      }
      if (op === "delete" && protectedJob) {
        return [op, { allowed: false, unavailable_reason: "protected_resource" }];
      }
      return [op, { allowed: true }];
    }),
  );
  return {
    id: `cron_${cronId}`,
    resource_id: `cron_${cronId}`,
    name: "sauron-chat-watch",
    kind: "cron",
    protected: protectedJob,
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
    capabilities,
  };
}

describe("remoteCronModel", () => {
  it("projects team and workspace crons with running spawned tabs from hidden and visible peer tabs", () => {
    const runningTeamCron = makeCron({
      id: "cron-watch",
      name: "sauron-chat-watch",
      team_id: "team-mvp",
      last_run: { run_id: "run-1", started_at: 2000, finished_at: null, status: "Running", tab_id: "tab-cron-hidden" },
    });
    const runningCuratorCron = makeCron({
      id: "cron-curator",
      name: "curator-rounds",
      role: "curator",
      team_id: "team-mvp",
      last_run: { run_id: "run-2", started_at: 2500, finished_at: null, status: "Running", tab_id: "tab-curator-vis" },
    });
    const looseWorkspaceCron = makeCron({
      id: "cron-loose",
      name: "workspace-sweep",
      team_id: null,
      creator_tab_id: null,
      report_target_tab_id: null,
      last_run: { run_id: "run-3", started_at: 1500, finished_at: 1800, status: "Success", tab_id: null },
    });
    const foreignWorkspaceCron = makeCron({
      id: "cron-other",
      name: "other-ws",
      workspace_id: "ws-other",
      team_id: "team-other",
      creator_tab_id: "tab-other",
      report_target_tab_id: "tab-other",
    });

    const projection = projectRemoteWorkspaceCrons({
      peerId: "eight",
      peerName: "eight",
      workspaceId: "ws-sauron",
      crons: [runningTeamCron, runningCuratorCron, looseWorkspaceCron, foreignWorkspaceCron],
      inventoryResources: [
        makeInventoryService("cron-watch", "full"),
        makeInventoryService("cron-curator", "full"),
        makeInventoryService("cron-loose", "full"),
      ],
      visibleTabs: [
        makeTab("tab-guide", { team_id: "team-mvp", role: "Manager" }),
        makeTab("tab-curator-vis", { team_id: "team-mvp", role_profile: "curator" }),
      ],
      hiddenTabs: [
        makeTab("tab-cron-hidden", { title: "Cron", hidden: true, show_in_tabbar: false }),
      ],
      teamIds: new Set(["team-mvp"]),
    });

    expect(projection.all.map((entry) => entry.job.id)).toEqual(["cron-curator", "cron-watch", "cron-loose"]);
    expect(projection.runningCount).toBe(2);
    expect(projection.workspaceCrons.map((entry) => entry.job.id)).toEqual(["cron-loose"]);

    const teamEntries = projection.byTeam.get("team-mvp") ?? [];
    const watch = teamEntries.find((entry) => entry.job.id === "cron-watch")!;
    expect(watch.running).toBe(true);
    expect(watch.runningTab?.viewerId).toBe("mesh:eight/tab-cron-hidden");
    expect(watch.runningTabVisible).toBe(false);
    expect(watch.meta).toContain("last run: Running");
    expect(watch.authority.readOnly).toBe(false);

    const curator = teamEntries.find((entry) => entry.job.id === "cron-curator")!;
    expect(curator.runningTab?.viewerId).toBe("mesh:eight/tab-curator-vis");
    expect(curator.runningTabVisible).toBe(true);
  });

  it("enforces Full-access vs ReadOnly vs denied vs missing-inventory authority", () => {
    const cron = makeCron({ id: "cron-auth" });

    const full = projectRemoteWorkspaceCrons({
      peerId: "eight",
      workspaceId: "ws-sauron",
      crons: [cron],
      inventoryResources: [makeInventoryService("cron-auth", "full")],
      visibleTabs: [],
      teamIds: new Set(["team-mvp"]),
    });
    expect(full.all[0].authority).toEqual({
      canRead: true,
      canToggle: true,
      canDelete: true,
      canTrigger: true,
      canCancel: true,
      canEditSchedule: true,
      readOnly: false,
    });

    const readOnly = projectRemoteWorkspaceCrons({
      peerId: "eight",
      workspaceId: "ws-sauron",
      crons: [cron],
      inventoryResources: [makeInventoryService("cron-auth", "read_only")],
      visibleTabs: [],
      teamIds: new Set(["team-mvp"]),
    });
    expect(readOnly.all[0].authority).toEqual({
      canRead: true,
      canToggle: false,
      canDelete: false,
      canTrigger: false,
      canCancel: false,
      canEditSchedule: false,
      readOnly: true,
    });

    const missingInventory = projectRemoteWorkspaceCrons({
      peerId: "eight",
      workspaceId: "ws-sauron",
      crons: [cron],
      inventoryResources: [],
      visibleTabs: [],
      teamIds: new Set(["team-mvp"]),
    });
    expect(missingInventory.all[0].authority.readOnly).toBe(true);
    expect(missingInventory.all[0].authority.canRead).toBe(true);
    expect(missingInventory.all[0].service.source_peer_id).toBe("eight");

    const denied = projectRemoteWorkspaceCrons({
      peerId: "eight",
      workspaceId: "ws-sauron",
      crons: [cron],
      inventoryResources: [makeInventoryService("cron-auth", "denied")],
      visibleTabs: [],
      teamIds: new Set(["team-mvp"]),
    });
    expect(denied.all).toEqual([]);

    const offline = projectRemoteWorkspaceCrons({
      peerId: "eight",
      workspaceId: "ws-sauron",
      crons: [cron],
      inventoryResources: [makeInventoryService("cron-auth", "full")],
      visibleTabs: [],
      teamIds: new Set(["team-mvp"]),
      peerOnline: false,
    });
    expect(offline.all[0].authority.readOnly).toBe(true);
  });

  it("projects tab-bound remote crons against raw peer tab ids and disambiguates Open job names", () => {
    const guideCron = makeCron({ id: "cron-guide", name: "sauron-chat-watch", creator_tab_id: "c15b0aa7", report_target_tab_id: "c15b0aa7" });
    const otherTabCron = makeCron({ id: "cron-keats", name: "sauron-chat-watch", team_id: "team-pr", creator_tab_id: "tab-keats", report_target_tab_id: "tab-keats" });

    const tabCrons = projectRemoteTabCrons({
      peerId: "eight",
      peerName: "eight",
      rawTabId: "c15b0aa7",
      crons: [guideCron, otherTabCron],
      inventoryResources: [makeInventoryService("cron-guide", "read_only")],
    });
    expect(tabCrons.map((entry) => entry.job.id)).toEqual(["cron-guide"]);
    expect(tabCrons[0].authority.readOnly).toBe(true);

    expect(
      resolveRemoteCronForOpenJob([guideCron, otherTabCron], "sauron-chat-watch", {
        workspaceId: "ws-sauron",
        teamId: "team-mvp",
        tabId: "c15b0aa7",
      })?.id,
    ).toBe("cron-guide");

    expect(
      resolveRemoteCronForOpenJob([guideCron, otherTabCron], "sauron-chat-watch", {
        workspaceId: "ws-sauron",
        teamId: "team-pr",
      })?.id,
    ).toBe("cron-keats");

    const fallback = synthesizeReadOnlyCronService(guideCron, "eight", "eight");
    expect(fallback.capabilities?.get?.allowed).toBe(true);
    expect(fallback.capabilities?.trigger?.allowed).toBe(false);
  });
});
