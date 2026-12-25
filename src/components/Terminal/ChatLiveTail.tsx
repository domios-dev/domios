import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { useVisibleSecondClock } from "@codeterm/chat-ui";
import { ArrowUp } from "lucide-react";
import { useMemo, type MouseEvent } from "react";
import { formatDuration } from "../../lib/timeLabels";
import { usePrefersReducedMotion } from "../brand/usePrefersReducedMotion";
import { ActivityDots } from "../shared/ActivityDots";
import { chatLiveTailAriaLabel, chatLiveTailPresentation } from "./chatLiveTailLabel";

export function liveTailSummary(message: NormalizedChatMessage): string | undefined {
  return chatLiveTailPresentation(message).summary;
}

/**
 * The still-running call, echoed at the transcript's tail once the agent wrote below it.
 * The call's own card stays in place; this line only says the turn is still waiting on it.
 */
export function ChatLiveTail({ message, revealElement }: {
  message: NormalizedChatMessage;
  revealElement?: (element: HTMLElement, alignment: "center") => void;
}) {
  const reducedMotion = usePrefersReducedMotion();
  const started = message.toolStartedAtMs;
  const now = useVisibleSecondClock(started !== undefined);
  const { label, summary } = useMemo(() => chatLiveTailPresentation(message), [message]);
  const ariaLabel = useMemo(() => chatLiveTailAriaLabel(message), [message]);
  const reveal = (event: MouseEvent<HTMLButtonElement>) => {
    const surface = event.currentTarget.closest("[role=log]") ?? (revealElement ? null : document);
    const row = surface?.querySelector<HTMLElement>(
      `[data-chat-window-row="${CSS.escape(message.id)}"]`,
    );
    if (!row) return;
    if (revealElement) revealElement(row, "center");
    else row.scrollIntoView({ block: "center", behavior: reducedMotion ? "auto" : "smooth" });
  };
  return (
    <div className="ct-command-inline ct-chat-live-tail" data-live="true" data-testid="chat-live-tail"
      role="status" aria-label={ariaLabel}>
      <div className="ct-command-inline__head flex min-w-0 items-center">
        <ActivityDots size="small" tone="accent" rhythm="work" active={!reducedMotion} />
        <span className="ct-chat-live-tail__label">{label}</span>
        {summary && <span className="ct-live-line">{summary}</span>}
        <span className="flex-1" />
        {started !== undefined && <span className="ct-chat-live-tail__time">{formatDuration(now - started)}</span>}
        <button type="button" className="ct-chat-live-tail__reveal ct-focus-ring" onClick={reveal}
          aria-label="Show the running call" title="Show the running call">
          <ArrowUp size={13} aria-hidden />
        </button>
      </div>
    </div>
  );
}
