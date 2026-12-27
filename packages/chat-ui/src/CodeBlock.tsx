import { ExpandableReader } from "./ExpandableReader";
import { BoundedMessageContent } from "./BoundedMessageContent";
import {
  readChatRowUiValue,
  resolveChatRowUiKey,
  stableContentHash,
  useChatRowUiScope,
  usePersistedRowUiState,
} from "./chatRowUiState";
import React, { useState, useMemo, useCallback, useEffect, useRef } from "react";
import { useFullscreenViewer } from "./FullscreenOverlay";
import { ChevronDown, Copy, Check } from "lucide-react";
import { copyCodeText } from "./copyCodeText";
import { SyntaxHighlighter } from "./syntaxHighlighter";
import { themeAwarePrismStyle, SYNTAX_HIGHLIGHT_ROOT_CLASS } from "./syntaxTheme";
import { HIGHLIGHT_LINE_LIMIT, highlightSourceEligible } from "./highlightBudget";
import { inferCodeLanguage, languageFromInfoString } from "./codeLanguage";
import {
  detectMermaidTheme,
  ensureMermaidInitialized,
  ensureMermaidLoaded,
  getCachedMermaidRender,
  getMermaidRenderCandidates,
  MERMAID_RENDER_LENGTH_LIMIT,
  remapMermaidSvgSourceId,
  removeMermaidRenderArtifacts,
  setCachedMermaidRender,
  type MermaidThemeMode,
} from "./MermaidBlock";
import { MermaidCanvas } from "./MermaidCanvas";
import { t } from "@codeterm/chat-core";

export const PRE_WRAP_CLASS = "whitespace-pre-wrap break-words [overflow-wrap:anywhere]";

export const LONG_CODE_PREVIEW_LINES = HIGHLIGHT_LINE_LIMIT;
const CODE_PREVIEW_HEAD_LINES = 8;
const CODE_PREVIEW_TAIL_LINES = 8;
export const CODE_BLOCK_DEFAULT_MAX_HEIGHT = "500px";
export const MERMAID_BLOCK_MAX_HEIGHT = "72rem";
const CODE_BLOCK_PLAIN_FALLBACK_THRESHOLD = 200_000;

let mobileMediaQuery: MediaQueryList | null = null;
let mediaQueryListener: (() => void) | null = null;
let mobileViewport = false;
const mobileViewportSubscribers = new Set<(value: boolean) => void>();
function getMobileViewport(): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  if (!mobileMediaQuery) {
    mobileMediaQuery = window.matchMedia("(max-width: 768px)");
    mobileViewport = mobileMediaQuery.matches;
  }
  return mobileViewport;
}

function subscribeMobileViewport(listener: (value: boolean) => void): () => void {
  if (typeof window === "undefined") {
    listener(false);
    return () => {};
  }
  listener(getMobileViewport());
  mobileViewportSubscribers.add(listener);

  if (!mediaQueryListener && mobileMediaQuery) {
    mediaQueryListener = () => {
      mobileViewport = mobileMediaQuery!.matches;
      for (const cb of mobileViewportSubscribers) {
        cb(mobileViewport);
      }
    };
    mobileMediaQuery.addEventListener("change", mediaQueryListener);
  }

  return () => {
    mobileViewportSubscribers.delete(listener);
    if (mobileViewportSubscribers.size === 0 && mediaQueryListener && mobileMediaQuery) {
      mobileMediaQuery.removeEventListener("change", mediaQueryListener);
      mediaQueryListener = null;
      mobileMediaQuery = null;
    }
  };
}

export function lineCount(text: string): number {
  if (!text) return 0;
  return text.split("\n").length;
}

function isToolTraceLanguage(language: string): boolean {
  const normalized = language.trim().toLowerCase();
  return normalized === "tool" || normalized.endsWith("-tool");
}

type CodeContentProps = {
  fullSize: boolean;
  reading?: boolean;
  maxHeight: string;
  displayedText: string;
  language: string;
  mermaidMode: boolean;
  wrapLines?: boolean;
  showLineNumbers?: boolean;
  forcePlainText?: boolean;
  explicitHighlight?: boolean;
  mermaidSvg: string | null;
  shouldDisplayMermaid: boolean;
  showMermaidFallback: boolean;
  suppressMermaidErrorOutput: boolean;
  bodyStateKey?: string;

};

