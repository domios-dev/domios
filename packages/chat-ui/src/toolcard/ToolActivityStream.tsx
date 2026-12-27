import { ExpandableReader } from "../ExpandableReader";
import { t, toolStreamDisplayLabel, toolStreamLabel, tp, type ToolEvent } from "@codeterm/chat-core";
import { CardChevron } from "../CompactCard";
import { RowMenuIsolate } from "../messageMenu";
import { useId, useState, type ReactNode } from "react";
import { toolCommandShape, type CommandRow } from "../codeterm/commandShape";
import { COMMAND_TREE_CAP, CommandTree, commandCallKey, rememberOpenSegment } from "./CommandTree";
import { MemberBranches } from "./MemberBranches";
import { ThoughtLine } from "./ThoughtLine";
import { effectiveToolStatus, ToolOutcomeFacts } from "./ToolOutcomeFacts";
import { shellFileOperationPreview } from "./ShellFileOperations";
import { MotionSpinner } from "../motion/MotionSpinner";

import { toolStepVisual, toolOutcomeVisual } from "./toolVisualModel";

const MINI_VIEW_MAX_PX = 200;
const MINI_VIEW_ROWS = 6;
const SELECTED_MEMBER_BY_STREAM = new Map<string, string>();

function memberKey(member: ToolEvent): string {
  return member.toolId?.trim() || member.id;
}

export type RenderStreamAction = (member: ToolEvent, expanded: boolean, onToggle: (next: boolean) => void) => ReactNode;

export function statusName(status: ToolEvent["status"]): string {
  return t(toolOutcomeVisual[status].label);
}

export function StatusGlyph({ status, event }: { status: ToolEvent["status"]; event?: ToolEvent }) {
  status = event ? effectiveToolStatus(event) : status;
  const visual = event ? toolStepVisual({ ...event, status }) : toolOutcomeVisual[status];
  const Glyph = visual.glyph;
  const testId = status === "pending" ? "chat-tool-stream-spinner"
    : status === "unresolved" ? "chat-tool-stream-no-result"
    : status === "interrupted" ? "chat-tool-stream-interrupted" : undefined;
  return <span role={event ? "img" : undefined} aria-label={event ? visual.label : undefined} className={status === "success" ? "sr-only" : "flex shrink-0"}>
    {status !== "success" && (status === "pending"
      ? <MotionSpinner size={12} data-testid={testId} style={{ color: "var(--ct-muted-fg)" }} />
      : <Glyph data-testid={testId} aria-hidden="true" size={12} className="shrink-0" style={{ color: visual.color }} />)}
  </span>;
}

function actionLabel(member: ToolEvent): string {
  return toolStreamDisplayLabel(member) || member.summary || t("Tool activity");
}

/** The parsed segments of a chained command member, or null when it renders as anything but a command group. */
function chainRows(member: ToolEvent): CommandRow[] | null {
  if ((member.kind !== "command" && member.kind !== "codeterm") || member.fileDiffs?.length) return null;
  const shape = toolCommandShape(member);
  return shape.kind === "group" ? shape.rows : null;
}

