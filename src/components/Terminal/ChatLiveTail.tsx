import { useVisibleSecondClock } from "@codeterm/chat-ui";
import { memo, type MouseEvent, type ReactNode } from "react";
import { t } from "../../i18n";
import { usePrefersReducedMotion } from "../brand/usePrefersReducedMotion";
import { liveTurnElapsedText, type ChatTurnTailView } from "./chatTurnTailModel";
import { useChatTurnTailView } from "./useChatTurnTail";
import { useChatBlockActivity } from "../../../packages/chat-ui/src/blocks/liveBinding";

export function liveCompactionLabel(startedAtMs: number | null, now: number): string {
  const minutes = startedAtMs === null ? 0 : Math.max(0, Math.floor((now - startedAtMs) / 60_000));
  return minutes > 0 ? t("Compacting the conversation, {minutes} min", { minutes }) : t("Compacting the conversation…");
}

const CompactionLabel = memo(function CompactionLabel({ startedAtMs }: { startedAtMs: number | null }) {
  const active = useChatBlockActivity();
  const now = useVisibleSecondClock(active);
  return <>{liveCompactionLabel(startedAtMs, now)}</>;
});

export const LiveTurnElapsed = memo(function LiveTurnElapsed({
  startedAtMs,
  className = "ct-chat-live-tail__time",
  fixed = false,
}: {
  startedAtMs: number | null;
  className?: string;
  fixed?: boolean;
}) {
  const validStart = startedAtMs !== null && Number.isFinite(startedAtMs) && startedAtMs >= 0;
  const active = useChatBlockActivity();
  const now = useVisibleSecondClock(active && validStart);
  const elapsed = !validStart ? 0 : Math.max(0, Math.floor((now - startedAtMs) / 1000));
  const text = fixed
    ? !validStart ? "" : [Math.floor(elapsed / 3600), Math.floor(elapsed / 60) % 60, elapsed % 60].map(value => String(value).padStart(2, "0")).join(":")
    : liveTurnElapsedText(startedAtMs, now);
  if (!text && !fixed) return null;
  return <span className={className} aria-hidden="true">{text}</span>;
});

export const ChatLiveTail = memo(function ChatLiveTail({
  view,
  revealElement,
  contextIcon,
  fallbackText,
  revealMessage,
}: {
  view: ChatTurnTailView | null;
  revealElement?: (element: HTMLElement, alignment: "center") => void;
  contextIcon?: ReactNode;
  fallbackText?: string;
  revealMessage?: (id: string) => void;
}) {
  const reducedMotion = usePrefersReducedMotion();
  const reveal = (event: MouseEvent<HTMLButtonElement>) => {
    if (!view?.revealMessageId) return;
    if (revealMessage) { revealMessage(view.revealMessageId); return; }
    const surface = event.currentTarget.closest(".ct-chat-shell") ?? event.currentTarget.closest("[role=log]") ?? (revealElement ? null : document);
    const row = surface?.querySelector<HTMLElement>(
      `[data-chat-window-row="${CSS.escape(view.revealMessageId)}"]`,
    );
    if (!row) return;
    if (revealElement) revealElement(row, "center");
    else row.scrollIntoView({ block: "center", behavior: reducedMotion ? "auto" : "smooth" });
  };

  const textNode = (
    <span
      className="ct-chat-live-tail__text"
      data-tone={view?.tone}
      aria-hidden="true"
    >
      {view?.kind === "compacting" ? <CompactionLabel startedAtMs={view.startedAtMs} /> : view?.text ?? fallbackText}
    </span>
  );

  return (
    <div
      className="ct-chat-live-tail"
      data-live={view ? "true" : undefined}
      data-live-kind={view?.kind}
      data-testid={view ? "chat-live-tail" : undefined}
    >
      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {view?.srText ?? fallbackText}
      </span>
      {view?.revealMessageId ? (
        <button
          type="button"
          className="ct-chat-live-tail__inner ct-chat-live-tail__button ct-focus-ring"
          onClick={reveal}
          title={view.fullText}
          aria-label={t("Show running call: {label}", { label: view.fullText })}
        >
          {textNode}
        </button>
      ) : (
        <div className="ct-chat-live-tail__inner" title={view?.fullText}>
          {textNode}
        </div>
      )}
      <LiveTurnElapsed startedAtMs={view?.startedAtMs ?? null} fixed />
      {contextIcon ?? <span />}
    </div>
  );
});

export const ChatLiveTailSlot = memo(function ChatLiveTailSlot({
  revealElement,
  contextIcon,
  fallbackText,
  revealMessage,
}: {
  revealElement?: (element: HTMLElement, alignment: "center") => void;
  contextIcon?: ReactNode;
  fallbackText?: string;
  revealMessage?: (id: string) => void;
}) {
  const view = useChatTurnTailView();
  return (
    <div className="ct-chat-live-tail-slot" data-has-tail={view ? "true" : undefined} aria-hidden={!view && !contextIcon && !fallbackText || undefined}>
      <ChatLiveTail view={view} revealElement={revealElement} contextIcon={contextIcon} fallbackText={fallbackText} revealMessage={revealMessage} />
    </div>
  );
});
