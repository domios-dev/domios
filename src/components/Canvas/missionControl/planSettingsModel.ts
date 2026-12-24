import { formatAge, formatSpan, formatUntil } from "../../../lib/timeLabels";
import { t } from "../../../i18n";

export type OversightMode = "curator" | "heartbeat" | "off";

/** How the Orchestrator is kept on track; the daemon owns the schedule and reports it here. */
export interface PlanOversight {
  mode: OversightMode;
  heartbeat_interval_ms: number | null;
  next_at: number | null;
  last_round_at: number | null;
  /** Set while the Curator is selected but the plain heartbeat runs in its place. */
  fallback_reason: string | null;
  paused: boolean;
  paused_at: number | null;
  pause_reason: string | null;
  suspended_reason?: string | null;
  running_round?: number | null;
}

export type OversightTone = "accent" | "green" | "warning" | "muted";

export interface OversightLine {
  tone: OversightTone;
  text: string;
}

export const HEARTBEAT_INTERVALS = [15, 30, 45, 60, 90, 120]
  .map(minutes => ({ label: `${minutes}m`, ms: minutes * 60_000 }));

export function intervalLabel(ms: number | null): string {
  if (ms === null) return t("machine default");
  return HEARTBEAT_INTERVALS.find(option => option.ms === ms)?.label ?? formatSpan(ms);
}

function nextIn(prefix: string, at: number | null, now: number, approximate: boolean): string {
  if (at === null) return t("{prefix} not scheduled", { prefix });
  const until = formatUntil(at, now);
  return `${prefix} ${approximate && until.startsWith("in ") ? until.replace("in ", "in ~") : until}`;
}

export function curatorFallbackReasonLabel(code: string): string {
  const labels: Record<string, string> = {
    provider_unavailable: t("provider unavailable"),
    auth_required: t("sign in required"),
    rate_limited: t("rate limited"),
    budget_exhausted: t("budget exhausted"),
    timeout: t("timed out"),
    no_provider: t("no provider configured"),
  };
  return Object.prototype.hasOwnProperty.call(labels, code) ? labels[code] : code.replace(/_/g, " ");
}

/** The live lines under the mode: what runs now and when it acts next. */
export function oversightLines(oversight: PlanOversight, now: number): OversightLine[] {
  if (oversight.mode === "off") return [{ tone: "muted", text: t("Curator and Team reminders are off") }];
  if (oversight.paused) return [{ tone: "muted", text: t("No rounds or reminders while the plan is paused") }];
  if (oversight.suspended_reason) return [{ tone: "muted", text: suspensionLabel(oversight.suspended_reason) }];
  if (oversight.mode === "curator" && oversight.fallback_reason) {
    return [
      { tone: "warning", text: t("Curator unavailable, heartbeat running: {reason}", { reason: curatorFallbackReasonLabel(oversight.fallback_reason) }) },
      { tone: "muted", text: nextIn(t("Next Curator retry"), oversight.next_at, now, false) },
    ];
  }
  if (oversight.mode === "curator") {
    if (oversight.running_round != null) return [{ tone: "green", text: t("Round {round} running", { round: oversight.running_round }) }];
    const next = nextIn(t("Next round"), oversight.next_at, now, true);
    return [{
      tone: "accent",
      text: oversight.last_round_at === null ? next : t("{next}, last round {age}", { next, age: formatAge(oversight.last_round_at, now) }),
    }];
  }
  return [{ tone: "accent", text: nextIn(t("Next reminder"), oversight.next_at, now, false) }];
}

/** One line for the folded header. */
export function oversightSummary(oversight: PlanOversight, now: number): string {
  if (oversight.mode === "off") return t("Off");
  if (oversight.paused) return t("Paused");
  if (oversight.suspended_reason) return suspensionLabel(oversight.suspended_reason);
  if (oversight.running_round != null) return t("Curator, round {round} running", { round: oversight.running_round });
  if (oversight.mode === "curator" && !oversight.fallback_reason) return t("Curator, {next}", { next: nextIn(t("next round"), oversight.next_at, now, true) });
  if (oversight.mode === "curator") return t("Heartbeat fallback, {next}", { next: nextIn(t("Curator retry"), oversight.next_at, now, false) });
  return t("Heartbeat every {interval}, {next}", { interval: intervalLabel(oversight.heartbeat_interval_ms), next: nextIn(t("next"), oversight.next_at, now, false) });
}

export function suspensionLabel(reason: string): string {
  const labels: Record<string, string> = {
    reminders_disabled: t("Plan reminders are disabled in Settings > Agents"),
    paused: t("No rounds or reminders while the plan is paused"),
    waiting_on_human: t("Waiting for your answer: no rounds or reminders"),
    complete: t("Plan complete: no rounds or reminders"),
    loading: t("Reading plan settings…"),
    unavailable: t("Plan settings are unavailable"),
    disconnected: t("Connect to Domios to read plan settings"),
    no_active_team: t("No active Team: no rounds or reminders"),
    archived: t("Plan archived: no rounds or reminders"),
  };
  return Object.prototype.hasOwnProperty.call(labels, reason) ? labels[reason] : t("Rounds suspended: {reason}", { reason: reason.replace(/_/g, " ") });
}

export function pauseHint(oversight: Pick<PlanOversight, "paused" | "paused_at" | "pause_reason">, now: number, runningHint: string): string {
  if (!oversight.paused) return runningHint;
  const since = oversight.paused_at === null ? t("Paused") : t("Paused {age}", { age: formatAge(oversight.paused_at, now) });
  return oversight.pause_reason
    ? t("{since}: {reason}. No heartbeats or dispatch until resumed.", { since, reason: oversight.pause_reason })
    : t("{since}. No heartbeats or dispatch until resumed.", { since });
}
