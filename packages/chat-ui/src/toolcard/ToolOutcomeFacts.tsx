import { t, type ToolEvent } from "@codeterm/chat-core";
import type { ReactElement } from "react";
import { useCompactCard } from "../useCompactToolRow";
import { ToolCallProgress } from "./ToolCallProgress";

function durationLabel(durationMs: number): string {
  if (durationMs < 1000) return t("{durationMs}ms", { durationMs });
  const seconds = durationMs / 1000;
  return `${Number.isInteger(seconds) ? seconds : seconds.toFixed(1)}s`;
}

export type IntentionalStopKind = "cancelled" | "stopped";

export function intentionalStopKind(event: ToolEvent): IntentionalStopKind | null {
  const rawStatus: string | undefined = event.message.toolStatus;
  if (rawStatus === "cancelled" || rawStatus === "canceled") return "cancelled";
  if (rawStatus === "stopped") return "stopped";
  return null;
}

export function effectiveToolStatus(event: ToolEvent): ToolEvent["status"] {
  if (intentionalStopKind(event)) return "interrupted";
  if (event.status === "pending") return "pending";
  return event.error || event.message.toolError === true || (event.exitCode !== undefined && event.exitCode !== 0) ? "error" : event.status;
}

export function hasLiveProgressFact(event: ToolEvent): boolean {
  if (effectiveToolStatus(event) !== "pending" || event.message.toolStatus !== "running") return false;
  const deadline = event.message.toolInput?.deadlineAtMs;
  const hasDeadline = typeof deadline === "number" && Number.isSafeInteger(deadline);
  return event.message.toolStartedAtMs != null || hasDeadline;
}

function isLiveBackgroundTask(event: ToolEvent): boolean {
  if (!event.backgroundTaskId) return false;
  const status = effectiveToolStatus(event);
  if (status === "pending") return true;
  if (status !== "success") return false;
  return !event.message.toolStatus
    && event.exitCode === undefined
    && event.durationMs === undefined
    && event.message.toolCompletedAtMs === undefined
    && event.interrupted !== true
    && event.error !== true;
}

const NOTABLE = new Set(["progress", "interrupted"]);

export function ToolOutcomeFacts({ event, details = false }: { event: ToolEvent; details?: boolean }) {
  const { brief } = useCompactCard();
  const all = outcomeFacts(event, details ? false : brief);
  const visible = all.filter(fact => details === (fact.key === "exit" || fact.key === "duration"));
  const facts = brief && !details
    ? visible.filter(fact => NOTABLE.has(String(fact.key))).slice(0, 1)
    : visible;
  if (facts.length === 0) return null;
  return (
    <span data-testid="toolcard-outcome-facts" className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[10.5px]" style={{ color: "var(--ct-muted-fg)" }}>
      {facts.map((fact, index) => (
        <span key={index} className="rounded px-1 py-0.5" style={{ background: "color-mix(in srgb, var(--ct-muted-fg) 10%, transparent)" }}>
          {fact}
        </span>
      ))}
    </span>
  );
}

function outcomeFacts(event: ToolEvent, brief: boolean): ReactElement[] {
  const facts: ReactElement[] = [];
  const status = effectiveToolStatus(event);
  const stopKind = intentionalStopKind(event);
  const rawStatus: string | undefined = event.message.toolStatus;
  const exitCode = event.exitCode;
  const groupedFailureExit = status === "error" && exitCode !== undefined;

  if (stopKind) {
    facts.push(<span key="interrupted" data-testid="toolcard-stopped">{t(stopKind)}</span>);
  } else if (rawStatus === "abandoned") {
    facts.push(<ToolCallProgress key="progress" message={event.message} />);
  } else if (rawStatus === "interrupted" || status === "interrupted" || event.interrupted === true) {
    facts.push(<span key="interrupted" data-testid="toolcard-interrupted">interrupted</span>);
  } else if (rawStatus === "running") {
    if (hasLiveProgressFact(event)) {
      facts.push(<ToolCallProgress key="progress" message={event.message} />);
    }
  } else if (rawStatus && !groupedFailureExit && rawStatus !== "completed") {
    facts.push(<ToolCallProgress key="progress" message={event.message} />);
  }

  if (groupedFailureExit) {
    facts.push(
      <span
        key="exit"
        data-testid="toolcard-exit-code"
        aria-label={t("Failed, exit code {code}", { code: exitCode })}
        title={t("Failed, exit code {code}", { code: exitCode })}
      >
        {brief ? t("exit {code}", { code: exitCode }) : t("failed · exit {code}", { code: exitCode })}
      </span>,
    );
  } else if (exitCode !== undefined) {
    facts.push(
      <span key="exit" data-testid="toolcard-exit-code" aria-label={t("Exit code {code}", { code: exitCode })} title={t("Exit code {code}", { code: exitCode })}>
        {t("exit {code}", { code: exitCode })}
      </span>,
    );
  }

  if (event.durationMs !== undefined) {
    facts.push(
      <span key="duration" data-testid="toolcard-duration" aria-label={t("Duration {ms} milliseconds", { ms: event.durationMs })} title={t("{durationMs}ms", { durationMs: event.durationMs })}>
        {durationLabel(event.durationMs)}
      </span>,
    );
  }

  if (isLiveBackgroundTask(event)) {
    facts.push(
      <span key="background" data-testid="toolcard-background" title={event.backgroundTaskId}>
        background
      </span>,
    );
  }

  return facts;
}
