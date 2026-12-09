import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiConfig, Team, Workspace } from "../../../lib/types";
import { resolveBoardTeam } from "./boardTeamResolution";
import { MissionControlPlanSurface } from "./MissionControlPlanSurface";

const API: ApiConfig = { host: "127.0.0.1", port: 7686, token: "fixture-token" };
const REKAP_WS: Workspace = { id: "a8ccb3ef", name: "Rekap", tabs: ["verdi"], active_tab_id: "verdi", cwd: "/tmp/rekap" };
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
  it("switches a closed Team id to the workspace's current live Team", () => {
    const newTeam = mkTeam("team_6d379ed3", REKAP_WS.id, "Rekap Live");
    const result = resolveBoardTeam({
      requestedTeamId: "team_24eda595",
      workspaceId: REKAP_WS.id,
      teams: [newTeam],
    });
    expect(result).toEqual({
      teamId: "team_6d379ed3",
      closedTeamId: null,
      fallbackLiveTeam: null,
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
      fallbackLiveTeam: otherLive,
    });
  });

  it("does not target a closed Team from a plan when no live Team exists", () => {
    const result = resolveBoardTeam({
      requestedTeamId: undefined,
      listedPlanTeamId: "team_24eda595",
      workspaceId: REKAP_WS.id,
      teams: [],
    });
    expect(result).toEqual({
      teamId: null,
      closedTeamId: null,
      fallbackLiveTeam: null,
    });
  });

  it("resolves a workspace's live Team even before it has an active plan", () => {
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
      fallbackLiveTeam: null,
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

  it("resolves Rekap's live Team instead of fetching a closed Team or its stale activity", async () => {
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

  it("renders a closed-Team state with a link and hides closed-Team activity when no live Team exists in the workspace", async () => {
    const otherLive = mkTeam("team_other", OTHER_WS.id, "Sauron Live");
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
          workspaces={[REKAP_WS, OTHER_WS]}
          teams={[otherLive]}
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
    expect(host.textContent).not.toContain("404");
    expect(host.querySelector('[data-testid="mc-board-reflexes"]')).toBeNull();

    const link = host.querySelector<HTMLButtonElement>('[data-testid="mission-control-open-live-team"]');
    expect(link).not.toBeNull();
    await act(async () => { link!.click(); });
    expect(onOpenLiveTeam).toHaveBeenCalledWith(otherLive);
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
