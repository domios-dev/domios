import { ExpandableReader } from "../ExpandableReader";
import { BoundedMessageContent } from "../BoundedMessageContent";
import { aggregateCommandBatch, t, tp, type ShellScript, type ToolEvent } from "@codeterm/chat-core";
import { ChatCardMenu } from "../ChatCardMenu";
import { SquareTerminal } from "lucide-react";
import { CardChevron } from "../CompactCard";
import { useId, useState, type ReactElement } from "react";
import { usePersistedRowUiState } from "../chatRowUiState";
import { SyntaxHighlighter } from "../syntaxHighlighter";
import { commandGroupSummary, type CommandRow } from "../codeterm/commandShape";
import { DIFF_HIGHLIGHT_MAX_LINES } from "../MarkdownBody";
import { LinkifiedText } from "../MarkdownLink";
import { SYNTAX_HIGHLIGHT_ROOT_CLASS, themeAwarePrismStyle } from "../syntaxTheme";
import { ToolOutputContent } from "../ToolOutputContent";
import { CodetermActionDetail, type CodetermNavigationProps } from "./CodetermActionCard";
import { COMMAND_TREE_CAP, CommandTree, commandCallKey, openSegmentOf, rememberOpenSegment } from "./CommandTree";
import { StatusGlyph, statusName } from "./ToolActivityStream";
import { effectiveToolStatus, hasLiveProgressFact, ToolOutcomeFacts } from "./ToolOutcomeFacts";
import { ToolCallProgress } from "./ToolCallProgress";
import { shellFileOperationPreview } from "./ShellFileOperations";
import { isLiveToolEvent, LiveLine } from "./LivePreview";

interface CommandGroupCardProps extends CodetermNavigationProps {
  event: ToolEvent;
  rows: CommandRow[];
  expanded: boolean;
  onToggle: (next: boolean) => void;
}

function ScriptBody({ script }: { script: ShellScript }) {
  const plain = script.language === "text" || script.lineCount > DIFF_HIGHLIGHT_MAX_LINES;
  return (
    <BoundedMessageContent collapsedHeight={"18rem"}
      data-testid="chat-command-script-body"
      data-language={script.language}
      className={`${SYNTAX_HIGHLIGHT_ROOT_CLASS} px-2 py-1 font-mono text-[11.5px]`}
      style={{ background: "var(--ct-surface)" }}
    >
      {plain ? <pre className="m-0 whitespace-pre" style={{ color: "var(--ct-fg)" }}><LinkifiedText text={script.body} /></pre> : (
        <SyntaxHighlighter
          language={script.language}
          style={themeAwarePrismStyle}
          useInlineStyles={false}
          PreTag="pre"
          customStyle={{ margin: 0, padding: 0, background: "transparent", fontSize: "inherit", lineHeight: "inherit" }}
          codeTagProps={{ style: { fontFamily: "inherit" } }}
        >
          {script.body}
        </SyntaxHighlighter>
      )}
    </BoundedMessageContent>
  );
}

function SegmentDetail({ event, row, index, navigation }: { event: ToolEvent; row: CommandRow; index: number; navigation: CodetermNavigationProps }) {
  const body = row.role === "script"
    ? <ScriptBody script={row.script} />
    : (
      <BoundedMessageContent collapsedHeight={"12rem"} as="pre" data-testid="chat-command-group-segment-text" className="m-0 whitespace-pre-wrap break-words font-mono text-[11px]" style={{ color: "var(--ct-muted-fg)" }}>
        <LinkifiedText text={row.segment.text} />
      </BoundedMessageContent>
    );
  if (row.event) {
    return <>
      <ToolOutcomeFacts event={row.event} details />
      {body}
      {row.event.result && <ToolOutputContent text={row.event.result} maxHeight="12rem" />}
    </>;
  }
  if (row.role === "script" || row.role === "command") return body;
  const segment: ToolEvent = {
    id: `${event.id}:segment:${index}`,
    phase: "call",
    status: event.status,
    kind: "codeterm",
    summary: row.segment.text,
    detail: row.segment.text,
    message: event.message,
  };
  return <CodetermActionDetail event={segment} invocation={row.invocation} fallback={body} {...navigation} />;
}

