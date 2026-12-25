import { ExpandableReader } from "./ExpandableReader";
import { MarkdownPlanLinksContext, MarkdownPlanRef, rehypePlanRefs, remarkReferenceMarkers, type MarkdownPlanLinks } from "./MarkdownPlanRefs";
import { localArtifactOpeningAvailable, openLocalArtifact } from "./localArtifactLoader";
import { boundedMessageLayout } from "./boundedMessageModel";
import { BoundedMessageContent } from "./BoundedMessageContent";
import { stableContentHash, usePersistedRowUiState } from "./chatRowUiState";
import React, { useMemo, useContext, useRef, useState, useId } from "react";
import type { SlashCommand, EditPair, DsFenceSpan } from "@codeterm/chat-core";
import { attachmentPathName, hasTaskStrides, parseMarker, splitTaskStrides, t, tp } from "@codeterm/chat-core";
import { File, Image, Info, Mic, Play, Settings } from "lucide-react";
import ReactMarkdown from "react-markdown";
import { LinkifiedText, MarkdownLink, markdownUrlTransform } from "./MarkdownLink";
import { MarkdownImage } from "./MarkdownImage";
import remarkGfm from "remark-gfm";
import { remarkBlockCachedParse, remarkCachedParse } from "./markdownParse";
import { remarkBareDomains, remarkCodeMetadata } from "./remarkBareDomains";
import { CompactCode } from "./CompactCode";
import rehypeRaw from "rehype-raw";
import rehypeSanitize from "rehype-sanitize";
import { CHAT_HTML_SANITIZE_SCHEMA, containsHtmlMarkup, rehypeScrubInlineStyles } from "./htmlSanitize";
import { DsSegmentView } from "./blocks/DsSegmentView";
import { DsText } from "./blocks/DsText";
import { DsRenderContext } from "./blocks/DsRenderContext";
import { useDsSegments } from "./blocks/useDsSegments";
import { groupImageRuns } from "./blocks/groupImageRuns";
import { useLocalArtifactTabId } from "./LocalArtifactScope";
import { markdownMessageParts, normalizedMarkdown } from "./messageParts";
import { IDLE_MESSAGE_PARTS_SELECTION, MessagePartView, MessagePartsContext, MessagePartsSelectionContext, type MessagePartsSelection } from "./MessagePartsContext";
import { cachedMarkdownRender, createProseBlocksState, forgetMarkdownRender, markdownRenderCacheKey, splitProseBlocks, type ProseBlocksState } from "./markdownBlocks";
import { rehypeMessageParts, rehypeSourceOffsets } from "./sourceOffsets";
import { rehypeMarkdownLineBreaks } from "./markdownLineBreaks";
import { SyntaxHighlighter, createElement } from "./syntaxHighlighter";
import { CodeBlock, ChevronIcon, CODE_BLOCK_DEFAULT_MAX_HEIGHT, LONG_CODE_PREVIEW_LINES, MERMAID_BLOCK_MAX_HEIGHT, PRE_WRAP_CLASS, lineCount } from "./CodeBlock";
import { looksLikeMermaidSource } from "./MermaidBlock";
import { themeAwarePrismStyle, SYNTAX_HIGHLIGHT_ROOT_CLASS } from "./syntaxTheme";
import { inferCodeLanguage, languageFromInfoString } from "./codeLanguage";
import { pickUiFontScaleValue } from "./uiFontScale";
export { extractCommand, extractEdits, extractFilePath } from "./toolcard/toolParsing";
import { AttachedDiscussionDocView } from "./AttachedDiscussionDoc";
import { parseAttachedDiscussionDoc } from "./discussionDoc";
import { TaskStridesBlock } from "./TaskStridesBlock";
import { decodeCliMessageText } from "./codeterm/messageText";
import { orderedListGutterCh } from "./orderedListGutter";

export const TEXT_WRAP_CLASS = "break-words [overflow-wrap:anywhere]";

/** Above this many diff lines we skip per-token Prism highlighting and render
 *  plain (still colored +/- rows) — tokenizing a huge hunk is wasteful. */
export const DIFF_HIGHLIGHT_MAX_LINES = 400;
export const LONG_ARTIFACT_PREVIEW_LINES = 36;
export const LONG_ARTIFACT_PREVIEW_MAX_HEIGHT = 320;

function extractCodeText(children: unknown): string {
  if (Array.isArray(children)) {
    return children.map((child) => (typeof child === "string" ? child : "")).join("");
  }
  return typeof children === "string" ? children : "";
}

