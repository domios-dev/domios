import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { ArrowUp } from "lucide-react";
import { useEffect, useState } from "react";
import { formatDuration } from "../../lib/timeLabels";
import { usePrefersReducedMotion } from "../brand/usePrefersReducedMotion";
import { ActivityDots } from "../shared/ActivityDots";
import { chatLiveOperationFullLabel } from "./chatTranscriptActivity";

/** What the call is for, in the agent's words when it gave them (ACP agents put a summary in the arguments). */
export function liveTailSummary(message: NormalizedChatMessage): string | undefined {
  const input = message.toolInput && typeof message.toolInput === "object" && !Array.isArray(message.toolInput)
    ? message.toolInput as Record<string, unknown> : {};
  const summary = typeof input.toolSummary === "string" ? input.toolSummary.trim() : "";
  return summary && summary !== chatLiveOperationFullLabel(message) ? summary : undefined;
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

/**
 * The still-running call, echoed at the transcript's tail once the agent wrote below it.
 * The call's own card stays in place; this line only says the turn is still waiting on it.
 */
export function ChatLiveTail({ message }: { message: NormalizedChatMessage }) {
  const reducedMotion = usePrefersReducedMotion();
  const started = message.toolStartedAtMs;
  const now = useNow(started !== undefined);
  const label = chatLiveOperationFullLabel(message);
  const summary = liveTailSummary(message);
  const reveal = () => document.querySelector(`[data-chat-window-row="${CSS.escape(message.id)}"]`)
    ?.scrollIntoView({ block: "center", behavior: reducedMotion ? "auto" : "smooth" });
  return (
    <div className="ct-command-inline ct-chat-live-tail" data-live="true" data-testid="chat-live-tail"
      role="status" aria-label={`Still running ${label}`}>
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
