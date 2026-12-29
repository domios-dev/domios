import { t, type ToolEvent } from "@codeterm/chat-core";
import type { ReactNode } from "react";
import type { MessageMarkerState } from "../MessageMarker";
import { useVisibleSecondClock } from "../visibleClock";
import { effectiveToolStatus, ToolOutcomeFacts } from "./ToolOutcomeFacts";
import { toolOutcomeVisual } from "./toolVisualModel";
import "./toolHeading.css";

export function toolMessageMarker(event: ToolEvent, content?: ReactNode, details = true): MessageMarkerState {
  const status = effectiveToolStatus(event);
  return {
    state: status === "success" ? undefined : status === "error" ? "failed" : status === "pending" ? "waiting" : "uncertain",
    label: t(toolOutcomeVisual[status].label),
    content: <>{t(toolOutcomeVisual[status].label)}{details && <ToolOutcomeFacts event={event} details />}<ToolFailureReason event={event} />{content ?? <ToolOutcomeFacts event={event} />}</>,
  };
}

export function ToolFailureReason({ event }: { event: ToolEvent }) {
  return effectiveToolStatus(event) === "error" && event.result ? <pre className="whitespace-pre-wrap break-words text-xs">{event.result.slice(0, 500)}</pre> : null;
}

export function ToolHeadingTime({ event }: { event: ToolEvent }) {
  const live = event.status === "pending" && event.message.toolStatus === "running";
  const running = live && event.message.toolStartedAtMs != null;
  const now = useVisibleSecondClock(running);
  const duration = event.durationMs ?? (running && event.message.toolStartedAtMs != null ? Math.max(0, now - event.message.toolStartedAtMs) : undefined);
  const failureExit = effectiveToolStatus(event) === "error" && event.exitCode !== undefined ? event.exitCode : undefined;
  const seconds = duration == null ? null : Math.floor(duration / 1000);
  return <span className="ct-tool-heading__fact" title={failureExit !== undefined ? t("Failed, exit code {code}", { code: failureExit }) : duration == null ? undefined : t("Duration {ms} milliseconds", { ms: duration })} style={failureExit !== undefined ? { color: "var(--ct-red)" } : undefined} role={live && duration != null ? "timer" : undefined} aria-live="off">
    {failureExit !== undefined ? t("exit {code}", { code: failureExit }) : seconds == null ? null : `${Math.floor(seconds / 60).toString().padStart(2, "0")}:${(seconds % 60).toString().padStart(2, "0")}`}
  </span>;
}

export function ToolHeadingCount({ children, label }: { children?: ReactNode; label?: string }) {
  return <span className="ct-tool-heading__count" title={label} aria-label={label}>{children}</span>;
}
