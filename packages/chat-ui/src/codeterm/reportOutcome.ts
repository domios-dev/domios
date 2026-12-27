import type { ReportOutcomeClass } from "../../../chat-core/src/gen/ReportOutcomeClass";
import { t } from "@codeterm/chat-core";

export type { ReportOutcomeClass } from "../../../chat-core/src/gen/ReportOutcomeClass";

/** Task-transition truth of one accepted report, as decided by the daemon. */
export interface ReportTaskOutcome {
  persisted: boolean;
  transitionRejected: boolean;
  cause: string | null;
  reportOutcome?: ReportOutcomeClass | null;
}

const REJECTED_HEADLINE = "TASK TRANSITION REJECTED";
/** An incident names the owner's action; an ordinary refusal names its cause for the Worker. */
const CAUSE_LINE = /^(Owner action required|Cause):\s*(.+)$/;

/** A refused transition is delivered with its own incident header, so a card
 *  with no structured event linked can still be truthful. Only a body that
 *  opens with the header counts; quoted prose further down never does. */
export function parseDeliveredTaskOutcome(body: string): ReportTaskOutcome | null {
  const lines = body.split("\n");
  if (!lines[0]?.trim().endsWith(REJECTED_HEADLINE)) return null;
  let cause: string | null = null;
  let reportOutcome: ReportOutcomeClass = "stale_binding_conflict";
  for (const line of lines.slice(1, 4)) {
    const match = CAUSE_LINE.exec(line.trim());
    if (match) {
      cause = match[2].trim();
      if (match[1] === "Cause") reportOutcome = "transition_rejected";
      break;
    }
  }
  return {
    persisted: false,
    transitionRejected: true,
    cause,
    reportOutcome,
  };
}

/** The report's own content, with the delivered incident header lifted out so
 *  the card shows the summary first instead of repeating the header. */
export function reportContentBody(body: string): string {
  if (!parseDeliveredTaskOutcome(body)) return body;
  const lines = body.split("\n");
  let index = 1;
  while (index < lines.length && lines[index].trim() !== "") index += 1;
  return lines.slice(index).join("\n").trim();
}

export function shortSha(sha: string | null | undefined): string | null {
  const trimmed = sha?.trim();
  if (!trimmed) return null;
  return trimmed.length > 9 ? trimmed.slice(0, 9) : trimmed;
}

/** True only when the daemon recorded an explicit report status, a persisted
 *  task report, or a classified task-report outcome — never bare transport acceptance. */
export function isTaskReportEvent(
  status: string | null | undefined,
  outcome: ReportTaskOutcome | null,
  kind?: string | null,
): boolean {
  if (kind?.trim()) return kind.trim() === "task_report";
  return Boolean(
    status?.trim()
    || outcome?.persisted
    || outcome?.transitionRejected
    || outcome?.reportOutcome,
  );
}

export function reportVerdict(
  status: string | null | undefined,
  outcome: ReportTaskOutcome | null,
): string {
  if (outcome?.reportOutcome === "stale_binding_conflict" || outcome?.transitionRejected) {
    return "transition rejected";
  }
  if (outcome?.reportOutcome === "block_proposed") return "Block proposed";
  if (outcome?.reportOutcome === "structurally_not_attachable") return "reported";
  if (outcome?.reportOutcome === "delivered_unattached") return "delivered";
  if (status?.trim()) return status.trim();
  return outcome?.persisted ? "reported" : "sent";
}

/** Delivery succeeded separately from the rejected task transition. */
export function reportOutcomeLine(outcome: ReportTaskOutcome | null): string | null {
  if (outcome?.reportOutcome === "stale_binding_conflict" || outcome?.transitionRejected) return t("Report received; task status unchanged. {cause}", { cause: outcome.cause ?? "" });
  if (outcome?.reportOutcome === "block_proposed") {
    return t("Block proposed; task status is unchanged until the Plan owner or Planner acts");
  }
  if (outcome?.reportOutcome === "structurally_not_attachable") return null;
  if (outcome?.reportOutcome === "delivered_unattached") return t("Report delivered, not attached to a task");
  return null;
}

export function reportOutcomeTone(outcome: ReportTaskOutcome | null): "error" | "calm" | null {
  if (outcome?.reportOutcome === "stale_binding_conflict" || outcome?.transitionRejected) return "error";
  if (
    outcome?.reportOutcome === "structurally_not_attachable"
    || outcome?.reportOutcome === "delivered_unattached"
    || outcome?.reportOutcome === "block_proposed"
  ) return "calm";
  return null;
}
