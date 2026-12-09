import type { Team } from "../../../lib/types";

export interface BoardTeamResolution {
  /** Live Team id the board should query and render, or null when none resolves unambiguously. */
  teamId: string | null;
  /** Non-null when the board targeted a Team that is no longer live and cannot auto-resolve unambiguously. */
  closedTeamId: string | null;
  /** Live Teams in this workspace (or elsewhere when none here) that a closed-Team notice can link to. */
  liveTeamLinks: Team[];
}

/**
 * Resolves which Team the Mission Control board should show.
 * - If `teams` (live Teams from the multiplexer) is absent, falls back to the caller's ids.
 * - A closed/missing `requestedTeamId` auto-resolves ONLY when the workspace has exactly one live Team.
 *   With 0 or 2+ live Teams in the workspace, reports `closedTeamId` with `liveTeamLinks` so the user
 *   sees "This Team was closed." with links instead of another Team's data or a raw 404.
 * - A plan whose `listedPlanTeamId` is closed never binds to another Team's live id.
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
      liveTeamLinks: [],
    };
  }

  const liveById = new Map(teams.map((team) => [team.id, team]));
  const liveTeams = teams.filter((team) => team.lifecycle !== "closing");
  const workspaceLiveTeams = workspaceId
    ? liveTeams.filter((team) => team.workspace_id === workspaceId)
    : [];
  const soleWorkspaceLiveTeam = workspaceLiveTeams.length === 1 ? workspaceLiveTeams[0]! : null;
  const closedLinks = workspaceLiveTeams.length > 0 ? workspaceLiveTeams : liveTeams;

  if (requestedTeamId) {
    if (liveById.has(requestedTeamId)) {
      return { teamId: requestedTeamId, closedTeamId: null, liveTeamLinks: [] };
    }
    if (soleWorkspaceLiveTeam) {
      return { teamId: soleWorkspaceLiveTeam.id, closedTeamId: null, liveTeamLinks: [] };
    }
    return {
      teamId: null,
      closedTeamId: requestedTeamId,
      liveTeamLinks: closedLinks,
    };
  }

  if (listedPlanTeamId) {
    if (liveById.has(listedPlanTeamId)) {
      return { teamId: listedPlanTeamId, closedTeamId: null, liveTeamLinks: [] };
    }
    return {
      teamId: null,
      closedTeamId: null,
      liveTeamLinks: [],
    };
  }

  if (soleWorkspaceLiveTeam) {
    return { teamId: soleWorkspaceLiveTeam.id, closedTeamId: null, liveTeamLinks: [] };
  }

  return { teamId: null, closedTeamId: null, liveTeamLinks: [] };
}
