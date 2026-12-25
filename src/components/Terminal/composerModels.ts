import { DELIBERATE_ANSWER_SUFFIX } from "../../../packages/plugin-sdk/src/promptAnswers";
import { modelSwitchModeSupported } from "../../lib/modelSwitch";
import type { PendingPrompt } from "../../lib/types";
import { t } from "../../i18n";

/** The answer behind the button that shows this number; `all` when the rarer answers are unfolded too. An answer that must be deliberate has no number. */
export function approvalHotkey(prompt: PendingPrompt, digit: number, all: boolean): string | undefined {
  if (prompt.multi_select || prompt.sections?.length || prompt.elicitation) return undefined;
  const value = approvalActions(prompt).find((option) => option.hotkey === digit && (all || !option.rare))?.value;
  return value?.endsWith(DELIBERATE_ANSWER_SUFFIX) ? undefined : value;
}

export function rememberPrompt(history: readonly string[], text: string): string[] {
  if (!text.trim() || history[history.length - 1] === text) return [...history];
  return [...history, text].slice(-50);
}

export function swapStash(draft: string, stashed: string): { draft: string; stashed: string } {
  return { draft: stashed, stashed: draft };
}

export type ApprovalTone = "primary" | "ghost" | "danger";

export function approvalActions(prompt: PendingPrompt) {
  const known: Record<string, { label: string; rank: number; tone: ApprovalTone }> = {
    allow_once: { label: t("Allow once"), rank: 0, tone: "primary" },
    allow: { label: t("Allow"), rank: 0, tone: "primary" },
    accept: { label: t("Allow once"), rank: 0, tone: "primary" },
    once: { label: t("Allow once"), rank: 0, tone: "primary" },
    allow_always: { label: t("Always allow"), rank: 1, tone: "ghost" },
    acceptForSession: { label: t("Always allow"), rank: 1, tone: "ghost" },
    always: { label: t("Always allow"), rank: 1, tone: "ghost" },
    reject_once: { label: t("Reject"), rank: 2, tone: "danger" },
    reject: { label: t("Reject"), rank: 2, tone: "danger" },
    decline: { label: t("Decline"), rank: 2, tone: "danger" },
    reject_always: { label: t("Always reject"), rank: 3, tone: "danger" },
    turn: { label: t("Allow for this turn"), rank: 0, tone: "primary" },
    session: { label: t("Allow for this session"), rank: 1, tone: "ghost" },
    deny: { label: t("Deny"), rank: 2, tone: "danger" },
    cancel: { label: t("Cancel"), rank: 3, tone: "ghost" },
  };
  return prompt.options.map((option, index) => {
    const match = known[option.value];
    const lowerLabel = option.label.trim().toLowerCase();
    const inferredTone: ApprovalTone = match?.tone
      ?? (/reject|deny|decline|block/.test(lowerLabel) ? "danger" : index === 0 ? "primary" : "ghost");
    const inferredRank = match?.rank
      ?? (/^(allow|accept)$|allow once|approve|yes/.test(lowerLabel) ? 0 : /always allow|session/.test(lowerLabel) ? 1 : /reject|deny|decline/.test(lowerLabel) ? 2 : index + 3);
    const label = match && option.label.trim().toLowerCase() === option.value.toLowerCase()
      ? match.label
      : option.label.trim() || match?.label || option.value;
    return { ...option, label, rank: inferredRank, rare: inferredRank > 2, tone: inferredTone };
  }).sort((a, b) => a.rank - b.rank).map((option, index) => ({ ...option, hotkey: index + 1 }));
}

export function mergeRuntimePromptDetail(
  prompt: PendingPrompt | null | undefined,
  detail: import("../../lib/agentRuntimeState").AgentRuntimeState["pendingPromptDetail"],
): PendingPrompt | null {
  if (!prompt) return null;
  if (!detail || (detail.requestId && prompt.request_id && detail.requestId !== prompt.request_id)) return prompt;
  return {
    ...prompt,
    ...(detail.fileDiffs?.length ? { file_diffs: detail.fileDiffs } : {}),
    ...(detail.elicitation ? { elicitation: detail.elicitation } : {}),
  };
}

