import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiConfig, Team, Workspace } from "../../../lib/types";
import { FIXTURE_PLAN } from "../cards/fixtures.testdata";
import { resolveBoardTeam } from "./boardTeamResolution";
import { MissionControlPlanSurface } from "./MissionControlPlanSurface";

const API: ApiConfig = {
  enabled: true,
  host: "127.0.0.1",
  mesh_tailnet_host: null,
  port: 7686,
  cors: false,
  cors_allow_origins: [],
  preview_secret_paths: [],
  token: "fixture-token",
};
const REKAP_WS: Workspace = { id: "a8ccb3ef", name: "Rekap", tabs: ["verdi", "orch-1"], active_tab_id: "verdi", cwd: "/tmp/rekap" };
const OTHER_WS: Workspace = { id: "e3943f04", name: "Sauron", tabs: ["other"], active_tab_id: "other", cwd: "/tmp/sauron" };

function mkTeam(id: string, workspace_id: string, name: string, lifecycle: Team["lifecycle"] = "active"): Team {
  return { id, workspace_id, name, lifecycle, created_at: 1 };
}

vi.mock("../../../lib/webApi", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../lib/webApi")>(),
  daemonFetch: (_api: unknown, path: string, init: RequestInit) => fetch(path, init),
  daemonAuthToken: () => "fixture-token",
}));

vi.mock("../../../lib/bridge", () => ({
  listen: async () => () => {},
  invoke: async () => undefined,
}));

describe("resolveBoardTeam", () => {
  it("auto-resolves a closed Team when the workspace has exactly one live Team", () => {
    const newTeam = mkTeam("team_6d379ed3", REKAP_WS.id, "Rekap Live");
    const result = resolveBoardTeam({
      requestedTeamId: "team_24eda595",
      workspaceId: REKAP_WS.id,
      teams: [newTeam],
    });
    expect(result).toEqual({
      teamId: "team_6d379ed3",
      closedTeamId: null,
      liveTeamLinks: [],
    });
  });

  it("shows closed state with links to every live Team when the workspace has two or more live Teams", () => {
    const teamA = mkTeam("team_alpha", REKAP_WS.id, "Alpha");
    const teamB = mkTeam("team_beta", REKAP_WS.id, "Beta");
    const result = resolveBoardTeam({
      requestedTeamId: "team_24eda595",
      workspaceId: REKAP_WS.id,
      teams: [teamA, teamB],
    });
    expect(result).toEqual({
      teamId: null,
      closedTeamId: "team_24eda595",
      liveTeamLinks: [teamA, teamB],
    });
  });

  it("reports closedTeamId with a fallback live Team link when the workspace has no live Team", () => {
    const otherLive = mkTeam("team_other", OTHER_WS.id, "Sauron Team");
    const result = resolveBoardTeam({
      requestedTeamId: "team_24eda595",
      workspaceId: REKAP_WS.id,
      teams: [otherLive],
    });
    expect(result).toEqual({
      teamId: null,
      closedTeamId: "team_24eda595",
      liveTeamLinks: [otherLive],
    });
  });

  it("never pairs a closed Team's plan with another live Team in the workspace", () => {
    const otherLive = mkTeam("team_live_other", REKAP_WS.id, "Other Live");
    const result = resolveBoardTeam({
      requestedTeamId: undefined,
      listedPlanTeamId: "team_24eda595",
      workspaceId: REKAP_WS.id,
      teams: [otherLive],
    });
    expect(result).toEqual({
      teamId: null,
      closedTeamId: null,
      liveTeamLinks: [],
    });
  });

  it("resolves a workspace's sole live Team even before it has an active plan", () => {
    const forming = mkTeam("team_6d379ed3", REKAP_WS.id, "Rekap Forming", "forming");
    const result = resolveBoardTeam({
      requestedTeamId: undefined,
      listedPlanTeamId: undefined,
      workspaceId: REKAP_WS.id,
      teams: [forming],
    });
    expect(result).toEqual({
      teamId: "team_6d379ed3",
      closedTeamId: null,
      liveTeamLinks: [],
    });
  });
});

