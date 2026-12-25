import {
  ArrowDownWideNarrow, Bell, CircleCheck, CircleHelp, Clock, CornerUpRight,
  KeyRound, ListChecks, MessageSquare, Moon, Play, RefreshCw, ShieldCheck,
  SkipForward, Square, TriangleAlert, Unplug, Zap, type LucideIcon,
} from "lucide-react";
import { ACTIVITY_ACTIONS, ACTIVITY_KINDS, ACTIVITY_LABELS, ACTIVITY_REASONS, type SupporterActivity } from "./activity";
import { msg, t } from "../../i18n";

type Tone = "acted" | "decided" | "quiet" | "skipped" | "fallback";
type Outcome = { icon: LucideIcon; phrase: string; tone: Tone };
const outcome = (icon: LucideIcon, phrase: string, tone: Tone = "decided"): Outcome => ({ icon, phrase, tone });

const kinds: Record<typeof ACTIVITY_KINDS[number], Outcome> = {
  rerank: outcome(ArrowDownWideNarrow, msg("Ranked memory for recall")),
  tab_state: outcome(CircleHelp, msg("Checked tab state")),
  recovery: outcome(RefreshCw, msg("Started recovery"), "acted"),
  sentinel: outcome(ListChecks, msg("Evaluated Blueprint")),
  blueprint: outcome(ListChecks, msg("Evaluated Blueprint")),
  heartbeat: outcome(ListChecks, msg("Checked Team progress")),
  curator: outcome(ListChecks, msg("Recorded a Curator round")),
};
const labels: Record<typeof ACTIVITY_LABELS[number], Outcome> = {
  action_needed: outcome(Zap, msg("needs action")),
  nothing_changed: outcome(Moon, msg("has no changes"), "quiet"),
  status_only: outcome(ListChecks, msg("has a status update"), "quiet"),
  ranked: outcome(ArrowDownWideNarrow, msg("Ranked memory for recall")),
  relevance_scored: outcome(ArrowDownWideNarrow, msg("Scored memory relevance")),
  ready_idle: outcome(CircleCheck, msg("is ready for input"), "quiet"),
  working_normally: outcome(Play, msg("is working normally"), "quiet"),
  provider_update_prompt: outcome(RefreshCw, msg("needs a harness update")),
  trust_or_permission_prompt: outcome(ShieldCheck, msg("needs trust or permission")),
  login_or_auth_required: outcome(KeyRound, msg("needs authentication")),
  model_unavailable_or_quota: outcome(TriangleAlert, msg("needs an available model or quota")),
  crashed_to_shell: outcome(TriangleAlert, msg("exited to the shell")),
  dead_pty: outcome(Unplug, msg("lost its terminal")),
  error_loop: outcome(TriangleAlert, msg("is stuck in an error loop")),
  other: outcome(CircleHelp, msg("is in an unrecognized state")),
  still_starting: outcome(Clock, msg("is still starting"), "quiet"),
};
const actions: Record<typeof ACTIVITY_ACTIONS[number], Outcome> = {
  wake: outcome(Zap, msg("Woke the Orchestrator"), "acted"),
  suppress: outcome(Moon, msg("Let the Orchestrator sleep"), "quiet"),
  spawn_ok: outcome(CircleCheck, msg("Confirmed launch readiness")),
  strong_action: outcome(Zap, msg("Authorized a response"), "decided"),
  rerank: kinds.rerank,
  recovery: kinds.recovery,
  notify_only: outcome(Bell, msg("Flagged a state for attention")),
  decision: outcome(ListChecks, msg("Evaluated Blueprint")),
  route_claim: outcome(CornerUpRight, msg("Claimed a Blueprint route"), "decided"),
  notify: outcome(Bell, msg("Sent a notification"), "acted"),
  send: outcome(MessageSquare, msg("Sent the Blueprint message"), "acted"),
  cron: outcome(Clock, msg("Scheduled the Blueprint task"), "acted"),
  stop: outcome(Square, msg("Stopped the Blueprint"), "acted"),
  skip: outcome(SkipForward, msg("Skipped the action"), "skipped"),
};
const reasons: Record<typeof ACTIVITY_REASONS[number], string> = {
  model_answer: msg("model decision"), all_candidates_scored: msg("all candidates scored"),
  launch_ready: msg("launch ready"), startup_deadline: msg("startup deadline reached"),
  startup_escalation: msg("startup needs attention"), worker_idle_without_report: msg("worker idle without a report"),
  busy_without_output: msg("no new output"), tab_exit: msg("tab exited"),
  provider_declared_safe_choice: msg("harness safe choice"), deterministic_directory_trust: msg("directory trust verified"),
  verified_provider_absence: msg("harness absence verified"), confirmed_provider_exit_to_live_shell: msg("harness exited to shell"),
  watchdog_dead_pty_event: msg("terminal lost"), resumed: msg("session resumed"), fresh_launch: msg("fresh launch"),
  budget: msg("request cap reached"), credit_exhausted: msg("credit exhausted"), deadline: msg("decision timed out"),
  unavailable: msg("model unavailable"), no_adapter: msg("no decision adapter"), hard_wake: msg("action needed"),
  same_snapshot: msg("nothing changed"), healthy_snapshot: msg("Team is healthy"), soft_cooldown: msg("wake cooldown"),
  safety_status: msg("safety needs attention"), transition: msg("state changed"), same_bucket: msg("state unchanged"),
  low_confidence: msg("uncertain decision"), other: msg("unclassified state"), budget_exhausted: msg("request cap reached"),
  model_deadline: msg("decision timed out"), model_failed: msg("model failed"), adapter_disconnected: msg("adapter disconnected"),
  invalid_answer: msg("invalid model answer"), route_failed: msg("route failed"),
  provider_safe_step_authorized: msg("safe harness step authorized"), provider_safe_step_stale: msg("safe harness step expired"),
  observation_bounds: msg("observation unavailable"),
};