/** What a declared tool kind does, and the words by which a title already says so. */
const KIND_ACTIONS: Record<string, { action: string; said: RegExp }> = {
  read: { action: "Read a file", said: /\b(read|view|open|list)/i },
  edit: { action: "Change a file", said: /\b(edit|write|create|change|update|replace|modify|add)/i },
  delete: { action: "Delete a file", said: /\b(delete|remove)/i },
  move: { action: "Move a file", said: /\b(move|rename)/i },
  execute: { action: "Run a command", said: /\b(run|execute)\b/i },
};

/** A tool call reads as what it does and the full path; undefined when the question declares no single known kind. */
function toolCallText(question: string): { title: string; detail: string } | undefined {
  const lines = question.split(/\r?\n/).filter((line) => !/^Writes\s+.+\(\+\d+\/-\d+\s+lines\)$/.test(line));
  const declared = lines.filter((line) => line.startsWith("Kind: "));
  const kind = declared.length === 1 ? KIND_ACTIONS[declared[0].slice(6).trim()] : undefined;
  const title = lines[0]?.trim();
  if (!kind || !title || lines[0] === declared[0]) return undefined;
  const rest = lines.slice(1).filter((line) => line !== declared[0] && line !== "Allow this tool call?");
  const fileName = title.split(/[\\/]/).pop() ?? title;
  const namesPathOnly = /^file\s/i.test(title) && rest.some((line) => line.startsWith("Path: ") && line.endsWith(fileName));
  const says = !namesPathOnly && kind.said.test(title);
  const detail = rest.map((line) => line.replace(/^Path: /, ""));
  return {
    title: says ? title : kind.action,
    detail: (says || namesPathOnly ? detail : [title, ...detail]).join("\n").trim(),
  };
}

export function permissionHeaderTitle(prompt: PendingPrompt): string {
  const call = toolCallText(prompt.question);
  if (call) return call.title;
  const lines = prompt.question
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => Boolean(line) && !/^Writes\s+.+\(\+\d+\/-\d+\s+lines\)$/.test(line) && !/^(Kind|Path|Diff):/i.test(line) && line !== "Allow this tool call?");
  const first = lines[0] ?? "";
  if (!first || /^request_permission$/i.test(first)) {
    return prompt.file_diffs?.length ? t("Apply file edit") : t("Permission requested");
  }
  return first;
}

/** The question under its title; next to a diff only the reason and notes remain, since the diff shows the rest. */
export function permissionDetail(prompt: PendingPrompt): string {
  const lines = prompt.question.split(/\r?\n/);
  if (prompt.file_diffs?.length) return lines.filter((line) => /^(Reason|Note): /.test(line)).join("\n");
  const call = toolCallText(prompt.question);
  if (call) return call.detail;
  const rest = lines[0]?.trim() === permissionHeaderTitle(prompt) ? lines.slice(1) : lines;
  return rest.join("\n").trim();
}

export interface RecallPosition { index: number; draft: string }
export function recallPrompt(history: readonly string[], position: RecallPosition | null, draft: string, direction: -1 | 1) {
  const current = position ?? { index: history.length, draft };
  const index = Math.max(0, Math.min(history.length, current.index + direction));
  return { position: { ...current, index }, text: history[index] ?? current.draft };
}

export function createApprovalLatch() {
  let answered = false;
  return { claim() { if (answered) return false; answered = true; return true; } };
}

export function composerPickerState(modelSwitch: string | undefined, permissionBypass: boolean | undefined) {
  return { modelEnabled: modelSwitchModeSupported(modelSwitch), fastEnabled: false,
    runtimeMode: permissionBypass ? "launch_flag" as const : "unavailable" as const };
}
