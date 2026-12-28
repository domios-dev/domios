import { workspaceGuestReturns, type WorkspaceClosePreview, type WorkspaceGuestReturn } from "./workspaceClosePreview";
import { baseDaemonTransport } from "../../lib/daemonBootstrap";
import type { TransportClient } from "../../lib/transportClient";
import type { Tab } from "../../lib/types";
import { assertWebRequestContext, webRequestContext } from "../../lib/webApi";
import type { TeamCloseResource } from "./teamCloseResources";
import type { WorkspaceCloseAgent } from "./WorkspaceCloseConfirmDialog";

export interface PendingLocalWorkspaceClose {
  id: string;
  name: string;
  tabCount: number;
  guests?: WorkspaceGuestReturn[];
  agentTitles: string[];
  agents?: WorkspaceCloseAgent[];
  crons: string[];
  blueprints: string[];
  teams: TeamCloseResource[];
  warnings: string[];
}

export async function readTeamClosePlanMetadata(
  workspaceId: string,
  teamId: string | null,
  signal?: AbortSignal,
  transport: Pick<TransportClient, "localJson" | "currentToken"> = baseDaemonTransport(),
): Promise<{
  agentTitles: string[];
  agentTabs?: Array<{ tabId: string; title: string }>;
  tabCount?: number;
  guests?: WorkspaceGuestReturn[];
  crons: string[];
  blueprints: string[];
  warnings: string[];
  remoteMemberCount: number;
  teams: TeamCloseResource[];
}> {
  const context = webRequestContext();
  const token = transport.currentToken?.();
  const query = new URLSearchParams({ resources_only: "true" });
  if (teamId !== null) query.set("team_id", teamId);
  const preview = await transport.localJson<WorkspaceClosePreview>(
    "GET", `/api/workspaces/${encodeURIComponent(workspaceId)}/close-preview?${query}`, undefined, { signal },
  );
  assertWebRequestContext(context);
  if (token !== transport.currentToken?.()) throw new DOMException("Credentials changed", "AbortError");
  if (preview.workspace_id !== workspaceId ||
    (teamId !== null && (preview.teams.length !== 1 || preview.teams[0].id !== teamId || preview.teams[0].remote))) {
    throw new Error("The close preview does not match the selected scope.");
  }
  const teams = preview.teams.map(team => ({
    id: team.id,
    name: team.name,
    members: team.members.map(member => ({
      tabId: member.tab_id,
      title: member.title,
      role: member.role,
      roleProfile: member.role_profile,
    })),
    crons: team.crons,
    blueprints: team.blueprints,
    lanes: [...new Set(team.tasks.map(task => `${task.plan_title}: ${task.task_name}`))]
      .sort((left, right) => left.localeCompare(right)),
  }));
  const teamMemberIds = new Set(teams.flatMap(team => team.members.map(member => member.tabId)));
  const standaloneTabs = preview.agent_tabs
    .filter(tab => !teamMemberIds.has(tab.tab_id))
    .map(tab => ({ tabId: tab.tab_id, title: tab.title }));
  return {
    tabCount: preview.tab_count,
    guests: workspaceGuestReturns(preview),
    agentTitles: standaloneTabs.map(tab => tab.title),
    agentTabs: standaloneTabs,
    crons: preview.crons,
    blueprints: preview.blueprints,
    warnings: preview.warnings.map((w) => w.detail),
    remoteMemberCount: preview.remote_members.length,
    teams,
  };
}

type TabMeta = Pick<Tab, "id" | "title" | "agent_type" | "role" | "role_profile">;

export function enrichTeamsWithTabMeta(
  teams: readonly TeamCloseResource[],
  tabsById: ReadonlyMap<string, TabMeta>,
): TeamCloseResource[] {
  return teams.map((team) => ({
    ...team,
    members: team.members.map((member) => ({
      ...member,
      agentType: member.agentType ?? tabsById.get(member.tabId)?.agent_type ?? null,
    })),
  }));
}

function resolveWorkspaceCloseAgents(
  agentTitles: readonly string[],
  agentTabs: readonly { tabId: string; title: string }[] | undefined,
  tabsById: ReadonlyMap<string, TabMeta>,
): WorkspaceCloseAgent[] {
  if (agentTabs) {
    return agentTabs.map((entry) => {
      const tab = tabsById.get(entry.tabId);
      return { title: entry.title, agentType: tab?.agent_type ?? null, role: tab?.role ?? null, roleProfile: tab?.role_profile ?? null };
    });
  }
  const byTitle = new Map<string, TabMeta>();
  for (const tab of tabsById.values()) {
    if (!byTitle.has(tab.title)) byTitle.set(tab.title, tab);
  }
  return agentTitles.map((title) => {
    const tab = byTitle.get(title);
    return { title, agentType: tab?.agent_type ?? null, role: tab?.role ?? null, roleProfile: tab?.role_profile ?? null };
  });
}

export function enrichWorkspaceCloseTargets(
  teams: readonly TeamCloseResource[],
  agentTitles: readonly string[],
  agentTabs: readonly { tabId: string; title: string }[] | undefined,
  tabs: Iterable<TabMeta>,
): { teams: TeamCloseResource[]; agents: WorkspaceCloseAgent[] } {
  const tabsById = new Map<string, TabMeta>();
  for (const tab of tabs) tabsById.set(tab.id, tab);
  return {
    teams: enrichTeamsWithTabMeta(teams, tabsById),
    agents: resolveWorkspaceCloseAgents(agentTitles, agentTabs, tabsById),
  };
}