function resolveCodeLanguage(className: string | undefined, children: unknown): string | null {
  const explicit = /language-([a-z0-9+#-]+)/i.exec(className || "");
  if (explicit) {
    return languageFromInfoString(explicit[1]);
  }
  const source = extractCodeText(children).replace(/\r/g, "").trim();
  return looksLikeMermaidSource(source) ? "mermaid" : null;
}

function wrapsCodeElement(node: unknown): boolean {
  const children = (node as { children?: Array<{ type?: string; tagName?: string }> } | undefined)?.children;
  if (!children) return true;
  return children.some((child) => child.type === "element" && child.tagName === "code");
}

/** YouTube posters and entity cards are blocks, so their paragraph renders as a div. */
function hasBlockReferenceNode(node: unknown): boolean {
  const children = (node as { children?: Array<{ type?: string; properties?: Record<string, unknown>; children?: unknown[] }> } | undefined)?.children;
  if (!children) return false;
  return children.some((child) => (child.type === "element"
    && (child.properties?.["data-youtube"] !== undefined || child.properties?.["data-entity-display"] === "card")) || hasBlockReferenceNode(child));
}

function isBlockCodeNode(node: unknown): boolean {
  if (!node || typeof node !== "object" || !("position" in node)) return false;
  const position = (node as { position?: { start?: { line?: number }; end?: { line?: number } } }).position;
  return position?.start?.line !== position?.end?.line;
}

// Untrusted text (a Neighbor's message) must not run: html previews and diagrams render as inert code.
const InteractivePreviewsContext = React.createContext(true);
const MarkdownFenceContext = React.createContext<{ fences: readonly DsFenceSpan[]; pending?: number; original: (offset: number) => number }>({ fences: [], original: (offset) => offset });
const RUNNABLE_LANGUAGES = new Set(["mermaid"]);

function MarkdownCode({
  node,
  className,
  children,
  ...props
}: React.ComponentProps<"code"> & { node?: unknown }) {
  const interactive = useContext(InteractivePreviewsContext);
  const resolved = resolveCodeLanguage(className, children);
  const fenceContext = useContext(MarkdownFenceContext);
  const position = (node as { position?: { start?: { offset?: number }; end?: { offset?: number } } } | undefined)?.position;
  const start = fenceContext.original(position?.start?.offset ?? -1);
  const end = fenceContext.original(position?.end?.offset ?? -1);
  const complete = fenceContext.fences.some((fence) => start >= fence.start && start < fence.bodyStart && end <= fence.end);
  const pending = fenceContext.pending !== undefined && start >= fenceContext.pending;
  const runnable = resolved && RUNNABLE_LANGUAGES.has(resolved.toLowerCase());
  if (interactive && runnable && pending) return <div role="status" data-ds-state="pending" className="my-2 text-xs text-[var(--ct-muted-fg)]">Incomplete diagram</div>;
  const language = runnable && (!interactive || !complete) ? null : resolved;
  const { "data-code-text": rawText, "data-code-block": rawBlock, ...codeProps } = props as typeof props & { "data-code-text"?: string; "data-code-block"?: boolean | string };
  const plainCode = rawText ?? extractCodeText(children);
  const blockCode = rawBlock === undefined ? isBlockCodeNode(node) : rawBlock === true || rawBlock === "true";
  if (!language && !blockCode) {
    return (
      <CompactCode text={plainCode} block={false}>
      <code
        className="rounded-[5px] px-[0.35em] py-[0.1em] font-mono text-[0.88em]"
        style={{
          background: "color-mix(in srgb, var(--ct-fg) 7%, transparent)",
          color: "var(--ct-fg)",
          overflowWrap: "anywhere",
          wordBreak: "break-word",
          // A chip broken across lines keeps its padding and rounded ends on every line instead of being cut at the edge.
          boxDecorationBreak: "clone",
          WebkitBoxDecorationBreak: "clone",
        }}
        {...codeProps}
      >
        {plainCode}
      </code>
      </CompactCode>
    );
  }
  if (!language) {
    return (
      <CompactCode text={plainCode} block>
      <code
        data-testid="chat-plain-code-block"
        className="my-2 block max-w-full overflow-x-auto whitespace-pre rounded-md border p-3 font-mono text-xs leading-[1.4]"
        style={{
          background: "color-mix(in srgb, var(--ct-muted-fg, #8b949e) 7%, transparent)",
          borderColor: "color-mix(in srgb, var(--ct-muted-fg, #8b949e) 22%, transparent)",
          color: "var(--ct-fg, #c9d1d9)",
        }}
        {...codeProps}
      >
        {plainCode}
      </code>
      </CompactCode>
    );
  }
  return (
    <CodeBlock
      text={plainCode}
      language={language}
      maxHeight={language.toLowerCase() === "mermaid" ? MERMAID_BLOCK_MAX_HEIGHT : CODE_BLOCK_DEFAULT_MAX_HEIGHT}
      collapsible
      collapseAfterLines={LONG_CODE_PREVIEW_LINES}
      stateKey={start >= 0 ? `code:${start}:${language}` : `code:${language}:${stableContentHash(plainCode)}`}
    />
  );
}

function MarkdownPre({
  node,
  children,
  ...props
}: React.ComponentProps<"pre"> & { node?: unknown }) {
  if (wrapsCodeElement(node)) {
    return <>{children}</>;
  }
  return (
    <pre
      className="my-2 max-w-full overflow-x-auto rounded-md border p-3 font-mono text-xs leading-[1.4]"
      style={{
        background: "color-mix(in srgb, var(--ct-muted-fg, #8b949e) 7%, transparent)",
        borderColor: "color-mix(in srgb, var(--ct-muted-fg, #8b949e) 22%, transparent)",
        color: "var(--ct-fg, #c9d1d9)",
      }}
      {...props}
    >
      {children}
    </pre>
  );
}

type RehypePlugins = React.ComponentProps<typeof ReactMarkdown>["rehypePlugins"];

/** Raw-HTML parsing only pays for itself on messages that actually carry tags. */
const HTML_REHYPE_PLUGINS = [
  rehypeMarkdownLineBreaks,
  rehypeRaw,
  [rehypeSanitize, CHAT_HTML_SANITIZE_SCHEMA],
  rehypeScrubInlineStyles,
] as unknown as RehypePlugins;

const LINE_BREAK_REHYPE_PLUGINS = [rehypeMarkdownLineBreaks] as unknown as RehypePlugins;


export interface RichMarkdownProps {
  text: string;
  inlineParagraphs?: boolean;
  fontScale?: number;
  localArtifacts?: boolean;
  interactivePreviews?: boolean;
  sourcePositions?: boolean;
  planLinks?: MarkdownPlanLinks;
  sourceIdentity?: string;
  streaming?: boolean;
  cancelled?: boolean;
}

export function RichMarkdown(props: RichMarkdownProps) {
  const inheritedContext = useContext(MessagePartsContext);
  const context = inheritedContext?.source === props.text ? inheritedContext : null;
  const scope = useContext(DsRenderContext);
  const instance = useId();
  const tab = useLocalArtifactTabId();
  const trusted = scope.trusted && props.interactivePreviews !== false;
  const sourceIdentity = props.sourceIdentity ?? inheritedContext?.id ?? instance;
  const scanned = useDsSegments(props.text, { id: `${scope.authority}:${tab ?? ""}:${sourceIdentity}`, trusted }, props.streaming ?? scope.streaming, props.cancelled ?? scope.cancelled);
  const segments = useMemo(() => props.localArtifacts === false ? scanned : groupImageRuns(scanned), [scanned, props.localArtifacts]);
  return <>{segments.map((segment) => {
    if (segment.type === "markdown") return <MarkdownProse key={segment.id} {...props} interactivePreviews={trusted} text={segment.text} sourceOffset={segment.start} fences={segment.fences} pendingFence={segment.pendingFence} />;
    if (props.localArtifacts === false && segment.type === "block" && segment.block.kind !== "html") {
      return <DsSegmentView key={segment.id} segment={{ ...segment, type: "inert", text: props.text.slice(segment.start, segment.end) }} fontScale={props.fontScale} />;
    }
    return <MessagePartView key={segment.id} className={context ? "ct-message-part" : undefined} data-message-part-id={context ? `${context.id}:${segment.start}` : undefined} data-src-start={context || props.sourcePositions ? String(segment.start) : undefined} data-src-end={context || props.sourcePositions ? String(segment.end) : undefined}><DsSegmentView segment={segment} fontScale={props.fontScale} /></MessagePartView>;
  })}</>;
}

interface MemoMarkdownBlockProps {
  slice: string;
  baseOriginalOffset: number;
  partId: string | null;
  origStart: number;
  origEnd: number;
  hasRawHtml: boolean;
  fences: readonly DsFenceSpan[];
  pendingFence?: number;
  fontScale?: number;
  localArtifacts: boolean;
  interactivePreviews: boolean;
  sourcePositions: boolean;
  hasOpenPlan: boolean;
  components: NonNullable<React.ComponentProps<typeof ReactMarkdown>["components"]>;
}

const MemoMarkdownBlock = React.memo(function MemoMarkdownBlock({
  slice,
  baseOriginalOffset,
  partId,
  origStart,
  origEnd,
  hasRawHtml,
  fences,
  pendingFence,
  fontScale,
  localArtifacts,
  interactivePreviews,
  sourcePositions,
  hasOpenPlan,
  components,
}: MemoMarkdownBlockProps) {
  const cacheKey = markdownRenderCacheKey(
    slice,
    fontScale ?? null,
    localArtifacts,
    interactivePreviews,
    sourcePositions,
    false,
    hasOpenPlan,
    null,
    baseOriginalOffset,
  );
  const cachedKeyRef = useRef<string | null>(null);
  const rendered = useMemo(() => {
    const previousKey = cachedKeyRef.current;
    cachedKeyRef.current = cacheKey;
    if (previousKey !== null && previousKey !== cacheKey) forgetMarkdownRender(previousKey);
    const baseRehype = hasRawHtml ? HTML_REHYPE_PLUGINS : LINE_BREAK_REHYPE_PLUGINS;
    const offsetMapper = sourcePositions
      ? { start: (o: number) => baseOriginalOffset + o, end: (o: number) => baseOriginalOffset + o }
      : undefined;
    const rehypePlugins: RehypePlugins = [
      ...(baseRehype ?? []),
      ...(offsetMapper ? [[rehypeSourceOffsets, offsetMapper]] : []),
      ...(interactivePreviews ? [rehypePlanRefs] : []),
    ] as unknown as RehypePlugins;
    return cachedMarkdownRender(cacheKey, slice, () => ReactMarkdown({
      urlTransform: (url, key) => markdownUrlTransform(url, key, localArtifacts),
      remarkPlugins: BLOCK_REMARK_PLUGINS,
      rehypePlugins,
      components,
      children: slice,
    }));
  }, [cacheKey, slice, hasRawHtml, baseOriginalOffset, localArtifacts, interactivePreviews, sourcePositions, components]);

  const fenceContextValue = useMemo(
    () => ({ fences, pending: pendingFence, original: (offset: number) => offset < 0 ? -1 : baseOriginalOffset + offset }),
    [fences, pendingFence, baseOriginalOffset],
  );
  const body = <MarkdownFenceContext.Provider value={fenceContextValue}>{rendered}</MarkdownFenceContext.Provider>;
  if (!partId) return body;
  return (
    <MessagePartView
      className="ct-message-part"
      data-message-part-id={partId}
      data-src-start={String(origStart)}
      data-src-end={String(origEnd)}
    >
      {body}
    </MessagePartView>
  );
});

function MarkdownProse({
  text,
  inlineParagraphs = false,
  fontScale,
  localArtifacts = true,
  interactivePreviews = true,
  sourcePositions = false,
  planLinks,
  sourceOffset = 0,
  fences,
  pendingFence,
}: {
  sourceOffset?: number;
  fences: readonly DsFenceSpan[];
  pendingFence?: number;
  text: string;
  inlineParagraphs?: boolean;
  fontScale?: number;
  localArtifacts?: boolean;
  /** False for text from someone else: html and diagram fences stay code instead of running. */
  interactivePreviews?: boolean;
  /** Stamp original source offsets on the rendered DOM. */
  sourcePositions?: boolean;
  planLinks?: MarkdownPlanLinks;
}) {
  const partContext = useContext(MessagePartsContext);
  const associated = Boolean(
    partContext && (
      (sourceOffset === 0 && partContext.source === text) ||
      partContext.source.slice(sourceOffset, sourceOffset + text.length) === text
    ),
  );
  const partIdPrefix = partContext && associated ? partContext.id : null;
  const partSelection = useMemo<MessagePartsSelection | null>(() => {
    if (!partContext) return null;
    if (!partContext.selecting && !partContext.preview && !partContext.selected && !partContext.cursor && !partContext.joinNext) {
      return IDLE_MESSAGE_PARTS_SELECTION;
    }
    return {
      selecting: partContext.selecting,
      selected: partContext.selected,
      cursor: partContext.cursor,
      joinNext: partContext.joinNext,
      preview: partContext.preview,
    };
  }, [partContext?.selecting, partContext?.selected, partContext?.cursor, partContext?.joinNext, partContext?.preview, Boolean(partContext)]);
  const h1Text = pickUiFontScaleValue(fontScale, ["text-sm", "text-base", "text-lg", "text-xl"]);
  const h2Text = pickUiFontScaleValue(fontScale, ["text-xs", "text-sm", "text-base", "text-lg"]);
  const h3Text = pickUiFontScaleValue(fontScale, ["text-xs", "text-sm", "text-base", "text-lg"]);
  const normalized = useMemo(() => {
    const local = normalizedMarkdown(text);
    return { text: local.text, hasEdits: local.hasEdits, start: (offset: number) => local.start(offset) + sourceOffset, end: (offset: number) => local.end(offset) + sourceOffset };
  }, [text, sourceOffset]);
  const renderedText = normalized.text;
  const blockStateRef = useRef<ProseBlocksState | null>(null);
  if (!blockStateRef.current) blockStateRef.current = createProseBlocksState();
  const proseBlocks = useMemo(
    () => (inlineParagraphs
      ? null
      : splitProseBlocks({
          renderedText,
          hasEdits: normalized.hasEdits,
          sourceOffset,
          partIdPrefix,
          fences,
          pendingFence,
          state: blockStateRef.current!,
        })),
    [inlineParagraphs, renderedText, normalized.hasEdits, sourceOffset, partIdPrefix, fences, pendingFence],
  );
  const parts = useMemo(
    () => (proseBlocks === null && partContext && associated ? markdownMessageParts(partContext.id, text, sourceOffset) : null),
    [proseBlocks, partContext?.id, associated, text, sourceOffset],
  );
  const rehypePlugins = useMemo(() => {
    if (proseBlocks !== null) return undefined;
    const plugins = containsHtmlMarkup(renderedText) ? HTML_REHYPE_PLUGINS : LINE_BREAK_REHYPE_PLUGINS;
    return sourcePositions ? [...(plugins ?? []), [rehypeSourceOffsets, normalized]] as unknown as RehypePlugins : plugins;
  }, [proseBlocks, renderedText, sourcePositions, normalized]);
  const components = useMemo<NonNullable<React.ComponentProps<typeof ReactMarkdown>["components"]>>(
    () => ({
        div: MessagePartView,
        span: MarkdownPlanRef,
        h1: ({ node: _node, ...props }) => (
          <h1 className={`${h1Text} font-bold mt-3 mb-1`} style={{ color: "var(--ct-fg)" }} {...props} />
        ),
        h2: ({ node: _node, ...props }) => (
          <h2 className={`${h2Text} font-semibold mt-2 mb-1`} style={{ color: "var(--ct-fg)" }} {...props} />
        ),
        h3: ({ node: _node, ...props }) => (
          <h3 className={`${h3Text} font-medium mt-1.5 mb-0.5`} style={{ color: "var(--ct-fg)" }} {...props} />
        ),
        h4: ({ node: _node, ...props }) => (
          <h4 className={`${h3Text} font-semibold mt-1.5 mb-0.5`} style={{ color: "var(--ct-fg)" }} {...props} />
        ),
        h5: ({ node: _node, ...props }) => (
          <h5 className={`${h3Text} font-medium mt-1 mb-0.5`} style={{ color: "var(--ct-fg)" }} {...props} />
        ),
        h6: ({ node: _node, ...props }) => (
          <h6 className="text-xs font-semibold mt-1 mb-0.5" style={{ color: "var(--ct-muted-fg)" }} {...props} />
        ),
        p: ({ node, children, ...props }) => inlineParagraphs
          ? <span className={`whitespace-pre-wrap ${TEXT_WRAP_CLASS}`} {...props}>{children}</span>
          : hasBlockReferenceNode(node)
            ? <div className={`my-1 whitespace-pre-wrap ${TEXT_WRAP_CLASS}`} {...props}>{children}</div>
            : <p className={`my-1 whitespace-pre-wrap ${TEXT_WRAP_CLASS}`} {...props}>{children}</p>,
        ul: ({ node: _node, ...props }) => <ul className="my-1.5 list-disc pl-5 marker:text-[var(--ct-muted-fg)]" {...props} />,
        ol: ({ node, ...props }) => {
          const count = node?.children.filter((child) => child.type === "element" && child.tagName === "li").length ?? 0;
          const gutter = orderedListGutterCh(props.start ?? 1, count, props.reversed);
          return <ol
            className="ct-markdown-ordered-list my-1.5 list-decimal pl-5 marker:text-[var(--ct-muted-fg)]"
            {...props}
            style={{ ...props.style, "--ct-list-marker-gutter": `${gutter}ch` } as React.CSSProperties}
          />;
        },
        li: ({ node: _node, children, ...props }) => (
          <li className="my-1 pl-0.5" {...props}>{children}</li>
        ),
        table: ({ node: _node, ...props }) => (
          <ExpandableReader label={t("Table")}>{() => <div className="overflow-x-auto my-2">
            <table
              className="text-xs border-collapse"
              style={{ borderColor: "color-mix(in srgb, var(--ct-muted-fg) 30%, transparent)" }}
              {...props}
            />
          </div>}</ExpandableReader>
        ),
        thead: ({ node: _node, ...props }) => (
          <thead style={{ background: "color-mix(in srgb, var(--ct-fg, #c9d1d9) 8%, transparent)" }} {...props} />
        ),
        th: ({ node: _node, ...props }) => (
          <th
            className="px-2 py-1 text-left font-semibold border"
            style={{ borderColor: "color-mix(in srgb, var(--ct-muted-fg) 30%, transparent)" }}
            {...props}
          />
        ),
        td: ({ node: _node, ...props }) => (
          <td
            className="px-2 py-1 border align-top"
            style={{ borderColor: "color-mix(in srgb, var(--ct-muted-fg) 20%, transparent)" }}
            {...props}
          />
        ),
        code: MarkdownCode,
        pre: MarkdownPre,
        details: ({ node: _node, ...props }) => (
          <details className="ct-card my-2 px-3 py-2" {...props} />
        ),
        summary: ({ node: _node, ...props }) => (
          <summary className="cursor-pointer select-none font-medium" style={{ color: "var(--ct-fg)" }} {...props} />
        ),
        kbd: ({ node: _node, ...props }) => (
          <kbd
            className="rounded-[5px] px-[0.35em] py-[0.1em] font-mono text-[0.85em]"
            style={{
              background: "color-mix(in srgb, var(--ct-fg) 7%, transparent)",
              boxShadow: "inset 0 -1px 0 color-mix(in srgb, var(--ct-fg) 12%, transparent)",
            }}
            {...props}
          />
        ),
        mark: ({ node: _node, ...props }) => (
          <mark
            className="rounded px-0.5"
            style={{ background: "color-mix(in srgb, var(--ct-accent) 28%, transparent)", color: "inherit" }}
            {...props}
          />
        ),
        img: ({ node: _node, ...props }) => {
          const source = typeof props.src === "string" ? props.src.trim() : "";
          if (!localArtifacts && !/^data:image\/(?!svg\+xml)/i.test(source)) {
            return <span className="text-xs opacity-60">[external image omitted]</span>;
          }
          return <MarkdownImage {...props} />;
        },
        a: ({ node: _node, ...props }) => (
          <MarkdownLink
            allowLocalFiles={localArtifacts}
            target="_blank"
            rel="noopener noreferrer"
            className="underline decoration-[color-mix(in_srgb,var(--ct-accent)_40%,transparent)] underline-offset-2 hover:decoration-[var(--ct-accent)]"
            style={{ color: "var(--ct-accent)" }}
            {...props}
          />
        ),
        del: ({ node: _node, ...props }) => <del className="opacity-60" {...props} />,
        blockquote: ({ node: _node, ...props }) => (
          <blockquote
            className="my-2 border-l-2 pl-3"
            style={{ borderColor: "color-mix(in srgb, var(--ct-fg) 14%, transparent)", color: "color-mix(in srgb, var(--ct-fg) 78%, var(--ct-muted-fg))" }}
            {...props}
          />
        ),
        hr: () => (
          <hr
            className="my-3 h-px border-0"
            style={{ background: "color-mix(in srgb, var(--ct-fg) 8%, transparent)" }}
          />
        ),
    }),
    [fontScale, h1Text, h2Text, h3Text, localArtifacts, inlineParagraphs],
  );
  const splitParts = parts;
  const hasOpenPlan = Boolean(planLinks?.onOpenPlan);
  const cacheKey = proseBlocks !== null ? "" : markdownRenderCacheKey(
    renderedText,
    fontScale ?? null,
    localArtifacts,
    interactivePreviews,
    sourcePositions,
    inlineParagraphs,
    hasOpenPlan,
    splitParts ? partContext?.id ?? null : null,
    sourceOffset,
  );
  const cachedKeyRef = useRef<string | null>(null);
  const rendered = useMemo(() => {
    if (proseBlocks !== null) return null;
    const previousKey = cachedKeyRef.current;
    cachedKeyRef.current = cacheKey;
    if (previousKey !== null && previousKey !== cacheKey) forgetMarkdownRender(previousKey);
    return cachedMarkdownRender(cacheKey, renderedText, () => ReactMarkdown({
      urlTransform: (url, key) => markdownUrlTransform(url, key, localArtifacts),
      remarkPlugins: REMARK_PLUGINS,
      rehypePlugins: [...(rehypePlugins ?? []), ...(interactivePreviews ? [rehypePlanRefs] : []), ...(splitParts ? [rehypeMessageParts(splitParts)] : [])],
      components,
      children: renderedText,
    }));
  }, [proseBlocks, cacheKey, renderedText, rehypePlugins, splitParts, components, hasOpenPlan, interactivePreviews, localArtifacts]);
  const onOpenPlan = planLinks?.onOpenPlan;
  const resolvePlanRef = planLinks?.resolvePlanRef;
  const planLinksValue = useMemo<MarkdownPlanLinks>(
    () => (!onOpenPlan && !resolvePlanRef ? EMPTY_PLAN_LINKS : { onOpenPlan, resolvePlanRef }),
    [onOpenPlan, resolvePlanRef],
  );
  const fenceContextValue = useMemo(
    () => ({ fences, pending: pendingFence, original: normalized.start }),
    [fences, pendingFence, normalized.start],
  );
  if (proseBlocks !== null) {
    return (
      <MessagePartsSelectionContext.Provider value={partSelection}>
        <InteractivePreviewsContext.Provider value={interactivePreviews}>
          <MarkdownPlanLinksContext.Provider value={planLinksValue}>
            {proseBlocks.map((block) => (
              <MemoMarkdownBlock
                key={block.key}
                slice={block.slice}
                baseOriginalOffset={sourceOffset + block.sliceStart}
                partId={block.partId}
                origStart={block.origStart}
                origEnd={block.origEnd}
                hasRawHtml={block.hasRawHtml}
                fences={block.fences}
                pendingFence={block.pendingFence}
                fontScale={fontScale}
                localArtifacts={localArtifacts}
                interactivePreviews={interactivePreviews}
                sourcePositions={sourcePositions}
                hasOpenPlan={hasOpenPlan}
                components={components}
              />
            ))}
          </MarkdownPlanLinksContext.Provider>
        </InteractivePreviewsContext.Provider>
      </MessagePartsSelectionContext.Provider>
    );
  }
  return <MessagePartsSelectionContext.Provider value={partSelection}><InteractivePreviewsContext.Provider value={interactivePreviews}><MarkdownPlanLinksContext.Provider value={planLinksValue}><MarkdownFenceContext.Provider value={fenceContextValue}>{inlineParagraphs && text.match(/^\s*/)?.[0]}{rendered}{inlineParagraphs && text.trim() && text.match(/\s*$/)?.[0]}</MarkdownFenceContext.Provider></MarkdownPlanLinksContext.Provider></InteractivePreviewsContext.Provider></MessagePartsSelectionContext.Provider>;
}

const EMPTY_PLAN_LINKS: MarkdownPlanLinks = {};
const REMARK_PLUGINS = [remarkGfm, remarkCachedParse, remarkBareDomains, remarkCodeMetadata, remarkReferenceMarkers];
const BLOCK_REMARK_PLUGINS = [remarkGfm, remarkBlockCachedParse, remarkBareDomains, remarkCodeMetadata, remarkReferenceMarkers];

type DiffLineKind = "del" | "add";
interface DiffLine {
  kind: DiffLineKind;
  editIndex: number;
  content: string;
}

/** Flatten Edit/MultiEdit pairs into ordered del-then-add lines, tagged with
 *  their source edit so the renderer can keep per-edit separators. */
function buildDiffLines(edits: EditPair[]): DiffLine[] {
  const lines: DiffLine[] = [];
  edits.forEach((e, i) => {
    if (e.old) for (const l of e.old.split("\n")) lines.push({ kind: "del", editIndex: i, content: l });
    if (e.new) for (const l of e.new.split("\n")) lines.push({ kind: "add", editIndex: i, content: l });
  });
  return lines;
}

function diffRowStyle(kind: DiffLineKind): React.CSSProperties {
  return {
    background:
      kind === "del"
        ? "var(--ct-diff-del-bg, color-mix(in srgb, var(--ct-red, #f85149) 12%, var(--ct-bg, transparent)))"
        : "var(--ct-diff-add-bg, color-mix(in srgb, var(--ct-green, #3fb950) 12%, var(--ct-bg, transparent)))",
  };
}

function diffGutter(kind: DiffLineKind) {
  return (
    <span style={{ color: kind === "del" ? "var(--ct-diff-del-fg, var(--ct-red, #f85149))" : "var(--ct-diff-add-fg, var(--ct-green, #3fb950))" }}>
      {kind === "del" ? "- " : "+ "}
    </span>
  );
}

/** Old→new diff for Edit/MultiEdit tool calls: removed lines in red, added in
 *  green, with the edited file's syntax highlighting layered on top via the same
 *  Prism highlighter CodeBlock uses. Memoized so the hunk tokenizes once, not on
 *  every parent re-render; huge hunks fall back to plain rows (no token spans).
 *  Unknown languages degrade gracefully — Prism just renders untokenized text. */
export const DiffView = React.memo(function DiffView({
  edits,
  language = "text",
}: {
  edits: EditPair[];
  language?: string;
}) {
  const lines = useMemo(() => buildDiffLines(edits), [edits]);
  const combinedText = useMemo(() => lines.map((l) => l.content).join("\n"), [lines]);
  const resolvedLanguage = useMemo(
    () => (language !== "text" ? language : inferCodeLanguage(null, combinedText)),
    [language, combinedText],
  );
  const highlight = lines.length > 0 && lines.length <= DIFF_HIGHLIGHT_MAX_LINES;

  const separatorBefore = (i: number) => i > 0 && lines[i].editIndex !== lines[i - 1].editIndex;

  const plainRow = (line: DiffLine, i: number) => (
    <React.Fragment key={i}>
      {separatorBefore(i) && <div className="mt-2 border-t border-[var(--ct-border)] pt-2" />}
      <div className={`${PRE_WRAP_CLASS} px-2 py-0.5`} style={diffRowStyle(line.kind)}>
        {diffGutter(line.kind)}
        {line.content || " "}
      </div>
    </React.Fragment>
  );

  return (
    <div className={`${SYNTAX_HIGHLIGHT_ROOT_CLASS} font-mono text-[11px] leading-relaxed overflow-x-auto rounded-md`}>
      {highlight ? (
        <SyntaxHighlighter
          language={resolvedLanguage}
          style={themeAwarePrismStyle}
          useInlineStyles={false}
          PreTag="div"
          CodeTag="div"
          customStyle={{
            margin: 0,
            padding: 0,
            background: "transparent",
            fontSize: "inherit",
            lineHeight: "inherit",
            overflowWrap: "anywhere",
            wordBreak: "break-word",
          }}
          codeTagProps={{ style: { fontFamily: "inherit" } }}
          renderer={({ rows, stylesheet, useInlineStyles }) =>
            lines.map((line, i) => {
              const node = rows[i];
              return (
                <React.Fragment key={i}>
                  {separatorBefore(i) && <div className="mt-2 border-t border-[var(--ct-border)] pt-2" />}
                  <div className={`${PRE_WRAP_CLASS} px-2 py-0.5`} style={diffRowStyle(line.kind)}>
                    {diffGutter(line.kind)}
                    {node
                      ? createElement({ node, stylesheet, useInlineStyles, key: `c${i}` })
                      : line.content || " "}
                  </div>
                </React.Fragment>
              );
            })
          }
        >
          {combinedText}
        </SyntaxHighlighter>
      ) : (
        lines.map(plainRow)
      )}
    </div>
  );
});

/** Truncate file path to show just filename + parent. */
export function shortPath(fullPath: string): string {
  const parts = fullPath.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 2) return fullPath;
  return ".../" + parts.slice(-2).join("/");
}

/** Extract shell command text across Claude/Codex provider shapes. */
export function PlainOutput({ text, maxHeight = "12rem" }: { text: string; maxHeight?: string }) {
  return (
    <BoundedMessageContent collapsedHeight={maxHeight} as="pre"
      className={`${PRE_WRAP_CLASS} m-0 rounded-md border px-2 py-1.5 font-mono text-[11px] leading-relaxed`}
      style={{
        color: "var(--ct-fg)",
        background: "color-mix(in srgb, var(--ct-bg, #0d1117) 72%, black 10%)",
        borderColor: "color-mix(in srgb, var(--ct-muted-fg, #8b949e) 20%, transparent)",
      }}
    >
      <LinkifiedText text={text} />
    </BoundedMessageContent>
  );
}

export function isLargeArtifact(text: string): boolean {
  return text.length > 2_500 || lineCount(text) > 45;
}

function artifactPreview(text: string): string {
  const lines = text.replace(/\r/g, "").split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.slice(0, 2).join(" · ").slice(0, 220) || "output";
}

export function longArtifactContentPreview(text: string): string {
  return text.replace(/\r/g, "").split("\n").slice(0, LONG_ARTIFACT_PREVIEW_LINES).join("\n").slice(0, 6_000);
}

export function LongArtifact({
  label,
  text,
  expanded,
  onToggle,
  markdown = false,
}: {
  label: string;
  text: string;
  expanded: boolean;
  onToggle: () => void;
  markdown?: boolean;
}) {
  const lines = lineCount(text);
  const hasFullView = isLargeArtifact(text);
  const [showAll, setShowAll] = usePersistedRowUiState<boolean>(`longArtifact:${label}:showAll`, false);
  const prevStateRef = useRef({ expanded, text });
  React.useEffect(() => {
    const prev = prevStateRef.current;
    prevStateRef.current = { expanded, text };
    if ((prev.expanded && !expanded) || prev.text !== text) {
      setShowAll(false);
    }
  }, [expanded, text, setShowAll]);
  const visibleText = hasFullView && !showAll ? longArtifactContentPreview(text) : text;
  return (
    <ExpandableReader label={label}>{(fullscreen) => (
    <div className="mb-2 w-full max-w-4xl min-w-0 mx-auto">
      <div
        className="max-w-full min-w-0 rounded-md border"
        style={{
          background: "color-mix(in srgb, var(--ct-surface, #161b22) 88%, transparent)",
          borderColor: "color-mix(in srgb, var(--ct-muted-fg, #8b949e) 22%, transparent)",
        }}
      >
        <button
          type="button"
          onClick={onToggle}
          className="flex w-full min-w-0 items-center gap-2 px-2.5 py-1.5 text-left text-xs"
          style={{
            color: "var(--ct-muted-fg)",
            background: "transparent",
            border: "none",
          }}
        >
          <Info size={12} strokeWidth={2} className="shrink-0" style={{ color: "var(--ct-accent, #58a6ff)" }} />
          <span className="shrink-0 font-mono text-[11px]" style={{ color: "var(--ct-accent, #58a6ff)" }}>
            {label}
          </span>
          <span className="min-w-0 flex-1 truncate opacity-70">{artifactPreview(text)}</span>
          <span className="shrink-0 font-mono text-[10px] opacity-50">{tp("{count} line", "{count} lines", lines)}</span>
          <ChevronIcon expanded={expanded} className="shrink-0 opacity-50" />
        </button>
        {(expanded || fullscreen) && (
          <div className="border-t" style={{ borderColor: "color-mix(in srgb, var(--ct-muted-fg, #8b949e) 16%, transparent)" }}>
            <div
              data-testid="long-artifact-content"
              role={showAll ? "region" : undefined}
              aria-label={showAll ? t("{label} full content", { label }) : undefined}
              tabIndex={showAll ? 0 : undefined}
              className="px-3 py-2 text-xs"
              style={{
                color: "var(--ct-fg)",
                ...boundedMessageLayout(`${LONG_ARTIFACT_PREVIEW_MAX_HEIGHT}px`, showAll || fullscreen),
                overflowX: "auto",
              }}
            >
              {markdown ? (
                <div className="text-sm leading-relaxed">
                  <RichMarkdown text={fullscreen ? text : visibleText} />
                </div>
              ) : (
                <pre className={`${PRE_WRAP_CLASS} m-0 font-mono`}><LinkifiedText text={fullscreen ? text : visibleText} /></pre>
              )}
            </div>
            {hasFullView && !fullscreen && (
              <div className="flex justify-center border-t px-3 py-1.5" style={{ borderColor: "color-mix(in srgb, var(--ct-muted-fg, #8b949e) 12%, transparent)" }}>
                <button
                  type="button"
                  data-testid="long-artifact-show-all"
                  className="rounded px-2 py-1 text-[11px]"
                  style={{ color: "var(--ct-accent)", background: "var(--ct-hover)" }}
                  onClick={() => setShowAll((current) => !current)}
                >
                  {showAll ? t("Show preview") : t("Show all")}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
    )}</ExpandableReader>
  );
}

export { inferCodeLanguage, languageForEdits, languageFromPath } from "./codeLanguage";

/** Last non-empty line of a tool result — used for the compact inline tail. */
export function lastNonEmptyLine(text: string): string {
  const lines = text.replace(/\r/g, "").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i].trim();
    if (trimmed) return trimmed;
  }
  return "";
}

/** File icon SVG for attachment badges. */
export function FileIcon({ className = "" }: { className?: string }) {
  return <File className={className} size={12} strokeWidth={2} />;
}

export const fileName = attachmentPathName;

/**
 * Render user message content, replacing file attachment markers with badges.
 * Marker format: \x00«file:/path/to/file» — uses NUL + guillemets to avoid
 * false positives with any user-typed text, markdown, or code.
 */
export interface ParsedVoice {
  transcript: string | null;
  note: string | null;
  fileUrl: string | null;
  fileName: string | null;
}

/** Parse the CodeTerm voice marker so the chat can show a voice card instead
 *  of the raw marker string. Returns null when the text isn't a voice line. */
export function parseVoiceMessage(content: string): ParsedVoice | null {
  const m = parseMarker(content.trim());
  if (!m || m.kind !== "voice") return null;
  const fileUrl = m.attrs.file ?? null;
  const untranscribed = m.attrs.status === "untranscribed";
  const payload = m.payload.trim() || null;
  return {
    transcript: untranscribed ? null : payload,
    note: untranscribed ? payload : null,
    fileUrl,
    fileName: fileUrl ? fileName(fileUrl) : null,
  };
}

export function VoiceCard({ v, renderText }: { v: ParsedVoice; renderText?: (text: string) => React.ReactNode }) {
  const [playError, setPlayError] = useState("");
  const play = async () => {
    if (!v.fileUrl) return;
    try {
      await openLocalArtifact(v.fileUrl);
      setPlayError("");
    } catch (error) {
      setPlayError(error instanceof Error ? error.message : String(error));
    }
  };
  return (
    <div className="flex flex-col gap-1">
      <div
        className="flex flex-wrap items-center gap-1.5 text-[11px] min-w-0 max-w-full"
        style={{ color: "var(--ct-muted-fg)" }}
      >
        <Mic size={13} strokeWidth={2} className="shrink-0" />
        <span className="opacity-80 font-medium shrink-0">Voice</span>
        {v.fileUrl && localArtifactOpeningAvailable() && (
          <button type="button" aria-label="Play voice note" title="Open audio in player" onClick={play}>
            <Play size={13} aria-hidden />
          </button>
        )}
        {v.fileName && (
          <span className="opacity-40 font-mono min-w-0 break-all [overflow-wrap:anywhere]">{v.fileName}</span>
        )}
      </div>
      {playError && <span role="alert">{playError}</span>}
      {v.transcript ? (
        <pre className={`${PRE_WRAP_CLASS} font-[inherit] m-0 select-text`}>{renderText ? renderText(v.transcript) : v.transcript}</pre>
      ) : (
        <span className="text-[11px] italic" style={{ color: "var(--ct-muted-fg)" }}>
          {v.note ?? t("voice note")}
        </span>
      )}
    </div>
  );
}

export interface ParsedPluginConfig {
  pluginId: string;
  name: string;
  body: string;
}

/** Parse the CodeTerm `plugin_config` marker so the chat can show a Configure
 *  card instead of the raw (core-wrapped) marker string. Returns null when the
 *  text isn't a plugin_config line. */
export function parsePluginConfigMessage(content: string): ParsedPluginConfig | null {
  const m = parseMarker(content.trim());
  if (!m || m.kind !== "plugin_config" || !m.attrs.plugin) return null;
  return {
    pluginId: m.attrs.plugin,
    name: m.attrs.name ?? m.attrs.plugin,
    body: m.payload,
  };
}

export function PluginConfigCard({ c, renderText }: { c: ParsedPluginConfig; renderText?: (text: string) => React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <div
        className="flex flex-wrap items-center gap-1.5 text-[11px] min-w-0 max-w-full"
        style={{ color: "var(--ct-muted-fg)" }}
      >
        <Settings size={13} strokeWidth={2} className="shrink-0" />
        <span className="opacity-80 font-medium shrink-0">{t("Configure {name}", { name: c.name })}</span>
      </div>
      <pre className={`${PRE_WRAP_CLASS} font-[inherit] m-0 select-text`}>{renderText ? renderText(c.body) : c.body}</pre>
    </div>
  );
}

export function renderUserContent(rawContent: string, parseTransport = true, renderText?: (text: string) => React.ReactNode): React.ReactNode {
  // A voice marker's escaped <transcript> element is not a protocol excerpt; parse it before DS scanning.
  const voice = parseTransport ? parseVoiceMessage(decodeCliMessageText(rawContent)) : null;
  if (voice) return <VoiceCard v={voice} renderText={renderText} />;
  return <DsText text={rawContent} renderText={(source) => renderPlainUserContent(source, parseTransport, renderText)} />;
}

function renderPlainUserContent(rawContent: string, parseTransport: boolean, renderText?: (text: string) => React.ReactNode): React.ReactNode {
  const content = decodeCliMessageText(rawContent);
  if (hasTaskStrides(content)) {
    const strideParts = splitTaskStrides(content);
    if (strideParts.some((part) => part.type === "strides")) {
      return (
        <>
          {strideParts.map((part, index) =>
            part.type === "strides" ? (
              <TaskStridesBlock key={index} block={part.block} />
            ) : (
              <React.Fragment key={index}>{renderPlainUserContent(part.text, parseTransport, renderText)}</React.Fragment>
            ),
          )}
        </>
      );
    }
  }
  const discussion = parseAttachedDiscussionDoc(content);
  if (discussion) return <AttachedDiscussionDocView doc={discussion} />;
  const voice = parseTransport ? parseVoiceMessage(content) : null;
  if (voice) return <VoiceCard v={voice} renderText={renderText} />;
  const pluginConfig = parseTransport ? parsePluginConfigMessage(content) : null;
  if (pluginConfig) return <PluginConfigCard c={pluginConfig} renderText={renderText} />;
  // Non-voice attachment markers (photo/document/video/file) → file badge.
  const mk = parseTransport ? parseMarker(content.trim()) : null;
  if (mk && ["photo", "file", "document", "video", "audio", "sticker"].includes(mk.kind)) {
    const fp = mk.attrs.file ?? "";
    const name = mk.attrs.name || (fp ? fileName(fp) : mk.kind);
    return (
      <div
        className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[11px]"
        style={{
          background: "color-mix(in srgb, var(--ct-fg, #c9d1d9) 12%, transparent)",
          color: "var(--ct-fg)",
        }}
        title={fp}
      >
        <FileIcon />
        <span className="font-medium">{name}</span>
        <span className="opacity-50 uppercase">{mk.kind}</span>
      </div>
    );
  }
  const attachRe = /(?:\x00\u00ABfile:([^\u00BB]+)\u00BB|\[attached:\s*([^\]]+)\])/g;
  const parts: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = attachRe.exec(content)) !== null) {
    const before = content.slice(lastIndex, match.index);
    if (before) {
      parts.push(<pre key={key++} className={`${PRE_WRAP_CLASS} font-[inherit] m-0 select-text`}>{renderText ? renderText(before) : before}</pre>);
    }
    const filePath = (match[1] || match[2]).trim();
    const name = fileName(filePath);
    const ext = name.split(".").pop()?.toUpperCase() || "FILE";
    parts.push(
      <div
        key={key++}
        className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 mt-1 text-[11px]"
        style={{
          background: "color-mix(in srgb, var(--ct-fg, #c9d1d9) 12%, transparent)",
          color: "var(--ct-fg)",
        }}
        title={filePath}
      >
        <FileIcon />
        <span className="font-medium">{name}</span>
        <span className="opacity-50">{ext}</span>
      </div>,
    );
    lastIndex = match.index + match[0].length;
  }

  const rest = content.slice(lastIndex);
  if (rest) {
    parts.push(<pre key={key++} className={`${PRE_WRAP_CLASS} font-[inherit] m-0 select-text`}>{renderText ? renderText(rest) : rest}</pre>);
  }

  if (parts.length === 0) {
    return <pre className={`${PRE_WRAP_CLASS} font-[inherit] m-0 select-text`}>{renderText ? renderText(content) : content}</pre>;
  }

  return <>{parts}</>;
}

