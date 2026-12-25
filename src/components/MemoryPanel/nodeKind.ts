import type { MemNode, NodeKind } from "./types";
import { msg, t } from "../../i18n";

export function deriveNodeKind(_node: MemNode): NodeKind {
  return "basic";
}

export function parseFirstImage(body: string): { alt: string; url: string } | null {
  const m = body.match(/!\[([^\]]*)\]\(([^)]+)\)/);
  if (!m) return null;
  return { alt: m[1], url: m[2] };
}

export const KIND_COLORS: Record<string, string> = {
  skill: "#6c8cc7",
  fact: "#6aa88a",
  note: "#8a8e96",
  learning: "#c2a572",
  rule: "#c87c7c",
  preference: "#a084b8",
  conversation: "#6fa9a6",
  script: "#c49070",
  peer: "#b87fa4",
  daily: "#78a7b8",
  summary: "#8a8ec4",
};

export const MEMORY_KIND_LABELS: Record<string, string> = {
  skill: msg("Skill"),
  fact: msg("Fact"),
  note: msg("Note"),
  learning: msg("Learning"),
  rule: msg("Rule"),
  preference: msg("Preference"),
  conversation: msg("Conversation"),
  peer: msg("Peer"),
  script: msg("Script"),
  daily: msg("Daily"),
  summary: msg("Summary"),
};

export function memoryKindLabel(kind: string): string {
  const known = MEMORY_KIND_LABELS[kind];
  return known ? t(known) : kind;
}

export function colorForKind(kind: string): string {
  return KIND_COLORS[kind] ?? "#8a8e96";
}