describe("MissionControlPlanSurface closed-Team handling", () => {
  let host: HTMLDivElement;
  let root: Root;
  let requestedPaths: string[];

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    requestedPaths = [];
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  it("resolves Rekap's sole live Team instead of fetching a closed Team or its stale activity", async () => {
    const rekapLive = mkTeam("team_6d379ed3", REKAP_WS.id, "Rekap Live");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const path = String(input);
      requestedPaths.push(path);
      if (path.includes("/api/teams/team_6d379ed3/mission-control/state")) {
        return new Response(JSON.stringify({
          team_id: rekapLive.id,
          team: rekapLive,
          active_plan: null,
          archived_plans: [],
          events: [],
          next_cursor: null,
        }), { status: 200 });
      }
      if (path.includes("/mission-control/spend")) {
        return new Response(JSON.stringify({
          team_id: rekapLive.id,
          metric: "tokens",
          units: "tokens",
          scope: "team",
          model: "all",
          from: "2026-12-03",
          to: "2026-12-09",
          state: "not_recording",
          not_recording_reason: "no_rows_for_team",
          plans: [],
          attribution: { team_plan_count: 0, unknown_plan_rows: 0, unassigned_plan_rows: 0, foreign_plan_rows_excluded: 0 },
          daily: [],
          weekly_limit_points: [],
          weekly_limit_days: [],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ entries: [] }), { status: 200 });
    });

    await act(async () => {
      root.render(
        <MissionControlPlanSurface
          mode="workspace"
          workspaceId={REKAP_WS.id}
          workspaces={[REKAP_WS, OTHER_WS]}
          teams={[rekapLive]}
          teamId="team_24eda595"
          plans={[]}
          api={API}
        />,
      );
    });
    await act(async () => { await Promise.resolve(); });

    expect(requestedPaths.some((path) => path.includes("team_24eda595"))).toBe(false);
    expect(requestedPaths.some((path) => path.includes("/api/teams/team_6d379ed3/mission-control/state"))).toBe(true);
    expect(host.textContent).not.toContain("404");
    expect(host.querySelector('[data-testid="mission-control-team-closed"]')).toBeNull();
  });

  it("shows closed state with links to both live Teams when a workspace has two live Teams", async () => {
    const teamA = mkTeam("team_alpha", REKAP_WS.id, "Alpha");
    const teamB = mkTeam("team_beta", REKAP_WS.id, "Beta");
    const onOpenLiveTeam = vi.fn();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      requestedPaths.push(String(input));
      return new Response(JSON.stringify({ entries: [] }), { status: 200 });
    });

    await act(async () => {
      root.render(
        <MissionControlPlanSurface
          mode="workspace"
          workspaceId={REKAP_WS.id}
          workspaces={[REKAP_WS]}
          teams={[teamA, teamB]}
          teamId="team_24eda595"
          plans={[]}
          api={API}
          onOpenLiveTeam={onOpenLiveTeam}
        />,
      );
    });
    await act(async () => { await Promise.resolve(); });

    expect(requestedPaths).toEqual([]);
    const closed = host.querySelector('[data-testid="mission-control-team-closed"]');
    expect(closed).not.toBeNull();
    expect(closed?.textContent).toContain("This Team was closed");
    expect(host.querySelector('[data-testid="mc-board-reflexes"]')).toBeNull();

    const btnA = host.querySelector<HTMLButtonElement>('[data-testid="mission-control-open-live-team-team_alpha"]');
    const btnB = host.querySelector<HTMLButtonElement>('[data-testid="mission-control-open-live-team-team_beta"]');
    expect(btnA).not.toBeNull();
    expect(btnB).not.toBeNull();
    await act(async () => { btnB!.click(); });
    expect(onOpenLiveTeam).toHaveBeenCalledWith(teamB);
  });

  it("never pairs a closed Team's plan with another live Team's Underway row or spend", async () => {
    const teamA = mkTeam("team_alpha", REKAP_WS.id, "Alpha");
    const teamB = mkTeam("team_beta", REKAP_WS.id, "Beta");
    const closedTeamPlan = { ...FIXTURE_PLAN, id: "pl_closed_team", team_id: "team_24eda595" };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const path = String(input);
      requestedPaths.push(path);
      return new Response(JSON.stringify({}), { status: 200 });
    });

    await act(async () => {
      root.render(
        <MissionControlPlanSurface
          mode="workspace"
          workspaceId={REKAP_WS.id}
          workspaces={[REKAP_WS]}
          teams={[teamA, teamB]}
          plans={[closedTeamPlan]}
          api={API}
        />,
      );
    });
    await act(async () => { await Promise.resolve(); });

    expect(requestedPaths.some((path) => path.includes("/api/teams/"))).toBe(false);
    expect(requestedPaths.some((path) => path.includes("/api/supporter/activity"))).toBe(false);
    expect(host.querySelector('[data-testid="mc-board-reflexes"]')).toBeNull();
  });

  it("turns a 404 team mission-control response into the closed-Team state without a raw 404 alert", async () => {
    const onClose = vi.fn();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const path = String(input);
      requestedPaths.push(path);
      if (path.includes("/mission-control/state")) {
        return new Response("team not found", { status: 404 });
      }
      return new Response(JSON.stringify({ entries: [] }), { status: 200 });
    });

    await act(async () => {
      root.render(
        <MissionControlPlanSurface
          mode="workspace"
          workspaceId={REKAP_WS.id}
          workspaces={[REKAP_WS]}
          teamId="team_24eda595"
          plans={[]}
          api={API}
          onClose={onClose}
        />,
      );
    });
    await act(async () => { await Promise.resolve(); });

    expect(host.querySelector('[data-testid="mission-control-team-closed"]')).not.toBeNull();
    expect(host.textContent).not.toContain("404");
    expect(host.textContent).not.toContain("team mission control state failed");
    expect(host.querySelector('[data-testid="mc-board-reflexes"]')).toBeNull();
    const back = host.querySelector<HTMLButtonElement>('[data-testid="mission-control-closed-return"]');
    expect(back).not.toBeNull();
    await act(async () => { back!.click(); });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
