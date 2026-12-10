import type { ChatBlockStatus } from "./ChatBlockFrame";
import type { AgentBlockInfo } from "./agentBlockModel";
import type { EntityKind } from "../codeterm/entityMarkers";

/** `open` has no status worth a badge, such as a workspace that simply exists. */
export type EntityLifeState = "forming" | "active" | "closing" | "archived" | "running" | "saved" | "open";
export type EntityOpenTarget = "entity" | "board";

/** One agent on a Team, as the agent card sees it, plus the provider id its avatar draws from. */
export interface EntityMember extends AgentBlockInfo {
  providerId: string | null;
}

export interface EntityFact { label: string; value: string }

/** Facts the host resolved for one created thing; the card derives everything it shows from these. */
export interface EntityCardInfo {
  title: string;
  goal: string | null;
  state: EntityLifeState;
  facts: readonly EntityFact[];
  progress: { label: string; done: number; total: number } | null;
  members: readonly EntityMember[];
  /** Whether the thing has a board view to open. */
  board: boolean;
  /** The paired machine it lives on; absent for this machine. */
  machine?: string;
}

export type EntityCardState =
  | { kind: "loading" }
  /** `closed` names what this machine knows was closed; without it the id is unknown here. */
  | { kind: "missing"; reason?: string; closed?: string }
  | { kind: "unavailable"; reason: string }
  | { kind: "ready"; info: EntityCardInfo };

export const ENTITY_LABEL: Record<EntityKind, string> = {
  team: "Team",
  plan: "Plan",
  workspace: "Workspace",
  app: "App",
};

const STATE_STATUS: Record<EntityLifeState, ChatBlockStatus | undefined> = {
  forming: { label: "Starting", tone: "muted" },
  active: { label: "Active", tone: "ok" },
  closing: { label: "Closing", tone: "warn" },
  archived: { label: "Archived", tone: "muted" },
  running: { label: "Running", tone: "ok" },
  saved: { label: "Not running", tone: "muted" },
  open: undefined,
};

export function entityStatus(state: EntityLifeState): ChatBlockStatus | undefined {
  return STATE_STATUS[state];
}

/** Quiet styling for things that no longer do work. */
export function entityMuted(state: EntityLifeState): boolean {
  return state === "archived" || state === "closing" || state === "saved";
}

export interface EntityActionSpec { id: EntityOpenTarget; label: string; primary: boolean }

export function entityActions(kind: EntityKind, info: EntityCardInfo): EntityActionSpec[] {
  const actions: EntityActionSpec[] = [{ id: "entity", label: `Open ${ENTITY_LABEL[kind].toLowerCase()}`, primary: true }];
  if (info.board) actions.push({ id: "board", label: "Open board", primary: false });
  return actions;
}

/** "4 agents · 2 working" for a Team; null when it has no agents yet. */
export function membersSummary(members: readonly AgentBlockInfo[]): string | null {
  if (!members.length) return null;
  const working = members.filter((member) => member.state === "working").length;
  const waiting = members.filter((member) => member.state === "waiting").length;
  return [
    `${members.length} ${members.length === 1 ? "agent" : "agents"}`,
    working ? `${working} working` : null,
    waiting ? `${waiting} waiting for you` : null,
  ].filter(Boolean).join(" · ");
}

/** Shown members stay a short roster; the rest collapse into a count. */
export const ENTITY_MEMBER_LIMIT = 4;

export function visibleMembers<T>(members: readonly T[], limit = ENTITY_MEMBER_LIMIT): { shown: readonly T[]; hidden: number } {
  return members.length <= limit ? { shown: members, hidden: 0 } : { shown: members.slice(0, limit - 1), hidden: members.length - limit + 1 };
}

export function progressRatio(progress: EntityCardInfo["progress"]): number {
  if (!progress || progress.total <= 0) return 0;
  return Math.min(1, Math.max(0, progress.done / progress.total));
}

/** The raw id stays out of the copy; the note's tooltip carries it. */
export function entityMissingText(kind: EntityKind, machine?: string): string {
  if (kind === "app") return machine ? `This app isn't installed on ${machine}.` : "This app isn't installed here.";
  return `This ${kind} isn't on ${machine ?? "this machine"}.`;
}

/** The progress label, unless it only repeats the card title. */
export function progressLabel(progress: NonNullable<EntityCardInfo["progress"]>, title: string): string {
  return progress.label === title ? "Tasks" : progress.label;
}

/** Facts worth a row: a blank value or a "None yet" placeholder says nothing. */
export function visibleFacts(facts: readonly EntityFact[]): EntityFact[] {
  return facts.filter((fact) => fact.value.trim() !== "" && fact.value !== "None yet");
}

/** Meta row: the Team roster count and the paired machine. The kind word is never repeated; empty means no row. */
export function entitySummary(members: readonly AgentBlockInfo[], machine: string | undefined): string {
  return [membersSummary(members), machine && `on ${machine}`].filter(Boolean).join(" · ");
}
