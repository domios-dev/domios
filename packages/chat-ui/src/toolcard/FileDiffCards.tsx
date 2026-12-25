import { ExpandableReader } from "../ExpandableReader";
import { isLiveToolEvent, LiveLine } from "./LivePreview";
import { t, type FileDiff, type FileDiffHunk, type ToolEvent } from "@codeterm/chat-core";
import { Copy, FileDiff as FileDiffIcon, FileText, SquareTerminal } from "lucide-react";
import { CardChevron } from "../CompactCard";
import { RowMenuIsolate } from "../messageMenu";
import { useId, useMemo, type CSSProperties, type ReactNode } from "react";
import { usePersistedRowUiState } from "../chatRowUiState";
import { SyntaxHighlighter, createElement } from "../syntaxHighlighter";
import { BoundedMessageContent } from "../BoundedMessageContent";
import { ChatCardMenu, copyPlainText } from "../ChatCardMenu";
import { useChatBlockHost, type ChatCardMenuItem } from "../blocks/ChatBlockHost";
import { FloatingTooltip } from "../FloatingTooltip";
import { knownLanguageFromPath } from "../codeLanguage";
import { DIFF_HIGHLIGHT_MAX_LINES } from "../MarkdownBody";
import { SYNTAX_HIGHLIGHT_ROOT_CLASS, themeAwarePrismStyle } from "../syntaxTheme";
import { toolKindVisual } from "./toolKindVisual";
import { toolOutcomeVisual } from "./toolVisualModel";
import { rawToolPayload } from "./toolParsing";
import { toolDurationLabel } from "./toolDuration";

type LineTone = "add" | "del" | "context";

const TONE_STYLE: Record<LineTone, CSSProperties> = {
  add: { background: "var(--ct-diff-add-bg)" },
  del: { background: "var(--ct-diff-del-bg)" },
  context: {},
};

const MARKER_COLOR: Record<LineTone, string> = {
  add: "var(--ct-green)",
  del: "var(--ct-red)",
  context: "var(--ct-muted-fg)",
};

function lineTone(line: string): LineTone {
  const marker = line.charAt(0);
  return marker === "+" ? "add" : marker === "-" ? "del" : "context";
}

export function changedLines(hunk: FileDiffHunk): string {
  const start = hunk.newLines > 0 ? hunk.newStart : hunk.oldStart;
  const count = hunk.newLines > 0 ? hunk.newLines : hunk.oldLines;
  return count > 1 ? t("Lines {start}–{end}", { start, end: start + count - 1 }) : t("Line {start}", { start });
}

interface HighlightNode { type: string; value?: string | number; children?: HighlightNode[] }

// Prism rows carry their line's trailing "\n"; a row must expose the exact source line.
function withoutTrailingNewline<T extends HighlightNode>(node: T): T {
  if (node.type === "text") {
    return typeof node.value === "string" && node.value.endsWith("\n") ? { ...node, value: node.value.slice(0, -1) } : node;
  }
  const children = node.children;
  if (!children?.length) return node;
  return { ...node, children: [...children.slice(0, -1), withoutTrailingNewline(children[children.length - 1])] };
}

function DiffLine({ line, content }: { line: string; content: ReactNode }) {
  const tone = lineTone(line);
  return (
    <div
      data-testid="file-diff-line"
      data-tone={tone}
      className="min-h-[1.4em] whitespace-pre px-3 font-mono text-[11.5px]"
      style={{ ...TONE_STYLE[tone], color: "var(--ct-fg)" }}
    ><span data-testid="file-diff-marker" style={{ color: MARKER_COLOR[tone] }}>{line.charAt(0)}</span>{content}</div>
  );
}

export function FileDiffPreview({ diff, maxHeight = "10rem" }: { diff: FileDiff; maxHeight?: string }) {
  const language = knownLanguageFromPath(diff.path);
  return (
    <div
      data-testid="file-diff-hunks"
      className={`${SYNTAX_HIGHLIGHT_ROOT_CLASS} overflow-auto rounded-md border py-1`}
      style={{
        maxHeight,
        borderColor: "var(--ct-border)",
        background: "color-mix(in srgb, var(--ct-bg) 60%, var(--ct-surface))",
      }}
    >
      {diff.hunks.map((hunk, index) => (
        <div key={`${hunk.oldStart}:${hunk.newStart}:${index}`}>
          {diff.hunks.length > 1 && (
            <div className="px-3 py-0.5 font-mono text-[10px]" style={{ color: "var(--ct-muted-fg)" }}>
              {changedLines(hunk)}
            </div>
          )}
          <HunkLines hunk={hunk} language={language} />
        </div>
      ))}
    </div>
  );
}

