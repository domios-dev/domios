import type { ToolEvent } from "@codeterm/chat-core";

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

function compactPayload(value: unknown): string {
  if (value === undefined || value === null) return "";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return clipLine((text ?? "").replace(/\s+/g, " ").trim());
}

/** The one line a running call shows in its own header: the newest output line of a command, the newest
 *  changed line of an edit, or the arguments of a tool call. Reads, searches and fetches already name their
 *  target in the header, so they add nothing. */
export function liveLine(event: ToolEvent): { text: string; mark?: "+" | "-" } | null {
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
    return last ? { text: last.text.trim(), mark: last.mark } : null;
  }
  if (running.kind === "generic" || running.kind === "codeterm") {
    const args = compactPayload(running.message.toolInput);
    return args && args !== "{}" ? { text: args } : null;
  }
  return null;
}

/** A running call's live line, inline in its header: one muted, truncated line that replaces itself as work
 *  arrives. It adds no row, so the card keeps its height when the call starts, streams and ends. */
export function LiveLine({ event, testId = "chat-live-preview" }: { event: ToolEvent; testId?: string }) {
  const line = liveLine(event);
  if (!line) return null;
  return <span data-testid={testId} data-kind={event.kind} data-mark={line.mark} aria-hidden="true" className="ct-live-line">
    {line.mark ? `${line.mark} ${line.text}` : line.text}
  </span>;
}