function batchMembersOf(event: ToolEvent, rows: readonly CommandRow[]): ToolEvent[] | null {
  const seen = new Set<ToolEvent>();
  const fromRows: ToolEvent[] = [];
  for (const row of rows) {
    if (row.event && !seen.has(row.event)) {
      seen.add(row.event);
      fromRows.push(row.event);
    }
  }
  if (fromRows.length > 0) return fromRows;
  return event.commandBatch?.length ? event.commandBatch : null;
}

function groupLevelDescription(event: ToolEvent, members: readonly ToolEvent[]): string | undefined {
  const outer = event.description?.trim();
  if (!outer) return undefined;
  if (members.length <= 1) return outer;
  const first = members[0]?.description?.trim();
  if (outer !== first) return outer;
  return members.every((member) => member.description?.trim() === outer) ? outer : undefined;
}

function CommandBatchOutcomeFacts({ event, members }: { event: ToolEvent; members: readonly ToolEvent[] }) {
  const status = effectiveToolStatus(event);
  let failed = 0;
  let interrupted = 0;
  let unresolved = 0;
  for (const member of members) {
    const memberStatus = effectiveToolStatus(member);
    if (memberStatus === "error") failed += 1;
    else if (memberStatus === "interrupted") interrupted += 1;
    else if (memberStatus === "unresolved") unresolved += 1;
  }

  const facts: ReactElement[] = [];
  if (failed > 0) {
    facts.push(<span key="failed" data-testid="toolcard-batch-failed" style={{ color: "var(--ct-red)" }}>{t("{count} failed", { count: failed })}</span>);
  }
  if (status === "pending") {
    if (hasLiveProgressFact(event)) {
      facts.push(<ToolCallProgress key="progress" message={event.message} />);
    }
  } else {
    if (interrupted > 0) {
      facts.push(<span key="interrupted" data-testid="toolcard-interrupted">{t("{count} interrupted", { count: interrupted })}</span>);
    }
    if (unresolved > 0) {
      facts.push(<span key="unresolved" data-testid="toolcard-unresolved">{t("{count} unknown", { count: unresolved })}</span>);
    }
  }

  if (facts.length === 0) return null;
  return (
    <span data-testid="toolcard-outcome-facts" className="inline-flex shrink-0 items-center gap-1.5 text-[10.5px]" style={{ color: "var(--ct-muted-fg)" }}>
      {facts.map((fact, index) => (
        <span key={index} className="rounded px-1 py-0.5" style={{ background: "color-mix(in srgb, var(--ct-muted-fg) 10%, transparent)" }}>
          {fact}
        </span>
      ))}
    </span>
  );
}

