import { CloseConfirmDialog } from "../shared/CloseConfirmDialog";
import {
  type CloseConfirmGroup,
  type CloseConfirmRow,
  closeMemberKindCode,
  closeMemberKindLabel,
  LANES_CAPTION,
  sortCloseMembers,
  summarizeTeamResources,
} from "../shared/closeConfirmModel";
import type { TeamCloseResource } from "./teamCloseResources";
import { t } from "../../i18n";
import type { WorkspaceGuestReturn } from "./workspaceClosePreview";

export interface WorkspaceCloseAgent {
  title: string;
  agentType?: string | null;
  role?: string | null;
  roleProfile?: string | null;
}

function workspaceConsequence(tabCount: number | undefined, hasAgents: boolean): string {
  if (tabCount === 0) return "The workspace closes.";
  if (tabCount !== undefined && tabCount > 0) {
    const base = tabCount === 1 ? "Its tab closes" : `Its ${tabCount} tabs close`;
    return hasAgents ? `${base} and running agents stop.` : `${base}.`;
  }
  return hasAgents ? "Its tabs close and running agents stop." : "Its tabs close.";
}

function standaloneAgentRow(agent: WorkspaceCloseAgent, index: number): CloseConfirmRow {
  return {
    id: `agent-${index}-${agent.title}`,
    name: agent.title,
    kind: agent.role || agent.roleProfile ? closeMemberKindLabel({ role: agent.role ?? null, roleProfile: agent.roleProfile ?? null }) : t("Agent"),
    dataKind: agent.role || agent.roleProfile ? closeMemberKindCode({ role: agent.role ?? null, roleProfile: agent.roleProfile ?? null }) : "Agent",
    icon: "agent",
    providerId: agent.agentType,
  };
}

export function WorkspaceCloseConfirmDialog({
  workspaceName,
  machineName,
  machineKind,
  tabCount,
  agentTitles,
  agents,
  crons = [],
  blueprints = [],
  teams,
  warnings = [],
  guests = [],
  onConfirm,
  onCancel,
}: {
  workspaceName: string;
  machineName?: string;
  machineKind?: string | null;
  tabCount?: number;
  agentTitles: string[];
  agents?: readonly WorkspaceCloseAgent[];
  crons?: readonly string[];
  blueprints?: readonly string[];
  teams: readonly TeamCloseResource[];
  warnings?: readonly string[];
  guests?: readonly WorkspaceGuestReturn[];
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const standaloneAgents: readonly WorkspaceCloseAgent[] =
    agents ?? agentTitles.map((title) => ({ title }));
  const hasAgents = standaloneAgents.length > 0 || teams.length > 0;
  const isSimple =
    warnings.length === 0 && teams.length === 0 && crons.length === 0 && blueprints.length === 0 && standaloneAgents.length === 1;

  const groups: CloseConfirmGroup[] = [];
  if (isSimple) {
    groups.push({
      id: "other-agents",
      rows: [standaloneAgentRow(standaloneAgents[0], 0)],
      testId: "close-group-other-agents",
      count: 1,
    });
  } else {
    let lastLaneGroupIndex = -1;
    for (const team of teams) {
      const sortedMembers = sortCloseMembers(team.members);
      const rows: CloseConfirmRow[] = [
        ...sortedMembers.map((member) => ({
          id: member.tabId,
          name: member.title,
          kind: closeMemberKindLabel(member),
          dataKind: closeMemberKindCode(member),
          icon: "agent" as const,
          providerId: member.agentType,
        })),
        ...team.crons.map((cron, index) => ({
          id: `${team.id}-job-${index}-${cron}`,
          name: cron,
          kind: "Job",
          icon: "job" as const,
        })),
        ...team.blueprints.map((blueprint, index) => ({
          id: `${team.id}-blueprint-${index}-${blueprint}`,
          name: blueprint,
          kind: "Blueprint",
          icon: "blueprint" as const,
        })),
        ...team.lanes.map((lane, index) => ({
          id: `${team.id}-lane-${index}-${lane}`,
          name: lane,
          kind: "Lane",
          icon: "lane" as const,
        })),
      ];
      if (rows.length === 0) continue;
      if (team.lanes.length > 0) lastLaneGroupIndex = groups.length;
      groups.push({
        id: `team-${team.id}`,
        header: team.name,
        summary: summarizeTeamResources({
          agents: sortedMembers.length,
          jobs: team.crons.length,
          blueprints: team.blueprints.length,
          lanes: team.lanes.length,
        }),
        rows,
        testId: `close-group-team-${team.id}`,
        count: rows.length,
      });
    }
    if (lastLaneGroupIndex >= 0) {
      groups[lastLaneGroupIndex] = { ...groups[lastLaneGroupIndex], caption: t(LANES_CAPTION) };
    }
    if (standaloneAgents.length > 0) {
      groups.push({
        id: "other-agents",
        header: t("Other agents"),
        summary: String(standaloneAgents.length),
        rows: standaloneAgents.map(standaloneAgentRow),
        testId: "close-group-other-agents",
        count: standaloneAgents.length,
      });
    }
    if (crons.length > 0) {
      groups.push({
        id: "jobs",
        header: t("Jobs"),
        summary: String(crons.length),
        rows: crons.map((cron, index) => ({
          id: `job-${index}-${cron}`,
          name: cron,
          icon: "job",
        })),
        testId: "close-group-jobs",
        count: crons.length,
      });
    }
    if (blueprints.length > 0) {
      groups.push({
        id: "blueprints",
        header: t("Blueprints"),
        summary: String(blueprints.length),
        rows: blueprints.map((blueprint, index) => ({
          id: `blueprint-${index}-${blueprint}`,
          name: blueprint,
          icon: "blueprint",
        })),
        testId: "close-group-blueprints",
        count: blueprints.length,
      });
    }
  }

  return (
    <CloseConfirmDialog
      title={t("Close {workspaceName}?", { workspaceName })}
      subtitleKind="Workspace"
      machineName={machineName}
      machineKind={machineKind}
      consequence={workspaceConsequence(tabCount, hasAgents)}
      warnings={[...guests.map(guest => guest.count === 1
        ? t("1 agent moves back to {team}.", { team: guest.name })
        : t("{count} agents move back to {team}.", { count: guest.count, team: guest.name })), ...warnings]}
      warningsAriaLabel="Workspace close warnings"
      groups={groups}
      confirmLabel="Close workspace"
      ariaLabel={machineName ? t("Close {name} on {machine}", { name: workspaceName, machine: machineName }) : t("Close {name}", { name: workspaceName })}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}
