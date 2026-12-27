import { createContext, useContext, useId, useLayoutEffect, useRef, useState, type HTMLAttributes } from "react";
import { t } from "@codeterm/chat-core";
import { boundedMessageIsClipped, boundedMessageLayout } from "./boundedMessageModel";
import {
  readChatRowMeasurementHint,
  resolveChatRowUiKey,
  useChatRowUiScope,
  usePersistedRowUiState,
  writeChatRowMeasurementHint,
} from "./chatRowUiState";
import { ExpandableReader, useReaderHost } from "./ExpandableReader";
import { useFullscreenViewer } from "./FullscreenOverlay";

const MessageBoundsContext = createContext(false);

function directTextSnapshot(content: HTMLElement): string | null {
  let snapshot = "";
  let hasText = false;
  for (let node = content.firstChild; node; node = node.nextSibling) {
    if (node.nodeType === 3) {
      const value = node.nodeValue ?? "";
      if (value.length > 0) {
        hasText = true;
        snapshot += value;
      }
    }
  }
  return hasText ? snapshot : null;
}

export function useParentMessageBounds(): boolean {
  return useContext(MessageBoundsContext);
}

interface Props extends HTMLAttributes<HTMLElement> {
  collapsedHeight: string;
  as?: "div" | "pre";
  unbounded?: boolean;
  stateKey?: string;
}