/** One command call made of several shell segments: a compact tree line per segment, one outcome for the whole call. */
export function CommandGroupCard({ event, rows, expanded, onToggle, ...navigation }: CommandGroupCardProps) {
  const regionId = useId();
  const [technicalOpen, setTechnicalOpen] = usePersistedRowUiState<boolean>("commandGroup:technical", false);
  const members = batchMembersOf(event, rows);
  const isCommandBatch = members != null;
  const summaryEvent = members ? aggregateCommandBatch(members, event) : event;
  const status = effectiveToolStatus(summaryEvent);
  const live = (members ?? [summaryEvent]).some(isLiveToolEvent);
  const groupDescription = members ? groupLevelDescription(event, members) : undefined;
  const count = members ? members.length : rows.length;
  const countLabel = tp("{count} command", "{count} commands", count);
  const title = isCommandBatch
    ? (groupDescription || countLabel)
    : (summaryEvent.description || commandGroupSummary(rows));
  const showSeparateCount = !isCommandBatch || Boolean(groupDescription);

  return (
    <ExpandableReader label={title} openerPlacement="header" ownsMenu>{(fullscreen, opener, _openReader, readerItems) => (
    <section

      data-testid="chat-command-group"
      data-tool-status={status}
      data-live={live || undefined}
      data-expanded={expanded || fullscreen}
      aria-label={isCommandBatch ? (groupDescription ? `${groupDescription}, ${countLabel}` : countLabel) : t("Command, {countLabel}", { countLabel })}
      className="ct-card ct-command-inline ct-command-group mx-auto mb-1.5 w-full max-w-4xl min-w-0 overflow-hidden rounded-md"
    >
      <div className="ct-reader-row ct-command-inline__head flex w-full min-w-0 items-center gap-2 text-xs">
      <button
        type="button"
        data-testid="chat-command-group-toggle"
        aria-expanded={expanded || fullscreen}
        aria-controls={regionId}
        aria-label={expanded ? t("Hide commands in {title}", { title }) : t("Show commands in {title}", { title })}
        onClick={() => onToggle(!expanded)}
        className="flex min-w-0 flex-1 items-center gap-2 text-left"
      >
        <SquareTerminal aria-hidden size={16} className="shrink-0" style={{ color: "var(--ct-muted-fg)" }} />
        <span data-testid="chat-command-group-title" title={title} className={`min-w-0 flex-1 truncate text-[12px]${!isCommandBatch && !summaryEvent.description ? " font-mono" : ""}`} style={{ color: "var(--ct-fg)" }}>
          {title}
        </span>
        {members ? <CommandBatchOutcomeFacts event={summaryEvent} members={members} /> : <ToolOutcomeFacts event={summaryEvent} />}
        {!expanded && !fullscreen && <LiveLine event={summaryEvent} testId="chat-live-command-output" />}
        {showSeparateCount && (
          <span data-testid="chat-command-group-count" className="shrink-0 text-[10.5px]" style={{ color: "var(--ct-muted-fg)" }}>{countLabel}</span>
        )}
      </button>
      {opener}
      <span className="ct-tool-status-slot">
      <span data-testid="chat-command-group-status" role="status" aria-label={statusName(status)} className={status === "success" ? "sr-only" : "ct-tool-status-icon flex items-center justify-center"}>
        <StatusGlyph status={status} />
      </span>
      <ChatCardMenu label={t("Actions for {title}", { title })} items={[...readerItems, {
        label: t("Details"), kind: "details", icon: <SquareTerminal size={14} aria-hidden />, checked: technicalOpen,
        onSelect: () => setTechnicalOpen(value => !value),
      }]} joinRow />
      </span>
      <CardChevron expanded={expanded} label={expanded ? t("Collapse command group") : t("Expand command group")} onToggle={() => onToggle(!expanded)} />
      </div>
      {shellFileOperationPreview(summaryEvent)}
      <div className="pb-1 pr-2">
        {(expanded || fullscreen) && <ToolOutcomeFacts event={summaryEvent} details />}
        <CommandGroupDetail event={summaryEvent} rows={rows} expanded={expanded || fullscreen} onExpand={() => onToggle(true)} {...navigation} />
      </div>
      <div id={regionId} role="region" aria-label="Command output" hidden={!technicalOpen} className="px-3 pb-2">
        {technicalOpen && summaryEvent.result && <><div className="mb-1 text-[10.5px]" style={{ color: "var(--ct-muted-fg)" }}>Output</div><ToolOutputContent text={summaryEvent.result} maxHeight="12rem" /></>}
      </div>
    </section>
    )}</ExpandableReader>
  );
}

export function CommandGroupDetail({ event, rows, expanded = true, onExpand, ...navigation }: CodetermNavigationProps & {
  event: ToolEvent;
  rows: CommandRow[];
  expanded?: boolean;
  onExpand?: () => void;
}) {
  const callKey = commandCallKey(event);
  const [openRow, setOpenRowState] = useState<number | null>(() => openSegmentOf(callKey));
  const toggleRow = (index: number) => {
    const next = openRow === index ? null : index;
    rememberOpenSegment(callKey, next);
    setOpenRowState(next);
  };
  const capped = !expanded;
  return <div role="group" aria-label={tp("{count} command", "{count} commands", rows.length)}>
    <CommandTree
      rows={rows}
      quiet
      onExpand={onExpand}
      cap={capped ? COMMAND_TREE_CAP : undefined}
      openIndex={openRow}
      onLine={toggleRow}
      renderDetail={(index) => <SegmentDetail event={event} row={rows[index]} index={index} navigation={navigation} />}
    />
  </div>;
}
