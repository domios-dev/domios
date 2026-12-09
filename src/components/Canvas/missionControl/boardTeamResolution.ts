import type { Team } from "../../../lib/types";

export interface BoardTeamResolution {
  /** Live Team id the board should query and render, or null when none is live. */
  teamId: string | null;
  /** Non-null when the board targeted a Team that is no longer live and the workspace has no live replacement Team. */
  closedTeamId: string | null;
  /** Another live Team that a closed-Team notice can link to. */
  fallbackLiveTeam: Team | null;
}

function pickPreferredTeam(candidates: readonly Team[]): Team | null {
  if (candidates.length === 0) return null;
  return (
    candidates.find((team) => team.lifecycle === "active") ??
    candidates.find((team) => team.lifecycle !== "closing") ??
    candidates[0] ??
    null
  );
}

/**
 * Resolves which Team the Mission Control board should show.
 * When `teams` (live Teams from the multiplexer) is provided, a closed or missing
 * Team id resolves to the workspace's current live Team if one exists; otherwise
 * it reports `closedTeamId` so the board renders a clear "This Team was closed"
 * state instead of firing a 404 or showing stale closed-Team activity.
 */
export function resolveBoardTeam({
  requestedTeamId,
  listedPlanTeamId,
  workspaceId,
  teams,
}: {
  requestedTeamId?: string | null;
  listedPlanTeamId?: string | null;
  workspaceId?: string | null;
  teams?: readonly Team[];
}): BoardTeamResolution {
  if (!teams) {
    return {
      teamId: requestedTeamId ?? listedPlanTeamId ?? null,
      closedTeamId: null,
      fallbackLiveTeam: null,
    };
  }

  const liveById = new Map(teams.map((team) => [team.id, team]));
  const liveTeams = teams.filter((team) => team.lifecycle !== "closing");
  const workspaceLiveTeams = workspaceId
    ? liveTeams.filter((team) => team.workspace_id === workspaceId)
    : [];
  const workspaceLiveTeam = pickPreferredTeam(workspaceLiveTeams);
  const anyLiveTeam = workspaceLiveTeam ?? pickPreferredTeam(liveTeams);

  if (requestedTeamId) {
    if (liveById.has(requestedTeamId)) {
      return { teamId: requestedTeamId, closedTeamId: null, fallbackLiveTeam: null };
    }
    if (workspaceLiveTeam) {
      return { teamId: workspaceLiveTeam.id, closedTeamId: null, fallbackLiveTeam: null };
    }
    return {
      teamId: null,
      closedTeamId: requestedTeamId,
      fallbackLiveTeam: anyLiveTeam,
    };
  }

  if (listedPlanTeamId) {
    if (liveById.has(listedPlanTeamId)) {
      return { teamId: listedPlanTeamId, closedTeamId: null, fallbackLiveTeam: null };
    }
    if (workspaceLiveTeam) {
      return { teamId: workspaceLiveTeam.id, closedTeamId: null, fallbackLiveTeam: null };
    }
    return {
      teamId: null,
      closedTeamId: null,
      fallbackLiveTeam: anyLiveTeam,
    };
  }

  if (workspaceLiveTeam) {
    return { teamId: workspaceLiveTeam.id, closedTeamId: null, fallbackLiveTeam: null };
  }

  return { teamId: null, closedTeamId: null, fallbackLiveTeam: anyLiveTeam };
}
