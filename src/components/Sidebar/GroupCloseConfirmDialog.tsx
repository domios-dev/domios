import { CloseConfirmDialog } from "../shared/CloseConfirmDialog";
import {
  type CloseConfirmGroup,
  type CloseConfirmRow,
  closeMemberKindCode,
  closeMemberKindLabel,
  formatConjunction,
  LANES_CAPTION,
  sortCloseMembers,
} from "../shared/closeConfirmModel";
import type { OrchestrationGroupMember } from "./orchestrationGroupClose";
import { countBySection, summarizeGroupClose } from "./orchestrationSections";
import { t } from "../../i18n";

function teamConsequence(memberCount: number, loading: boolean): string {
  if (loading || memberCount === 0) return "All tabs in this Team close and their agents stop.";
  if (memberCount === 1) return "Its tab closes and its agent stops.";
  return `Its ${memberCount} tabs close and their agents stop.`;
}

function groupConsequence(memberCount: number, bySection: string): string {
  const total = memberCount + 1;
  const parts = ["the Orchestrator", ...bySection.split(", ").filter(Boolean)];
  return `This closes ${total} ${total === 1 ? "tab" : "tabs"}: ${formatConjunction(parts)}.`;
}

function memberToRow(member: OrchestrationGroupMember): CloseConfirmRow {
  return {
    id: member.tabId,
    name: member.title,
    kind: closeMemberKindLabel(member),
    dataKind: closeMemberKindCode(member),
    icon: "agent",
    providerId: member.agentType,
  };
}

export function GroupCloseConfirmDialog({
  mode = "group",
  orchestratorTitle,
  orchestratorAgentType,
  machineName,
  machineKind,
  members,
  crons = [],
  blueprints = [],
  lanes = [],
  loading = false,
  error,
  onRetry,
  onConfirm,
  onCancel,
}: {
  mode?: "group" | "team";
  orchestratorTitle: string;
  orchestratorAgentType?: string | null;
  machineName?: string;
  machineKind?: string | null;
  members: OrchestrationGroupMember[];
  crons?: readonly string[];
  blueprints?: readonly string[];
  lanes?: readonly string[];
  loading?: boolean;
  error?: string;
  onRetry?: () => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const isTeam = mode === "team";
  const sortedMembers = sortCloseMembers(members);
  const memberRows = sortedMembers.map(memberToRow);
  const bySection = summarizeGroupClose(countBySection(members));

  const groups: CloseConfirmGroup[] = [];
  if (!isTeam) {
    const allRows: CloseConfirmRow[] = [
      { id: "orchestrator", name: orchestratorTitle, kind: t("Orchestrator"), dataKind: "Orchestrator", icon: "agent", providerId: orchestratorAgentType },
      ...memberRows,
    ];
    groups.push({ id: "agents", rows: allRows, testId: "close-group-agents", count: allRows.length });
  } else if (loading || error !== undefined) {
    if (memberRows.length > 0) {
      groups.push({ id: "agents", rows: memberRows, testId: "close-group-agents", count: memberRows.length });
    }
  } else {
    const hasResources = crons.length > 0 || blueprints.length > 0 || lanes.length > 0;
    const isSmall = !hasResources && memberRows.length <= 2;
    if (memberRows.length > 0) {
      groups.push({
        id: "agents",
        header: isSmall ? undefined : "Agents",
        summary: isSmall ? undefined : String(memberRows.length),
        rows: memberRows,
        testId: "close-group-agents",
        count: memberRows.length,
      });
    }
    if (crons.length > 0) {
      groups.push({
        id: "jobs",
        header: t("Jobs"),
        summary: String(crons.length),
        rows: crons.map((cron, index) => ({ id: `job-${index}-${cron}`, name: cron, icon: "job" })),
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
    if (lanes.length > 0) {
      groups.push({
        id: "lanes",
        header: t("Lanes"),
        summary: String(lanes.length),
        rows: lanes.map((lane, index) => ({ id: `lane-${index}-${lane}`, name: lane, icon: "lane" })),
        testId: "close-group-lanes",
        count: lanes.length,
        caption: t(LANES_CAPTION),
      });
    }
  }

  return (
    <CloseConfirmDialog
      title={isTeam ? t("Close {orchestratorTitle}?", { orchestratorTitle }) : t("Close {orchestratorTitle}'s group?", { orchestratorTitle })}
      subtitleKind={isTeam ? "Team" : "Orchestration group"}
      machineName={machineName}
      machineKind={machineKind}
      consequence={isTeam ? teamConsequence(members.length, loading) : groupConsequence(members.length, bySection)}
      consequenceTestId="group-close-summary"
      groups={groups}
      loadingLabel={isTeam && loading ? t("Checking jobs and lanes…") : undefined}
      error={isTeam ? error : undefined}
      errorSummary={t("Couldn't check this Team's jobs and lanes.")}
      onRetry={onRetry}
      confirmLabel={isTeam ? t("Close Team") : t("Close group")}
      confirmDisabled={loading || error !== undefined}
      ariaLabel={
        isTeam
          ? machineName
            ? t("Close {orchestratorTitle} on {machineName}", { orchestratorTitle, machineName })
            : t("Close Team")
          : t("Close orchestration group")
      }
      testId="group-close-confirm"
      confirmTestId="group-close-confirm-button"
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}
