import { useRef } from "react";
import { askedQuestions, proposedPlan, type ToolEvent } from "@codeterm/chat-core";
import { scanStreamingArgs, streamingEditLine, type ArgsScan } from "./streamingArgs";

/** True while a call is actually running (not merely pending approval or queued). */
export function isLiveToolEvent(event: ToolEvent): boolean {
  return event.status === "pending" && event.message.toolStatus === "running";
}

const TAIL_LINES = 1;
const LINE_CHARS = 160;

function clipLine(line: string): string {
  return line.length > LINE_CHARS ? `${line.slice(0, LINE_CHARS - 1)}…` : line;
}

/** The last lines of the edit as it grows: removed lines, then added lines, newest at the bottom. */
export function liveEditLines(event: ToolEvent): { mark: "+" | "-"; text: string }[] {
  const lines: { mark: "+" | "-"; text: string }[] = [];
  for (const edit of event.edits ?? []) {
    for (const text of edit.old ? edit.old.split("\n") : []) lines.push({ mark: "-", text: clipLine(text) });
    for (const text of edit.new ? edit.new.split("\n") : []) lines.push({ mark: "+", text: clipLine(text) });
  }
  // Runtimes that send unified hunks (Codex patches, Rotterdom) feed the same strip from their changed lines.
  if (lines.length === 0) {
    for (const diff of event.fileDiffs ?? []) {
      for (const hunk of diff.hunks) {
        for (const line of hunk.lines) {
          if (line.startsWith("+") || line.startsWith("-")) lines.push({ mark: line[0] as "+" | "-", text: clipLine(line.slice(1)) });
        }
      }
    }
  }
  while (lines.length > 0 && lines[lines.length - 1].text === "") lines.pop();
  return lines.slice(-TAIL_LINES);
}

/** Carries a card's argument scan between renders, so each streamed update scans only the appended text. */
export interface LiveLineMemo { id?: string; scan?: ArgsScan }

/** An edit whose arguments still stream as raw JSON text, before any structured edit, diff or input exists. */
function streamingArgsLine(event: ToolEvent, memo?: LiveLineMemo): { text: string; mark: "+" | "-" } | null {
  const args = event.message.content;
  if (event.edits?.length || event.fileDiffs?.length || event.message.toolInput !== undefined || !args) return null;
  const scan = scanStreamingArgs(args, memo?.id === event.id ? memo.scan : undefined);
  if (memo) { memo.id = event.id; memo.scan = scan; }
  const line = streamingEditLine(args, scan);
  if (!line) return null;
  const text = line.text.trim();
  return { text: line.clipped && text.length >= LINE_CHARS ? `…${text.slice(1 - LINE_CHARS)}` : clipLine(text), mark: line.mark };
}

const LIVE_ARG_KEYS = [
  "action_summary",
  "command",
  "cmd",
  "path",
  "file_path",
  "filePath",
  "file",
  "target",
  "query",
  "pattern",
  "url",
  "prompt",
  "title",
  "description",
  "name",
  "action",
] as const;

function looksLikeJsonContainer(text: string): boolean {
  return (text.startsWith("{") && (text.includes(":") || text.endsWith("}")))
    || (text.startsWith("[") && text.endsWith("]"));
}

function plainArgument(value: unknown): string {
  if (typeof value === "string") {
    const text = value.replace(/\s+/g, " ").trim();
    return !text || looksLikeJsonContainer(text) ? "" : clipLine(text);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  const record = value as Record<string, unknown>;
  for (const key of LIVE_ARG_KEYS) {
    const candidate = record[key];
    if (typeof candidate !== "string") continue;
    const text = candidate.replace(/\s+/g, " ").trim();
    if (text && !looksLikeJsonContainer(text)) return clipLine(text);
  }
  return "";
}

/** The one line a running call shows in its own header: the newest output line of a command, the newest
 *  changed line of an edit, or a plain short argument of a tool call (never raw JSON). Reads, searches
 *  and fetches already name their target in the header, so they add nothing. */
export function liveLine(event: ToolEvent, memo?: LiveLineMemo): { text: string; mark?: "+" | "-" } | null {
  const running = (event.commandBatch ?? [event]).find(isLiveToolEvent);
  if (!running) return null;
  if (running.kind === "command") {
    const lines = (running.result ?? "").slice(-4096).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const last = lines[lines.length - 1];
    return last ? { text: clipLine(last) } : null;
  }
  if (running.kind === "edit") {
    const lines = liveEditLines(running);
    const last = lines[lines.length - 1];
    return last ? { text: last.text.trim(), mark: last.mark } : streamingArgsLine(running, memo);
  }
  if (running.kind === "generic" || running.kind === "codeterm") {
    if (askedQuestions(running)) return { text: "Asking a question" };
    if (running.message.toolName === "AskUserQuestion") return null;
    if (proposedPlan(running) || running.message.toolName === "ExitPlanMode") {
      return { text: "Waiting for your decision on the plan" };
    }
    const arg = plainArgument(running.message.toolInput);
    if (!arg || arg === running.summary?.trim() || arg === running.description?.trim()) return null;
    return { text: arg };
  }
  return null;
}

/** A running call's live line, inline in its header: one muted, truncated line that replaces itself as work
 *  arrives. It adds no row, so the card keeps its height when the call starts, streams and ends. */
export function LiveLine({ event, testId = "chat-live-preview" }: { event: ToolEvent; testId?: string }) {
  const memo = useRef<LiveLineMemo>({}).current;
  const line = liveLine(event, memo);
  if (!line) return null;
  return <span data-testid={testId} data-kind={event.kind} data-mark={line.mark} aria-hidden="true" className="ct-live-line">
    {line.mark ? `${line.mark} ${line.text}` : line.text}
  </span>;
}
