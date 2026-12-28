import { useVisibleSecondClock } from "@codeterm/chat-ui";
import { ArrowUp } from "lucide-react";
import { memo, useEffect, useRef, useState, type MouseEvent } from "react";
import { t } from "../../i18n";
import { usePrefersReducedMotion } from "../brand/usePrefersReducedMotion";
import { observeElementVisibility } from "../shared/elementVisibilityObserver";
import { liveTurnElapsedText, type ChatTurnTailView } from "./chatTurnTailModel";
import { useChatTurnTailView } from "./useChatTurnTail";

/** Isolated 1-second leaf: updates only its single text node, never re-rendering the transcript or live line. */
export function liveCompactionLabel(startedAtMs: number | null, now: number): string {
  const minutes = startedAtMs === null ? 0 : Math.max(0, Math.floor((now - startedAtMs) / 60_000));
  return minutes > 0 ? t("Compacting the conversation, {minutes} min", { minutes }) : t("Compacting the conversation…");
}

const CompactionLabel = memo(function CompactionLabel({ startedAtMs }: { startedAtMs: number | null }) {
  const now = useVisibleSecondClock(true);
  return <>{liveCompactionLabel(startedAtMs, now)}</>;
});

export const LiveTurnElapsed = memo(function LiveTurnElapsed({
  startedAtMs,
  className = "ct-chat-live-tail__time",
}: {
  startedAtMs: number | null;
  className?: string;
}) {
  const now = useVisibleSecondClock(startedAtMs !== null);
  const text = liveTurnElapsedText(startedAtMs, now);
  if (!text) return null;
  return <span className={className} aria-hidden="true">{text}</span>;
});

function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(() => (typeof document === "undefined" ? true : document.visibilityState !== "hidden"));
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibility = () => setVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);
  return visible;
}

/**
 * Single live turn status line at the end of the chat (or above the queue divider).
 * Plain text with CSS-only shimmer (paused off-screen, when hidden, or under reduced motion),
 * tabular turn elapsed time after 3 s, and whole-line reveal button when a running card is buried above.
 */
export const ChatLiveTail = memo(function ChatLiveTail({
  view,
  inline = false,
  revealElement,
}: {
  view: ChatTurnTailView;
  inline?: boolean;
  revealElement?: (element: HTMLElement, alignment: "center") => void;
}) {
  const reducedMotion = usePrefersReducedMotion();
  const docVisible = useDocumentVisible();
  const [onScreen, setOnScreen] = useState(true);
  const textRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    const node = textRef.current;
    if (!node || !view.shimmer || reducedMotion) {
      setOnScreen(true);
      return;
    }
    return observeElementVisibility(node, setOnScreen);
  }, [view.shimmer, reducedMotion]);

  const shimmerState = !view.shimmer
    ? "off"
    : !reducedMotion && docVisible && onScreen
      ? "active"
      : "paused";

  const reveal = (event: MouseEvent<HTMLButtonElement>) => {
    if (!view.revealMessageId) return;
    const surface = event.currentTarget.closest("[role=log]") ?? (revealElement ? null : document);
    const row = surface?.querySelector<HTMLElement>(
      `[data-chat-window-row="${CSS.escape(view.revealMessageId)}"]`,
    );
    if (!row) return;
    if (revealElement) revealElement(row, "center");
    else row.scrollIntoView({ block: "center", behavior: reducedMotion ? "auto" : "smooth" });
  };

  const textNode = (
    <span
      ref={textRef}
      className="ct-chat-live-tail__text"
      data-shimmer={shimmerState}
      data-tone={view.tone}
      aria-hidden="true"
    >
      {view.kind === "compacting" ? <CompactionLabel startedAtMs={view.startedAtMs} /> : view.text}
    </span>
  );

  return (
    <div
      className={`ct-chat-live-tail${inline ? " ct-chat-live-tail--inline" : ""}`}
      data-live="true"
      data-live-kind={view.kind}
      data-testid="chat-live-tail"
    >
      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {view.srText}
      </span>
      {view.revealMessageId ? (
        <button
          type="button"
          className="ct-chat-live-tail__inner ct-chat-live-tail__button ct-focus-ring"
          onClick={reveal}
          title={view.fullText}
          aria-label={t("Show running call: {label}", { label: view.fullText })}
        >
          {textNode}
          {view.kind !== "compacting" && <LiveTurnElapsed startedAtMs={view.startedAtMs} />}
          <ArrowUp size={13} className="ct-chat-live-tail__arrow" aria-hidden />
        </button>
      ) : (
        <div className="ct-chat-live-tail__inner" title={view.fullText}>
          {textNode}
          {view.kind !== "compacting" && <LiveTurnElapsed startedAtMs={view.startedAtMs} />}
        </div>
      )}
    </div>
  );
});

/**
 * Context-connected live tail slot rendered inside MountedChatRows.
 * When `inline` is false (tail of transcript), reserves the fixed 28px+4px slot even while idle
 * so the chat end keeps the exact same height with zero layout jump when the line comes or goes.
 */
export const ChatLiveTailSlot = memo(function ChatLiveTailSlot({
  inline = false,
  revealElement,
}: {
  inline?: boolean;
  revealElement?: (element: HTMLElement, alignment: "center") => void;
}) {
  const view = useChatTurnTailView();
  if (inline) {
    return view ? <ChatLiveTail view={view} inline revealElement={revealElement} /> : null;
  }
  return (
    <div className="ct-chat-live-tail-slot" data-has-tail={view ? "true" : undefined} aria-hidden={!view || undefined}>
      {view && <ChatLiveTail view={view} revealElement={revealElement} />}
    </div>
  );
});
