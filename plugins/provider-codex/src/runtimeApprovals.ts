import { activityCommand } from "@codeterm/plugin-sdk";
import type { ChatMsg, JsonValue, PendingPrompt } from "@codeterm/plugin-sdk";
import { unwrapShellLauncher } from "../../../packages/chat-core/src/shellComposition";
import { canonicalJson } from "./canonicalJson";
import { oneLine, readable } from "./plainText";
import { list, object, text } from "./runtimeProtocol";

type Options = PendingPrompt["options"];
type Approval = Pick<PendingPrompt,"question"> & {options: Options};
export type EditedFiles = Pick<ChatMsg,"fileDiffs"|"toolSummary">;

const COMMAND_LIMIT = 8000;

function lines(...parts: (string | undefined | false)[]): string {
  return parts.filter(Boolean).join("\n");
}

function labelled(name: string, value: unknown): string | undefined {
  const shown = readable(value);
  return shown ? `${name}: ${shown}` : undefined;
}

function specialPlace(value: Record<string,unknown>): string {
  const below = text(value.subpath) ? ` (${value.subpath})` : "";
  switch (value.kind) {
    case "root": return "the whole computer";
    case "minimal": return "basic system files";
    case "project_roots": return `the project folder${below}`;
    case "tmpdir": case "slash_tmp": return "the temporary folder";
    default: return `${text(value.path) ?? "a location Codex did not name"}${below}`;
  }
}

function place(raw: unknown): string {
  const path = object(raw);
  if (path.type === "glob_pattern") return `files matching ${oneLine(path.pattern)}`;
  return path.type === "special" ? specialPlace(object(path.value)) : oneLine(path.path,1024);
}

/** Every access a permission profile grants, one plain line each. */
export function accessLines(raw: unknown): string[] {
  const profile = object(raw);
  const files = object(profile.fileSystem);
  const entries = list(files.entries).map(object);
  const asked = entries.length ? entries.map(entry => ({access:entry.access,where:place(entry.path)})) : [
    ...list(files.read).map(path => ({access:"read",where:oneLine(path,1024)})),
    ...list(files.write).map(path => ({access:"write",where:oneLine(path,1024)})),
  ];
  const verbs: Record<string,string> = {read:"Read",write:"Read and change",deny:"No access to"};
  return [
    ...(object(profile.network).enabled === true ? ["Use the internet"] : []),
    ...asked.filter(entry => entry.where).map(entry => `${verbs[String(entry.access)] ?? "Use"} ${entry.where}`),
  ];
}

function quoted(value: string): string {
  return value.length > 32 ? `${value.slice(0,31)}…` : value;
}

/** A rule spanning several lines cannot be read before it is accepted, so it is not offered. */
function rulePrefix(decision: Record<string,unknown>): string | undefined {
  const prefix = list(object(decision.acceptWithExecpolicyAmendment).execpolicy_amendment).map(String);
  if (!prefix.length || prefix.some(part => /[\r\n]/.test(part))) return undefined;
  return activityCommand({toolInput:{command:prefix}}) || prefix.join(" ");
}

function commandChoices(data: Record<string,unknown>, sessionScope: string): {options: Options; notes: string[]} {
  const offered = list(data.availableDecisions);
  const decisions = offered.length ? [...offered] : ["accept","acceptForSession","decline","cancel"];
  if (!decisions.includes("decline")) decisions.push("decline");
  const fixed: Record<string,string> = {accept:"Allow once",acceptForSession:"Allow for this session",decline:"Decline",cancel:"Decline and stop"};
  const notes: string[] = [];
  const options = decisions.flatMap(decision => {
    if (typeof decision === "string") {
      if (decision === "acceptForSession") notes.push(`"Allow for this session" covers ${sessionScope}.`);
      return fixed[decision] ? [{label:fixed[decision],value:decision}] : [];
    }
    const value = canonicalJson(decision);
    const prefix = rulePrefix(object(decision));
    if (prefix) {
      const label = `Always allow ${quoted(prefix)}`;
      notes.push(`"${label}" also covers later sessions and every command that starts with: ${prefix}`);
      return [{label,value}];
    }
    const rule = object(object(object(decision).applyNetworkPolicyAmendment).network_policy_amendment);
    const host = oneLine(rule.host);
    if (!host || rule.action !== "allow" && rule.action !== "deny") return [];
    const label = `Always ${rule.action === "allow" ? "allow" : "block"} ${quoted(host)}`;
    notes.push(`"${label}" also covers later sessions${label.endsWith("…") ? `: ${host}` : ""}.`);
    return [{label,value}];
  });
  return {options,notes};
}