const CURATOR_ROUNDS: Record<string, string> = {
  quiet: msg("Quiet round"),
  nudged: msg("Nudged the Orchestrator"),
  done: msg("Round complete"),
  partial: msg("Partial round"),
  failed: msg("Round failed"),
  fallback: msg("Heartbeat fallback"),
  mode_changed: msg("Mode changed during round"),
};

function lookup<T>(table: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
}

const SPENT = msg("The Spinal Cord's request budget or credit ran out, so a built-in rule decided. Raise the cap or add credit.");
const DISCONNECTED = msg("No Spinal Cord model could be reached, so a built-in rule decided. Check its connection in Settings.");
// Only a fallback the owner can fix earns a chip; the others are routine.
const actionableFallbacks: Record<string, string> = {
  budget: SPENT, budget_exhausted: SPENT, credit_exhausted: SPENT,
  no_adapter: DISCONNECTED, adapter_disconnected: DISCONNECTED, unavailable: DISCONNECTED,
};

export interface ReflexRow extends Outcome {
  key: string;
  /** Set only when the fallback changes what the owner should do. */
  fallbackHint?: string;
  kind: string;
  confidence: string;
  subject?: string;
  fallback: boolean;
  count: number;
  time: number;
}

export function reflexOutcome(entry: SupporterActivity): ReflexRow {
  const kind = lookup(kinds, entry.kind);
  const action = lookup(actions, entry.action);
  const label = lookup(labels, entry.label);
  const reasonKey = lookup(reasons, entry.reason);
  const reason = reasonKey ? t(reasonKey) : undefined;
  const subject = entry.tab_title?.replace(/\s+/g, " ").trim() || undefined;
  let result = action
    ? { ...action, phrase: t(action.phrase) }
    : kind
      ? { ...kind, phrase: t(kind.phrase) }
      : outcome(CircleHelp, t("Recorded a decision"));
  if (entry.kind === "curator") {
    const roundKey = lookup(CURATOR_ROUNDS, entry.label);
    const round = roundKey ? t(roundKey) : t("round recorded");
    result = outcome(ListChecks, t("Curator: {round}", { round }), entry.label === "quiet" ? "quiet" : "decided");
  } else if (entry.kind === "tab_state" && label && ["notify_only", "spawn_ok", "decision", "notify", "strong_action"].includes(entry.action)) {
    const note = ["notify", "strong_action"].includes(entry.action) && action ? ` · ${t(action.phrase).toLowerCase()}` : "";
    result = { ...label, tone: note && action ? action.tone : label.tone, phrase: `${subject ?? t("Tab")} ${t(label.phrase)}${note}` };
  } else if (entry.kind === "rerank") {
    const base = label && ["ranked", "relevance_scored"].includes(entry.label) ? label : kinds.rerank;
    result = { ...base, phrase: t(base.phrase) };
  } else if (entry.action === "recovery") {
    const completed = ["resumed", "fresh_launch"].includes(entry.reason);
    const safeStep = ["provider_safe_step_authorized", "provider_declared_safe_choice", "deterministic_directory_trust"].includes(entry.reason);
    const target = subject ?? t("tab");
    result = outcome(safeStep ? ShieldCheck : RefreshCw,
      safeStep
        ? t("Authorized a safe step for {subject}", { subject: target })
        : completed
          ? t("Recovered {subject}", { subject: target })
          : t("Started recovery for {subject}", { subject: target }),
      safeStep ? "decided" : "acted");
    if (label && entry.label !== "other") result.phrase += ` (${t(label.phrase)})`;
  } else if (subject) {
    result = { ...result, phrase: `${result.phrase} · ${subject}` };
  }
  if (entry.reason === "route_failed") result = outcome(TriangleAlert, t("Could not complete the Blueprint route"), "skipped");
  if (entry.reason === "provider_safe_step_stale") {
    result = outcome(SkipForward, subject ? t("Skipped an expired safe step for {subject}", { subject }) : t("Skipped an expired safe step"), "skipped");
  }
  const quietReason = ["model_answer", "all_candidates_scored", "launch_ready"].includes(entry.reason);
  const phrase = `${result.phrase}${reason && !quietReason ? `: ${reason}` : ""}`;
  const fallback = entry.fallback === true;
  const fallbackHintKey = fallback ? lookup(actionableFallbacks, entry.reason) : undefined;
  return {
    ...result, phrase, subject, fallback, tone: fallback ? "fallback" : result.tone,
    fallbackHint: fallbackHintKey ? t(fallbackHintKey) : undefined,
    kind: kind ? entry.kind : "unknown",
    confidence: ["strong", "weak", "low", "unknown"].includes(entry.confidence_band) ? entry.confidence_band : "unknown",
    key: JSON.stringify([entry.kind, entry.action, entry.label, entry.tab_id ?? subject, entry.reason, entry.confidence_band, fallback]),
    count: 1, time: entry.time,
  };
}

export function groupReflexes(entries: readonly SupporterActivity[]): ReflexRow[] {
  const rows: ReflexRow[] = [];
  const lastByTab = new Map<string, ReflexRow>();
  for (const entry of entries) {
    const row = reflexOutcome(entry);
    const tab = entry.tab_id ?? entry.tab_title ?? "global";
    const previous = lastByTab.get(tab);
    if (entry.kind !== "curator" && previous?.key === row.key) {
      const count = previous.count + 1;
      if (Number.isFinite(row.time) && (!Number.isFinite(previous.time) || row.time > previous.time)) {
        Object.assign(previous, row);
      }
      previous.count = count;
    } else {
      rows.push(row);
      lastByTab.set(tab, row);
    }
  }
  return rows;
}