/** Highlights only the code after each marker, so the marker column keeps its add/remove tint. */
function HunkLines({ hunk, language }: { hunk: FileDiffHunk; language: string }) {
  const code = useMemo(() => hunk.lines.map((line) => line.substring(1)).join("\n"), [hunk.lines]);
  if (language === "text" || hunk.lines.length === 0 || hunk.lines.length > DIFF_HIGHLIGHT_MAX_LINES) {
    return <>{hunk.lines.map((line, index) => <DiffLine key={index} line={line} content={line.substring(1)} />)}</>;
  }
  const highlightLanguage = language === "html"
    && /(?:^|\n)\s*(?:(?:async\s+)?function\s+[\w$]+\s*\(|(?:const|let|var)\s+[\w$]+\s*[=,;]|(?:document|window)\.)/.test(code.slice(0, 6000))
    && !/<\/?(?:script|[a-z][\w-]*)(?:\s|>)/i.test(code.slice(0, 6000)) ? "javascript" : language;
  return (
    <SyntaxHighlighter
      language={highlightLanguage}
      style={themeAwarePrismStyle}
      useInlineStyles={false}
      PreTag="div"
      CodeTag="div"
      customStyle={{ margin: 0, padding: 0, background: "transparent", fontSize: "inherit", lineHeight: "inherit" }}
      codeTagProps={{ style: { fontFamily: "inherit" } }}
      renderer={({ rows, stylesheet, useInlineStyles }) => hunk.lines.map((line, index) => (
        <DiffLine
          key={index}
          line={line}
          content={rows[index] ? createElement({ node: withoutTrailingNewline(rows[index]), stylesheet, useInlineStyles, key: `c${index}` }) : line.substring(1)}
        />
      ))}
    >
      {code}
    </SyntaxHighlighter>
  );
}

/** One hunk's highlighted lines without a card, for a stream branch. */
export function DiffHunkLines({ hunk, path }: { hunk: FileDiffHunk; path: string }) {
  return (
    <div data-testid="chat-branch-hunk" className={`${SYNTAX_HIGHLIGHT_ROOT_CLASS} min-w-max`}>
      <HunkLines hunk={hunk} language={knownLanguageFromPath(path)} />
    </div>
  );
}

type HunkActions = (diff: FileDiff, hunk: FileDiffHunk) => ReactNode;

export function FilePathLabel({ path }: { path: string }) {
  const parts = path.replace(/\\/g, "/").split("/").filter(Boolean);
  return <>
    {parts.length > 1 && <span style={{ color: "var(--ct-muted-fg)" }}>{parts[parts.length - 2]}/</span>}
    <span>{parts[parts.length - 1] ?? path}</span>
  </>;
}

export function uniqueToolTexts(event: Pick<ToolEvent, "detail" | "result">): string[] {
  const seen = new Set<string>();
  const texts: string[] = [];
  for (const value of [event.detail, event.result]) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    texts.push(value);
  }
  return texts;
}

export function useFileChangeRaw(events: readonly ToolEvent[], enabled = true) {
  const [open, setOpen] = usePersistedRowUiState<boolean>("fileDiff:rawOpen", false);
  const hasInput = (event: ToolEvent) => event.message.toolInput && Object.keys(event.message.toolInput).length > 0;
  const available = enabled && events.some((event) => hasInput(event)
    || event.message.toolArgs?.trim() || event.detail?.trim() || event.result?.trim());
  const item: ChatCardMenuItem | undefined = available ? {
    label: t("View raw"), kind: "details", icon: <SquareTerminal size={14} aria-hidden />, checked: open,
    onSelect: () => setOpen((value) => !value),
  } : undefined;
  const texts = available && open ? events.flatMap((event) => {
    const input = hasInput(event) ? rawToolPayload(event) : event.message.toolArgs?.trim();
    const details = uniqueToolTexts(event);
    return input && !details.includes(input) ? [input, ...details] : details;
  }) : [];
  const body = texts.length > 0 && <div className="flex flex-col gap-1 px-3 pb-2">
    {texts.map((text, index) => (
      <BoundedMessageContent key={index} as="pre" data-testid="message-raw-content" collapsedHeight="12rem"
        className="m-0 whitespace-pre-wrap break-words font-mono text-xs" style={{ color: "var(--ct-muted-fg)" }}>
        {text}
      </BoundedMessageContent>
    ))}
  </div>;
  return { item, body };
}