const CodeBlockContent = React.memo(function CodeBlockContent({
  fullSize,
  reading = false,
  maxHeight,
  displayedText,
  language,
  mermaidMode,
  wrapLines = false,
  showLineNumbers = false,
  forcePlainText = false,
  explicitHighlight = false,
  mermaidSvg,
  shouldDisplayMermaid,
  showMermaidFallback,
  suppressMermaidErrorOutput,
  bodyStateKey,
}: CodeContentProps) {
  const resolvedLanguage = language !== "text" ? language : inferCodeLanguage(null, displayedText);
  if (forcePlainText) {
    return (
      <BoundedMessageContent collapsedHeight={maxHeight} unbounded={fullSize} stateKey={bodyStateKey}
        className={`min-w-0 w-full max-w-full select-text ${fullSize ? "overflow-auto" : ""}`}
        style={{ maxHeight: fullSize ? "100%" : maxHeight }}
      >
        <pre
          className="m-0 w-max min-w-full whitespace-pre px-3 pb-2.5 pt-1 font-mono text-xs leading-[1.4]"
          style={{
            background: "var(--ct-bg)",
            color: "var(--ct-fg)",
            whiteSpace: wrapLines ? "pre-wrap" : "pre",
            width: wrapLines ? "100%" : undefined,
            overflowWrap: wrapLines ? "anywhere" : undefined,
          }}
        >
          {showLineNumbers ? displayedText.replace(/\n$/, "").split("\n").map((line, index) => <span key={index} className="grid grid-cols-[4ch_minmax(0,1fr)]">
            <span aria-hidden="true" className="select-none pr-2 text-right text-[var(--ct-muted-fg)]">{index + 1}</span><span>{line || " "}</span>
          </span>) : displayedText}
        </pre>
      </BoundedMessageContent>
    );
  }
  return (
    <BoundedMessageContent collapsedHeight={maxHeight} unbounded={fullSize} stateKey={bodyStateKey}
      className={`${SYNTAX_HIGHLIGHT_ROOT_CLASS} min-w-0 w-full max-w-full select-text ${fullSize && !reading ? "h-full overflow-hidden" : ""}`}
      style={{ maxHeight: reading ? "none" : fullSize ? "100%" : maxHeight }}
    >
      {suppressMermaidErrorOutput ? null : shouldDisplayMermaid ? (
        <div className="px-2 py-1.5" style={{ color: "var(--ct-fg)" }} dangerouslySetInnerHTML={{ __html: mermaidSvg ?? "" }} />
      ) : (
        <>
          {showMermaidFallback && mermaidMode && (
            <div className="px-2 py-1.5 text-xs opacity-70">Rendering mermaid…</div>
          )}
          <SyntaxHighlighter
            explicitHighlight={explicitHighlight}
            language={resolvedLanguage}
            showLineNumbers={showLineNumbers}
            lineNumberStyle={{ color: "var(--ct-muted-fg)", userSelect: "none" }}
            style={themeAwarePrismStyle}
            useInlineStyles={false}
            PreTag="div"
            customStyle={{
              margin: 0,
              borderRadius: 0,
              padding: reading ? "0" : "0.25rem 0.75rem 0.625rem",
              fontSize: reading ? "0.8125rem" : "0.75rem",
              lineHeight: reading ? "1.65" : "1.4",
              background: reading ? "transparent" : "var(--ct-bg)",
              width: wrapLines ? "100%" : "max-content",
              minWidth: "100%",
              maxWidth: wrapLines ? "100%" : "none",
              whiteSpace: wrapLines ? "pre-wrap" : "pre",
              overflowWrap: wrapLines ? "anywhere" : "normal",
              wordBreak: wrapLines ? "break-word" : "normal",
            }}
            codeTagProps={{
              style: {
                fontFamily: "inherit",
                whiteSpace: wrapLines ? "pre-wrap" : "pre",
                overflowWrap: wrapLines ? "anywhere" : "normal",
                wordBreak: wrapLines ? "break-word" : "normal",
              },
            }}
          >
            {displayedText}
          </SyntaxHighlighter>
        </>
      )}
    </BoundedMessageContent>
  );
});