/** Compact image indicator for standalone image messages. */
export function ImageBadge() {
  return (
    <span
      className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs"
      style={{ background: "var(--ct-surface)", color: "var(--ct-muted-fg)" }}
    >
      <Image size={14} strokeWidth={2} />
      <span className="opacity-70">Image</span>
    </span>
  );
}

/** Renders slash-command blocks (name chip, optional args/stdout). */
export function CommandBody({ commands, body }: { commands: SlashCommand[]; body: string }) {
  return (
    <div className="space-y-2">
      {commands.map((c, i) => (
        <div key={i} className="space-y-1.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <code
              className="rounded-full px-2 py-0.5 font-mono text-xs font-medium"
              style={{
                background: "color-mix(in srgb, var(--ct-accent) 14%, transparent)",
                color: "color-mix(in srgb, var(--ct-accent) 70%, var(--ct-fg))",
              }}
            >
              {c.name}
            </code>
            {c.args && <span className="min-w-0 break-words font-mono text-xs" style={{ color: "var(--ct-muted-fg)" }}>{c.args}</span>}
          </div>
          {c.stdout && (
            <pre
              className={`m-0 rounded-[10px] px-2.5 py-2 font-mono text-xs ${PRE_WRAP_CLASS}`}
              style={{
                background: "color-mix(in srgb, var(--ct-fg) 4%, transparent)",
                color: "color-mix(in srgb, var(--ct-fg) 82%, var(--ct-muted-fg))",
              }}
            >
              {c.stdout}
            </pre>
          )}
        </div>
      ))}
      {body.trim() && (
        <div className="text-sm" style={{ color: "var(--ct-muted-fg)" }}>{body}</div>
      )}
    </div>
  );
}

