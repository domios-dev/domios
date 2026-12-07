import { useLayoutEffect, useRef, type ReactNode } from "react";
import type { ToolEvent } from "@codeterm/chat-core";

/** True while a call is actually running (not merely pending approval or queued). */
export function isLiveToolEvent(event: ToolEvent): boolean {
  return event.status === "pending" && event.message.toolStatus === "running";
}

const TAIL_LINES = 4;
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

/** What a running call is doing, in the same quiet strip the command tail uses: the growing diff of an edit,
 *  the address being fetched, or the arguments of a tool call. Reads and searches say it in their header. */
function livePreviewBody(event: ToolEvent, rows: number): ReactNode {
  if (!isLiveToolEvent(event)) return null;
  if (event.kind === "edit") {
    const lines = liveEditLines(event);
    if (lines.length === 0) return null;
    // The strip holds the tallest height it has reached (at most four lines), so a diff that grows or
    // shrinks while it streams never moves the transcript below it.
    return (
      <div data-testid="chat-live-preview" data-kind="edit" aria-hidden="true" className="ct-live-preview ct-live-preview--diff"
        style={{ height: `${Math.max(rows, lines.length) * 16}px` }}>
        {lines.map((line, index) => (
          <div key={index} data-mark={line.mark}>{`${line.mark} ${line.text}`}</div>
        ))}
      </div>
    );
  }
  if (event.kind === "fetch" || event.kind === "web") {
    const target = (event.detail || event.description || event.summary || "").trim();
    if (!target) return null;
    return <div data-testid="chat-live-preview" data-kind={event.kind} aria-hidden="true" className="ct-live-preview"><div>{clipLine(target)}</div></div>;
  }
  if (event.kind === "generic" || event.kind === "codeterm") {
    const args = compactPayload(event.message.toolInput);
    if (!args || args === "{}") return null;
    return <div data-testid="chat-live-preview" data-kind={event.kind} aria-hidden="true" className="ct-live-preview"><div>{args}</div></div>;
  }
  return null;
}

/** Keeps the last preview while it folds away (about 150ms) when the call finishes, so the row settles
 *  instead of jumping. */
export function LivePreview({ event }: { event: ToolEvent }) {
  const rows = useRef(0);
  const body = livePreviewBody(event, rows.current);
  const last = useRef<ReactNode>(null);
  useLayoutEffect(() => {
    if (body) last.current = body;
    if (event.kind === "edit" && isLiveToolEvent(event)) rows.current = Math.max(rows.current, liveEditLines(event).length);
  });
  const shown = body ?? last.current;
  if (!shown) return null;
  return <div className="ct-live-preview-fold" data-open={Boolean(body)}><div>{shown}</div></div>;
}
