import { builtinRoleCanonicalLabel, roleDisplayLabel, roleKind } from "../../lib/roleKind";
import { t, tp, msg } from "../../i18n";

export type CloseConfirmTargetKind = "Workspace" | "Team" | "Orchestration group" | "Tab";
export type CloseConfirmRowIcon = "agent" | "job" | "blueprint" | "lane";

export interface CloseConfirmRow {
  id: string;
  name: string;
  kind?: string;
  /** Language-neutral kind written to `data-kind` so selectors stay stable across locales. */
  dataKind?: string;
  icon: CloseConfirmRowIcon;
  providerId?: string | null;
}

export interface CloseConfirmGroup {
  id: string;
  header?: string;
  summary?: string;
  rows: readonly CloseConfirmRow[];
  testId?: string;
  count?: number;
  caption?: string;
}

export interface CloseMemberLike {
  tabId: string;
  title: string;
  role: string | null;
  roleProfile: string | null;
  agentType?: string | null;
}

export const LANES_CAPTION = msg("Clean lanes are removed. Lanes with unmerged work are kept.");
export const MAX_VISIBLE_CLOSE_ROWS = 5;

export function closeMemberKindCode(member: Pick<CloseMemberLike, "role" | "roleProfile">): string {
  const profile = member.roleProfile?.trim() || null;
  if (profile) {
    const resolved = member.role === "Worker"
      ? roleKind({ role: "Worker", role_profile: profile }) ?? profile
      : profile;
    // i18n-ignore: canonical English role code written to data-kind attribute
    return builtinRoleCanonicalLabel(resolved) ?? resolved;
  }
  const role = member.role?.trim();
  // i18n-ignore: canonical English role code written to data-kind attribute
  if (!role) return "Agent";
  // i18n-ignore: canonical English role code written to data-kind attribute
  return builtinRoleCanonicalLabel(role.toLowerCase()) ?? role;
}

export function closeMemberKindLabel(member: Pick<CloseMemberLike, "role" | "roleProfile">): string {
  const profile = member.roleProfile?.trim() || null;
  if (profile) {
    if (member.role === "Worker") {
      return roleDisplayLabel(roleKind({ role: "Worker", role_profile: profile }));
    }
    return roleDisplayLabel(profile);
  }
  const role = member.role?.trim();
  if (!role) return t("Agent");
  return roleDisplayLabel(role.toLowerCase(), role);
}

function closeMemberSortRank(member: Pick<CloseMemberLike, "role" | "roleProfile">): number {
  const profile = member.roleProfile?.trim().toLowerCase() ?? "";
  const role = member.role?.trim().toLowerCase() ?? "";
  if (profile === "orchestrator" || role === "orchestrator") return 0;
  if (profile === "planner") return 1;
  if (role === "manager") return 2;
  return 3;
}

export function sortCloseMembers<T extends Pick<CloseMemberLike, "role" | "roleProfile">>(members: readonly T[]): T[] {
  return [...members].sort((left, right) => closeMemberSortRank(left) - closeMemberSortRank(right));
}

export function summarizeTeamResources(counts: {
  agents: number;
  jobs: number;
  blueprints: number;
  lanes: number;
}): string {
  const parts: string[] = [];
  if (counts.agents > 0) parts.push(tp("{count} agent", "{count} agents", counts.agents, { count: counts.agents }));
  if (counts.jobs > 0) parts.push(tp("{count} job", "{count} jobs", counts.jobs, { count: counts.jobs }));
  if (counts.blueprints > 0) parts.push(tp("{count} Blueprint", "{count} Blueprints", counts.blueprints, { count: counts.blueprints }));
  if (counts.lanes > 0) parts.push(tp("{count} lane", "{count} lanes", counts.lanes, { count: counts.lanes }));
  return parts.join(" · ");
}

export function formatConjunction(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  if (items.length === 2) return t("{a} and {b}", { a: items[0], b: items[1] });
  return t("{head}, and {last}", { head: items.slice(0, -1).join(", "), last: items[items.length - 1] });
}

export function stripTabOwnerPrefix(owner: string): string {
  const trimmed = owner.trim();
  const stripped = trimmed.replace(/^tab(?:\s*[·:\-–—]\s*|\s+)/i, "").trim();
  return stripped || trimmed;
}

export function workspaceCloseNeedsConfirm(inventory: {
  agentTitles: readonly string[];
  teams: readonly unknown[];
  crons?: readonly string[];
  blueprints?: readonly string[];
  warnings?: readonly string[];
  remoteMemberCount?: number;
}): boolean {
  return (
    inventory.agentTitles.length > 0
    || inventory.teams.length > 0
    || (inventory.crons?.length ?? 0) > 0
    || (inventory.blueprints?.length ?? 0) > 0
    || (inventory.warnings?.length ?? 0) > 0
    || (inventory.remoteMemberCount ?? 0) > 0
  );
}