export function CodeBlock({
  text,
  language: infoString = "text",
  maxHeight = CODE_BLOCK_DEFAULT_MAX_HEIGHT,
  collapsible = false,
  collapseAfterLines = 20,
  wrapLines = false,
  showLineNumbers = false,
  fullscreenAside,
  stateKey,
}: {
  text: string;
  language?: string;
  maxHeight?: string;
  collapsible?: boolean;
  collapseAfterLines?: number;
  wrapLines?: boolean;
  showLineNumbers?: boolean;
  /** Describes the code beside the fullscreen reading view (outline, ports, limits); shown when there is room. */
  fullscreenAside?: React.ReactNode;
  stateKey?: string;
}) {
  const outerFullscreen = useFullscreenViewer();
  const language = languageFromInfoString(infoString);
  const normalizedText = useMemo(() => text.replace(/\r/g, ""), [text]);
  const codeLines = useMemo(() => normalizedText.replace(/\n$/, "").split("\n"), [normalizedText]);
  const lineCountValue = codeLines.length || 1;
  const mermaidMode = language.toLowerCase() === "mermaid";
  const canCollapse = collapsible && !mermaidMode && lineCountValue > collapseAfterLines;
  const rowScope = useChatRowUiScope();
  const blockSlot = stateKey ?? `code:${language}:${stableContentHash(normalizedText)}`;
  const resolvedBlockKey = resolveChatRowUiKey(rowScope, blockSlot);
  const [isMobileViewport, setIsMobileViewport] = useState(() => getMobileViewport());
  const defaultExpanded = !canCollapse || !isMobileViewport;
  const expandedKey = resolvedBlockKey ? `${resolvedBlockKey}:expanded` : undefined;
  const [expanded, setExpanded] = usePersistedRowUiState<boolean>(
    `${blockSlot}:expanded`,
    defaultExpanded,
    expandedKey,
  );
  const [richRequested, setRichRequested] = usePersistedRowUiState<boolean>(
    `${blockSlot}:rich`,
    false,
    resolvedBlockKey ? `${resolvedBlockKey}:rich` : undefined,
  );
  const [copied, setCopied] = useState(false);
  const [mermaidError, setMermaidError] = useState<string | null>(null);
  const [mermaidSvg, setMermaidSvg] = useState<string | null>(null);
  const [mermaidLoading, setMermaidLoading] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const [mermaidTheme, setMermaidTheme] = useState<MermaidThemeMode>(() => detectMermaidTheme());
  const mermaidCandidates = useMemo(() => (mermaidMode ? getMermaidRenderCandidates(normalizedText) : []), [mermaidMode, normalizedText]);
  const mermaidRenderKey = mermaidCandidates.join("\u0000");
  const highlightEligible = highlightSourceEligible(normalizedText, richRequested);
  const shouldUsePlainRenderer = (!mermaidMode && (normalizedText.length > CODE_BLOCK_PLAIN_FALLBACK_THRESHOLD || isToolTraceLanguage(language) || !highlightEligible))
    || (mermaidMode && (mermaidCandidates[0]?.length ?? 0) > MERMAID_RENDER_LENGTH_LIMIT);
  const copyTimer = useRef<number | null>(null);
  const mermaidNodeId = useMemo(() => `ct-mermaid-${Math.random().toString(36).slice(2, 11)}`, []);
  const copyText = useCallback(async (event: React.MouseEvent) => {
    event.stopPropagation();
    await copyCodeText(text);
    setCopied(true);
    if (copyTimer.current) {
      window.clearTimeout(copyTimer.current);
    }
    copyTimer.current = window.setTimeout(() => {
      setCopied(false);
    }, 1400);
  }, [text]);

  useEffect(() => {
    return subscribeMobileViewport((value) => {
      setIsMobileViewport(value);
    });
  }, []);

  useEffect(() => {
    return () => {
      if (copyTimer.current) {
        window.clearTimeout(copyTimer.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!mermaidMode || typeof document === "undefined") return;
    const sync = () => {
      const next = detectMermaidTheme(rootRef.current);
      setMermaidTheme((prev) => (prev === next ? prev : next));
    };
    sync();
    if (typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-ct-theme", "data-theme", "style"] });
    const scoped = rootRef.current?.closest?.("[data-theme]");
    if (scoped && scoped !== document.documentElement) {
      observer.observe(scoped, { attributes: true, attributeFilter: ["data-theme"] });
    }
    return () => observer.disconnect();
  }, [mermaidMode]);

  useEffect(() => {
    if (!mermaidMode || !expanded || shouldUsePlainRenderer || mermaidCandidates.length === 0) {
      return;
    }

    const primaryCandidate = mermaidCandidates[0];
    const cachedSvgCandidate = mermaidCandidates.find((candidate) => {
      const cached = getCachedMermaidRender(candidate, mermaidTheme);
      return !!cached?.svg;
    });
    if (cachedSvgCandidate) {
      const cached = getCachedMermaidRender(cachedSvgCandidate, mermaidTheme);
      const cachedSvg = cached!.sourceId
        ? remapMermaidSvgSourceId(cached!.svg as string, cached!.sourceId, mermaidNodeId)
        : cached!.svg;
      setMermaidLoading(false);
      setMermaidError(null);
      setMermaidSvg(cachedSvg);
      return;
    }

    const allCachedErrors = mermaidCandidates.every((candidate) => {
      const cached = getCachedMermaidRender(candidate, mermaidTheme);
      return cached !== undefined && cached.svg === null;
    });
    if (allCachedErrors) {
      removeMermaidRenderArtifacts(mermaidNodeId);
      const firstError = mermaidCandidates
        .map((candidate) => getCachedMermaidRender(candidate, mermaidTheme)?.error)
        .find((value) => value);
      setMermaidLoading(false);
      setMermaidError(firstError ?? "Mermaid parse error");
      setMermaidSvg(null);
      return;
    }

    let cancelled = false;
    setMermaidLoading(true);
    setMermaidError(null);
    setMermaidSvg(null);
    (async () => {
      let lastError: string | null = null;
      try {
        await ensureMermaidLoaded();
        if (cancelled) return;
        ensureMermaidInitialized(mermaidTheme);
        const mermaid = (window as {
          mermaid?: {
            render?: (...args: unknown[]) => unknown;
          };
        }).mermaid;
        if (!mermaid?.render) {
          throw new Error("Mermaid runtime not available");
        }
        for (const candidate of mermaidCandidates) {
          if (cancelled) return;
          const cached = getCachedMermaidRender(candidate, mermaidTheme);
          if (cached?.svg === null) {
            continue;
          }
          try {
            removeMermaidRenderArtifacts(mermaidNodeId);
            const rendered = (await Promise.resolve(mermaid.render(mermaidNodeId, candidate) as Promise<{ svg: string } | string>));
            removeMermaidRenderArtifacts(mermaidNodeId);
            if (cancelled) return;
            const svg = typeof rendered === "string" ? rendered : rendered.svg;
            setCachedMermaidRender(candidate, { svg, sourceId: mermaidNodeId }, mermaidTheme);
            setMermaidSvg(svg);
            setMermaidError(null);
            return;
          } catch (candidateError) {
            removeMermaidRenderArtifacts(mermaidNodeId);
            const message = candidateError instanceof Error ? candidateError.message : t("Mermaid parse error");
            lastError = message;
            setCachedMermaidRender(candidate, { svg: null, error: message }, mermaidTheme);
          }
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : "Mermaid parse error";
      } finally {
        removeMermaidRenderArtifacts(mermaidNodeId);
        if (!cancelled) {
          setMermaidLoading(false);
          if (lastError) {
            const message = lastError;
            setMermaidError(message);
            if (primaryCandidate) {
              setCachedMermaidRender(primaryCandidate, { svg: null, error: message }, mermaidTheme);
            }
          }
        }
      }
    })();

    return () => {
      cancelled = true;
      removeMermaidRenderArtifacts(mermaidNodeId);
    };
  }, [mermaidMode, expanded, shouldUsePlainRenderer, mermaidRenderKey, mermaidNodeId, mermaidCandidates.length, mermaidTheme]);


  const prevCollapseInputsRef = useRef({ canCollapse, isMobileViewport });
  useEffect(() => {
    const prev = prevCollapseInputsRef.current;
    prevCollapseInputsRef.current = { canCollapse, isMobileViewport };
    if (prev.canCollapse === canCollapse && prev.isMobileViewport === isMobileViewport) return;
    if (!canCollapse) {
      setExpanded(true);
      return;
    }
    if (expandedKey && readChatRowUiValue<boolean>(expandedKey) !== undefined) return;
    setExpanded(!isMobileViewport);
  }, [canCollapse, isMobileViewport, expandedKey, setExpanded]);

  const isCollapsed = canCollapse && !expanded;
  const displayedText = useMemo(() => {
    if (!isCollapsed || lineCountValue <= CODE_PREVIEW_HEAD_LINES + CODE_PREVIEW_TAIL_LINES + 1) {
      return normalizedText;
    }
    const head = codeLines.slice(0, CODE_PREVIEW_HEAD_LINES).join("\n");
    const tail = codeLines.slice(-CODE_PREVIEW_TAIL_LINES).join("\n");
    return `${head}\n...\n${tail}`;
  }, [isCollapsed, lineCountValue, codeLines, normalizedText]);

  const showMermaidFallback = mermaidMode && !shouldUsePlainRenderer && !mermaidError && !mermaidSvg;
  const shouldDisplayMermaid = mermaidMode && !shouldUsePlainRenderer && expanded && mermaidSvg !== null;
  const suppressMermaidErrorOutput = mermaidMode && !shouldUsePlainRenderer && mermaidError !== null && mermaidSvg === null;
  return (
    <ExpandableReader label={mermaidMode ? t("Fullscreen Mermaid diagram") : t("Fullscreen code")} openerPlacement="header" onOpen={() => { setExpanded(true); setRichRequested(true); }}>{(fullscreen, opener) => (
    <div ref={rootRef} className="min-w-0 w-full max-w-full" data-testid="chat-code-block" data-code-language={language}>
      <div className="ct-reader-surface min-w-0 w-full max-w-full overflow-hidden rounded-md border border-[var(--ct-border)]" style={{ background: "var(--ct-bg)" }}>
        <div data-testid="chat-code-toolbar" className="ct-reader-row flex select-none items-center gap-1.5 px-3 pb-1 pt-2 text-[11px] leading-4" style={{ color: "var(--ct-muted-fg)" }}>
          <span className="inline-flex min-w-0 items-baseline gap-1.5">
            <span className="font-medium" style={{ color: "var(--ct-fg)" }}>Code</span>
            <span className="opacity-70">{language}</span>
            <span className="opacity-70">·</span>
            <span className="opacity-70">{lineCountValue} {lineCountValue === 1 ? "line" : "lines"}</span>
          </span>
          <span className="ml-auto" />
          {opener}
          {canCollapse && (
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                if (!expanded) setRichRequested(true);
                setExpanded((value) => !value);
              }}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors duration-150 hover:brightness-110"
              style={{ color: "var(--ct-muted-fg)" }}
            >
              <ChevronIcon expanded={expanded} />
              <span>{expanded ? t("Hide") : t("Show all")}</span>
            </button>
          )}
          <button
            type="button"
            onClick={copyText}
            aria-label="Copy code"
            title={copied ? t("Copied") : t("Copy code")}
            className="ct-code-copy inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors duration-150"
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
            <span>{copied ? t("Copied") : t("Copy")}</span>
          </button>

        </div>
        {!mermaidMode && !highlightEligible && <button type="button" onClick={() => { setRichRequested(true); setExpanded(true); }}
          className="select-none px-2 py-1 text-xs" aria-label="Highlight code">Highlight code</button>}
        {fullscreen && mermaidMode && shouldDisplayMermaid ? <div style={{ height: "75dvh" }}><MermaidCanvas svg={mermaidSvg!} /></div> : <div className={fullscreen ? "ct-code-reader" : undefined} data-testid={fullscreen ? "code-reader" : undefined}>
        {fullscreen && fullscreenAside && <aside className="ct-code-reader__aside" aria-label="About this code">{fullscreenAside}</aside>}
        <div className={fullscreen ? "ct-code-reader__stage" : undefined}><div className={fullscreen ? "ct-code-reader__sheet" : undefined}><CodeBlockContent
          wrapLines={wrapLines}
          showLineNumbers={fullscreen || showLineNumbers}
          fullSize={fullscreen || Boolean(outerFullscreen)}
          reading={fullscreen}
          maxHeight={maxHeight}
          displayedText={fullscreen || outerFullscreen ? normalizedText : displayedText}
          language={language}
          mermaidMode={mermaidMode}
          mermaidSvg={mermaidSvg}
          forcePlainText={shouldUsePlainRenderer}
          explicitHighlight={richRequested}
          shouldDisplayMermaid={shouldDisplayMermaid}
          showMermaidFallback={showMermaidFallback}
          suppressMermaidErrorOutput={suppressMermaidErrorOutput}
          bodyStateKey={resolvedBlockKey ? `${resolvedBlockKey}:body` : undefined}
        /></div></div></div>}
        {showMermaidFallback && !mermaidError && mermaidLoading && (
          <div className="px-2 pb-1.5 text-[10px] opacity-60 text-[var(--ct-muted-fg)]">Rendering mermaid diagram...</div>
        )}
        {canCollapse && isCollapsed && !mermaidMode && !mermaidLoading && (
          <div className="select-none px-2 pb-1.5 text-[10px] opacity-60" style={{ color: "var(--ct-muted-fg)" }}>
            Showing preview of a long block. Expand to see all lines.
          </div>
        )}
        {canCollapse && isCollapsed && mermaidMode && (
          <div className="select-none px-2 pb-1.5 text-[10px] opacity-60" style={{ color: "var(--ct-muted-fg)" }}>
            Showing first and last lines only. Expand to render complete diagram.
          </div>
        )}
      </div>

    </div>
    )}</ExpandableReader>
  );
}

/** Chevron icon for collapsible sections. */
export function ChevronIcon({ expanded, className = "" }: { expanded: boolean; className?: string }) {
  return (
    <ChevronDown
      className={`w-3 h-3 flex-shrink-0 transition-transform duration-150 ${expanded ? "rotate-180" : ""} ${className}`}
      strokeWidth={1.5}
    />
  );
}
