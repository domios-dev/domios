import { ExpandableReader } from "../ExpandableReader";
import { ChevronRight } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { usePersistedRowUiState } from "../chatRowUiState";
import { thoughtPresentation } from "./thoughtModel";
import { RichMarkdown } from "../MarkdownBody";
import "./thoughtLine.css";

/** A thought still arriving holds three lines from its first word and shows its newest lines, the oldest fading out at
 *  the top, so the transcript never grows under the reader while it streams. Settled, it clamps to its first lines. */
const LIVE_WINDOW: CSSProperties = {
  height: 54,
  overflow: "hidden",
  display: "flex",
  flexDirection: "column",
  justifyContent: "flex-end",
  maskImage: "linear-gradient(to bottom, transparent 0, #000 16px)",
  WebkitMaskImage: "linear-gradient(to bottom, transparent 0, #000 16px)",
};

export function ThoughtLine({ text, expanded, onToggle, label = "Thinking", testId = "chat-thought", defaultExpanded = false, streaming = false }: {
  text: string;
  expanded?: boolean;
  onToggle?: (next: boolean) => void;
  label?: string;
  testId?: string;
  defaultExpanded?: boolean;
  streaming?: boolean;
}) {
  const [localExpanded, setLocalExpanded] = usePersistedRowUiState<boolean>(`thought:${label}`, defaultExpanded);
  const [clipped, setClipped] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const regionId = useId();
  const open = expanded ?? localExpanded;
  const toggle = onToggle ?? setLocalExpanded;
  const { headline, expandable } = thoughtPresentation(text);
  useLayoutEffect(() => {
    const element = body.current;
    if (!element || open) return;
    const measure = () => setClipped(element.scrollHeight > element.clientHeight + 1);
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [text, open]);
  if (!headline) return null;
  const canExpand = expandable || clipped || open;
  // While thoughts stream: the label shimmers in the accent and the body carries a flowing accent rail, so it is
  // unmistakably filling; a settled thought is quiet again.
  const caption = <span className="ct-thought-caption inline-flex items-center gap-2 text-[11px] leading-[16px]" data-streaming={streaming || undefined}>
    <span className="ct-thought-label">{label}</span>
    {streaming && <span role="status" aria-label="Receiving thoughts">
      <span className="activity-dots ct-phase-dots activity-dots--small activity-dots--streaming activity-dots--active" aria-hidden="true"><i /><i /><i /></span>
    </span>}
  </span>;
  return <ExpandableReader label={label} enabled={canExpand} openerPlacement="header">{(fullscreen, opener) => <div data-testid={testId} className="min-w-0 py-1">
    <div className="ct-reader-row ct-thought-row flex items-center justify-between">
    {canExpand ? <button type="button" aria-expanded={open} aria-controls={regionId}
      onClick={() => toggle(!open)} className="flex w-fit items-center gap-1 rounded text-left hover:brightness-125">
      {caption}<ChevronRight aria-hidden size={11} className={open ? "rotate-90" : ""} style={{ color: "var(--ct-muted-fg)" }} />
    </button> : caption}
    {opener}
    </div>
    <div ref={body} id={regionId} role="region" aria-label={label} aria-busy={streaming || undefined} data-testid="chat-thought-line"
      data-streaming={streaming || undefined}
      className="ct-thought-body m-0 break-words text-xs leading-[18px]"
      style={{ color: "var(--ct-muted-fg)", "--ct-fg": "var(--ct-muted-fg)", ...(!open && !fullscreen
        ? streaming ? LIVE_WINDOW : { display: "-webkit-box", WebkitBoxOrient: "vertical", WebkitLineClamp: 3, overflow: "hidden" } as const
        : { maxHeight: fullscreen ? "none" : 400, overflowY: "auto", overscrollBehavior: "contain", scrollbarGutter: "stable" }) } as CSSProperties & { "--ct-fg": string }}>
      <div data-testid="chat-thought-text"><RichMarkdown text={text} streaming={streaming} localArtifacts={false} interactivePreviews={false} /></div>
    </div>
  </div>}</ExpandableReader>;
}
