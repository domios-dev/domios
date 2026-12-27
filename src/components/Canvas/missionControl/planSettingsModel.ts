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
  /** Daemon-computed reason when Curator has no scheduled round or is in fallback. */
  status_reason?: string | null;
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
  return `${prefix} ${formatUntil(at, now, approximate)}`;
}

function normalizeCuratorCode(code: string): string {
  return code.trim().toLowerCase().replace(/\s+/g, "_");
}

const CURATOR_FAILURE_DESCRIPTIONS: Record<string, { english: string; label: () => string; hasCause?: boolean }> = {
  provider_unavailable: { english: "Orchestrator provider is unavailable", label: () => t("Orchestrator provider is unavailable") },
  mirror_unavailable: { english: "Orchestrator provider or model is unknown", label: () => t("Orchestrator provider or model is unknown") },
  profile_unavailable: { english: "Curator launch profile is unavailable", label: () => t("Curator launch profile is unavailable"), hasCause: true },
  orchestrator_absent: { english: "Orchestrator tab is missing", label: () => t("Orchestrator tab is missing") },
  orchestrator_unbound: { english: "Orchestrator is not connected", label: () => t("Orchestrator is not connected") },
  launch_failed: { english: "Curator failed to start", label: () => t("Curator failed to start"), hasCause: true },
  consecutive_failures: { english: "Curator paused after repeated failures", label: () => t("Curator paused after repeated failures") },
  schedule_create_failed: { english: "Schedule could not be created", label: () => t("Schedule could not be created"), hasCause: true },
};

export function curatorFallbackReasonLabel(code: string): string {
  const normalized = normalizeCuratorCode(code);
  const labels: Record<string, string> = {
    provider_unavailable: t("provider unavailable"),
    mirror_unavailable: t("mirror unavailable"),
    profile_unavailable: t("profile unavailable"),
    orchestrator_absent: t("orchestrator absent"),
    orchestrator_unbound: t("orchestrator unbound"),
    launch_failed: t("launch failed"),
    consecutive_failures: t("consecutive failures"),
    schedule_create_failed: t("schedule create failed"),
    auth_required: t("sign in required"),
    rate_limited: t("rate limited"),
    budget_exhausted: t("budget exhausted"),
    timeout: t("timed out"),
    no_provider: t("no provider configured"),
  };
  return Object.prototype.hasOwnProperty.call(labels, normalized) ? labels[normalized] : code.replace(/_/g, " ");
}

/** Translates a Curator failure strictly by its code, preserving any trailing opaque daemon cause. */
export function curatorFallbackText(reason: string, statusReason?: string | null): string {
  const normalized = normalizeCuratorCode(reason);
  if (statusReason && Object.prototype.hasOwnProperty.call(CURATOR_FAILURE_DESCRIPTIONS, normalized)) {
    const entry = CURATOR_FAILURE_DESCRIPTIONS[normalized];
    if (entry.hasCause && statusReason.startsWith(`${entry.english}: `)) {
      const detail = statusReason.slice(entry.english.length + 2).trim();
      if (detail) return t("{reason}: {detail}", { reason: entry.label(), detail });
    }
    return entry.label();
  }
  return statusReason || curatorFallbackReasonLabel(reason);
}

/** Translates a Curator suspension strictly by its code, preserving a pending question label when present. */
export function curatorSuspensionText(reason: string, statusReason?: string | null): string {
  if (reason === "waiting_on_human") {
    // i18n-ignore: wire daemon status_reason prefix
    const prefix = "Waiting for your answer: ";
    if (statusReason && statusReason.startsWith(prefix)) {
      const question = statusReason.slice(prefix.length).trim();
      if (question && question !== "no rounds or reminders") {
        return t("Waiting for your answer: {question}", { question });
      }
    }
    return t("Waiting for your answer: no rounds or reminders");
  }
  const known = knownSuspensionLabel(reason);
  if (known !== null) return known;
  return statusReason || t("Rounds suspended: {reason}", { reason: reason.replace(/_/g, " ") });
}

export function curatorSchedulePreparingLabel(): string {
  return t("Schedule is being prepared");
}

