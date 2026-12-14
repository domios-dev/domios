import type { ChatMsg } from "@codeterm/plugin-sdk";
import { list, object, text } from "./runtimeProtocol";
import { oneLine } from "./plainText";

type Row = ChatMsg & {id:string};

const HOOK_MOMENTS: Record<string,string> = {
  preModelRequest:"before a model request",postModelRequest:"after a model request",preToolUse:"before a tool ran",
  permissionRequest:"when Codex asked for permission",postToolUse:"after a tool ran",preCompact:"before the chat was compacted",
  postCompact:"after the chat was compacted",sessionStart:"when the session started",sessionEnd:"when the session ended",
  userPromptSubmit:"when you sent a message",subagentStart:"when a helper agent started",subagentStop:"when a helper agent finished",
  stop:"when Codex finished",interrupt:"when Codex was stopped",
};

function warning(id: string, seq: number, content: string): Row {
  return {id,seq,type:"system",systemSubtype:"runtime_warning",content};
}

/** Words for a settings or rules file Codex could not read; its routine notes about settings stay silent. */
export function configWarningWords(params: Record<string,unknown>): string | undefined {
  const summary = oneLine(params.summary);
  const path = oneLine(params.path,400);
  const settings = /^invalid configuration/i.test(summary);
  const rules = /^error parsing rules/i.test(summary);
  if (!settings && !rules) return undefined;
  const line = object(object(params.range).start).line;
  const where = path ? `${path}${typeof line === "number" ? `, line ${line}` : ""}` : "";
  const details = oneLine(params.details,300);
  const effect = settings ? "Codex could not read its settings, so it is using the default ones." : "Codex could not read a rules file, so your own rules are not applied.";
  return [effect,`Fix ${where || (settings ? "the Codex config.toml" : "the rules file")} and restart this agent.`,details && `Codex says: ${details}`].filter(Boolean).join(" ");
}

export function configWarningRow(words: string, turnId: string, index: number, seq: number): Row {
  return warning(`${turnId}:config-warning:${index}`,seq,words);
}

/** A hook that broke, or that ended the work; a hook that only refused one tool is already told by that tool's row. */
export function hookWarningRow(params: Record<string,unknown>, seq: number): Row | undefined {
  const run = object(params.run);
  const id = text(run.id);
  const refusedMessage = run.status === "blocked" && run.eventName === "userPromptSubmit";
  if (!id || run.status !== "failed" && run.status !== "stopped" && !refusedMessage) return undefined;
  const moment = HOOK_MOMENTS[String(run.eventName)];
  const said = list(run.entries).map(object).filter(entry => entry.kind !== "context" && entry.kind !== "warning")
    .map(entry => oneLine(entry.text,300)).find(Boolean) || oneLine(run.statusMessage,300);
  const what = run.status === "failed" ? `A hook failed${moment ? ` ${moment}` : ""}.`
    : refusedMessage ? "A hook refused your message, so Codex did not get it." : `A hook stopped Codex${moment ? ` ${moment}` : ""}.`;
  const source = oneLine(run.sourcePath,400);
  return warning(`codex-hook:${text(params.turnId) ?? "session"}:${id}`,seq,
    [what,source && `You can change it in ${source}.`,said && `It says: ${said}`].filter(Boolean).join(" "));
}

/** One line per turn: signing in again, then signed in. A failed sign-in has its own error. */
export function signInRow(method: string, params: Record<string,unknown>, turnId: string | undefined, seq: number): Row {
  const provider = oneLine(params.provider,80) || "the model provider";
  return warning(`${turnId ?? "thread"}:sign-in-recovery`,seq,method === SIGN_IN_STARTED
    ? `Your sign-in to ${provider} has expired. Codex is signing in again; if a browser window opens, finish there.`
    : `Signed in to ${provider} again. Codex is continuing.`);
}

export const SIGN_IN_STARTED = "modelProvider/authRecoveryStarted";
export const SIGN_IN_COMPLETED = "modelProvider/authRecoveryCompleted";