function FileEditCard({ event, diff, initiallyExpanded, renderHunkActions, rawCommand }: { event: ToolEvent; diff: FileDiff; initiallyExpanded: boolean; renderHunkActions?: HunkActions; rawCommand: boolean }) {
  const [expanded, setExpanded] = usePersistedRowUiState<boolean>(`fileDiff:${diff.movePath ?? diff.path}:expanded`, initiallyExpanded);
  const raw = useFileChangeRaw([event], rawCommand);
  const host = useChatBlockHost();
  const regionId = useId();
  const visual = toolKindVisual.edit;
  const Glyph = visual.glyph;
  const name = diff.movePath ? `${diff.path} → ${diff.movePath}` : diff.path;
  const basename = (diff.movePath ?? diff.path).replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? diff.path;
  const heading = diff.kind === "add"
    ? t("Created {name} +{additions}", { name: basename, additions: diff.additions })
    : t("Edited {name} +{additions} −{deletions}", { name, additions: diff.additions, deletions: diff.deletions });
  const cardLabel = heading;
  const language = knownLanguageFromPath(diff.movePath ?? diff.path);
  const outcome = toolOutcomeVisual[event.status];
  const OutcomeGlyph = outcome.glyph;
  const path = diff.movePath ?? diff.path;
  const menu: ChatCardMenuItem[] = [
    { label: t("Copy path"), icon: <Copy size={14} aria-hidden />, onSelect: () => copyPlainText(path) },
  ];
  if (host.openFileChange) {
    const open = host.openFileChange;
    menu.push({ label: t("View changes"), icon: <FileDiffIcon size={14} aria-hidden />, onSelect: () => open(path, "diff") });
    if (diff.kind !== "delete") menu.push({ label: t("View file"), icon: <FileText size={14} aria-hidden />, onSelect: () => open(path, "file") });
  }
  if (raw.item) menu.push(raw.item);
  return (
    <ExpandableReader label={heading} openerPlacement="header" ownsMenu>{(fullscreen, opener, _openReader, readerItems) => (
    <section
      data-testid="file-diff-card"
      data-tool-status={event.status}
      data-expanded={expanded}
      data-live={isLiveToolEvent(event) || undefined}
      aria-label={cardLabel}
      className="ct-card ct-command-inline min-w-0 overflow-hidden rounded-md"
    >
      <div className="ct-command-inline__head flex w-full min-w-0 items-center gap-2 text-[12px]">
      <button
        type="button"
        data-testid="file-diff-toggle"
        aria-expanded={expanded}
        aria-controls={regionId}
        aria-label={expanded ? t("Hide diff for {heading}", { heading }) : t("Show diff for {heading}", { heading })}
        onClick={() => setExpanded(!expanded)}
        className="flex min-w-0 flex-1 items-center gap-2 text-left font-mono focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--ct-accent)]"
      >
        <Glyph aria-hidden size={16} className="shrink-0" style={{ color: visual.color }} />
        <span data-testid="file-diff-label" className="sr-only">{t(visual.label)}</span>
        <span data-testid="file-diff-header" className="flex min-w-0 flex-1 items-baseline gap-2">
          <FloatingTooltip content={name} focusable={false} className="min-w-0 truncate" tooltipStyle={{ maxWidth: "min(28rem, calc(100vw - 24px))" }}>
            <span className="truncate" style={{ color: "var(--ct-fg)" }}>{diff.kind !== "add" && <span style={{ color: "var(--ct-muted-fg)" }}>{t("Edited")} </span>}{diff.kind === "add" && <span style={{ color: "var(--ct-muted-fg)" }}>{t("Created")} </span>}<FilePathLabel path={diff.path} />{diff.movePath && <> → <FilePathLabel path={diff.movePath} /></>}</span>
          </FloatingTooltip>{" "}<span className="shrink-0" style={{ color: "var(--ct-green)" }}>+{diff.additions}</span>
          {diff.kind !== "add" && <><span> </span><span className="shrink-0" style={{ color: "var(--ct-red)" }}>−{diff.deletions}</span></>}
          {!expanded && !fullscreen && <LiveLine event={{ ...event, edits: undefined, fileDiffs: [diff] }} />}
        </span>
      </button>
      {opener}
      {event.durationMs !== undefined && <span data-testid="file-diff-duration" aria-label={t("Duration {ms} milliseconds", { ms: event.durationMs })} title={t("{durationMs}ms", { durationMs: event.durationMs })} className="shrink-0 font-mono text-[10.5px]" style={{ color: "var(--ct-muted-fg)" }}>{toolDurationLabel(event.durationMs)}</span>}
      <span className="ct-tool-status-slot">
        <span data-testid="file-diff-status" role="status" aria-label={t(outcome.label)} className="ct-tool-status-icon flex size-4 shrink-0 items-center justify-center" style={{ color: outcome.color }}><OutcomeGlyph aria-hidden size={14} /></span>
        <ChatCardMenu label={t("Actions for {name}", { name })} items={[...readerItems, ...menu]} joinRow />
      </span>
      <CardChevron expanded={expanded} label={expanded ? t("Collapse diff for {name}", { name }) : t("Expand diff for {name}", { name })} onToggle={() => setExpanded(!expanded)} />
      </div>
      <div id={regionId} role="region" aria-label={t("Diff for {name}", { name })} hidden={!expanded && !fullscreen} className="overflow-x-auto pb-1.5">
        {(expanded || fullscreen) && diff.hunks.length === 0 && (
          <div className="px-3 font-mono text-[11px]" style={{ color: "var(--ct-muted-fg)" }}>Empty file</div>
        )}
        {(expanded || fullscreen) && diff.hunks.map((hunk, hunkIndex) => (
          <div key={hunkIndex} data-testid="file-diff-hunk" className={`${SYNTAX_HIGHLIGHT_ROOT_CLASS} group/hunk min-w-max`}>
            <div data-testid="file-diff-hunk-header" className="flex items-center gap-2 px-3 py-0.5 font-mono text-[10.5px]" style={{ color: "var(--ct-muted-fg)" }}>
              <span>{changedLines(hunk)}</span>
              {renderHunkActions && <span className="flex shrink-0 items-center gap-1 opacity-0 transition-opacity group-hover/hunk:opacity-100 group-focus-within/hunk:opacity-100 [@media(hover:none)]:opacity-100">{renderHunkActions(diff, hunk)}</span>}
            </div>
            <HunkLines hunk={hunk} language={language} />
          </div>
        ))}
      </div>
      {raw.body}
    </section>
    )}</ExpandableReader>
  );
}

/** One edit card per changed file, built from the source's structured diff. */
export function FileDiffCards({ event, initiallyExpanded = false, renderHunkActions, rawCommand = true }: { event: ToolEvent; initiallyExpanded?: boolean; renderHunkActions?: HunkActions; rawCommand?: boolean }) {
  const diffs = event.fileDiffs ?? [];
  return (
    <div data-testid="file-diff-cards" className="mx-auto mb-1.5 flex w-full max-w-4xl min-w-0 flex-col gap-1">
      {diffs.length === 1
        ? <FileEditCard event={event} diff={diffs[0]} initiallyExpanded={initiallyExpanded} renderHunkActions={renderHunkActions} rawCommand={rawCommand} />
        : <RowMenuIsolate>{diffs.map((diff, index) => <FileEditCard key={`${index}:${diff.path}`} event={event} diff={diff} initiallyExpanded={initiallyExpanded} renderHunkActions={renderHunkActions} rawCommand={rawCommand} />)}</RowMenuIsolate>}
    </div>
  );
}
