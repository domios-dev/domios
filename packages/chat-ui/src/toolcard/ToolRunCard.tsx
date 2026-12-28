import { readFilePaths } from "./ReadCard";
import { ReportCommandMember } from "../codeterm/ReportPresentationScope";
import { t, tp, toolCallDisplaySummaryLine, type ToolEvent } from "@codeterm/chat-core";
import { ChevronRight } from "lucide-react";
import { useId, useState } from "react";
import { CardChevron } from "../CompactCard";
import { RowMenuIsolate } from "../messageMenu";
import { ThoughtLine } from "./ThoughtLine";
import { StatusGlyph, statusName, type RenderStreamAction } from "./ToolActivityStream";
import { effectiveToolStatus, ToolOutcomeFacts } from "./ToolOutcomeFacts";
import { isLiveToolEvent } from "./LivePreview";
import { toolEventVisual } from "./toolVisualModel";

const OPEN_MEMBERS_BY_RUN = new Map<string, Set<string>>();
const MAX_TRACKED_RUNS = 512;

function memberKey(member: ToolEvent): string {
  return member.toolId?.trim() || member.id;
}

function runPersistenceKey(event: ToolEvent): string {
  const first = event.toolRun?.members[0];
  const anchor = first?.toolId?.trim() || first?.id || event.id;
  return `${event.message.sourceSessionId ?? ""}:${anchor}`;
}

function readOpenMembers(key: string): Set<string> {
  return new Set(OPEN_MEMBERS_BY_RUN.get(key) ?? []);
}

function writeOpenMembers(key: string, next: Set<string>): void {
  OPEN_MEMBERS_BY_RUN.delete(key);
  if (next.size > 0) {
    OPEN_MEMBERS_BY_RUN.set(key, next);
    if (OPEN_MEMBERS_BY_RUN.size > MAX_TRACKED_RUNS) {
      const oldest = OPEN_MEMBERS_BY_RUN.keys().next().value;
      if (oldest !== undefined) OPEN_MEMBERS_BY_RUN.delete(oldest);
    }
  }
}

function memberLabel(member: ToolEvent, ordinal: number): string {
  return toolCallDisplaySummaryLine(member) ?? `${member.message.toolName?.trim() || t("Call")} #${ordinal}`;
}