function commandApproval(data: Record<string,unknown>): Approval {
  const network = object(data.networkApprovalContext);
  const host = oneLine(network.host);
  const typed = data.kind === "writeStdin";
  const access = accessLines(data.additionalPermissions);
  const command = readable(unwrapShellLauncher(text(data.command) ?? "").command,COMMAND_LIMIT);
  const {options,notes} = commandChoices(data,host ? `${host}` : access.length ? "this command and the access listed here" : typed ? "this input" : "this exact command");
  return {options,question:lines(
    host ? `Allow internet access to ${host}?` : typed ? "Send this input to a running command?" : "Run this command?",
    host && command ? `Command: ${command}` : command,
    labelled("Folder",data.cwd),
    labelled("Reason",data.reason),
    ...(access.length ? ["It also gets this access:",...access.map(line => `• ${line}`)] : []),
    ...notes.map(note => `Note: ${note}`),
  )};
}

function fileApproval(data: Record<string,unknown>, edited?: EditedFiles): Approval {
  const {options,notes} = commandChoices(data,"these files");
  const root = oneLine(data.grantRoot,1024);
  const files = (edited?.toolSummary ?? "").split("\n").filter(path => path && path !== "File change");
  const shown = list(edited?.fileDiffs).length > 0;
  return {options,question:lines(
    "Change these files?",
    ...(shown ? [] : files.map(path => `• ${path}`)),
    labelled("Reason",data.reason),
    !shown && (files.length ? "Note: The change is too long to show here. Open it in the chat above." : "Note: Codex did not say which files it will change."),
    root && `Note: Codex can then change anything in ${root} for the rest of this session.`,
    ...notes.map(note => `Note: ${note}`),
  )};
}

function accessApproval(data: Record<string,unknown>): Approval {
  const access = accessLines(data.permissions);
  return {
    question:lines(
      "Give Codex more access?",
      ...(access.length ? access.map(line => `• ${line}`) : ["Note: Codex did not say what access it needs."]),
      labelled("Folder",data.cwd),
      labelled("Reason",data.reason),
    ),
    options:[{label:"Allow for this turn",value:"turn"},{label:"Allow for this session",value:"session"},{label:"Decline",value:"deny"}],
  };
}

export function approvalPrompt(method: string, params: unknown, edited?: EditedFiles): Approval | undefined {
  const data = object(params);
  switch (method) {
    case "item/commandExecution/requestApproval": return commandApproval(data);
    case "item/fileChange/requestApproval": return fileApproval(data,edited);
    case "item/permissions/requestApproval": return accessApproval(data);
    default: return undefined;
  }
}

export function approvalAnswer(method: string, params: unknown, value: string): JsonValue {
  if (method !== "item/permissions/requestApproval") return {decision:value.startsWith("{") ? JSON.parse(value) as JsonValue : value};
  const granted = value === "turn" || value === "session";
  return {permissions:granted ? (object(params).permissions ?? {}) as JsonValue : {},scope:value === "session" ? "session" : "turn"};
}

const CHILD_EDITS = 4;
const CHILD_EDIT_BYTES = 8 * 1024;

/** A sub-agent's edits have no chat row of their own, so the diff waits here for its approval. */
export function rememberChildEdit(edits: Record<string,EditedFiles> | undefined, id: string, row: EditedFiles): Record<string,EditedFiles> {
  const kept = JSON.stringify(row.fileDiffs ?? []).length <= CHILD_EDIT_BYTES
    ? {fileDiffs:row.fileDiffs,toolSummary:row.toolSummary} : {toolSummary:oneLine(row.toolSummary,CHILD_EDIT_BYTES)};
  return Object.fromEntries([...Object.entries(edits ?? {}).filter(([key]) => key !== id),[id,kept]].slice(-CHILD_EDITS));
}
