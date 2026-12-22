import { ChevronDown, ChevronUp } from "lucide-react";
import { MotionInlineDots } from "./motion/MotionInlineDots";
import { useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import {
  readChatRowMeasurementHint,
  resolveChatRowUiKey,
  useChatRowUiScope,
  usePersistedRowUiState,
  writeChatRowMeasurementHint,
} from "./chatRowUiState";
import {
  ASSISTANT_MESSAGE_MAX_HEIGHT_PX,
  collapseScrollTopAdjustment,
  collapsibleBarView,
  collapsibleBodyLayout,
  shouldCollapseMessage,
} from "./collapsibleMessageModel";
import { useFullscreenViewer } from "./FullscreenOverlay";
import "./collapsibleMessage.css";

export interface CollapsibleMessageBodyProps {
  children: ReactNode;
  maxHeightPx?: number;
  streaming?: boolean;
  contentLength?: number;
  resetKey?: string;
  className?: string;
  style?: CSSProperties;
}

function readObservedHeight(
  entries: readonly ResizeObserverEntry[],
  inner: HTMLElement,
  clip: HTMLElement | null,
): number {
  const entry = entries[entries.length - 1];
  const boxHeight = entry?.borderBoxSize?.[0]?.blockSize ?? entry?.contentRect?.height ?? 0;
  if (boxHeight > 0) return boxHeight;
  return Math.max(inner.scrollHeight, clip?.scrollHeight ?? 0);
}

function findScrollContainer(node: HTMLElement | null): HTMLElement | null {
  const surface = node?.closest<HTMLElement>(".ct-chat-surface");
  if (surface) return surface;
  let current = node?.parentElement ?? null;
  while (current) {
    if (current.scrollHeight > current.clientHeight + 1) {
      const overflowY = typeof getComputedStyle === "function" ? getComputedStyle(current).overflowY : "";
      if (overflowY === "auto" || overflowY === "scroll") return current;
    }
    current = current.parentElement;
  }
  return null;
}

function useCollapsibleHeight(
  innerRef: RefObject<HTMLDivElement | null>,
  clipRef: RefObject<HTMLDivElement | null>,
  maxHeightPx: number,
  resetKey: string | undefined,
  hintKey: string | null,
  onShrinkBelowCap: () => void,
): { overflowing: boolean; measured: boolean } {
  const initialState = (key: string | null) => {
    const remembered = key ? readChatRowMeasurementHint(key) : undefined;
    return { key, overflowing: remembered ?? false, measured: remembered !== undefined };
  };
  const [state, setState] = useState(() => initialState(hintKey));
  const current = state.key === hintKey ? state : initialState(hintKey);
  if (state.key !== hintKey) setState(current);
  const onShrinkRef = useRef(onShrinkBelowCap);
  onShrinkRef.current = onShrinkBelowCap;

  useLayoutEffect(() => {
    const inner = innerRef.current;
    if (!inner) return;
    const apply = (measuredHeight: number) => {
      if (measuredHeight <= 0) return;
      const next = shouldCollapseMessage(measuredHeight, maxHeightPx);
      if (hintKey) writeChatRowMeasurementHint(hintKey, next);
      setState((prev) => (prev.key === hintKey && prev.overflowing === next && prev.measured
        ? prev
        : { key: hintKey, overflowing: next, measured: true }));
      if (!next) onShrinkRef.current();
    };
    apply(Math.max(inner.scrollHeight, clipRef.current?.scrollHeight ?? 0));
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      apply(readObservedHeight(entries, inner, clipRef.current));
    });
    observer.observe(inner);
    return () => observer.disconnect();
  }, [innerRef, clipRef, maxHeightPx, resetKey, hintKey]);

  return { overflowing: current.overflowing, measured: current.measured };
}

