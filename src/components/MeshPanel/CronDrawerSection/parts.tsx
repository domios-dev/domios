import { useId, type CSSProperties, type ReactNode } from "react";
import { AUTOMATION_LABEL, AUTOMATION_PRIMARY, AUTOMATION_TONE, AUTOMATION_TOOL } from "../../Automation/styles";
import type { InventoryOperation } from "../types";
import type { CronCancelReason, CronRunInfo } from "../../../lib/types";

export const CRON_LABEL = AUTOMATION_LABEL;
export const CRON_PRIMARY = AUTOMATION_PRIMARY;
export const CRON_PILL = AUTOMATION_TOOL;
export const CRON_DANGER = `${AUTOMATION_TOOL} ct-bar-pill--tinted`;
export const CRON_DANGER_TONE = { "--ct-bar-pill-tone": "var(--ct-red)" } as CSSProperties;

export function CronCard({ label, icon, aside, children, bodyless = false }: { label: string; icon: ReactNode; aside?: ReactNode; children: ReactNode; bodyless?: boolean }) {
  const headingId = useId();
  return <section className="ct-card ct-card--static ct-job-section" aria-labelledby={headingId} style={{ "--ct-card-tone": AUTOMATION_TONE.cron } as CSSProperties}>
    <div className="ct-card__head">
      <span className="ct-card__icon" aria-hidden="true">{icon}</span>
      <h3 id={headingId} className="ct-detail__heading">{label}</h3>
      {aside}
    </div>
    {bodyless ? children : <div className="ct-card__body ct-job-section__body">{children}</div>}
  </section>;
}

export function Unavailable({ operation, reason }: { operation: InventoryOperation; reason?: string }) {
  return <p className="text-xs text-[var(--ct-yellow)]" data-testid={`mesh-operation-unavailable-${operation}`}>Unavailable{reason ? `: ${reason}` : ""}</p>;
}

export function runTone(status: string): string {
  if (status === "Running") return "var(--ct-accent)";
  if (status === "AwaitingOwnerPrompt") return "var(--ct-yellow)";
  if (status === "Success") return "var(--ct-green)";
  if (status === "Cancelled") return "var(--ct-muted)";
  return "var(--ct-red)";
}

export function runStatusLabel(status: string): string {
  if (status.toLowerCase() === "awaitingownerprompt") return "Awaiting owner";
  return status.charAt(0).toUpperCase() + status.slice(1).toLowerCase();
}

const CANCEL_REASON_LABEL: Record<CronCancelReason, string> = {
  user_cancel: "Cancelled by you", superseded: "Superseded by a newer run", restart_reconcile: "Cancelled on restart",
  timeout: "Timed out", owner_closed: "Owner closed", check_skipped: "Skipped: no work found",
};

type RunOutcome = Pick<CronRunInfo, "status" | "cancel_reason" | "scheduled_occurrence_at" | "fired_at">;

/** Why a due occurrence never started an agent, or null for a run that fired. */
export function unfiredLabel(run: RunOutcome): string | null {
  if (run.scheduled_occurrence_at == null || run.fired_at != null) return null;
  if (run.status === "Failed") return "Check failed";
  if (run.status !== "Cancelled") return null;
  return run.cancel_reason === "check_skipped" ? CANCEL_REASON_LABEL.check_skipped : "Missed";
}

/** A run's outcome in words; a cancelled run says why when its record knows. */
export function runOutcomeLabel(run: RunOutcome): string {
  const unfired = unfiredLabel(run);
  if (unfired) return unfired;
  return run.status === "Cancelled" && run.cancel_reason ? CANCEL_REASON_LABEL[run.cancel_reason] : runStatusLabel(run.status);
}

export function formatRunDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total}s`;
  if (total < 3600) return `${Math.floor(total / 60)}m ${total % 60}s`;
  return `${Math.floor(total / 3600)}h ${Math.floor((total % 3600) / 60)}m`;
}
