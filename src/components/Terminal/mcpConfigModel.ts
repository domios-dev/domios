import type {
  McpChange,
  McpConfigResult,
  McpEntry,
  McpScope,
} from "../../../plugins/provider-shared/mcpConfig";
import type { McpServerEntry } from "./mcpModel";
import { t } from "../../i18n";

export type { McpChange, McpConfigResult, McpEntry, McpScope };
export type McpConfigList = Extract<McpConfigResult, { op: "list" }>;
export type McpConfigPlan = Extract<McpConfigResult, { op: "plan" }>;
export type McpConfigCheck = Extract<McpConfigResult, { op: "check" }>;
export type McpConfigConfirm = Extract<McpConfigResult, { op: "confirm" }>;

export interface McpRow {
  name: string;
  live?: McpServerEntry;
  /** The settings entry the harness uses for this name. */
  entry?: McpEntry;
}

const PRECEDENCE: McpScope[] = ["local", "project", "user"];

/** Live servers first, in their own order, then the ones only the settings files know. */
export function mcpRows(live: readonly McpServerEntry[], saved: readonly McpEntry[]): McpRow[] {
  const byName = new Map<string, McpEntry>();
  for (const scope of PRECEDENCE) {
    for (const entry of saved) {
      if (entry.scope === scope && !byName.has(entry.name)) byName.set(entry.name, entry);
    }
  }
  const rows: McpRow[] = live.map((server) => ({ name: server.name, live: server, entry: byName.get(server.name) }));
  for (const server of live) byName.delete(server.name);
  return [...rows, ...[...byName.values()].map((entry) => ({ name: entry.name, entry }))];
}

export function mcpCommandLine(entry: McpEntry): string {
  if (entry.url) return entry.url;
  return [entry.command ?? "", ...entry.args]
    .map((part) => /[\s"]/.test(part) ? JSON.stringify(part) : part)
    .join(" ");
}

export interface McpFormValue {
  name: string;
  value: string;
  /** The file already holds a value, which stays when nothing is typed. */
  saved: boolean;
}

export interface McpForm {
  create: boolean;
  name: string;
  scope: McpScope;
  kind: "command" | "address";
  command: string;
  args: string;
  url: string;
  values: McpFormValue[];
}

export function mcpNewForm(scope: McpScope): McpForm {
  return { create: true, name: "", scope, kind: "command", command: "", args: "", url: "", values: [] };
}

export function mcpEditForm(entry: McpEntry): McpForm {
  const address = entry.transport === "http";
  return {
    create: false,
    name: entry.name,
    scope: entry.scope,
    kind: address ? "address" : "command",
    command: entry.command ?? "",
    args: entry.args.join("\n"),
    url: entry.url ?? "",
    values: [
      ...(address ? entry.headers : entry.env).map((name) => ({ name, value: "", saved: true })),
      ...(address ? [] : entry.envFrom).map((name) => ({ name, value: "", saved: false })),
    ],
  };
}

export function mcpFormChange(form: McpForm): McpChange {
  const values = form.values
    .filter((item) => item.name.trim())
    .map((item) => ({ name: item.name.trim(), value: item.saved && !item.value ? null : item.value }));
  const base = { kind: "put" as const, scope: form.scope, name: form.name.trim(), create: form.create };
  return form.kind === "address"
    ? { ...base, url: form.url.trim(), headers: values }
    : { ...base, command: form.command.trim(), args: form.args.split("\n").map((line) => line.trim()).filter(Boolean), env: values };
}

export function mcpScopeLabel(scope: McpScope): string {
  if (scope === "user") return t("All projects");
  return scope === "project" ? t("This project, shared") : t("This project, only me");
}
