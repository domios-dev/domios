import { activityCommand } from "@codeterm/plugin-sdk";
import type { ChatMsg, JsonValue } from "@codeterm/plugin-sdk";
import { unwrapShellLauncher } from "../../../packages/chat-core/src/shellComposition";
import { accessLines } from "./runtimeApprovals";
import { oneLine, readable } from "./plainText";
import { list, object, text } from "./runtimeProtocol";

export const AUTO_REVIEW = "item/autoApprovalReview/completed";
export const AUTO_WARNING = "guardianWarning";

const COMMAND_LIMIT = 2000;
/** The approval names the exact action, so it is sent whole or not offered. */
const APPROVAL_LIMIT = 32 * 1024;

type Row = ChatMsg;

function snake(value: string): string {
  return value.replace(/[A-Z]/g,letter => `_${letter.toLowerCase()}`);
}

function shown(action: Record<string,unknown>): {subject: string; folder?: string} {
  const folder = oneLine(action.cwd,1024) || undefined;
  switch (action.type) {
    case "command": return {subject:readable(unwrapShellLauncher(text(action.command) ?? "").command,COMMAND_LIMIT),folder};
    case "execve": return {subject:readable(activityCommand({toolInput:{command:list(action.argv).map(String)}}) || action.program,COMMAND_LIMIT),folder};
    case "writeStdin": return {subject:`Send input to a running command: ${oneLine(action.stdin)}`,folder};
    case "applyPatch": return {subject:`Change these files:\n${list(action.files).slice(0,20).map(file => `• ${oneLine(file,1024)}`).join("\n")}${list(action.files).length > 20 ? `\n• and ${list(action.files).length - 20} more` : ""}`};
    case "networkAccess": return {subject:`Connect to ${oneLine(action.host) || oneLine(action.target)}`};
    case "mcpToolCall": return {subject:`Use ${oneLine(action.toolTitle) || oneLine(action.toolName)} from ${oneLine(action.connectorName) || oneLine(action.server)}`};
    case "requestPermissions": return {subject:["Get more access:",...accessLines(action.permissions).map(line => `• ${line}`)].join("\n")};
    default: return {subject:"Codex did not say what it tried to do."};
  }
}

/** Codex takes its own event back in core spelling; kinds whose core form differs in more than spelling are not offered. */
function coreAction(action: Record<string,unknown>): Record<string,JsonValue> | undefined {
  const fields: Record<string,string[]> = {
    command:["command","cwd"],execve:["program","argv","cwd"],applyPatch:["cwd","files"],
    networkAccess:["target","host","port"],mcpToolCall:["server","toolName","connectorId","connectorName","toolTitle"],
  };
  const type = text(action.type);
  const names = type ? fields[type] : undefined;
  if (!type || !names) return undefined;
  return {type:snake(type),...Object.fromEntries(names.map(name => [snake(name),(action[name] ?? null) as JsonValue])),
    ...(text(action.source) ? {source:snake(text(action.source)!)} : {}),...(text(action.protocol) ? {protocol:snake(text(action.protocol)!)} : {})};
}

function approval(params: Record<string,unknown>): JsonValue | undefined {
  const review = object(params.review);
  const action = coreAction(object(params.action));
  const threadId = text(params.threadId), id = text(params.reviewId);
  if (!action || !threadId || !id) return undefined;
  const value = {threadId,event:{
    id,target_item_id:text(params.targetItemId) ?? null,turn_id:text(params.turnId) ?? "",
    started_at_ms:Number(params.startedAtMs) || 0,completed_at_ms:Number(params.completedAtMs) || 0,status:"denied",
    risk_level:text(review.riskLevel) ?? null,user_authorization:text(review.userAuthorization) ?? null,
    rationale:text(review.rationale) ?? null,decision_source:"agent",action,
  }};
  return JSON.stringify(value).length <= APPROVAL_LIMIT ? value : undefined;
}

/** A row for an action Auto mode did not allow; approved and stopped reviews need no words. */
export function autoReviewRow(params: Record<string,unknown>, seq: number): Row | undefined {
  const review = object(params.review);
  const id = text(params.reviewId);
  if (!id || review.status !== "denied" && review.status !== "timedOut") return undefined;
  const denied = review.status === "denied";
  const {subject,folder} = shown(object(params.action));
  const title = denied ? "Auto mode blocked this" : "Auto mode could not check this in time, so it did not run";
  const reason = denied ? readable(review.rationale,COMMAND_LIMIT) || "Codex gave no reason." : undefined;
  const approve = denied ? approval(params) : undefined;
  return {id:`auto-review:${id}`,seq,type:"system",systemSubtype:"action_denied",
    content:[title,subject,folder && `Folder: ${folder}`,reason && `Reason: ${reason}`].filter(Boolean).join("\n"),
    toolInput:{title,subject,...(folder ? {folder} : {}),...(reason ? {reason} : {}),...(approve ? {approval:approve} : {})} as JsonValue};
}

/** Codex repeats each single decision as a warning; only other warnings, such as a stopped turn, say something new. */
export function autoWarningRow(params: Record<string,unknown>, turnId: string | undefined, seq: number): Row | undefined {
  const message = readable(params.message,COMMAND_LIMIT);
  if (!message || /^Automatic approval review (?:approved|denied|timed out)\b/i.test(message)) return undefined;
  // The same id as the turn's error, which repeats this text when the turn stops.
  return {id:`${turnId ?? "thread"}:error`,seq,type:"system",systemSubtype:"runtime_warning",content:message};
}

export function approveDeniedParams(root: string, children: readonly {threadId: string}[], value: unknown): JsonValue | undefined {
  const approve = object(object(value).approval);
  const threadId = text(approve.threadId);
  const event = object(approve.event);
  if (!threadId || threadId !== root && !children.some(child => child.threadId === threadId)) return undefined;
  if (event.status !== "denied" || !text(event.id) || !text(object(event.action).type)) return undefined;
  return {threadId,event:event as JsonValue};
}