export function BoundedMessageContent({ collapsedHeight, as: Tag = "div", unbounded = false, stateKey,
  children, style, hidden, id, ...props }: Props) {
  const readerHost = useReaderHost();
  const parentOwnsBounds = useParentMessageBounds();
  const fullscreen = useFullscreenViewer();
  const ownsBounds = !unbounded && !parentOwnsBounds;
  const generatedId = useId();
  const contentId = id ?? generatedId;
  const contentRef = useRef<HTMLElement | null>(null);
  const rowScope = useChatRowUiScope();
  const persistKey = resolveChatRowUiKey(rowScope, `bounded:${collapsedHeight}`, stateKey);
  const clipHintKey = persistKey ? `${persistKey}:clipped` : null;
  const [expanded, setExpanded] = usePersistedRowUiState<boolean>(
    `bounded:${collapsedHeight}`,
    false,
    persistKey ?? undefined,
  );
  const [clippedState, setClippedState] = useState<{ key: string | null; value: boolean }>(() => ({
    key: clipHintKey,
    value: clipHintKey ? (readChatRowMeasurementHint(clipHintKey) ?? false) : false,
  }));
  const clipped = clippedState.key === clipHintKey
    ? clippedState.value
    : (clipHintKey ? (readChatRowMeasurementHint(clipHintKey) ?? false) : false);
  if (clippedState.key !== clipHintKey) {
    setClippedState({ key: clipHintKey, value: clipped });
  }
  const observerRef = useRef<ResizeObserver | null>(null);
  const observedContentRef = useRef<HTMLElement | null>(null);
  const observedChildrenRef = useRef<Set<Element>>(new Set());
  const measureRef = useRef<(() => void) | null>(null);
  const lastDirectTextRef = useRef<string | null>(null);
  const syncedInLifecycleRef = useRef(false);

  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content || !ownsBounds || hidden) return;
    const measure = () => {
      const node = contentRef.current;
      if (!node || node.style.maxHeight === "none") return;
      const next = boundedMessageIsClipped(node.scrollHeight, node.clientHeight);
      if (clipHintKey) writeChatRowMeasurementHint(clipHintKey, next);
      setClippedState((prev) => (prev.key === clipHintKey && prev.value === next ? prev : { key: clipHintKey, value: next }));
    };
    measureRef.current = measure;
    measure();
    lastDirectTextRef.current = directTextSnapshot(content);
    syncedInLifecycleRef.current = true;
    if (typeof ResizeObserver === "undefined") {
      return () => {
        measureRef.current = null;
        lastDirectTextRef.current = null;
        syncedInLifecycleRef.current = false;
      };
    }
    const observer = new ResizeObserver(measure);
    observerRef.current = observer;
    observedContentRef.current = content;
    observer.observe(content);
    const observed = observedChildrenRef.current;
    observed.clear();
    for (let i = 0; i < content.children.length; i += 1) {
      const child = content.children[i];
      observer.observe(child);
      observed.add(child);
    }
    return () => {
      measureRef.current = null;
      lastDirectTextRef.current = null;
      syncedInLifecycleRef.current = false;
      observedContentRef.current = null;
      observed.clear();
      observer.disconnect();
      observerRef.current = null;
    };
  }, [Tag, hidden, ownsBounds, clipHintKey]);

  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content || !ownsBounds || hidden) return;
    if (syncedInLifecycleRef.current) {
      syncedInLifecycleRef.current = false;
      return;
    }
    const observer = observerRef.current;
    if (!observer) {
      measureRef.current?.();
      return;
    }
    let structureChanged = false;
    if (observedContentRef.current !== content) {
      if (observedContentRef.current) observer.unobserve(observedContentRef.current);
      observer.observe(content);
      observedContentRef.current = content;
      structureChanged = true;
    }
    const observed = observedChildrenRef.current;
    const nextChildren = content.children;
    let childrenChanged = nextChildren.length !== observed.size;
    if (!childrenChanged) {
      for (let i = 0; i < nextChildren.length; i += 1) {
        if (!observed.has(nextChildren[i])) {
          childrenChanged = true;
          break;
        }
      }
    }
    if (childrenChanged) {
      structureChanged = true;
      const current = new Set<Element>();
      for (let i = 0; i < nextChildren.length; i += 1) {
        const child = nextChildren[i];
        current.add(child);
        if (!observed.has(child)) {
          observer.observe(child);
          observed.add(child);
        }
      }
      for (const prev of Array.from(observed)) {
        if (!current.has(prev)) {
          observer.unobserve(prev);
          observed.delete(prev);
        }
      }
    }
    const directText = directTextSnapshot(content);
    const directTextChanged = directText !== lastDirectTextRef.current;
    lastDirectTextRef.current = directText;
    if (structureChanged || directTextChanged) {
      measureRef.current?.();
    }
  }, [children, Tag, hidden, ownsBounds, clipHintKey]);
  const content = (full = false) => (
    <Tag {...props} hidden={hidden} id={contentId} ref={(node: HTMLDivElement | HTMLPreElement | null) => { contentRef.current = node; }}
      data-bounded-message={!ownsBounds ? undefined : expanded ? "expanded" : "collapsed"}
      style={{ ...style, ...(!ownsBounds ? {} : boundedMessageLayout(collapsedHeight, expanded || full || Boolean(fullscreen))), ...(ownsBounds && clipped && !expanded && !full && !fullscreen ? { maskImage: "linear-gradient(to bottom, black calc(100% - 36px), transparent)", WebkitMaskImage: "linear-gradient(to bottom, black calc(100% - 36px), transparent)" } : {}) }}>
      {children}
    </Tag>
  );
  return (
    <MessageBoundsContext.Provider value={ownsBounds || parentOwnsBounds}>
    <div className="min-w-0 max-w-full" hidden={hidden} style={ownsBounds ? undefined : { display: "contents" }}>
      <ExpandableReader label={t("Message content")} openerPlacement="header" enabled={!readerHost && ownsBounds && !hidden && (clipped || expanded)}>
        {(full, opener) => <>
        {content(full)}
      {ownsBounds && !fullscreen && (clipped || expanded) && (
        <div className="ct-message-controls" hidden={full} style={full ? { display: "none" } : undefined}>
        <button type="button" aria-expanded={expanded} aria-controls={contentId}
          className="ct-message-expand text-xs text-[var(--ct-accent)]" onClick={() => {
            if (expanded && contentRef.current) contentRef.current.scrollTop = 0;
            setExpanded((value) => !value);
          }}>
          {expanded ? t("Show less") : t("Show all")}
        </button>
        {opener}
        </div>
      )}
        </>}
      </ExpandableReader>
    </div>
    </MessageBoundsContext.Provider>
  );
}