// Model family → avatar glyph + accent (self-contained; no provider registry).
export function modelAvatar(model?: string): { glyph: string; color: string } {
  const m = (model ?? "").toLowerCase();
  if (m.includes("opus")) return { glyph: "Op", color: "#d2a24c" };   // amber
  if (m.includes("sonnet")) return { glyph: "So", color: "#5b9bf5" }; // blue
  if (m.includes("haiku")) return { glyph: "Ha", color: "#4ec98c" };  // green
  if (m.includes("codex") || m.includes("gpt") || m.includes("o1") || m.includes("o3"))
    return { glyph: "Cx", color: "#b07ce8" };                         // violet
  if (m.includes("gemini")) return { glyph: "Ge", color: "#e88c5a" }; // orange
  const initial = (model ?? "").replace(/[^a-z0-9]/gi, "").slice(0, 2);
  return { glyph: initial ? initial[0].toUpperCase() + (initial[1] ?? "") : "·", color: "#8b949e" };
}

export function ModelAvatar({ model }: { model?: string }) {
  const { glyph, color } = modelAvatar(model);
  return (
    <span
      aria-hidden
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        width: 18,
        height: 18,
        borderRadius: "50%",
        fontSize: 8.5,
        fontWeight: 700,
        fontFamily: "var(--ct-mono, ui-monospace, monospace)",
        letterSpacing: "-0.5px",
        color,
        background: `color-mix(in srgb, ${color} 16%, transparent)`,
        border: `1px solid color-mix(in srgb, ${color} 45%, transparent)`,
        flexShrink: 0,
      }}
    >
      {glyph}
    </span>
  );
}