function useCollapseScrollStability(
  expanded: boolean,
  buttonRef: RefObject<HTMLButtonElement | null>,
) {
  const pendingAnchorRef = useRef<{ scrollEl: HTMLElement; beforeButtonTop: number } | null>(null);

  useLayoutEffect(() => {
    if (expanded) return;
    const anchor = pendingAnchorRef.current;
    if (!anchor) return;
    pendingAnchorRef.current = null;
    const afterButtonTop = buttonRef.current?.getBoundingClientRect().top;
    if (afterButtonTop == null) return;
    const nextScrollTop = collapseScrollTopAdjustment({
      beforeButtonTop: anchor.beforeButtonTop,
      afterButtonTop,
      scrollTop: anchor.scrollEl.scrollTop,
    });
    if (nextScrollTop !== null) anchor.scrollEl.scrollTop = nextScrollTop;
  }, [expanded, buttonRef]);

  return (container: HTMLElement | null) => {
    const scrollEl = findScrollContainer(container);
    const button = buttonRef.current;
    // Managed chat scrollers own disclosure anchoring so collapse never double-adjusts scrollTop.
    if (!scrollEl || !button || scrollEl.dataset.chatScrollManaged === "true") return;
    pendingAnchorRef.current = { scrollEl, beforeButtonTop: button.getBoundingClientRect().top };
  };
}

export function CollapsibleMessageBody({
  children,
  maxHeightPx = ASSISTANT_MESSAGE_MAX_HEIGHT_PX,
  streaming = false,
  contentLength,
  resetKey,
  className,
  style,
}: CollapsibleMessageBodyProps) {
  const fullscreen = useFullscreenViewer();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const clipRef = useRef<HTMLDivElement | null>(null);
  const innerRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const rowScope = useChatRowUiScope();
  const stateKey = resolveChatRowUiKey(rowScope, "collapsible", resetKey ? `collapsible:${resetKey}` : undefined);
  const hintKey = stateKey ? `${stateKey}:overflow:${maxHeightPx}` : null;
  const [expanded, setExpanded] = usePersistedRowUiState<boolean>("collapsible", false, stateKey ?? undefined);
  const contentId = useId();

  const { overflowing, measured } = useCollapsibleHeight(
    innerRef,
    clipRef,
    maxHeightPx,
    resetKey,
    hintKey,
    () => setExpanded((value) => (value ? false : value)),
  );
  const captureCollapseAnchor = useCollapseScrollStability(expanded, buttonRef);

  const view = collapsibleBarView({
    overflowing: !fullscreen && overflowing,
    expanded: !fullscreen && expanded,
    streaming,
    contentLength,
  });
  // Cap unexpanded height before measurement completes so tall rows never flash full height and clamp scrollTop.
  const capHeight = !fullscreen && !expanded && (!measured || overflowing);
  const clipLayout = collapsibleBodyLayout(maxHeightPx, view.isCollapsed, capHeight);

  const handleToggle = () => {
    if (expanded) {
      if (clipRef.current && clipRef.current.scrollTop !== 0) clipRef.current.scrollTop = 0;
      captureCollapseAnchor(containerRef.current);
    }
    setExpanded((value) => !value);
  };

  return (
    <div
      ref={containerRef}
      className="ct-collapsible-message"
      data-collapsible-state={view.isCollapsed ? "collapsed" : view.visible ? "expanded" : "natural"}
    >
      <div
        ref={clipRef}
        id={contentId}
        className={`ct-collapsible-message__clip${className ? ` ${className}` : ""}`}
        style={style ? { ...style, ...clipLayout } : clipLayout}
      >
        <div ref={innerRef} className="ct-collapsible-message__inner">
          {children}
        </div>
      </div>
      {view.visible && (
        <div
          className={`ct-collapsible-message__bar ${view.isCollapsed ? "ct-collapsible-message__bar--collapsed" : "ct-collapsible-message__bar--expanded"}`}
          data-streaming={view.showStreamingIndicator ? "true" : undefined}
        >
          {view.showStreamingIndicator && (
            <span className="ct-collapsible-message__status" role="status" aria-live="polite">
              <MotionInlineDots className="activity-dots ct-phase-dots activity-dots--small activity-dots--accent activity-dots--streaming activity-dots--active ct-collapsible-message__dots" />
              <span>Generating…</span>
              {view.streamingDetail && (
                <span className="ct-collapsible-message__length">{view.streamingDetail}</span>
              )}
            </span>
          )}
          <button
            ref={buttonRef}
            type="button"
            className="ct-collapsible-message__toggle"
            aria-expanded={expanded}
            aria-controls={contentId}
            onClick={handleToggle}
          >
            {expanded ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
            <span>{view.toggleLabel}</span>
          </button>
        </div>
      )}
    </div>
  );
}
