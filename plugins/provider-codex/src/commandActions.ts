import type { ChatMsg } from "@codeterm/plugin-sdk";
import { actionTitle, baseName } from "./actionTitle";

type CommandFields = Pick<ChatMsg, "toolKind" | "toolSummary" | "toolDetail" | "toolTitle">;

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function unique(values: string[]): string[] {
  return values.filter((value, index) => value && values.indexOf(value) === index);
}

/** Codex's own parse of a command: a uniform read or search keeps its kind; anything else stays a command. */
export function parsedCommandFields(raw: unknown): CommandFields {
  if (!Array.isArray(raw) || raw.length === 0) return {};
  const actions = raw.map((entry) => entry && typeof entry === "object" && !Array.isArray(entry) ? entry as Record<string, unknown> : {});
  if (actions.every((action) => action.type === "read")) {
    const paths = unique(actions.map((action) => text(action.path) || text(action.name)));
    if (paths.length === 0) return {};
    const names = unique(actions.map((action) => text(action.name) || baseName(text(action.path))));
    const summary = paths[0] + (paths.length > 1 ? ` +${paths.length - 1}` : "");
    return { toolKind: "read", toolSummary: summary, toolDetail: paths.join("\n"),
      toolTitle: actionTitle({ tool_kind: "read", tool_summary: names[0] }) + (names.length > 1 ? ` +${names.length - 1}` : "") };
  }
  if (actions.every((action) => action.type === "search" || action.type === "listFiles")) {
    const subjects = unique(actions.map((action) => text(action.query) || text(action.path)));
    const summary = subjects.length ? subjects[0] + (subjects.length > 1 ? ` +${subjects.length - 1}` : "") : "";
    if (!summary) return { toolKind: "search" };
    return { toolKind: "search", toolSummary: summary, toolTitle: actionTitle({ tool_kind: "search", tool_summary: `Search ${summary}` }) };
  }
  return {};
}