export function ToolRunCard({ event, expanded, onToggle, renderAction }: {
  event: ToolEvent;
  expanded: boolean;
  onToggle: (next: boolean) => void;
  renderAction: RenderStreamAction;
}) {
  const toolRun = event.toolRun;
  const persistKey = runPersistenceKey(event);
  const [openMembers, setOpenMembers] = useState<Set<string>>(() => readOpenMembers(persistKey));
  const regionId = useId();
  if (!toolRun) return null;

  const setMemberOpen = (key: string, open: boolean) => {
    setOpenMembers((previous) => {
      const next = new Set(previous);
      if (open) next.add(key);
      else next.delete(key);
      writeOpenMembers(persistKey, next);
      return next;
    });
  };

  const count = toolRun.members.length;
  const visual = toolEventVisual(toolRun.members[0]);
  const commandRun = toolRun.kind === "command";
  const readPaths = toolRun.kind === "read" ? toolRun.members.map(readFilePaths) : [];
  const fileReadRun = readPaths.length > 0 && readPaths.every(paths => paths.length > 0)
    && toolRun.members.every(member => /^(?:read|read_file|read_text_file|read_multiple_files)$/i.test(member.message.toolName ?? ""));
  const displayName = commandRun || toolRun.kind === "read" ? t(visual.label) : toolRun.toolName;
  const heading = commandRun ? tp("{count} command", "{count} commands", count) : fileReadRun ? tp("Read {count} file", "Read {count} files", new Set(readPaths.flat()).size) : `${displayName} × ${count}`;
  const subject = commandRun ? toolCallDisplaySummaryLine(toolRun.members[0]) : undefined;
  const Glyph = visual.glyph;
  const quietIcon = toolRun.kind === "read" || toolRun.kind === "search" || toolRun.kind === "generic" || toolRun.kind === "fetch";
  const iconColor = event.status === "error" || quietIcon ? "var(--ct-muted-fg)" : visual.color;

  const ordinalById = new Map<string, number>();
  toolRun.members.forEach((member, index) => ordinalById.set(member.id, index + 1));

  const renderMemberRow = (member: ToolEvent, testId: string) => {
    const key = memberKey(member);
    const ordinal = ordinalById.get(member.id) ?? 1;
    const summary = memberLabel(member, ordinal);
    const isOpen = openMembers.has(key);
    const memberStatus = effectiveToolStatus(member);
    return (
      <li
        key={member.id}
        data-testid={testId}
        data-member-id={member.id}
        data-member-status={memberStatus}
        className="min-w-0"
      >
        {isOpen
          ? <ReportCommandMember>{renderAction(member, true, (next) => setMemberOpen(key, next))}</ReportCommandMember>
          : (
            <button
              type="button"
              data-testid="chat-tool-run-member-toggle"
              aria-expanded={false}
              aria-label={t("Show {summary}", { summary })}
              aria-description={statusName(memberStatus)}
              onClick={() => setMemberOpen(key, true)}
              className="flex w-full min-w-0 items-center gap-2 rounded px-2 py-1 text-left text-[11.5px] transition-colors hover:bg-[var(--ct-surface)] focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--ct-accent)]"
              style={{ color: "var(--ct-fg)" }}
            >
              <StatusGlyph status={memberStatus} event={member} />
              <span className="shrink-0 text-[10.5px]" style={{ color: "var(--ct-muted-fg)" }}>{`#${ordinal}`}</span>
              <span data-testid="chat-tool-run-member-summary" className={`min-w-0 flex-1 truncate${!member.description && (member.kind === "command" || member.kind === "read") ? " font-mono" : ""}`}>{summary}</span>
              <ToolOutcomeFacts event={member} />
              <ChevronRight aria-hidden="true" size={12} className="shrink-0" style={{ color: "var(--ct-muted-fg)" }} />
            </button>
          )}
      </li>
    );
  };

  // The call running now (newest first), shown under a collapsed group's header so the group says what it does.
  const liveMember = [...toolRun.members].reverse().find(isLiveToolEvent);
  const liveOrdinal = liveMember ? ordinalById.get(liveMember.id) ?? 1 : 0;
  const memberStatuses = toolRun.members.map(effectiveToolStatus);
  const failedCount = memberStatuses.filter(status => status === "error").length;
  const failed = failedCount > 0;
  const status = memberStatuses.includes("pending") ? "pending"
    : failed ? "error"
      : memberStatuses.includes("interrupted") ? "interrupted"
        : memberStatuses.includes("unresolved") ? "unresolved" : "success";
  return (
    <RowMenuIsolate>
      <section
        data-testid="chat-tool-run"
        data-tool-status={status}
        data-live={liveMember ? true : undefined}
        data-tool-kind={toolRun.kind}
        data-expanded={expanded}
        aria-label={heading}
        className={`ct-card ct-command-inline mx-auto mb-1.5 w-full max-w-4xl min-w-0 overflow-hidden rounded-md${commandRun ? " ct-command-group" : ""}${status === "error" ? " ct-card--error" : ""}`}
      >
        <div className="ct-command-inline__head flex w-full min-w-0 items-center gap-2 text-xs">
          <button
            type="button"
            data-testid="chat-tool-run-toggle"
            aria-expanded={expanded}
            aria-controls={regionId}
            aria-label={expanded ? t("Collapse {heading}", { heading }) : t("Expand {heading}", { heading })}
            onClick={() => onToggle(!expanded)}
            className="flex min-w-0 flex-1 items-center gap-2 text-left"
          >
            <span className="ct-card__icon" style={{ color: iconColor }}>
              <Glyph aria-hidden="true" size={14} strokeWidth={2} style={{ color: iconColor }} />
            </span>
            <span className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden text-[12.5px]" style={{ fontFamily: "var(--ct-font-ui)" }}>
              <span data-testid="chat-tool-run-title" className={`flex items-baseline font-medium ${commandRun ? "shrink-0" : "min-w-0"}`} style={{ color: "var(--ct-fg)" }}>
                <span className="min-w-0 truncate">{heading}</span>
              </span>
              {!expanded && !liveMember && subject && (
                <span data-testid="chat-tool-run-subject" title={subject} className={`min-w-0 flex-1 truncate${!toolRun.members[0].description ? " font-mono" : ""}`} style={{ color: "var(--ct-muted-fg)" }}>{subject}</span>
              )}
              {!expanded && liveMember && (
                <span data-testid="chat-tool-run-now" aria-hidden="true" className="ct-live-line">{`#${liveOrdinal} ${memberLabel(liveMember, liveOrdinal)}`}</span>
              )}
              {failed && (
                <span
                  data-testid="chat-tool-run-failures"
                  className="shrink-0 text-[11px]"
                  style={{ color: "var(--ct-red)" }}
                >
                  {`· ${t("{count} failed", { count: failedCount })}`}
                </span>
              )}
            </span>
          </button>
          <span
            data-testid="chat-tool-run-status"
            role="status"
            aria-label={failed ? status === "error"
              ? t("Done, {count} failed", { count: failedCount })
              : `${statusName(status)}, ${t("{count} failed", { count: failedCount })}` : statusName(status)}
            className={status === "success" ? "sr-only" : "ct-tool-status-icon flex w-4 shrink-0 items-center justify-center"}
          >
            <StatusGlyph status={status} />
          </span>
          <CardChevron
            expanded={expanded}
            label={expanded ? t("Collapse {heading}", { heading }) : t("Expand {heading}", { heading })}
            controls={regionId}
            onToggle={() => onToggle(!expanded)}
          />
        </div>
        <div
          id={regionId}
          role="region"
          aria-label={t("{name} calls", { name: displayName })}
          hidden={!expanded}
          className="pb-1.5 pl-6 pr-2 pt-0.5"
        >
          {expanded && (
            <ul data-testid="chat-tool-run-list" className="m-0 flex list-none flex-col gap-0.5 p-0">
              {toolRun.entries.map((entry) => entry.kind === "action"
                ? renderMemberRow(entry.event, "chat-tool-run-member")
                : (
                  <li key={entry.id} data-testid="chat-tool-run-thought" className="px-2 py-0.5">
                    <ThoughtLine text={entry.text} />
                  </li>
                ))}
            </ul>
          )}
        </div>
      </section>
    </RowMenuIsolate>
  );
}