/** The live lines under the mode: what runs now and when it acts next. */
export function oversightLines(oversight: PlanOversight, now: number): OversightLine[] {
  if (oversight.mode === "off") return [{ tone: "muted", text: t("Curator and Team reminders are off") }];
  if (oversight.paused) return [{ tone: "muted", text: t("No rounds or reminders while the plan is paused") }];
  if (oversight.suspended_reason) {
    return [{ tone: "muted", text: curatorSuspensionText(oversight.suspended_reason, oversight.status_reason) }];
  }
  if (oversight.mode === "curator" && oversight.fallback_reason) {
    const detail = curatorFallbackText(oversight.fallback_reason, oversight.status_reason);
    const lines: OversightLine[] = [
      { tone: "warning", text: t("Curator unavailable, heartbeat running: {reason}", { reason: detail }) },
    ];
    if (oversight.next_at !== null) {
      lines.push({ tone: "muted", text: nextIn(t("Next Curator retry"), oversight.next_at, now, false) });
    }
    return lines;
  }
  if (oversight.mode === "curator") {
    if (oversight.running_round != null) return [{ tone: "green", text: t("Round {round} running", { round: oversight.running_round }) }];
    if (oversight.next_at === null && oversight.status_reason) {
      return [{ tone: "muted", text: curatorSchedulePreparingLabel() }];
    }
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
  if (oversight.suspended_reason) return curatorSuspensionText(oversight.suspended_reason, oversight.status_reason);
  if (oversight.running_round != null) return t("Curator, round {round} running", { round: oversight.running_round });
  if (oversight.mode === "curator" && !oversight.fallback_reason) {
    if (oversight.next_at === null && oversight.status_reason) return t("Curator, {reason}", { reason: curatorSchedulePreparingLabel() });
    return t("Curator, {next}", { next: nextIn(t("next round"), oversight.next_at, now, true) });
  }
  if (oversight.mode === "curator") {
    if (oversight.next_at === null) {
      return t("Heartbeat fallback: {reason}", { reason: curatorFallbackText(oversight.fallback_reason!, oversight.status_reason) });
    }
    return t("Heartbeat fallback, {next}", { next: nextIn(t("Curator retry"), oversight.next_at, now, false) });
  }
  return t("Heartbeat every {interval}, {next}", { interval: intervalLabel(oversight.heartbeat_interval_ms), next: nextIn(t("next"), oversight.next_at, now, false) });
}

function knownSuspensionLabel(reason: string): string | null {
  const labels: Record<string, string> = {
    reminders_disabled: t("Plan reminders are disabled in Settings > Agents"),
    paused: t("No rounds or reminders while the plan is paused"),
    waiting_on_human: t("Waiting for your answer: no rounds or reminders"),
    complete: t("Plan complete: no rounds or reminders"),
    not_approved: t("Plan is not approved yet"),
    no_team: t("Plan has no Team"),
    no_curator: t("Team has no Curator role"),
    loading: t("Reading plan settings…"),
    unavailable: t("Plan settings are unavailable"),
    disconnected: t("Connect to Domios to read plan settings"),
    no_active_team: t("No active Team: no rounds or reminders"),
    archived: t("Plan archived: no rounds or reminders"),
  };
  return Object.prototype.hasOwnProperty.call(labels, reason) ? labels[reason] : null;
}

export function suspensionLabel(reason: string): string {
  return knownSuspensionLabel(reason) ?? t("Rounds suspended: {reason}", { reason: reason.replace(/_/g, " ") });
}

export function pauseHint(oversight: Pick<PlanOversight, "paused" | "paused_at" | "pause_reason">, now: number, runningHint: string): string {
  if (!oversight.paused) return runningHint;
  const since = oversight.paused_at === null ? t("Paused") : t("Paused {age}", { age: formatAge(oversight.paused_at, now) });
  return oversight.pause_reason
    ? t("{since}: {reason}. No heartbeats or dispatch until resumed.", { since, reason: oversight.pause_reason })
    : t("{since}. No heartbeats or dispatch until resumed.", { since });
}
