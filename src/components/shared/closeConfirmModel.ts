import { roleDisplayLabel, roleKind } from "../../lib/roleKind";

export type CloseConfirmTargetKind = "Workspace" | "Team" | "Orchestration group" | "Tab";
export type CloseConfirmRowIcon = "agent" | "job" | "blueprint" | "lane";

export interface CloseConfirmRow {
  id: string;
  name: string;
  kind?: string;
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

export const LANES_CAPTION = "Clean lanes are removed. Lanes with unmerged work are kept.";
export const MAX_VISIBLE_CLOSE_ROWS = 5;

export function closeMemberKindLabel(member: Pick<CloseMemberLike, "role" | "roleProfile">): string {
  const profile = member.roleProfile?.trim() || null;
  if (profile) {
    if (member.role === "Worker") {
      return roleDisplayLabel(roleKind({ role: "Worker", role_profile: profile }));
    }
    return roleDisplayLabel(profile);
  }
  const role = member.role?.trim();
  if (!role) return "Agent";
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

function pluralCount(count: number, singular: string): string {
  return `${count} ${singular}${count === 1 ? "" : "s"}`;
}

export function summarizeTeamResources(counts: {
  agents: number;
  jobs: number;
  blueprints: number;
  lanes: number;
}): string {
  const parts: string[] = [];
  if (counts.agents > 0) parts.push(pluralCount(counts.agents, "agent"));
  if (counts.jobs > 0) parts.push(pluralCount(counts.jobs, "job"));
  if (counts.blueprints > 0) parts.push(pluralCount(counts.blueprints, "Blueprint"));
  if (counts.lanes > 0) parts.push(pluralCount(counts.lanes, "lane"));
  return parts.join(" · ");
}

export function formatConjunction(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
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
