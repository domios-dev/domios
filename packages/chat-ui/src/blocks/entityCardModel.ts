import { msg, t, tp } from "@codeterm/chat-core";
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
  /** Raw English title for outbound askAbout prompts when `title` fell back to a translated generic noun. */
  askTitle?: string;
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
  team: msg("Team"),
  plan: msg("Plan"),
  workspace: msg("Workspace"),
  app: msg("App"),
};

const STATE_STATUS: Record<EntityLifeState, ChatBlockStatus | undefined> = {
  forming: { label: msg("Starting"), tone: "muted" },
  active: { label: msg("Active"), tone: "ok" },
  closing: { label: msg("Closing"), tone: "warn" },
  archived: { label: msg("Archived"), tone: "muted" },
  running: { label: msg("Running"), tone: "ok" },
  saved: { label: msg("Not running"), tone: "muted" },
  open: undefined,
};

export function entityStatus(state: EntityLifeState): ChatBlockStatus | undefined {
  const status = STATE_STATUS[state];
  return status ? { ...status, label: t(status.label) } : undefined;
}

/** Quiet styling for things that no longer do work. */
export function entityMuted(state: EntityLifeState): boolean {
  return state === "archived" || state === "closing" || state === "saved";
}

export interface EntityActionSpec { id: EntityOpenTarget; label: string; primary: boolean }

function openEntityLabel(kind: EntityKind): string {
  switch (kind) {
    case "team": return t("Open team");
    case "plan": return t("Open plan");
    case "workspace": return t("Open workspace");
    case "app": return t("Open app");
  }
}

export function entityActions(kind: EntityKind, info: EntityCardInfo): EntityActionSpec[] {
  const actions: EntityActionSpec[] = [{ id: "entity", label: openEntityLabel(kind), primary: true }];
  if (info.board) actions.push({ id: "board", label: t("Open board"), primary: false });
  return actions;
}

/** "4 agents · 2 working" for a Team; null when it has no agents yet. */
export function membersSummary(members: readonly AgentBlockInfo[]): string | null {
  if (!members.length) return null;
  const working = members.filter((member) => member.state === "working").length;
  const waiting = members.filter((member) => member.state === "waiting").length;
  return [
    tp("{count} agent", "{count} agents", members.length, { count: members.length }),
    working ? t("{count} working", { count: working }) : null,
    waiting ? t("{count} waiting for you", { count: waiting }) : null,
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
  if (kind === "app") return machine ? t("This app isn't installed on {machine}.", { machine }) : t("This app isn't installed here.");
  if (machine) {
    switch (kind) {
      case "team": return t("This team isn't on {machine}.", { machine });
      case "plan": return t("This plan isn't on {machine}.", { machine });
      case "workspace": return t("This workspace isn't on {machine}.", { machine });
    }
  }
  switch (kind) {
    case "team": return t("This team isn't on this machine.");
    case "plan": return t("This plan isn't on this machine.");
    case "workspace": return t("This workspace isn't on this machine.");
  }
}

/** The progress label, unless it only repeats the card title. */
export function progressLabel(progress: NonNullable<EntityCardInfo["progress"]>, title: string): string {
  return progress.label === title ? t("Tasks") : progress.label;
}

/** Facts worth a row: a blank value or a "None yet" placeholder says nothing. */
export function visibleFacts(facts: readonly EntityFact[]): EntityFact[] {
  const noneYet = t("None yet");
  return facts.filter((fact) => fact.value.trim() !== "" && fact.value !== "None yet" && fact.value !== noneYet);
}

/** Meta row: the Team roster count and the paired machine. The kind word is never repeated; empty means no row. */
export function entitySummary(members: readonly AgentBlockInfo[], machine: string | undefined): string {
  return [membersSummary(members), machine && t("on {peer}", { peer: machine })].filter(Boolean).join(" · ");
}