export function ToolActivityStream({ event, expanded, onToggle, renderAction }: {
  event: ToolEvent;
  expanded: boolean;
  onToggle: (next: boolean) => void;
  renderAction: RenderStreamAction;
}) {
  const streamKey = `${event.message.sourceSessionId ?? ""}:${event.stream?.flowId ?? event.id}`;
  const [selectedKey, setSelectedKeyState] = useState<string | null>(() => SELECTED_MEMBER_BY_STREAM.get(streamKey) ?? null);
  const regionId = useId();
  const stream = event.stream;
  if (!stream) return null;
  const selectMember = (key: string | null) => {
    if (key) SELECTED_MEMBER_BY_STREAM.set(streamKey, key);
    else SELECTED_MEMBER_BY_STREAM.delete(streamKey);
    setSelectedKeyState(key);
  };
  const count = stream.members.length;
  const countLabel = tp("{count} action", "{count} actions", count);
  const running = stream.members.filter((member) => member.status === "pending").length;
  const miniView = stream.active && !expanded;
  const latest = stream.members[stream.members.length - 1];
  const headSummary = (latest && event.summary === toolStreamLabel(latest) ? toolStreamDisplayLabel(latest) : undefined)
    || event.summary
    || t("Tool activity");

  const renderMember = (member: ToolEvent) => {
    const rows = memberKey(member) === selectedKey ? null : chainRows(member);
    return (
      <li key={member.id} data-testid="chat-tool-stream-member" data-member-id={member.id}>
        {memberKey(member) === selectedKey
          ? renderAction(member, true, (next) => selectMember(next ? memberKey(member) : null))
          : (
            <>
              <button
                type="button"
                data-testid="chat-tool-stream-action"
                aria-expanded={false}
                aria-label={t("Show {label}", { label: actionLabel(member) })}
                onClick={() => selectMember(memberKey(member))}
                className="flex w-full min-w-0 items-center gap-2 rounded px-2 py-1 text-left text-[11.5px] hover:bg-[var(--ct-surface)] focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--ct-accent)]"
                style={{ color: "var(--ct-fg)" }}
              >
                <StatusGlyph status={member.status} event={member} />
                <span className={`min-w-0 truncate${!member.description && (member.kind === "command" || member.kind === "read") ? " font-mono" : ""}`}>{actionLabel(member)}</span>
                <ToolOutcomeFacts event={member} />
              </button>
              {shellFileOperationPreview(member)}
              {!rows && <MemberBranches member={member} label={t("Details of {label}", { label: actionLabel(member) })} />}
              {rows && (
                <CommandTree
                  rows={rows}
                  cap={COMMAND_TREE_CAP}
                  openIndex={null}
                  label={t("Commands in {label}", { label: actionLabel(member) })}
                  onLine={(index) => {
                    rememberOpenSegment(commandCallKey(member), index);
                    selectMember(memberKey(member));
                  }}
                />
              )}
            </>
          )}
      </li>
    );
  };

  return (
    <RowMenuIsolate><ExpandableReader label={t("Tool activity")} openerPlacement="header">{(fullscreen, opener) => (
    <section
      data-testid="chat-tool-stream"
      data-flow-active={stream.active ? "true" : "false"}
      data-tool-status={event.status}
      aria-label={t("Tool activity, {countLabel}", { countLabel })}
      className="ct-card ct-command-inline mx-auto mb-1.5 w-full max-w-4xl min-w-0 overflow-hidden rounded-md"
      style={{
        maxHeight: miniView && !fullscreen ? MINI_VIEW_MAX_PX : undefined,
      }}
    >
      <div className="ct-reader-row ct-command-inline__head flex min-w-0 items-center gap-2">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={regionId}
        aria-label={expanded ? t("Collapse {label}", { label: countLabel }) : t("Expand {label}", { label: countLabel })}
        onClick={() => onToggle(!expanded)}
        className="flex min-w-0 flex-1 items-center gap-2 text-left text-xs"
      >
        <span data-testid="chat-tool-stream-status" aria-label={statusName(event.status)} className="flex shrink-0">
          <StatusGlyph status={event.status} />
        </span>
        <span
          data-testid="chat-tool-stream-title"
          aria-live="polite"
          className={`min-w-0 flex-1 truncate text-[12px] motion-safe:transition-opacity motion-reduce:transition-none${latest && !latest.description && (latest.kind === "command" || latest.kind === "read") ? " font-mono" : ""}`}
          style={{ color: "var(--ct-fg)" }}
        >
          {headSummary}
        </span>
        {running > 0 && (
          <span data-testid="chat-tool-stream-running" className="shrink-0 text-[10.5px]" style={{ color: "var(--ct-yellow)" }}>{t("{count} running", { count: running })}</span>
        )}
        <span className="shrink-0 text-[10.5px]" style={{ color: "var(--ct-muted-fg)" }}>{countLabel}</span>
      </button>
      {opener}
      <CardChevron expanded={expanded} label={expanded ? t("Collapse tool activity") : t("Expand tool activity")} controls={regionId} onToggle={() => onToggle(!expanded)} />
      </div>
      {miniView && !fullscreen && (
        <ol data-testid="chat-tool-stream-mini" aria-label="Recent actions" className="m-0 list-none px-3 pb-1.5 pl-8">
          {stream.members.slice(-MINI_VIEW_ROWS).map((member) => (
            <li key={member.id} className="flex min-w-0 items-center gap-1.5 text-[11px]" style={{ color: "var(--ct-muted-fg)" }}>
              <StatusGlyph status={member.status} event={member} />
              <span className={`min-w-0 truncate${!member.description && (member.kind === "command" || member.kind === "read") ? " font-mono" : ""}`}>{actionLabel(member)}</span>
              <ToolOutcomeFacts event={member} />
            </li>
          ))}
        </ol>
      )}
      <div id={regionId} role="region" aria-label="Tool actions" hidden={!expanded && !fullscreen} className="px-2 pb-1.5">
        {(expanded || fullscreen) && (
          <ul className="m-0 list-none p-0">
            {stream.entries.map((entry) => entry.kind === "action" ? renderMember(entry.event) : (
              <li key={entry.id} data-testid="chat-tool-stream-thought">
                <ThoughtLine text={entry.text} />
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
    )}</ExpandableReader></RowMenuIsolate>
  );
}
